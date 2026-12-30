mod advanced;
mod announcement;
pub mod bilibili;
mod app_manager;
mod audio_engine;
mod audio_eq;
mod auto_start;
mod autoclicker;
mod bsod_bugcheck;
mod bsod_log;
mod music_api;
mod cpu_scheduler;
mod dattorro;
mod disk_optimize;
mod external_player;
pub mod file_convert;
pub mod file_corrupt;
mod spectrum;
mod display_cache;
mod downloader;
mod download_accelerator;
mod smtc;
mod game_fps;
mod hardware;
mod hardware_report;
mod island_window;
mod jedec;

mod feature_flags;
#[cfg(windows)]
mod file_association;
mod hotkey;
mod main_window;
mod matroska;
pub mod nbmusic;
mod media_keys;
mod music;
mod network_optimize;
mod nvapi;
mod nvidia_recording;
mod recorder;
mod recorder_preview;
mod runtime_repair;
mod optimization;
mod overlay_panel;
mod power_settings;
mod search;
mod vertical_overlay;
mod vtx_virtualization;
mod wallpaper;
mod wallpaper_server;
// 壁纸子系统（移植自幻梦桌面 LivePaper，Apache-2.0；适配说明见 THIRD_PARTY_NOTICES.md）
mod av1;
mod fullscreen;
mod gallery;
mod kfcheck;
mod mfthumb;
mod probe;
mod settings;
mod timed;
mod timed_sched;
mod transcode;

mod sensor;
mod sensor_monitor;
mod shader_cache;
mod pawnio_driver;
mod smart;
mod time_sync;
mod thanks;
mod contributor;
mod ads;
mod startup_manager;
mod service_manager;
mod system_fonts;
mod context_menu;
mod speedtest;
mod storage_clean;
mod storage_scan;
mod tray;
mod uapi;
mod utils;
mod video_bg;
mod video_convert;
mod webview_args;
mod wmi_query;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::Manager;

/// 待打开的音乐容器文件：拖到 exe / 通过文件关联启动时由命令行传入。
/// 支持 `.mka` 与 `.nbmusic`。前端就绪后主动取走，避免事件监听晚于启动参数而丢失。
static PENDING_OPEN_AUDIO: Mutex<Option<String>> = Mutex::new(None);

/// 音乐专属启动模式：双击 `.nbmusic` / `.mka` 打开时置位。
/// 该模式下只初始化音乐相关能力（播放、API、媒体键、SMTC），
/// 不启动监控、悬浮框、硬件记录、连点器、托盘等其他功能。
static MUSIC_ONLY_MODE: AtomicBool = AtomicBool::new(false);

fn audio_path_from_args(args: &[String]) -> Option<String> {
    args.iter()
        .skip(1)
        .find(|arg| {
            if arg.starts_with('-') {
                return false;
            }
            std::path::Path::new(arg)
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| {
                    ext.eq_ignore_ascii_case("mka") || ext.eq_ignore_ascii_case("nbmusic")
                })
                .unwrap_or(false)
        })
        .cloned()
}

fn queue_open_audio<R: tauri::Runtime>(app: &tauri::AppHandle<R>, path: &str) {
    use tauri::Emitter;
    if let Ok(mut pending) = PENDING_OPEN_AUDIO.lock() {
        *pending = Some(path.to_string());
    }
    let _ = app.emit("open-audio-file", path.to_string());
}

#[tauri::command]
fn take_pending_open_audio() -> Option<String> {
    PENDING_OPEN_AUDIO
        .lock()
        .ok()
        .and_then(|mut pending| pending.take())
}

#[tauri::command]
fn is_music_only_mode() -> bool {
    MUSIC_ONLY_MODE.load(Ordering::SeqCst)
}

/// 启动时对 `settings.json` 做一次容错自检（详见 `setup` 里的调用处注释）。
///
/// 只处理两种「修好就能继续用」的情况，绝不做任何会丢数据的操作：
/// - 去掉 UTF-8 BOM：Windows PowerShell 的 `Set-Content -Encoding UTF8`、
///   部分编辑器会写 BOM，而前端 `plugin-store` 用严格 JSON 解析，
///   遇到 BOM 直接整份失败 —— 这就是「配置被重置为首次启动」的触发源。
/// - JSON 语法损坏：把原文件另存为 `.corrupt-<时间戳>` 再退出处理，
///   宁可这次不修复也**不能**让后续流程把它当空文件覆盖掉。
fn sanitize_settings_file<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = dir.join("settings.json");
    if !path.is_file() {
        return Ok(());
    }

    let bytes = std::fs::read(&path).map_err(|e| format!("读取失败: {e}"))?;
    if bytes.is_empty() {
        // 0 字节文件：多半是上次写入被中断，删掉让程序按首次启动重建（无数据可丢）
        let _ = std::fs::remove_file(&path);
        log::warn!("[Settings] settings.json 为 0 字节，已移除，将按首次启动初始化");
        return Ok(());
    }

    // 1) 去掉 UTF-8 BOM（EF BB BF）
    let (content, had_bom) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (String::from_utf8_lossy(&bytes[3..]).into_owned(), true)
    } else {
        (String::from_utf8_lossy(&bytes).into_owned(), false)
    };

    // 2) 校验能否解析成 JSON 对象
    let parses = serde_json::from_str::<serde_json::Value>(&content)
        .map(|v| v.is_object())
        .unwrap_or(false);

    if parses {
        if had_bom {
            // BOM 只是前缀，去掉后内容有效：原地修复
            if let Err(e) = std::fs::write(&path, &content) {
                return Err(format!("去 BOM 后写回失败: {e}"));
            }
            log::warn!("[Settings] 检测到 UTF-8 BOM，已自动移除（否则前端会误判首次启动并重置配置）");
        }
        return Ok(());
    }

    // 3) 真正损坏：备份原文件，避免被后续流程当成空文件覆盖
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup = dir.join(format!("settings.json.corrupt-{stamp}"));
    match std::fs::copy(&path, &backup) {
        Ok(_) => {
            let _ = std::fs::remove_file(&path);
            log::error!(
                "[Settings] settings.json 已损坏，已备份到 {} 并按首次启动重建（原内容未被覆盖）",
                backup.display()
            );
            Ok(())
        }
        Err(e) => Err(format!("损坏文件备份失败: {e}")),
    }
}

/// 主窗口可见性状态（用于最小化/托盘时暂停动态背景视频）
static MAIN_WINDOW_VISIBLE: AtomicBool = AtomicBool::new(true);

/// 是否以开机自启(--autostart)方式启动（供前端判断加载完成后是否自隐藏到托盘）
static AUTOSTART_MODE: AtomicBool = AtomicBool::new(false);

/// 「以管理员身份重启」时附加到命令行的标记参数。
/// 带此参数的实例跳过单实例检查（旧实例此刻可能尚未退出）。
const RELAUNCH_FLAG: &str = "--relaunch-admin";

/// 开机自启(--autostart)模式下前端(WebView2)是否已成功加载就绪。
/// 由 tray::minimize_to_tray（前端 App.tsx 挂载后必然调用）置位，
/// 供启动诊断判断“是否只启动后端、前端未起来”。
pub(crate) static AUTOSTART_FRONTEND_READY: AtomicBool = AtomicBool::new(false);

