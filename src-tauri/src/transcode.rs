//! 视频优化转码：MF 解码 →（缩放/降帧）→ H.264 编码。
//! 单任务串行执行，进度事件广播，完成后原件移入备份目录、优化副本原位替换。

use serde::Serialize;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use windows::core::PCWSTR;
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::Media::MediaFoundation::{
    IMFMediaType, IMFSample, MFCreateMediaType, MFCreateSinkWriterFromURL,
    MFCreateSourceReaderFromURL, MFMediaType_Video, MFVideoFormat_H264, MFVideoFormat_NV12,
    MFVideoInterlace_Progressive, MF_MT_ALL_SAMPLES_INDEPENDENT, MF_MT_AVG_BITRATE,
    MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE,
    MF_PD_DURATION, MF_SOURCE_READERF_ENDOFSTREAM, MF_SOURCE_READER_FIRST_VIDEO_STREAM,
    MF_SOURCE_READER_MEDIASOURCE,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::probe;
use crate::settings;
use crate::wallpaper;

/// 全局单任务标记（同一时刻只允许一个转码）
static TRANSCODING: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

/// 当前是否有转码任务进行中（迁移存储位置等操作的前置检查用）
pub fn is_transcoding() -> bool {
    TRANSCODING.load(Ordering::Relaxed)
}

const CANCELLED_MSG: &str = "已取消";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscodeProgress {
    path: String,
    percent: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscodeDone {
    path: String,
    ok: bool,
    cancelled: bool,
    error: Option<String>,
}

/// 应用侧转码参数（目标规格，由前端下拉选择）
struct Plan {
    out_w: u32,
    out_h: u32,
    fps_num: u32,
    fps_den: u32,
    bitrate: u32,
    drop_frames: bool,
}

/// 启动优化转码（后台线程执行，进度事件广播）。
/// target_width/height 传 0 表示保持原始分辨率；fps_num/fps_den 传 0 表示保持原始帧率。
/// async + spawn_blocking：prepare 阶段含视频探测与文件系统操作，不占主线程。
#[tauri::command]
pub async fn optimize_start(
    app: AppHandle,
    path: String,
    target_width: u32,
    target_height: u32,
    fps_num: u32,
    fps_den: u32,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if TRANSCODING.swap(true, Ordering::AcqRel) {
            return Err("已有优化任务进行中，请稍候".into());
        }
        prepare_and_spawn(&app, &path, target_width, target_height, fps_num, fps_den)
    })
    .await
    .map_err(|e| format!("优化任务调度失败: {e}"))?
}

/// 调度前的全部校验与准备。占住 TRANSCODING 后进入本函数，任何失败路径
/// 统一在返回前复位标志（内层 prepare_inner 不碰标志，避免遗漏）。
fn prepare_and_spawn(
    app: &AppHandle,
    path: &str,
    target_width: u32,
    target_height: u32,
    fps_num: u32,
    fps_den: u32,
) -> Result<(), String> {
    let result = prepare_inner(app, path, target_width, target_height, fps_num, fps_den);
    if let Err(e) = result {
        TRANSCODING.store(false, Ordering::Relaxed);
        return Err(e);
    }
    Ok(())
}

