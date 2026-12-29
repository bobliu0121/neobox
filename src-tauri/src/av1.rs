//! AV1 解码能力探测与失败归因。
//!
//! 背景：AV1 视频在缺少解码器的系统上（Win10 默认不装 AV1 扩展）会表现为
//! 「封面生成失败 + 桌面黑屏 + 优化报错 0xC00D5212」，用户完全看不出原因。
//!
//! 判定思路：与其检查「扩展是否安装」（间接推断，扩展装了但 MFT 注册失败、
//! 或靠 GPU 硬件解码而没装扩展时都会误判），不如**实测解码能力**——
//! 拿一个随程序打包的极小 AV1 探针文件走一遍与真实素材完全相同的 MF 管线，
//! 能解出来就是有解码器，不能就是没有。
//!
//! 再结合 kfcheck 读到的编码 fourcc（纯元数据解析，MF 打不开文件时也能读），
//! 把「解码失败」归因为三类：缺解码器 / 文件或规格问题 / 与 AV1 无关。

use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::OnceLock;

use serde::Serialize;
use tauri;

use windows::core::PCWSTR;
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::Media::MediaFoundation::{
    MFCreateMediaType, MFCreateSourceReaderFromURL, MFMediaType_Video, MFVideoFormat_NV12,
    MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_SOURCE_READERF_ENDOFSTREAM,
    MF_SOURCE_READER_FIRST_VIDEO_STREAM,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::probe;

/// 随程序编译进二进制的 AV1 探针（160x90、15 帧、约 1.2KB）。
///
/// 用 include_bytes! 而非打包资源文件：资源定位在 dev 与生产环境下方式不同，
/// 编译期嵌入没有运行时路径问题。
/// 生成命令（需要 ffmpeg 带 libaom-av1）：
/// `ffmpeg -f lavfi -i color=c=0x3b6ef5:s=160x90:r=30:d=0.5 -c:v libaom-av1
///  -cpu-used 8 -crf 40 -pix_fmt yuv420p -g 15 -an av1-probe.mp4`
const PROBE_BYTES: &[u8] = include_bytes!("../resources/av1-probe.mp4");

/// AV1 编码的 fourcc（MP4 stsd 中的样本描述类型）
const AV1_TAG: &str = "av01";

/// 本机 MF 能否解码 AV1。进程级缓存：解码器是进程级注册，装完扩展必须重启
/// 软件才生效，所以缓存不需要失效逻辑。
pub fn decoder_available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| probe_decoder())
}

/// 探测实现：把探针写到临时文件后走真实解码管线。
/// 独立线程 + 自初始化 COM，与 probe.rs 的隔离模式一致（不在调用线程上初始化 COM）
fn probe_decoder() -> bool {
    std::thread::spawn(|| {
        let mut com_initialized = false;
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr.is_ok() {
                com_initialized = true;
            } else if hr != RPC_E_CHANGED_MODE {
                return false;
            }
        }
        let result = probe_inner();
        if com_initialized {
            unsafe { CoUninitialize() };
        }
        result
    })
    .join()
    .unwrap_or(false)
}

fn probe_inner() -> bool {
    if probe::ensure_mf_startup().is_err() {
        return false;
    }
    // MFCreateSourceReaderFromURL 需要文件路径，探针字节先落到临时文件
    let temp = std::env::temp_dir().join(format!("neobox-av1-probe-{}.mp4", std::process::id()));
    if std::fs::write(&temp, PROBE_BYTES).is_err() {
        return false;
    }
    let ok = unsafe { decode_one_frame(&temp) };
    let _ = std::fs::remove_file(&temp);
    ok
}

