//! 壁纸模块设置持久化（改编自幻梦桌面 LivePaper 的 settings.rs，Apache-2.0）。
//!
//! NeoBox 主设置由前端 tauri-plugin-store 的 `settings.json` 管理，本模块
//! 只负责壁纸子系统的后端状态，单独存放在 `wallpaper_settings.json`，避免
//! 与前端 store 互相覆盖。JSON 位于 app_config_dir，serde default 保证
//! 旧文件兼容。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::{AppHandle, Manager};

/// 全屏暂停开关的内存缓存（轮询线程每 2s 读一次，避免反复读文件）
static FULLSCREEN_PAUSE: AtomicBool = AtomicBool::new(true);

fn default_fullscreen_pause() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// 全屏应用占据屏幕时暂停该屏壁纸
    #[serde(default = "default_fullscreen_pause")]
    pub fullscreen_pause: bool,
    /// 每块屏幕的壁纸分配（label -> 素材路径），启动时自动恢复
    #[serde(default)]
    pub wallpaper_assignments: HashMap<String, String>,
    /// HTML 壁纸交互设置（鼠标 / 键盘 / 音频），持久化避免重启后恢复默认
    #[serde(default = "default_html_interaction")]
    pub html_interaction: HtmlInteraction,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlInteraction {
    #[serde(default = "default_true")]
    pub mouse: bool,
    #[serde(default)]
    pub keyboard: bool,
    #[serde(default = "default_true")]
    pub audio: bool,
}

fn default_true() -> bool {
    true
}

fn default_html_interaction() -> HtmlInteraction {
    HtmlInteraction {
        mouse: true,
        keyboard: false,
        audio: true,
    }
}

impl Default for HtmlInteraction {
    fn default() -> Self {
        default_html_interaction()
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            fullscreen_pause: true,
            wallpaper_assignments: HashMap::new(),
            html_interaction: default_html_interaction(),
        }
    }
}

/// 轮询线程使用的开关缓存
pub fn fullscreen_pause_cached() -> bool {
    FULLSCREEN_PAUSE.load(Ordering::Relaxed)
}

/// 串行化 wallpaper_settings.json 的「读-改-写」序列：无锁时并发保存会后写覆盖先写
/// （例如同时应用两块屏的壁纸，可能丢失其中一块的分配）。
fn lock_guard() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 读取设置（不加锁；公开的 load 内部加锁，「读改写」序列请先持有 lock_guard 再调本函数）
fn load_unlocked(app: &AppHandle) -> Settings {
    let settings: Settings = settings_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    FULLSCREEN_PAUSE.store(settings.fullscreen_pause, Ordering::Relaxed);
    settings
}

pub fn load(app: &AppHandle) -> Settings {
    let _guard = lock_guard();
    load_unlocked(app)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("wallpaper_settings.json"))
}

/// 原子写入：先写临时文件再 rename 替换（Windows 下 rename 会覆盖已存在目标），
/// 避免写一半崩溃/断电导致配置损坏、全部壁纸分配丢失。
/// 不加锁；「读改写」序列的调用方应持有 lock_guard。
fn save_unlocked(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("写入配置失败: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("替换配置失败: {e}"))
}

/// 解析备份目录（app_local_data_dir 下的 backup），不存在时自动创建。
/// 视频优化/修复前的原件备份存放在这里。
pub fn resolve_backup_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("backup");
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败: {e}"))?;
    }
    Ok(dir)
}

/// 读取壁纸模块前端可见的设置（全屏暂停开关 + HTML 交互）
#[tauri::command]
pub async fn get_wallpaper_settings(app: AppHandle) -> Result<Settings, String> {
    tauri::async_runtime::spawn_blocking(move || load(&app))
        .await
        .map_err(|e| format!("读取壁纸设置失败: {e}"))
}

/// 更新并持久化每屏壁纸分配（label -> path）。整个读改写序列持锁，防止并发覆盖。
pub fn update_assignments<F>(app: &AppHandle, f: F)
where
    F: FnOnce(&mut HashMap<String, String>),
{
    let _guard = lock_guard();
    let mut settings = load_unlocked(app);
    f(&mut settings.wallpaper_assignments);
    if let Err(e) = save_unlocked(app, &settings) {
        println!("[settings] 保存壁纸分配失败: {e}");
    }
}

/// 更新并持久化 HTML 交互设置
pub fn update_html_interaction(app: &AppHandle, value: HtmlInteraction) {
    let _guard = lock_guard();
    let mut settings = load_unlocked(app);
    settings.html_interaction = value;
    if let Err(e) = save_unlocked(app, &settings) {
        println!("[settings] 保存 HTML 交互设置失败: {e}");
    }
}

/// 在资源管理器中打开目录（Rust 侧调用，不受前端 opener 作用域限制）。
/// 仅允许打开真实存在的目录：防止前端被利用来用系统默认程序启动任意文件。
#[tauri::command]
pub fn open_path_in_explorer(path: String) -> Result<(), String> {
    if !PathBuf::from(&path).is_dir() {
        return Err("路径不是有效目录".into());
    }
    tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| e.to_string())
}

/// 用系统默认浏览器打开网址。仅允许 http/https，防止前端调用任意协议。
#[tauri::command]
pub fn open_url_in_browser(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("仅支持 http/https 链接".into());
    }
    tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|e| e.to_string())
}

/// AV1 视频扩展在 Microsoft Store 的产品 ID（固定值，不接受前端传参）
const AV1_EXTENSION_PRODUCT_ID: &str = "9MVZQVXJBQ9V";

/// 打开 Microsoft Store 的 AV1 视频扩展详情页。
///
/// 无参数：目标 URI 在命令内固定，前端无法借此打开任意协议
/// （open_url_in_browser 只放行 http/https 的安全边界不放宽）。
/// 商店扩展的安装必须由用户自行确认，第三方程序无法代劳，这里只负责直达。
#[tauri::command]
pub fn open_av1_extension_store() -> Result<(), String> {
    let uri = format!("ms-windows-store://pdp/?ProductId={AV1_EXTENSION_PRODUCT_ID}");
    tauri_plugin_opener::open_url(&uri, None::<&str>)
        .map_err(|e| format!("打开 Microsoft Store 失败：{e}"))
}

/// 用浏览器打开 AV1 扩展的商店网页（Store 被卸载或异常时的兜底入口）
#[tauri::command]
pub fn open_av1_extension_page() -> Result<(), String> {
    let url = format!("https://www.microsoft.com/store/productId/{AV1_EXTENSION_PRODUCT_ID}");
    tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|e| format!("打开网页失败：{e}"))
}

/// 设置「全屏时暂停壁纸」开关（读改写持锁）。
/// async + spawn_blocking：写配置文件不占主线程
#[tauri::command]
pub async fn set_fullscreen_pause(app: AppHandle, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_guard();
        let mut settings = load_unlocked(&app);
        settings.fullscreen_pause = enabled;
        save_unlocked(&app, &settings)?;
        FULLSCREEN_PAUSE.store(enabled, Ordering::Relaxed);
        Ok(())
    })
    .await
    .map_err(|e| format!("保存设置失败: {e}"))?
}

/// 预留：确保备份目录可被外部手动查看（测试/诊断用）
#[allow(dead_code)]
pub fn backup_dir_exists(app: &AppHandle) -> bool {
    resolve_backup_dir(app).map(|p| p.is_dir()).unwrap_or(false)
}