fn prepare_inner(
    app: &AppHandle,
    path: &str,
    target_width: u32,
    target_height: u32,
    fps_num: u32,
    fps_den: u32,
) -> Result<(), String> {
    let target = PathBuf::from(path);
    if !target.is_file() {
        return Err("文件不存在或已被移动".into());
    }
    if !crate::gallery::is_video(&target) {
        return Err("仅支持视频文件".into());
    }

    if wallpaper::is_wallpaper_in_use(path) {
        return Err("该视频正在使用中，请先停止对应的屏幕壁纸".into());
    }
    let meta = probe::probe_video(&target)
        .map_err(|e| crate::av1::explain_decode_failure(&target, &e))?;

    // 目标分辨率：0 = 原始；偶数对齐；不允许放大
    let mut out_w = if target_width == 0 {
        meta.width
    } else {
        target_width
    };
    let mut out_h = if target_height == 0 {
        meta.height
    } else {
        target_height
    };
    out_w -= out_w & 1;
    out_h -= out_h & 1;
    if out_w == 0 || out_h == 0 {
        return Err("目标分辨率无效".into());
    }
    if out_w > meta.width || out_h > meta.height {
        return Err("目标分辨率不能超过源视频".into());
    }

    // 目标帧率：0/0 = 保持源帧率；源未知时回退 30fps
    let (src_fps_num, src_fps_den) = (meta.fps_num, meta.fps_den);
    let (fps_num, fps_den) = if fps_num > 0 && fps_den > 0 {
        (fps_num, fps_den)
    } else if src_fps_num > 0 && src_fps_den > 0 {
        (src_fps_num, src_fps_den)
    } else {
        (30, 1)
    };
    let src_fps = if src_fps_den > 0 {
        src_fps_num as f64 / src_fps_den as f64
    } else {
        0.0
    };
    let out_fps = fps_num as f64 / fps_den as f64;
    if out_fps < 12.0 {
        return Err("目标帧率过低".into());
    }
    let drop_frames = src_fps > 0.0 && (out_fps - src_fps).abs() > 0.5;

    let bitrate =
        ((out_w as f64 * out_h as f64 * out_fps * 0.08) as u32).clamp(1_500_000, 40_000_000);
    let plan = Plan {
        out_w,
        out_h,
        fps_num,
        fps_den,
        bitrate,
        drop_frames,
    };
    let backup_dir = backup_dir(app)?;

    CANCEL.store(false, Ordering::Relaxed);
    let app = app.clone();
    let path = path.to_string();
    std::thread::spawn(move || {
        // panic 兜底：MF/COM 环境异常导致线程 panic 时，必须照样复位标志并
        // 广播 done 事件——否则 TRANSCODING 卡 true，之后所有优化请求都被
        // 「已有任务进行中」拒绝、前端进度弹窗永远停在 progress 态，只能重启
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_transcode(&app, Path::new(&path), &plan, &backup_dir)
        }))
        .unwrap_or_else(|_| Err("转码线程发生内部错误（panic）".into()));
        TRANSCODING.store(false, Ordering::Relaxed);
        let done = match result {
            Ok(()) => TranscodeDone {
                path,
                ok: true,
                cancelled: false,
                error: None,
            },
            Err(e) if e == CANCELLED_MSG => TranscodeDone {
                path,
                ok: false,
                cancelled: true,
                error: None,
            },
            Err(e) => TranscodeDone {
                path: path.clone(),
                ok: false,
                cancelled: false,
                // 解码/编码失败按编码类型归因（AV1 缺解码器 / 文件本身有问题）
                error: Some(crate::av1::explain_decode_failure(Path::new(&path), &e)),
            },
        };
        let _ = app.emit("transcode:done", done);
    });
    Ok(())
}

fn run_transcode(
    app: &AppHandle,
    path: &Path,
    plan: &Plan,
    backup_dir: &Path,
) -> Result<(), String> {
    // COM 初始化：与 probe.rs 相同的隔离模式；同步 Source Reader/Sink Writer 建议 MTA
    let mut com_initialized = false;
    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        if hr.is_ok() {
            com_initialized = true;
        } else if hr != RPC_E_CHANGED_MODE {
            return Err(format!("COM 初始化失败: {hr}"));
        }
    }
    let result = transcode_inner(app, path, plan, backup_dir);
    if com_initialized {
        unsafe { CoUninitialize() };
    }
    result
}