/// 走与 mfthumb::new_reader 相同的调用序列，并实际读出一帧。
///
/// 必须读到帧而不是只配好媒体类型：Win10 的失败点在 SetCurrentMediaType，
/// 但只测到那一步会漏掉「配置成功、取帧失败」的情况。
unsafe fn decode_one_frame(path: &Path) -> bool {
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let Ok(reader) = MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), None) else {
        return false;
    };
    let Ok(mt) = MFCreateMediaType() else {
        return false;
    };
    if mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).is_err()
        || mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).is_err()
    {
        return false;
    }
    let stream = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
    if reader.SetCurrentMediaType(stream, None, &mt).is_err() {
        return false;
    }
    let mut flags: u32 = 0;
    let mut ts: i64 = 0;
    let mut sample = None;
    if reader
        .ReadSample(stream, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
        .is_err()
    {
        return false;
    }
    // 正常应拿到首个样本；流立刻结束也说明解码链路没跑起来
    flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 == 0 && sample.is_some()
}

/// 失败归因：把「解码失败」翻译成用户能看懂的原因。
///
/// `original` 是原始错误信息，保留在结果里作为技术细节。
/// 非 AV1 文件一律原样返回——H.264 坏文件不该被引导去装 AV1 扩展。
pub fn explain_decode_failure(path: &Path, original: &str) -> String {
    let is_av1 = crate::kfcheck::video_codec_tag(path)
        .map(|tag| tag.eq_ignore_ascii_case(AV1_TAG))
        .unwrap_or(false);
    if !is_av1 {
        return original.to_string();
    }
    if !decoder_available() {
        format!(
            "该视频使用 AV1 编码，当前系统缺少 AV1 解码器（{original}）。\
             请安装微软官方的「AV1 视频扩展」后重启本软件"
        )
    } else {
        format!(
            "该视频使用 AV1 编码，系统解码器工作正常，问题出在视频本身（{original}）。\
             视频可能已损坏，或其编码规格（如 10-bit）超出当前解码器支持；\
             建议用其他播放器确认视频是否完整"
        )
    }
}

/// AV1 诊断结果（前端据此决定是否显示安装引导）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Av1Diagnosis {
    /// 文件是否为 AV1 编码
    pub is_av1: bool,
    /// 本机 MF 能否解码 AV1
    pub decoder_available: bool,
    /// 需要引导用户安装 AV1 扩展（AV1 文件且本机无解码器）
    pub needs_extension: bool,
}

/// 诊断指定文件是否受 AV1 解码器缺失影响。
/// async + spawn_blocking：探测含 MF 解码，不能占主线程。
#[tauri::command]
pub async fn diagnose_av1(path: String) -> Result<Av1Diagnosis, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let is_av1 = crate::kfcheck::video_codec_tag(Path::new(&path))
            .map(|tag| tag.eq_ignore_ascii_case(AV1_TAG))
            .unwrap_or(false);
        // 非 AV1 文件不必探测，省掉一次解码开销
        let decoder_available = if is_av1 { decoder_available() } else { true };
        Ok(Av1Diagnosis {
            is_av1,
            decoder_available,
            needs_extension: is_av1 && !decoder_available,
        })
    })
    .await
    .map_err(|e| format!("诊断任务调度失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 探针自身必须能被本机 MF 解码——否则「探测失败」会被误判成缺解码器
    #[test]
    fn probe_file_is_decodable() {
        if probe::ensure_mf_startup().is_err() {
            println!("[av1-probe] MF 不可用，跳过");
            return;
        }
        assert!(
            decoder_available(),
            "打包的 AV1 探针应能被本机解码，若失败说明探针文件损坏或编码规格不被支持"
        );
    }

    /// 非 AV1 文件的失败不得被归因为「缺少 AV1 解码器」
    #[test]
    fn non_av1_file_not_blamed_on_decoder() {
        let original = "配置解码输出失败: xxx";
        let msg = explain_decode_failure(Path::new("不存在的文件.mp4"), original);
        assert_eq!(msg, original, "读不到编码信息时应原样返回，不引导装扩展");
    }

    /// 真实 AV1 素材：fourcc 读取应识别为 av01
    #[test]
    fn detects_av1_tag_on_real_file() {
        let p = Path::new(r"D:\动态壁纸工具\测试视频\2026-12-12.mp4");
        if !p.exists() {
            println!("[av1-probe] 样本不存在，跳过");
            return;
        }
        assert_eq!(crate::kfcheck::video_codec_tag(p).as_deref(), Some("av01"));
    }
}