/// 按需创建竖排悬浮框窗口（不常驻，启用时创建、关闭时销毁）。
/// 创建后 visible(false)，前端渲染完成后调用 `vertical_overlay_ready` 命令 show，避免白屏闪烁。
pub fn ensure_vertical_overlay<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Option<tauri::WebviewWindow<R>> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let label = "vertical-overlay";
    if let Some(win) = app.get_webview_window(label) {
        return Some(win);
    }

    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(label.into()))
        .title("NeoBox Vertical Overlay")
        // 与其它窗口保持一致的 WebView2 参数：禁用 Chromium 自动媒体会话，
        // 避免与 smtc.rs 注册的「NeoBox」媒体会话重复（参数必须全窗口一致，否则 WebView2 环境冲突导致窗口创建失败）
        .additional_browser_args(crate::webview_args::BROWSER_ARGS)
        .inner_size(220.0, 400.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .visible(false)
        .maximizable(false)
        .skip_taskbar(true)
        .shadow(false);

    match builder.build() {
        Ok(win) => Some(win),
        Err(e) => {
            log::error!("[Window] 创建 vertical-overlay 失败: {e}");
            None
        }
    }
}


/// 设置当前进程效能模式（EcoQoS，即任务管理器中的"小绿叶"）。
/// 开启后 Windows 会主动限制该进程的 CPU/功耗，适合后台/最小化状态。
#[cfg(windows)]
fn set_efficiency_mode(enable: bool) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, SetProcessInformation,
        ProcessPowerThrottling,
        PROCESS_POWER_THROTTLING_STATE,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_SET_INFORMATION,
    };
    use windows::Win32::Foundation::GetLastError;

    let pid = std::process::id();
    unsafe {
        match OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
            Ok(handle) => {
                // ControlMask / StateMask 直接用 u32 数值，避免 newtype 隐式转换问题
                // PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1
                const EXECUTION_SPEED: u32 = 0x1;

                let state = PROCESS_POWER_THROTTLING_STATE {
                    Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                    ControlMask: EXECUTION_SPEED,
                    StateMask: if enable { EXECUTION_SPEED } else { 0 },
                };

                match SetProcessInformation(
                    handle,
                    ProcessPowerThrottling,
                    &state as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
                ) {
                    Ok(_) => log::info!(
                        "[EcoQoS] 效能模式 {} 成功 (pid={})",
                        if enable { "开启 (小绿叶)" } else { "关闭" },
                        pid,
                    ),
                    Err(e) => log::error!(
                        "[EcoQoS] SetProcessInformation 失败: {e} (last_error={})",
                        GetLastError().0,
                    ),
                }

                let _ = CloseHandle(handle);
            }
            Err(e) => {
                log::error!("[EcoQoS] OpenProcess 失败: {e} (pid={})", pid);
            }
        }
    }
}

/// 通知前端主窗口可见性变化。仅在状态切换时发送，避免重复事件刷屏。
/// 同时自动切换系统效能模式：隐藏时开启 EcoQoS 降功耗，恢复时关闭。
pub fn emit_main_visibility<R: tauri::Runtime>(app: &tauri::AppHandle<R>, visible: bool) {
    use tauri::Emitter;
    if MAIN_WINDOW_VISIBLE.swap(visible, Ordering::SeqCst) != visible {
        let _ = app.emit("window-visibility-changed", visible);

        // 隐藏/最小化时让主窗口 WebView 内存目标切到 Low（允许丢弃缓存、换页到磁盘），
        // 恢复可见时切回 Normal。仅主窗口（占用最大），切换频率低，无感知。
        set_main_webview_memory_level(app, !visible);

        #[cfg(windows)]
        {
            if visible {
                set_efficiency_mode(false);
            } else {
                // 延时 3 秒，避免刚最小化又恢复时反复切换
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    if !MAIN_WINDOW_VISIBLE.load(Ordering::SeqCst) {
                        set_efficiency_mode(true);
                    }
                });
            }
        }
    }
}

/// 设置主窗口 WebView 的内存目标级别（Windows，微软官方 API）。
/// Low：允许 Chromium 丢弃缓存数据、将内存页换出到 pagefile（隐藏/最小化时）；
/// Normal：恢复完整性能。对应 MemoryUsageTargetLevel 的 1 / 0。
fn set_main_webview_memory_level<R: tauri::Runtime>(app: &tauri::AppHandle<R>, low: bool) {
    use tauri::Manager;
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            ICoreWebView2_19,
        };
        use windows_core::Interface;

        if let Some(win) = app.get_webview_window("main") {
            let _ = win.with_webview(move |webview| unsafe {
                let controller = webview.controller();
                if let Some(core) = controller.CoreWebView2().ok() {
                    if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
                        let level = if low {
                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                        } else {
                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                        };
                        let _ = c19.SetMemoryUsageTargetLevel(level);
                    }
                }
            });
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, low);
    }
}

/// 当前是否处于开机自启(--autostart)模式。
/// 前端在主窗口加载完成后据此决定是否调用 minimize_to_tray 隐藏到托盘。
#[tauri::command]
fn is_autostart_mode() -> bool {
    AUTOSTART_MODE.load(Ordering::SeqCst)
}

/// 当前进程是否以管理员权限运行。前端据此决定是否显示「以管理员身份重启」入口。
#[tauri::command]
fn is_running_elevated() -> bool {
    #[cfg(windows)]
    {
        elevation::is_elevated()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 以管理员身份重启自身（用户主动点击时调用）。
///
/// 为什么要做成手动操作：管理员进程受 UIPI 约束，会阻断权限较低的输入法进程
/// 向窗口发消息，使整个窗口无法切换中英文。因此默认以普通权限运行，
/// 需要 MFT 整盘搜索 / SMART / 驱动服务等能力时由用户主动提权。
/// 提权成功后当前实例会被前端退出；UAC 被取消则返回错误提示。
#[tauri::command]
async fn restart_as_admin(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        // relaunch_as_admin 用 ShellExecuteExW 确认提权实例已创建，
        // 失败（含用户取消 UAC）会直接返回 Err，此时**保持当前实例继续运行**，
        // 前端弹出错误提示即可，不会出现“两个都没了”的情况。
        elevation::relaunch_as_admin()?;

        // 新实例已创建。给它一点时间完成单实例注册与窗口初始化，
        // 再退出当前实例——否则新实例可能因为旧实例仍持有单实例锁而自行退出，
        // 表现为“点了没反应”。
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            // hide 而不是直接 exit：先把窗口藏掉，用户不会看到旧实例残留
            if let Some(win) = handle.get_webview_window("main") {
                let _ = win.hide();
            }
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            handle.exit(0);
        });
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("仅 Windows 支持以管理员身份重启".into())
    }
}