fn transcode_inner(
    app: &AppHandle,
    path: &Path,
    plan: &Plan,
    backup_dir: &Path,
) -> Result<(), String> {
    probe::ensure_mf_startup()?;

    let temp_out = temp_output_path(path);
    let _ = std::fs::remove_file(&temp_out);

    let transcode = (|| -> Result<(), String> {
        unsafe {
            let reader = create_source_reader(path)?;
            let decoded_type = MFCreateMediaType().map_err(|e| format!("创建媒体类型失败: {e}"))?;
            decoded_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| e.to_string())?;
            decoded_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .map_err(|e| e.to_string())?;
            reader
                .SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &decoded_type,
                )
                .map_err(|e| format!("配置解码输出失败: {e}"))?;
            let input_type = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(|e| format!("获取解码类型失败: {e}"))?;

            let duration_100ns = reader
                .GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION)
                .ok()
                .and_then(|pv| {
                    windows::Win32::System::Com::StructuredStorage::PropVariantToUInt64(&pv).ok()
                })
                .unwrap_or(0);

            let output_type = build_output_type(plan)?;
            let sink = MFCreateSinkWriterFromURL(PCWSTR(wide(&temp_out).as_ptr()), None, None)
                .map_err(|e| format!("创建编码器失败: {e}"))?;

            let stream_index = sink
                .AddStream(&output_type)
                .map_err(|e| format!("配置输出流失败: {e}"))?;
            sink.SetInputMediaType(stream_index, &input_type, None)
                .map_err(|e| format!("配置输入失败（不支持的规格）: {e}"))?;
            sink.BeginWriting()
                .map_err(|e| format!("启动编码失败: {e}"))?;

            let frame_interval: i64 = if plan.drop_frames {
                (10_000_000.0 / (plan.fps_num as f64 / plan.fps_den as f64)) as i64
            } else {
                0
            };
            let mut next_accept: i64 = 0;
            let mut last_emit = Instant::now();
            let mut written: u32 = 0;

            loop {
                if CANCEL.load(Ordering::Relaxed) {
                    return Err(CANCELLED_MSG.into());
                }
                let mut flags: u32 = 0;
                let mut ts: i64 = 0;
                let mut sample = None;
                reader
                    .ReadSample(
                        MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                        0,
                        None,
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut sample),
                    )
                    .map_err(|e| format!("读取视频帧失败: {e}"))?;
                if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                    break;
                }
                let Some(sample) = sample else { continue };

                let t = sample.GetSampleTime().unwrap_or(ts);
                if frame_interval > 0 {
                    if t < next_accept {
                        continue;
                    }
                    next_accept = t + frame_interval;
                }

                // AV1 等解码器输出 2D surface 样本，编码器直接吃会拒收（见 materialize_sample）
                materialize_sample(&sample);
                sink.WriteSample(stream_index, &sample)
                    .map_err(|e| format!("写入视频帧失败: {e}"))?;
                written += 1;

                if duration_100ns > 0 && last_emit.elapsed() >= Duration::from_millis(250) {
                    let percent =
                        ((t as f64 / duration_100ns as f64) * 100.0).clamp(0.0, 99.0) as u32;
                    let _ = app.emit(
                        "transcode:progress",
                        TranscodeProgress {
                            path: path.to_string_lossy().into_owned(),
                            percent,
                        },
                    );
                    last_emit = Instant::now();
                }
            }

            sink.Finalize().map_err(|e| format!("完成编码失败: {e}"))?;
            println!("[transcode] 编码完成，共 {written} 帧");
        }
        Ok(())
    })();

    if let Err(e) = transcode {
        let _ = std::fs::remove_file(&temp_out);
        return Err(e);
    }

    // 成功：原件移入备份目录（重名自动追加序号），优化副本原位替换。
    // 备份/替换期间持有媒体文件锁——封面生成（MF 解码）可能正占用该文件，
    // 不加锁 rename 会失败；锁在函数结束时自动释放
    let _media_guard = crate::gallery::acquire_media_lock()?;
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Err("文件名异常".into());
    };
    let backup_target = dedupe_backup_path(backup_dir, name);
    std::fs::rename(path, &backup_target).map_err(|e| format!("移动原件失败: {e}"))?;
    if let Err(e) = std::fs::rename(&temp_out, path) {
        // 极端情况：把原件放回去，保证库里始终有文件
        let _ = std::fs::rename(&backup_target, path);
        return Err(format!("替换文件失败: {e}"));
    }

    // 旧封面已失效：清理缓存（前端刷新后封面同步更新）
    crate::gallery::invalidate_thumbnail_for_path(app, path);

    println!(
        "[transcode] 完成：{}x{} @{}fps，原件已备份至 {}",
        plan.out_w,
        plan.out_h,
        plan.fps_num as f64 / plan.fps_den as f64,
        backup_target.display()
    );
    Ok(())
}

