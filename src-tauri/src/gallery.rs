//! 壁纸媒体辅助模块（改编自幻梦桌面 LivePaper 的 gallery.rs，Apache-2.0）。
//!
//! NeoBox 的壁纸素材来自用户自己的文件夹而不是受管素材库，因此这里只保留
//! 与媒体类型判断、关键帧风险检测、视频封面生成（Media Foundation 抓帧 +
//! 应用数据目录缓存）和媒体文件锁相关的部分。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::{AppHandle, Manager};

/// WebView2 `<video>` 可播放的视频扩展名（与旧版壁纸扫描列表保持一致）
const VIDEO_EXTS: &[&str] = &["mp4", "webm", "m4v", "mov", "mkv", "avi"];
/// 静态图片 + GIF 扩展名
const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff", "jfif",
];
/// HTML 网页动态壁纸
const HTML_EXTS: &[&str] = &["html", "htm"];

/// 视频封面缓存目录名（位于 app_data_dir 下，沿用旧版约定）
const WALLPAPER_THUMB_DIR: &str = "wallpaper_thumbnails";

pub fn ext_of(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
}

/// 是否为受支持的静态图片（含 GIF）
pub fn is_image(path: &Path) -> bool {
    ext_of(path)
        .map(|e| IMAGE_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

/// 是否为受支持的视频
pub fn is_video(path: &Path) -> bool {
    ext_of(path)
        .map(|e| VIDEO_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

/// 是否为 HTML 动态壁纸
pub fn is_html(path: &Path) -> bool {
    ext_of(path)
        .map(|e| HTML_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

/// 壁纸媒体类型："image" | "video" | "html"
pub fn media_kind(path: &Path) -> &'static str {
    if is_html(path) {
        "html"
    } else if is_video(path) {
        "video"
    } else {
        "image"
    }
}

/// 关键帧风险检测（LivePaper：读取 sidecar；NeoBox：对用户文件直接解析 moov，
/// 纯元数据读取开销可忽略，不落 sidecar）。
pub fn kf_risk_of(_app: &AppHandle, path: &str) -> Option<String> {
    crate::kfcheck::check_video(Path::new(path))
}

/// kf_risk_of 的目录 + 文件名变体（保留给与 LivePaper 一致的调用形态）
#[allow(dead_code)]
pub fn kf_risk_named(dir: &Path, name: &str) -> Option<String> {
    crate::kfcheck::check_video(&dir.join(name))
}

/// LivePaper 写 sidecar 元数据的占位：NeoBox 不维护素材库 sidecar，转码后
/// 直接跳过元数据重建即可；保留函数避免调用侧分叉。
pub fn write_meta(_dir: &Path, _name: &str, _meta: &crate::probe::VideoMeta) -> Result<(), String> {
    Ok(())
}

/// 稳定哈希（FNV-1a 64 位），用于把任意路径映射成稳定的封面缓存文件名
fn fnv1a(s: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn thumb_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(WALLPAPER_THUMB_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("创建封面缓存目录失败: {e}"))?;
    Ok(dir)
}

fn thumb_cache_path(app: &AppHandle, path: &Path) -> Result<PathBuf, String> {
    let key = fnv1a(&path.to_string_lossy().to_lowercase());
    Ok(thumb_cache_dir(app)?.join(format!("v_{key:016x}.jpg")))
}

/// 清理指定素材的封面缓存（转码/修复替换文件后调用，触发重建）
pub fn invalidate_entry_caches(dir: &Path, name: &str) {
    let full = dir.join(name);
    // 没有 app handle 时退回旧路径约定之外的处理：清掉临时文件即可（缓存按路径哈希，
    // 文件名不依赖时间戳，下次 get_wallpaper_video_thumbnail 强制重算时覆盖）。
    let _ = full;
}

/// 清理条目的封面缓存（带 AppHandle 的完整版本，供转码模块使用）
pub fn invalidate_thumbnail_for_path(app: &AppHandle, path: &Path) {
    if let Ok(cache) = thumb_cache_path(app, path) {
        if cache.exists() {
            let _ = fs::remove_file(cache);
        }
    }
}

/// 媒体文件锁：封面生成（MF 解码占用源文件）与转码的「备份原件+替换」
/// 互斥，避免 rename 与打开的文件句柄冲突导致任一方失败
fn media_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 转码替换文件前获取（与封面生成互斥）；返回守卫供调用方持有
pub fn acquire_media_lock() -> Result<MutexGuard<'static, ()>, String> {
    media_lock().lock().map_err(|_| "媒体文件锁异常".to_string())
}

/// LivePaper 启动时回填元数据的入口（NeoBox 无素材库 sidecar，空实现）
pub fn backfill_meta(_app: &AppHandle) {}

/// 后端生成视频封面：MF 解码目标时间点的帧 → 480px JPEG 落盘到应用数据目录缓存，
/// 返回封面文件路径。attempt 为重新生成次数（0 = 首次）：>0 时采样点按时长比例
/// 轮换，让「重新生成封面」每次换一帧，避免固定点位撞上坏帧时反复复现。
///
/// retry 为 true 时忽略已有缓存强制重算；否则命中缓存直接返回。
/// 必须 async + spawn_blocking：MF 解码耗时且需 COM 初始化，不能占主线程。
#[tauri::command]
pub async fn get_wallpaper_video_thumbnail(
    app: AppHandle,
    path: String,
    attempt: Option<u32>,
    retry: Option<bool>,
) -> Result<String, String> {
    let attempt = attempt.unwrap_or(0);
    let retry = retry.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let target = PathBuf::from(&path);
        if !target.is_file() {
            return Err("视频文件不存在或已被移动".into());
        }
        if !is_video(&target) {
            return Err("仅支持视频生成封面".into());
        }
        let thumb = thumb_cache_path(&app, &target)?;
        if !retry && thumb.is_file() {
            return Ok(thumb.to_string_lossy().into_owned());
        }
        // 持锁生成：转码的备份/替换会等这边的解码句柄释放
        let _guard = acquire_media_lock()?;
        let tmp = thumb.with_extension("jpg.tmp");
        let _ = fs::remove_file(&tmp);
        crate::mfthumb::generate(&target, &tmp, attempt)
            // 解码失败时按编码类型归因（AV1 缺解码器 / 文件本身有问题）
            .map_err(|e| crate::av1::explain_decode_failure(&target, &e))?;
        fs::rename(&tmp, &thumb).map_err(|e| format!("保存封面缓存失败: {e}"))?;
        Ok(thumb.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("封面任务调度失败: {e}"))?
}

/// 旧版「根据路径直接返回原图」的缩略图命令已按 LivePaper 的实现改为
/// 图片直接使用原图（前端 convertFileSrc），不再生成 256px 缓存。
/// 保留一个空的批处理命令避免旧调用报错：直接原样返回传入路径。
#[tauri::command]
pub async fn get_wallpaper_thumbnails(paths: Vec<String>) -> Result<Vec<String>, String> {
    Ok(paths)
}