/// Windows 提权相关工具。
#[cfg(windows)]
mod elevation {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// 当前进程是否已提权
    pub fn is_elevated() -> bool {
        unsafe {
            let mut token: windows_sys::Win32::Foundation::HANDLE = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return false;
            }
            let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
            let mut ret_len: u32 = 0;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                &mut elevation as *mut TOKEN_ELEVATION as *mut core::ffi::c_void,
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            );
            CloseHandle(token);
            ok != 0 && elevation.TokenIsElevated != 0
        }
    }

    /// 以管理员身份重启自身；命令行参数原样传递
    /// （否则通过文件关联启动的 `.nbmusic` / `.mka` 路径会丢失）。
    ///
    /// 用 `ShellExecuteExW` 而不是 `ShellExecuteW`：前者能通过
    /// `SEE_MASK_NOCLOSEPROCESS` 判断提权实例是否**真的创建成功**。
    /// `ShellExecuteW` 在 UAC 弹窗出现时就返回“成功”，此时用户可能还在决定是否授权；
    /// 若这时就把当前实例退掉，用户一取消就什么都不剩了。
    pub fn relaunch_as_admin() -> Result<(), String> {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::{
            ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
        };
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let exe: Vec<u16> = std::env::current_exe()
            .map_err(|e| format!("获取自身路径失败：{e}"))?
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let verb: Vec<u16> = "runas\0".encode_utf16().collect();

        // 参数原样传递（含引号转义），否则文件关联启动的路径会丢；
        // 同时追加 RELAUNCH_FLAG，让新实例跳过单实例检查
        // （旧实例此刻还没退完，仍持有单实例锁）。
        let mut parts: Vec<String> = std::env::args_os()
            .skip(1)
            .map(|arg| {
                let text = arg.to_string_lossy();
                if text.is_empty() {
                    "\"\"".to_string()
                } else if text.chars().any(|ch| ch.is_whitespace() || ch == '"') {
                    format!("\"{}\"", text.replace('"', "\\\""))
                } else {
                    text.into_owned()
                }
            })
            .collect();
        if !parts.iter().any(|a| a == super::RELAUNCH_FLAG) {
            parts.push(super::RELAUNCH_FLAG.to_string());
        }
        let params_text = parts.join(" ");
        let params: Vec<u16> = if params_text.is_empty() {
            Vec::new()
        } else {
            params_text.encode_utf16().chain(std::iter::once(0)).collect()
        };

        let mut sei: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        sei.fMask = SEE_MASK_NOCLOSEPROCESS;
        sei.lpVerb = PCWSTR(verb.as_ptr());
        sei.lpFile = PCWSTR(exe.as_ptr());
        sei.lpParameters = if params.is_empty() {
            PCWSTR::null()
        } else {
            PCWSTR(params.as_ptr())
        };
        sei.nShow = SW_SHOWNORMAL.0;

        if unsafe { ShellExecuteExW(&mut sei) }.is_err() {
            let code = unsafe { windows::Win32::Foundation::GetLastError() };
            // 1223 = ERROR_CANCELLED：用户在 UAC 弹窗点了「否」
            if code.0 == 1223 {
                return Err("已取消提权".to_string());
            }
            return Err(format!("提权失败（错误码 {}）", code.0));
        }

        // 关掉句柄避免泄漏（新进程已在运行，不需要等它结束）
        if !sei.hProcess.is_invalid() {
            let _ = unsafe { windows::Win32::Foundation::CloseHandle(sei.hProcess) };
        }
        Ok(())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 在创建窗口前就确定启动模式并暂存待打开文件：
    // 前端首帧会立即 invoke `is_music_only_mode`，不能等 setup 里再置位，
    // 否则极短时间内可能读到 false 而先渲染完整界面。
    let startup_args: Vec<String> = std::env::args().collect();
    let startup_audio = audio_path_from_args(&startup_args);
    MUSIC_ONLY_MODE.store(startup_audio.is_some(), Ordering::SeqCst);
    // 音乐文件启动不注册单实例插件：`.nbmusic` 再次双击会启动独立进程/独立窗口，
    // 而不是把路径塞给已打开的播放器。普通 NeoBox 启动仍保持单实例。
    let music_launch = startup_audio.is_some();
    if let Some(path) = startup_audio {
        if let Ok(mut pending) = PENDING_OPEN_AUDIO.lock() {
            *pending = Some(path);
        }
    }

    // 「以管理员身份重启」拉起的实例带这个标记。
    // 它启动时旧实例通常还没退完、仍持有单实例锁，若走正常单实例检查会直接退出，
    // 表现为「点了没反应」。因此这类实例跳过单实例插件，独立启动后再由旧实例退出。
    let relaunch_launch = startup_args.iter().any(|a| a == RELAUNCH_FLAG);

    let builder = tauri::Builder::default();
    let builder = if music_launch || relaunch_launch {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // 重复启动时：统一走托盘打开主窗口入口（恢复任务栏、若处于离屏预热则归位到屏幕内）
            crate::tray::show_main_window(app);
            // 从资源管理器把 .mka / .nbmusic 拖到已运行的 exe，或双击文件关联启动：
            // 新进程的路径参数转交给主实例
            if let Some(path) = audio_path_from_args(&args) {
                queue_open_audio(app, &path);
            }
        }))
    };
    let app = builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_os::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    use tauri_plugin_global_shortcut::ShortcutState;
                    if event.state == ShortcutState::Pressed {
                        // 全部热键总开关关闭时，忽略所有全局热键
                        if !hotkey::is_hotkeys_enabled() {
                            return;
                        }
                        if shortcut.id() == hotkey::get_overlay_shortcut_id() {
                            let _ = overlay_panel::toggle_overlay(app);
                        } else if shortcut.id() == hotkey::get_autoclicker_shortcut_id() {
                            let _ = autoclicker::toggle(app);
                        } else if shortcut.id() == hotkey::get_music_prev_shortcut_id() {
                            hotkey::trigger_music_action(app, "prev");
                        } else if shortcut.id() == hotkey::get_music_next_shortcut_id() {
                            hotkey::trigger_music_action(app, "next");
                        } else if shortcut.id() == hotkey::get_music_playpause_shortcut_id() {
                            hotkey::trigger_music_action(app, "play-pause");
                        } else if shortcut.id() == hotkey::get_lyrics_btn_toggle_shortcut_id() {
                            use tauri::Emitter;
                            let _ = app.emit("lyrics:toggle-hide-unlock-btn", ());
                        }
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // ── settings.json 自检（必须在任何 store 读写之前）─────────────────
            //
            // 事故复盘：这个文件被外部工具写入过 UTF-8 BOM，前端 plugin-store
            // 解析失败 → 内存里是空 store → background-context 判定「首次启动」
            // → 把默认值整体写回，用户全部配置（壁纸/优化项/主题/字体/快捷键）
            // 被静默覆盖，文件从 7.5KB 缩到 298B。
            //
            // 这里在启动最早期做三件事：
            //   1. 若首字节是 UTF-8 BOM，去掉它 —— BOM 是唯一「修好即可用」的
            //      损坏形式，本身不改变 JSON 语义；
            //   2. 若 JSON 语法错误，把原文件备份为 settings.json.corrupt-<时间戳>，
            //      保证用户至少能手工找回，而不是被程序直接覆盖；
            //   3. 两种情况都记日志，便于事后定位是谁写坏的。
            if let Err(e) = sanitize_settings_file(app.handle()) {
                log::warn!("[Settings] 启动自检失败: {e}");
            }

            // 便携版没有安装器：启动时把当前 exe 注册为 .nbmusic 的「打开方式」候选。
            #[cfg(windows)]
            file_association::ensure_nbmusic_open_with();

            // 直接拖到 exe 或双击文件关联启动：启动参数已在 run() 入口解析，
            // 这里只需让 setup 后续逻辑读取同一模式标志。
            let music_only = MUSIC_ONLY_MODE.load(Ordering::SeqCst);
            // 初始化音乐 API 和音频代理
            let app_handle_for_music = app.handle().clone();
            music_api::audio_proxy::set_app_handle(app_handle_for_music.clone());
            tauri::async_runtime::spawn(async move {
                music_api::init_cookie_cache(&app_handle_for_music).await;
                match music_api::audio_proxy::start_audio_proxy().await {
                    Ok(port) => log::info!("[MusicAPI] audio proxy started on port {port}"),
                    Err(e) => log::error!("[MusicAPI] failed to start audio proxy: {e}"),
                }
            });


            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            } else {
                // Release 模式：日志写入文件，便于排查开机自启失败问题
                // 日志路径：%LOCALAPPDATA%/NeoBox/neobox.log
                let log_dir = dirs::data_local_dir()
                    .unwrap_or_else(|| std::path::PathBuf::from("."))
                    .join("NeoBox");
                let _ = std::fs::create_dir_all(&log_dir);
                let log_path = log_dir.join("neobox.log");
                if let Ok(log_file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&log_path)
                {
                    let _ = env_logger::Builder::from_env(
                        env_logger::Env::default().default_filter_or("info"),
                    )
                    .target(env_logger::Target::Pipe(Box::new(log_file)))
                    .try_init();
                }
                log::info!(
                    "NeoBox v{} 启动 | exe: {:?} | cwd: {:?}",
                    env!("CARGO_PKG_VERSION"),
                    std::env::current_exe().ok(),
                    std::env::current_dir().ok(),
                );
            }
            if !music_only {
                sensor::start_sensor_process(app);

                // 桌面歌词窗口：安装 WM_MOVING 拦截，拖动时实时钳制窗口在工作区内
                // （碰撞体），任何部分都不允许移出屏幕外或压住任务栏。
                let _ = utils::cursor::install_lyrics_move_clamp(app.handle());

                utils::sys_info::check_and_send_statistics(app);
                overlay_panel::start_hardware_poller();
                hardware_report::start_recording();

                // 初始化内存清理勾选项配置（读取持久化配置，供定时清理使用）
                let app_handle_for_memory_clean = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = optimization::init_memory_clean_config(app_handle_for_memory_clean).await;
                });

                // 启动时自动应用已保存的 CPU 调度规则
                let app_handle_for_rules = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    cpu_scheduler::apply_all_saved_rules(&app_handle_for_rules).await;
                });

                // 启动时自动清理旧版开机自启残留（计划任务/启动快捷方式），
                // 确保只保留当前的注册表 Run 键启动项
                auto_start::cleanup_legacy_auto_start();
            }

            // Main window: intercept taskbar Close / Alt+F4 → hide instead of destroy，
            // 并通知前端窗口可见性变化（最小化/隐藏到托盘时暂停动态背景视频，降低 CPU 占用）
            if let Some(main_window) = app.get_webview_window("main") {
                let main_clone = main_window.clone();
                main_window.on_window_event(move |event| {
                    match event {
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            // 无论哪种模式，关闭前都先把窗口几何落盘
                            main_window::save_current_window(&main_clone.app_handle());
                            // 音乐专属模式没有托盘，关闭窗口即退出进程。
                            if MUSIC_ONLY_MODE.load(Ordering::SeqCst) {
                                main_clone.app_handle().exit(0);
                                return;
                            }
                            let _ = main_clone.hide();
                            emit_main_visibility(&main_clone.app_handle(), false);
                        }
                        tauri::WindowEvent::Resized(_) => {
                            let minimized = main_clone.is_minimized().unwrap_or(false);
                            // 记录非最大化时的几何：最大化后 outer_size() 返回的是
                            // 最大化尺寸，只有这里持续记下的才是「还原尺寸」。
                            if !main_clone.is_maximized().unwrap_or(false) {
                                main_window::capture_current(&main_clone.app_handle());
                            }
                            emit_main_visibility(&main_clone.app_handle(), !minimized);
                        }
                        tauri::WindowEvent::Moved(_) => {
                            main_window::capture_current(&main_clone.app_handle());
                        }
                        _ => {}
                    }
                });
            }

            // 显示器信息改为前端按需加载 (get_displays 内部已有缓存逻辑)，
            // 不在启动阶段预填，避免阻塞 WebView 加载导致白屏。

            if !music_only {
                match tray::init_tray(app.handle()) {
                    Ok(_) => log::info!("Tray initialized successfully"),
                    Err(e) => log::error!("Failed to initialize tray: {}", e),
                }

                // 桌面壁纸子系统：启动恢复（后台线程）+ 全屏自动暂停 2s 轮询 + 定时切换调度
                wallpaper::start_restore(app.handle().clone());
                fullscreen::start_poller(app.handle().clone());
                timed_sched::start(app.handle().clone());
            }

            // 开机自启模式（--autostart 参数）：主窗口在 tauri.conf.json 中已设 visible:false。
            // 采用「离屏预热」：将主窗口移到屏幕外并显示，强制 WebView2 初始化加载前端（窗口真实存在
            // 但位于屏幕外且临时跳过任务栏，对用户完全不可见、零弹窗）；前端加载完成后自行调用
            // minimize_to_tray 隐藏到托盘；托盘打开时再由 ensure_main_onscreen 归位到屏幕内。
            let is_autostart = std::env::args().any(|a| a == "--autostart");
            AUTOSTART_MODE.store(is_autostart, Ordering::SeqCst);

            if let Some(main_window) = app.get_webview_window("main") {
                if is_autostart {
                    let _ = main_window.set_skip_taskbar(true);
                    let _ = main_window.set_position(tauri::Position::Physical(
                        tauri::PhysicalPosition { x: -30000, y: -30000 },
                    ));
                    let _ = main_window.show();
                    log::info!("开机自启模式：主窗口离屏预热，前端初始化后隐藏到托盘");

                    // 开机自启诊断（只记日志，不自愈）：若一段时间后前端(WebView2)仍未就绪，
                    // 说明出现“只启动后端、前端未起来”的情况，便于从 %LOCALAPPDATA%/NeoBox/neobox.log 定位。
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                        if !AUTOSTART_FRONTEND_READY.load(Ordering::SeqCst) {
                            log::warn!(
                                "[autostart] 前端 10 秒内未就绪：疑似只启动了后端、前端(WebView2)未加载，请检查该机 WebView2 运行时/GPU/登录时序"
                            );
                        }
                    });
                } else {
                    // 正常启动：确保非跳过任务栏、恢复上次几何（尺寸+位置+最大化）、正常显示
                    let _ = main_window.set_skip_taskbar(false);
                    main_window::apply_saved_window(app.handle());
                    let _ = main_window.show();
                    emit_main_visibility(app.handle(), true);
                    log::info!("正常启动：主窗口已显示");
                }
            }

            // 启动时直接从持久化配置读取用户设置的快捷键并注册，
            // 不再依赖前端启动后覆盖，避免用户自定义热键重启后失效。
            // 音乐专属模式只恢复播放控制热键，悬浮框/连点器/歌词按钮热键不启动。
            // 一次性迁移：关闭历史配置中已开启的热键。
            // 必须放在下面读取各热键开关之前，否则读到的是迁移前的旧值。
            hotkey::migrate_disable_all_hotkeys(app.handle());

            let music_prev_hotkey = hotkey::load_saved_hotkey(app.handle(), "music-prev-hotkey", "Alt+[");
            let music_next_hotkey = hotkey::load_saved_hotkey(app.handle(), "music-next-hotkey", "Alt+]");
            let music_playpause_hotkey = hotkey::load_saved_hotkey(app.handle(), "music-playpause-hotkey", "Alt+Space");
            hotkey::set_hotkeys_enabled(hotkey::load_saved_hotkeys_enabled(app.handle()));

            if !music_only {
                // 提前从持久化存储加载悬浮框设置，确保快捷键触发时使用已保存的配置而非默认值
                overlay_panel::try_load_persisted_settings(app.handle());

                let overlay_hotkey =
                    hotkey::load_saved_hotkey(app.handle(), "overlay-hotkey", "Shift+F10");
                let autoclicker_hotkey =
                    hotkey::load_saved_hotkey(app.handle(), "autoclicker-hotkey", "F8");
                let lyrics_btn_hotkey =
                    hotkey::load_saved_hotkey(app.handle(), "lyrics-btn-hotkey", "");

                // 恢复每个热键的独立开关（在注册热键前设置，使 apply_hotkeys_enabled 能正确判断）
                // 全部默认关闭：全局热键会抢走输入法对该组合键的处理（旧默认的
                // Shift+F10 会让 Shift 切中英文失效）。用户需要时在设置页主动开启。
                hotkey::set_overlay_enabled(hotkey::load_saved_hotkey_enabled(
                    app.handle(),
                    "overlay-hotkey-enabled",
                    false,
                ));
                hotkey::set_autoclicker_enabled(hotkey::load_saved_hotkey_enabled(
                    app.handle(),
                    "autoclicker-hotkey-enabled",
                    false,
                ));
                hotkey::set_lyric_btn_enabled(hotkey::load_saved_hotkey_enabled(
                    app.handle(),
                    "lyrics-btn-hotkey-enabled",
                    false,
                ));

                let _ = hotkey::init_overlay(app.handle(), &overlay_hotkey);
                let _ = hotkey::init_autoclicker(app.handle(), &autoclicker_hotkey);
                let _ = hotkey::init_lyrics_btn_toggle(app.handle(), &lyrics_btn_hotkey);
            }

            hotkey::set_music_prev_enabled(hotkey::load_saved_hotkey_enabled(
                app.handle(),
                "music-prev-hotkey-enabled",
                false,
            ));
            hotkey::set_music_next_enabled(hotkey::load_saved_hotkey_enabled(
                app.handle(),
                "music-next-hotkey-enabled",
                false,
            ));
            hotkey::set_music_playpause_enabled(hotkey::load_saved_hotkey_enabled(
                app.handle(),
                "music-playpause-hotkey-enabled",
                false,
            ));
            let _ = hotkey::init_music_prev(app.handle(), &music_prev_hotkey);
            let _ = hotkey::init_music_next(app.handle(), &music_next_hotkey);
            let _ = hotkey::init_music_playpause(app.handle(), &music_playpause_hotkey);

            // 若保存的总开关为“关闭”，上面已注册的热键需立即注销以释放按键
            if !hotkey::is_hotkeys_enabled() {
                hotkey::apply_hotkeys_enabled(app.handle(), false);
            }

            // 启动外部客户端播放的后台系统媒体会话轮询（音乐专属模式不需要）
            if !music_only {
                external_player::start(app.handle().clone());
            }

            // 注册本应用内置播放器的 SMTC 媒体会话（音量浮层/锁屏显示「NeoBox」并支持媒体键控制）
            smtc::start(app.handle().clone());

            // 键盘物理媒体键统一捕获（前台聚焦时 WebView2 会抢键，必须用低层钩子在 WebView2 之前接管）
            media_keys::start(app.handle().clone());

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
        announcement::get_release_history,
        auto_start::set_neobox_auto_start,
        auto_start::check_neobox_auto_start,
        hardware::get_hardware,
        hardware::get_screen_modes,
        hardware::get_cpu_load,
        hardware::get_gpu_status,
        hardware::get_disk_status,
        hardware::is_nvidia_gpu,
        hardware::get_os_version,
        hardware::get_disk_health_info,
        disk_optimize::optimize_disk,
        music::import_local_music,
        music::import_local_music_folder,
        music::get_local_lyric,
        music::extract_audio_cover,
        music::verify_local_covers,
        music::delete_cover_cache_files,
        nbmusic::mux_nbmusic,
        nbmusic::save_platform_nbmusic,
        nbmusic::nbmusic_link_info,
        nbmusic::nbmusic_playlist_info,
        nbmusic::combine_nbmusic_files,
        nbmusic::assemble_nbmusic_playlist,
        nbmusic::nbmusic_temp_dir,
        nbmusic::nbmusic_temp_cleanup,
        nbmusic::split_nbmusic_playlist,
        nbmusic::extract_nbmusic_parts,
        nbmusic::append_nbmusic_playlist,
        nbmusic::nbmusic_playlist_summary,
        nbmusic::probe_nbmusic,
        nbmusic::load_nbmusic_project,
        nbmusic::parse_nbmusic_subtitle,
        nbmusic::nbmusic_list_audio_tracks,
        nbmusic::nbmusic_select_audio_track,
        // === 音乐播放器 API ===
        music_api::music_search,
        music_api::music_song_url,
        music_api::music_login_qr_key,
        music_api::music_login_qr_create,
        music_api::music_login_qr_check,
        music_api::music_login_status,
        music_api::music_login_cookie,
        music_api::music_logout,
        music_api::music_user_playlist,
        music_api::music_playlist_tracks,
        music_api::music_playlist_tracks_range,
        music_api::music_playlist_info_with_track_ids,
        music_api::music_playlist_detail,
        music_api::music_likelist,
        music_api::music_like,
        music_api::music_playlist_subscribe,
        external_player::external_player_state,
        external_player::external_control,
        smtc::smtc_update_state,
        smtc::smtc_clear,
        media_keys::set_media_keys_enabled,
        music_api::music_lyric,
        music_api::music_song_comments,
        music_api::music_send_comment,
        music_api::music_personalized,
        music_api::music_recommend_songs,
        music_api::music_recommend_resource,
        music_api::music_simi_song,
        music_api::music_artist_search,
        music_api::music_artist_songs,
        music_api::music_artist_detail,
        music_api::music_artist_albums,
        music_api::music_artist_mvs,
        music_api::music_album_detail,
        music_api::music_mv_url,
        music_api::music_playlist_search,
        music_api::music_open_login_window,
        // === 酷狗音乐 API ===
        music_api::kugou_search,
        music_api::kugou_artist_search,
        music_api::kugou_playlist_search,
        music_api::kugou_artist_songs,
        music_api::kugou_song_url,
        music_api::kugou_lyric,
        music_api::kugou_login_status,
        music_api::kugou_login_cookie,
        music_api::kugou_logout,
        music_api::kugou_user_playlists,
        music_api::kugou_playlist_tracks,
        music_api::kugou_playlist_tracks_range,
        music_api::kugou_guess_like,
        music_api::kugou_rank_list,
        music_api::kugou_rank_songs,
        music_api::kugou_like_toggle,
        music_api::kugou_liked_hashes,
        // === QQ 音乐 API ===
        music_api::qq_search,
        music_api::qq_song_url,
        music_api::qq_lyric,
        music_api::qq_login_status,
        music_api::qq_login_cookie,
        music_api::qq_logout,
        music_api::qq_user_playlists,
        music_api::qq_playlist_tracks,
        music_api::qq_playlist_tracks_range,
        music_api::qq_artist_search,
        music_api::qq_artist_songs,
        music_api::qq_playlist_search,
        music_api::qq_rank_list,
        music_api::qq_rank_songs,
        music_api::music_qq_recommend_playlists,
        music_api::qq_liked_hashes,
        music_api::qq_like_toggle,
        // === 咪咕音乐 ===
        music_api::migu_search,
        music_api::migu_playlist_search,
        music_api::migu_artist_search,
        music_api::migu_artist_songs,
        music_api::migu_song_url,
        music_api::migu_lyric,
        music_api::migu_login_status,
        music_api::migu_logout,
        music_api::migu_user_playlists,
        music_api::migu_playlist_tracks,
        music_api::migu_playlist_tracks_range,
        music_api::migu_rank_list,
        music_api::migu_rank_songs,
        music_api::migu_recommend_playlists,
        // === 汽水音乐 ===
        music_api::qishui::qishui_qr_get,
        music_api::qishui::qishui_qr_check,
        music_api::qishui::qishui_status,
        music_api::qishui::qishui_login_cookie,
        music_api::qishui::qishui_logout,
        music_api::qishui::qishui_user_playlists,
        music_api::qishui::qishui_playlist_tracks,
        music_api::qishui::qishui_feed,
        music_api::qishui::qishui_feed_modes,
        music_api::qishui::qishui_search,
        music_api::qishui::qishui_search_playlists,
        music_api::qishui::qishui_search_artists,
        music_api::qishui::qishui_song_url,
        music_api::qishui::qishui_lyric,
        music_api::qishui::qishui_deps_status,
        music_api::qishui::qishui_deps_download,
        music_api::qishui::qishui_liked_tracks,
        music_api::qishui::qishui_like_toggle,
        // === 多平台管理 ===
        music_api::music_get_login_statuses,
        music_api::music_switch_provider,
        music_api::music_get_playback_source,
        music_api::audio_proxy::cmd_get_proxy_port,
        downloader::download_file,
        downloader::open_system_browser,
        downloader::open_installer,
        downloader::download_update,
        downloader::install_update,
        downloader::delete_download_file,
        downloader::mark_pending_install,
        downloader::clear_pending_install,
        downloader::cancel_download,
        downloader::reset_download_cancel,
        downloader::get_exe_dir,
        // === 下载加速器（FluxDown 引擎移植） ===
        download_accelerator::accel_start,
        download_accelerator::accel_pause,
        download_accelerator::accel_resume,
        download_accelerator::accel_cancel,
        download_accelerator::accel_list,
        download_accelerator::accel_clear_learned,
        download_accelerator::accel_set_speed_limit,
        download_accelerator::accel_scan_unfinished,
        download_accelerator::accel_open_file,
        download_accelerator::accel_reveal_file,
        optimization::optimize_memory,
        optimization::get_memory_status,
        optimization::kill_wallpaper_engine,
        optimization::flush_dns,
        optimization::clean_temp_files,
        optimization::optimize_privacy_services,
        optimization::set_high_performance_power_plan,
        optimization::get_memory_limit_options,
        optimization::get_memory_limit_status,
        optimization::set_memory_limit,
        optimization::restore_memory_limit,
        optimization::get_detailed_memory_status,
        optimization::get_memory_list_sizes,
        optimization::clean_standby_memory,
        optimization::trim_system_working_set,
        optimization::clean_memory_selected,
        optimization::get_memory_clean_config,
        optimization::set_memory_clean_config,
        optimization::start_auto_clean,
        optimization::stop_auto_clean,
        optimization::get_auto_clean_config,
        optimization::get_pagefile_status,
        optimization::set_pagefile,
        optimization::get_builtin_power_plans,
        optimization::get_system_power_plans,
        optimization::get_active_power_plan,
        optimization::get_laptop_power_lock_status,
        optimization::unlock_laptop_power_plan,
        optimization::import_power_plan,
        optimization::activate_power_plan,
        optimization::import_and_activate_power_plan,
        // === 处理器电源高级设置 ===
        power_settings::get_power_advanced_settings,
        power_settings::set_power_advanced_setting,
        power_settings::unhide_power_advanced_settings,
        optimization::apply_registry_tweak,
        optimization::restore_registry_tweak,
        optimization::batch_apply_registry_tweaks,
        optimization::batch_restore_registry_tweaks,
        optimization::scan_registry_tweaks,
        optimization::disable_windows_update,
        optimization::enable_windows_update,
        optimization::check_windows_update_state,
        optimization::check_pause_update_state,
        optimization::check_defender_state,
        optimization::delete_power_plan,
        optimization::get_peripheral_status,
        optimization::set_peripheral_settings,
        optimization::reset_peripheral_settings,
        optimization::restart_graphics_driver,
        network_optimize::set_tcp_congestion,
        network_optimize::restore_tcp_congestion,
        network_optimize::set_tcp_chimney_off,
        network_optimize::restore_tcp_chimney,
        network_optimize::set_nagle_optimization,
        network_optimize::restore_nagle_optimization,
        network_optimize::set_adapter_power_saving_off,
        network_optimize::restore_adapter_power_saving,
        network_optimize::set_dns_servers,
        network_optimize::restore_dns_servers,
        network_optimize::test_dns_latency,
        network_optimize::clear_dns_cache,
        network_optimize::reset_network,
        network_optimize::fix_dhcp,
        network_optimize::check_network_tweak_states,
        network_optimize::batch_network_enable,
        network_optimize::batch_network_disable,
        network_optimize::get_public_ip,
        startup_manager::scan_startup_items,
        startup_manager::disable_startup_item,
        startup_manager::enable_startup_item,
        startup_manager::locate_startup_file,
        startup_manager::find_startup_key_in_registry,
        startup_manager::get_startup_item_icon,
        startup_manager::get_process_icons,
        service_manager::scan_services,
        service_manager::set_service_start_type,
        service_manager::is_app_admin,
        context_menu::scan_context_menu_items,
        context_menu::hide_context_menu_item,
        context_menu::restore_context_menu_item,
        context_menu::scan_this_pc_items,
        context_menu::hide_this_pc_item,
        context_menu::restore_this_pc_item,
        context_menu::scan_drives,
        context_menu::hide_drive,
        context_menu::restore_drive,
        // === 应用管理 ===
        app_manager::list_installed_apps,
        app_manager::get_app_icons,
        app_manager::open_app,
        app_manager::uninstall_app,
        // === 高级设置 ===
        advanced::get_storage_sizes,
        advanced::clear_cache,
        advanced::clear_data,
        advanced::restart_app,
        // === EQ 调音命令 ===
        audio_eq::check_virtual_audio_driver,
        audio_eq::install_virtual_audio_driver,
        audio_eq::uninstall_virtual_audio_driver,
        audio_eq::start_eq_engine,
        audio_eq::stop_eq_engine,
        audio_eq::get_eq_engine_status,
        audio_eq::get_eq_presets,
        audio_eq::apply_eq_preset,
        audio_eq::import_eq_preset,
        audio_eq::delete_eq_preset,
        audio_eq::save_eq_preset,
        audio_eq::export_fac_file,
        audio_eq::get_audio_levels,
        audio_eq::get_spectrum,
        audio_eq::get_default_audio_device,
        audio_eq::list_audio_devices,
        audio_eq::update_eq_bands,
        audio_eq::update_eq_preamp,
        audio_eq::update_eq_effects,
        audio_eq::get_eq_effects,
        overlay_panel::start_overlay_panel,
        overlay_panel::stop_overlay_panel,
        overlay_panel::get_overlay_panel_status,
        overlay_panel::set_active_gpu_index,
        overlay_panel::get_overlay_hardware_data,
        overlay_panel::update_overlay_settings,
        overlay_panel::toggle_overlay_panel,
        overlay_panel::set_overlay_drag_mode,
        overlay_panel::get_overlay_current_settings,
        overlay_panel::check_drag_mode_status,
        overlay_panel::reset_overlay_position,
        pawnio_driver::check_pawnio_status,
        pawnio_driver::install_pawnio_driver,
        pawnio_driver::uninstall_pawnio_driver,

        vertical_overlay::start_vertical_overlay,
        vertical_overlay::stop_vertical_overlay,
        vertical_overlay::vertical_overlay_ready,
        vertical_overlay::save_vertical_overlay_position,
        vertical_overlay::set_vertical_overlay_click_through,
        vertical_overlay::reset_vertical_overlay_position,
        vertical_overlay::resize_vertical_overlay,

        hardware_report::export_hardware_report,
        hardware_report::get_hardware_recording_status,
        hardware_report::clear_hardware_data,

        sensor::get_lhm_cpu_load,
        sensor::get_lhm_cpu_status,
        sensor::get_lhm_gpu_status,
        sensor::restart_monitor_process,
        sensor_monitor::open_sensor_monitor,
        sensor_monitor::get_all_sensors,

        hotkey::get_overlay_hotkey,
        hotkey::set_overlay_hotkey,
        hotkey::get_autoclicker_hotkey,
        hotkey::set_autoclicker_hotkey,
        hotkey::get_music_prev_hotkey,
        hotkey::set_music_prev_hotkey,
        hotkey::get_music_next_hotkey,
        hotkey::set_music_next_hotkey,
        hotkey::get_music_playpause_hotkey,
        hotkey::set_music_playpause_hotkey,
        hotkey::get_lyrics_btn_hotkey,
        hotkey::set_lyrics_btn_hotkey,
        hotkey::set_hotkeys_enabled_cmd,
        hotkey::get_hotkeys_enabled_cmd,
        hotkey::get_overlay_hotkey_enabled,
        hotkey::set_overlay_hotkey_enabled,
        hotkey::get_autoclicker_hotkey_enabled,
        hotkey::set_autoclicker_hotkey_enabled,
        hotkey::get_music_prev_hotkey_enabled,
        hotkey::set_music_prev_hotkey_enabled,
        hotkey::get_music_next_hotkey_enabled,
        hotkey::set_music_next_hotkey_enabled,
        hotkey::get_music_playpause_hotkey_enabled,
        hotkey::set_music_playpause_hotkey_enabled,
        autoclicker::autoclicker_start,
        autoclicker::autoclicker_stop,
        autoclicker::autoclicker_toggle,
        autoclicker::autoclicker_update,
        autoclicker::autoclicker_get_status,
        // === 桌面灵动岛窗口（把内嵌岛搬到桌面上，状态真源仍在主窗口）===
        island_window::set_dynamic_island_enabled,
        island_window::dynamic_island_set_click_through,
        video_bg::pick_video_file,
            thanks::get_thanks,
            contributor::get_contributors,
        ads::get_ads,
        ads::get_ad_image,
        shader_cache::scan_shader_caches,
        shader_cache::clean_shader_cache,
        nvapi::list_nvidia_displays,
        nvapi::get_nvidia_display_modes,
        nvapi::set_nvidia_display_resolution,
        nvapi::get_injected_resolutions,
        nvapi::remove_injected_resolution,
        // === N卡录制管理 ===
        nvidia_recording::scan_nvidia_recordings,
        nvidia_recording::add_nvidia_recording_folder,
        nvidia_recording::remove_nvidia_recording_folder,
        nvidia_recording::delete_nvidia_recording_video,
        nvidia_recording::copy_nvidia_recording_videos,
        nvidia_recording::get_video_thumbnails,
        nvidia_recording::open_video_with_system_player,
        nvidia_recording::reveal_video_in_explorer,
        // === 录制 / 采集（类 OBS）===
        recorder::recorder_probe,
        recorder::recorder_list_devices,
        recorder::recorder_get_config,
        recorder::recorder_save_config,
        recorder::recorder_start,
        recorder::recorder_stop,
        recorder::recorder_status,
        recorder::recorder_list_files,
        recorder::recorder_delete_file,
        recorder::recorder_open_file,
        recorder::recorder_reveal_file,
        recorder::recorder_probe_duration,
        recorder::recorder_screen_info,
        recorder::recorder_preview_start,
        recorder::recorder_preview_stop,
        recorder::recorder_preview_status,
        // === 运行库补全/修复 ===
        runtime_repair::get_runtime_statuses,
        runtime_repair::repair_runtime,
        // === VT-X 虚拟化修复 ===
        vtx_virtualization::check_vtx_virtualization_status,
        vtx_virtualization::fix_vtx_virtualization_popup,
        vtx_virtualization::restore_vtx_virtualization,
            storage_clean::scan_storage_items,
            storage_clean::clean_storage_items,
            storage_clean::empty_recycle_bin_cmd,
            // === 垃圾清理 / 大文件扫描(移植自 light-c-main) ===
            storage_scan::scan_junk_categories,
            storage_scan::scan_junk_category,
            storage_scan::get_junk_categories,
            storage_scan::delete_junk_files,
            storage_scan::get_winapp2_rule_info,
            storage_scan::update_winapp2_rules,
            storage_scan::scan_large_files,
            storage_scan::cancel_large_file_scan,
            storage_scan::reveal_large_file,
            storage_scan::delete_large_file,
            storage_scan::get_drive_list,
            utils::sys_info::get_system_locale,
            utils::sys_info::get_system_username,
            tray::minimize_to_tray,
            tray::show_window,
            main_window::move_touch_window,
            main_window::set_main_window_outer_rect,
            tray::get_close_behavior,
            tray::set_close_behavior,
            tray::get_dont_ask_again,
            tray::set_dont_ask_again,
            tray::exit_app,
            tray::check_update_and_show,
            is_autostart_mode,
            is_running_elevated,
            restart_as_admin,
            // === MCTier 命令 ===
            utils::cursor::get_cursor_position,
            utils::cursor::set_desktop_lyrics_click_through,
            utils::cursor::clamp_lyrics_window_position,
            utils::cursor::center_lyrics_window,
            system_fonts::get_system_fonts,
            utils::lyrics_btn::enable_lyrics_unlock_hook,
            utils::lyrics_btn::disable_lyrics_unlock_hook,
            utils::lyrics_btn::set_lyrics_unlock_hook_armed,

        // === CPU 核心调度 ===
        cpu_scheduler::get_cpu_topology,
        cpu_scheduler::get_process_list,
        cpu_scheduler::get_process_affinity,
        cpu_scheduler::set_process_affinity,
        cpu_scheduler::restore_process_affinity,
        cpu_scheduler::get_saved_rules,
        cpu_scheduler::save_rule,
        cpu_scheduler::delete_rule,
        cpu_scheduler::apply_rule_by_name,
        cpu_scheduler::apply_core_isolation,
        cpu_scheduler::restore_core_isolation,
        cpu_scheduler::get_isolation_state,
        cpu_scheduler::get_isolation_rules,
        cpu_scheduler::save_isolation_rule,
        cpu_scheduler::delete_isolation_rule,
        cpu_scheduler::apply_isolation_rule_by_name,

        // === 网络测速 ===
        speedtest::start_speedtest,
        speedtest::stop_speedtest,
        speedtest::is_speedtest_running,
        speedtest::get_speedtest_servers,

        // === 时间校准 ===
        time_sync::get_ntp_servers,
        time_sync::ntp_query,
        time_sync::apply_time_offset,

        // === UAPI 随机图片 ===
        uapi::get_random_image,
        uapi::save_random_image_bytes,

        // === Windows 隐藏功能开关（移植自 ViVe） ===
        feature_flags::feature_flags_status,
        feature_flags::feature_flags_query,
        feature_flags::feature_flags_set,
        feature_flags::feature_flags_reset,

        // === 蓝屏日志（BSOD Log） ===
        bsod_log::bsod_collect_evidence,
        bsod_log::bsod_open_dump_dir,
        bsod_log::bsod_reveal_dump,

        // === 文件格式转换（图片/音频） ===
        file_convert::convert_image,
        file_convert::convert_audio,
        file_convert::reverse_media,
        bilibili::bilibili_resolve,
        bilibili::bilibili_qualities,
        bilibili::bilibili_download,
        bilibili::bilibili_cancel,
        bilibili::bilibili_login_qrcode,
        bilibili::bilibili_login_poll,
        bilibili::bilibili_login_status,
        bilibili::bilibili_logout,
        bilibili::bilibili_qualities_authed,
        file_convert::change_media_speed,
        file_convert::convert_video,
        file_convert::mux_mka,
        file_convert::path_is_directory,
        file_convert::read_image_as_data_url,
        file_convert::read_text_file,
        file_convert::read_binary_file,
        file_corrupt::corrupt_file_random,
        file_corrupt::corrupt_estimate,
        take_pending_open_audio,
        is_music_only_mode,

        // === 壁纸管理（桌面层窗口渲染，底层实现源自幻梦桌面 LivePaper） ===
        wallpaper::set_wallpaper_on,
        wallpaper::unset_wallpaper_on,
        wallpaper::unset_wallpaper,
        wallpaper::get_screens,
        wallpaper::get_wallpaper_media,
        wallpaper::get_last_attach_error,
        wallpaper::get_user_paused,
        wallpaper::set_user_paused,
        wallpaper::scan_wallpaper_folder,
        wallpaper::save_wallpaper_edit,
        wallpaper::set_html_interaction,
        wallpaper::get_html_interaction,
        wallpaper::set_wallpaper_interactive,
        // 壁纸设置 / 全屏暂停 / 打开备份目录 / AV1 引导
        settings::get_wallpaper_settings,
        settings::set_fullscreen_pause,
        settings::open_path_in_explorer,
        settings::open_url_in_browser,
        settings::open_av1_extension_store,
        settings::open_av1_extension_page,
        av1::diagnose_av1,
        // 定时切换（每屏独立规则：整点时刻表 / 间隔轮换）
        timed::get_timed_rules,
        timed::set_timed_rules,
        // 视频封面（Media Foundation 抓帧）/ 兼容接口
        gallery::get_wallpaper_video_thumbnail,
        gallery::get_wallpaper_thumbnails,
        // 视频优化 / 一键修复（MF 解码 → H.264 重编码，原件移入 backup/）
        transcode::optimize_start,
        transcode::optimize_cancel,
        transcode::get_backup_dir,

        // === 本地文件快速搜索 ===
        search::search_get_drives,
        search::search_get_status,
        search::search_build_index,
        search::search_cancel_index,
        search::search_files,
        search::search_open_item,
        search::search_reveal_item,
    ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        match event {
            tauri::RunEvent::ExitRequested { .. } => {
                // 若存在已下载未安装的更新包，退出前异步启动更新（不阻塞退出）
                // ZIP 便携包会解压覆盖，MSI/EXE 仍走安装向导；静默更新关闭时不执行
                if downloader::auto_update_enabled() {
                    if let Some(path) = downloader::take_pending_install() {
                        if std::path::Path::new(&path).exists() {
                            if let Err(e) = downloader::launch_update_sync(&path) {
                                log::error!("[Update] 退出时自动启动更新失败: {e}");
                            }
                        }
                    }
                }
                // 退出流程开始前隐藏所有窗口，避免 WebView2 销毁后闪现原生标题栏
                for label in &[
                    "main",
                    "desktop-lyrics",
                    "vertical-overlay",
                    "dynamic-island",
                    "wallpaper-window",
                ] {
                    if let Some(w) = app_handle.get_webview_window(label) {
                        let _ = w.hide();
                    }
                }
                // 每屏壁纸窗口（wallpaper-*）同样先隐藏，随后由 shutdown_cleanup 脱离桌面层
                for (label, w) in app_handle.webview_windows() {
                    if label.starts_with("wallpaper-") {
                        let _ = w.hide();
                    }
                }
                // 动态壁纸窗口占着 Explorer 的壁纸层，销毁后桌面背景没人绘制会黑屏，
                // 这里主动卸下并重绘宿主，保证退出后桌面恢复正常（含托盘退出）。
                wallpaper::shutdown_cleanup(&app_handle);
            }
            tauri::RunEvent::Exit => {
                // 退出前兜底保存主窗口位置（与竖排悬浮窗 cleanup 对齐）
                utils::lyrics_btn::cleanup(); // 卸载歌词解锁鼠标钩子，结束钩子线程
                main_window::save_current_window(app_handle);
                sensor::stop_sensor_process(app_handle);
                hardware::cleanup_hardware_cache();
                overlay_panel::cleanup(); // 先停后台轮询线程(FPS/传感器)，再恢复 Gamma
                speedtest::cleanup();
                vertical_overlay::cleanup(app_handle);
                autoclicker::cleanup();
                audio_eq::cleanup();
                tray::cleanup();
                hotkey::cleanup(app_handle);
                nvapi::cleanup();
                hardware_report::stop_recording();
                // 退出时若仍在录制，优雅收尾让 mp4 的 moov 正常写入，
                // 否则残留的 ffmpeg 进程会留下不可播放的残缺文件
                recorder::cleanup_on_exit();
                // 预览进程同样要收掉，否则退不干净
                recorder_preview::stop_preview();
                // 兜底：ExitRequested 被其他逻辑跳过时（如进程被优雅终止），
                // 这里再保证一次壁纸窗口已脱离桌面层并重绘宿主。
                // 该函数幂等，已清理过不会重复触发重绘。
                wallpaper::shutdown_cleanup(app_handle);
            }
            _ => {}
        }
    });
}