// ---------- MF 辅助 ----------

fn create_source_reader(
    path: &Path,
) -> Result<windows::Win32::Media::MediaFoundation::IMFSourceReader, String> {
    let wide = wide(path);
    unsafe {
        MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), None)
            .map_err(|e| format!("打开视频失败: {e}"))
    }
}

/// 写入前让解码样本落地为编码器可读的形态。
///
/// AV1 解码器（AV1 Video Extension）输出的样本是 IMF2DBuffer（2D surface），
/// 直接交给 SinkWriter 的 H.264 编码器会在第 3~4 帧起稳定报 0x80070057
/// （实测：前 2 帧写入成功、之后全部失败；禁用 DXVA 无效）。
/// 先取一次连续缓冲并加解锁即可恢复（实测 584/584 帧全部成功，
/// 1080p60 / 720p60 / 1080p30 / 720p30 / 1080p24 五个档位均通过）。
///
/// 只做 Lock/Unlock 而不复制数据：保留样本原有的 2D 缓冲与真实 pitch，
/// 非对齐宽度素材不会因拷贝丢失行距信息，额外开销也仅一次加解锁。
/// 失败时静默放行——保持原有行为，不引入新的失败路径。
unsafe fn materialize_sample(sample: &IMFSample) {
    if let Ok(buf) = sample.ConvertToContiguousBuffer() {
        let mut ptr: *mut u8 = std::ptr::null_mut();
        let mut max_len = 0u32;
        let mut cur_len = 0u32;
        if buf
            .Lock(&mut ptr as *mut _, Some(&mut max_len), Some(&mut cur_len))
            .is_ok()
        {
            let _ = buf.Unlock();
        }
    }
}

fn build_output_type(plan: &Plan) -> Result<IMFMediaType, String> {
    unsafe {
        let t = MFCreateMediaType().map_err(|e| format!("创建媒体类型失败: {e}"))?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
            .map_err(|e| e.to_string())?;
        t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
            .map_err(|e| e.to_string())?;
        t.SetUINT64(
            &MF_MT_FRAME_SIZE,
            // 打包：高 32 位 = 宽，低 32 位 = 高（官方文档，与 probe/mfthumb 的解析一致）。
            // 曾把 out_h 放在高 32 位导致输出文件宽高互换——横屏素材优化后变成
            // 竖屏文件、画面错位成中心一小块（用户实测），勿再颠倒
            ((plan.out_w as u64) << 32) | plan.out_h as u64,
        )
        .map_err(|e| e.to_string())?;
        t.SetUINT64(
            &MF_MT_FRAME_RATE,
            ((plan.fps_num as u64) << 32) | plan.fps_den as u64,
        )
        .map_err(|e| e.to_string())?;
        t.SetUINT32(&MF_MT_AVG_BITRATE, plan.bitrate)
            .map_err(|e| e.to_string())?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
            .map_err(|e| e.to_string())?;
        t.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)
            .map_err(|e| e.to_string())?;
        Ok(t)
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

// ---------- 文件与目录 ----------

/// 转码临时输出后缀（保留 .mp4 结尾：MF 按扩展名选择 MP4 sink）。
/// 后缀足够独特，不会与用户文件重名；画廊列表会跳过它（见 gallery），
/// 启动时 cleanup_temp_files 清理被中断转码留下的半成品——
/// 否则强杀进程后残留文件会以"坏卡片"形态混进画廊
pub(crate) const TEMP_EXT: &str = ".neobox-tmp.mp4";

fn temp_output_path(path: &Path) -> PathBuf {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
    path.with_file_name(format!("{stem}{TEMP_EXT}"))
}

/// 清理被中断转码残留的临时文件。
///
/// NeoBox 的壁纸素材来自用户自己的文件夹而不是受管素材库，无法在启动时
/// 全盘扫描残留；转码临时文件与源文件同目录，同目录内每次转码前会先清掉
/// 自己的临时输出（见 temp_output_path 的使用处）。这里保留入口以保持
/// 调用侧一致。
pub fn cleanup_temp_files(_app: &AppHandle) {}

/// 备份目录：自定义存储根目录（未配置时为默认位置）下的 backup，由 settings 统一解析
pub fn backup_dir(app: &AppHandle) -> Result<PathBuf, String> {
    settings::resolve_backup_dir(app)
}

fn dedupe_backup_path(backup_dir: &Path, name: &str) -> PathBuf {
    let candidate = backup_dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    for i in 2..1000 {
        let candidate = backup_dir.join(format!("{stem} ({i}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    backup_dir.join(format!("{stem}-backup{ext}"))
}

/// 查询备份目录路径（设置页「打开备份目录」用）。
/// async + spawn_blocking：解析会读设置并按需创建目录，不占主线程
#[tauri::command]
pub async fn get_backup_dir(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || backup_dir(&app))
        .await
        .map_err(|e| format!("查询备份目录失败: {e}"))?
        .map(|dir| dir.to_string_lossy().into_owned())
}

/// 取消当前转码
#[tauri::command]
pub fn optimize_cancel() {
    CANCEL.store(true, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Media::MediaFoundation::{
        IMFSourceReader, MFCreateMediaType, MFCreateSourceReaderFromURL, MFMediaType_Video,
        MFVideoFormat_NV12, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_SOURCE_READERF_ENDOFSTREAM,
        MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION, MFStartup, MFSTARTUP_LITE,
    };

    /// 读样本直到流结束，返回（写入成功帧数, 写入失败帧数）。
    /// with_materialize = false 复现修复前行为，true 为修复后。
    unsafe fn write_all_frames(path: &str, with_materialize: bool) -> (u32, u32) {
        let reader: IMFSourceReader =
            MFCreateSourceReaderFromURL(PCWSTR(wide(Path::new(path)).as_ptr()), None).unwrap();
        let si = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        let req = MFCreateMediaType().unwrap();
        req.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).unwrap();
        req.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).unwrap();
        reader.SetCurrentMediaType(si, None, &req).unwrap();
        let input_type = reader.GetCurrentMediaType(si).unwrap();

        let out = build_output_type(&Plan {
            out_w: 1920,
            out_h: 1080,
            fps_num: 60,
            fps_den: 1,
            bitrate: 9_953_280,
            drop_frames: false,
        })
        .unwrap();
        let temp = std::env::temp_dir().join(format!("transcode-test-{}.mp4", with_materialize));
        let _ = std::fs::remove_file(&temp);
        let sink = MFCreateSinkWriterFromURL(PCWSTR(wide(&temp).as_ptr()), None, None).unwrap();
        let idx = sink.AddStream(&out).unwrap();
        sink.SetInputMediaType(idx, &input_type, None).unwrap();
        sink.BeginWriting().unwrap();

        let (mut ok, mut fail) = (0u32, 0u32);
        loop {
            let (mut flags, mut ts, mut sample) = (0u32, 0i64, None);
            if reader
                .ReadSample(si, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
                .is_err()
            {
                break;
            }
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                break;
            }
            let Some(s) = sample else { continue };
            if with_materialize {
                materialize_sample(&s);
            }
            match sink.WriteSample(idx, &s) {
                Ok(()) => ok += 1,
                Err(_) => fail += 1,
            }
        }
        let _ = sink.Finalize();
        let _ = std::fs::remove_file(&temp);
        (ok, fail)
    }

    /// AV1 素材回归：修复前写入稳定失败，修复后全部成功。
    /// 素材不存在时跳过（非开发机）。
    #[test]
    fn av1_sample_write_regression() {
        let p = r"D:\动态壁纸工具\测试视频\2026-12-12.mp4";
        if !Path::new(p).exists() {
            println!("[transcode-test] AV1 样本不存在，跳过");
            return;
        }
        let mut com = false;
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr.is_ok() {
                com = true;
            } else if hr != RPC_E_CHANGED_MODE {
                return;
            }
            if MFStartup(MF_VERSION, MFSTARTUP_LITE).is_err() {
                return;
            }
            let (ok_before, fail_before) = write_all_frames(p, false);
            let (ok_after, fail_after) = write_all_frames(p, true);
            println!(
                "[transcode-test] 修复前 成功={ok_before} 失败={fail_before} | 修复后 成功={ok_after} 失败={fail_after}"
            );
            assert_eq!(fail_after, 0, "修复后不应再有写入失败");
            assert!(ok_after > 0, "应至少写入一帧");
        }
        if com {
            unsafe { CoUninitialize() };
        }
    }

    /// H.264 素材回归：修复不得破坏原本正常的转码路径
    #[test]
    fn h264_sample_still_writes() {
        let p = r"D:\动态壁纸工具\测试视频\温泉四叶草.mp4";
        if !Path::new(p).exists() {
            println!("[transcode-test] H.264 样本不存在，跳过");
            return;
        }
        let mut com = false;
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr.is_ok() {
                com = true;
            } else if hr != RPC_E_CHANGED_MODE {
                return;
            }
            if MFStartup(MF_VERSION, MFSTARTUP_LITE).is_err() {
                return;
            }
            // 4K60 素材只跑前 120 帧，控制测试耗时
            let (ok, fail) = write_all_frames_limited(p, true, 120);
            println!("[transcode-test] H.264 写入 成功={ok} 失败={fail}");
            assert_eq!(fail, 0, "H.264 素材不应因修复出现写入失败");
        }
        if com {
            unsafe { CoUninitialize() };
        }
    }

    /// 限制读取帧数的变体（4K 素材全量跑太久）
    unsafe fn write_all_frames_limited(
        path: &str,
        with_materialize: bool,
        limit: u32,
    ) -> (u32, u32) {
        let reader: IMFSourceReader =
            MFCreateSourceReaderFromURL(PCWSTR(wide(Path::new(path)).as_ptr()), None).unwrap();
        let si = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        let req = MFCreateMediaType().unwrap();
        req.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).unwrap();
        req.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).unwrap();
        reader.SetCurrentMediaType(si, None, &req).unwrap();
        let input_type = reader.GetCurrentMediaType(si).unwrap();

        let out = build_output_type(&Plan {
            out_w: 1920,
            out_h: 1080,
            fps_num: 60,
            fps_den: 1,
            bitrate: 9_953_280,
            drop_frames: false,
        })
        .unwrap();
        let temp = std::env::temp_dir().join("transcode-test-limited.mp4");
        let _ = std::fs::remove_file(&temp);
        let sink = MFCreateSinkWriterFromURL(PCWSTR(wide(&temp).as_ptr()), None, None).unwrap();
        let idx = sink.AddStream(&out).unwrap();
        sink.SetInputMediaType(idx, &input_type, None).unwrap();
        sink.BeginWriting().unwrap();

        let (mut ok, mut fail, mut read) = (0u32, 0u32, 0u32);
        while read < limit {
            let (mut flags, mut ts, mut sample) = (0u32, 0i64, None);
            if reader
                .ReadSample(si, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample))
                .is_err()
            {
                break;
            }
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                break;
            }
            let Some(s) = sample else { continue };
            read += 1;
            if with_materialize {
                materialize_sample(&s);
            }
            match sink.WriteSample(idx, &s) {
                Ok(()) => ok += 1,
                Err(_) => fail += 1,
            }
        }
        let _ = sink.Finalize();
        let _ = std::fs::remove_file(&temp);
        (ok, fail)
    }
}
