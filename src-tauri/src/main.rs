// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // ═══════════════════════════════════════════════════════════════════
    // 启动时**不再自动提权**。
    //
    // 原因：管理员进程受 UIPI（用户界面特权隔离）约束，会阻断权限较低的
    // 输入法进程向窗口发消息，导致整个窗口无法用 Shift 切换中英文
    // （微软拼音与第三方输入法都受影响，状态条毫无反应）。
    //
    // 需要管理员能力的功能（MFT 整盘搜索、SMART 磁盘健康、驱动/服务操作等）
    // 改为由用户从界面上的「以管理员身份重启」按钮主动提权，
    // 实现见 `relaunch_as_admin`。
    // ═══════════════════════════════════════════════════════════════════

    // ═══════════════════════════════════════════════════════════════════
    // 第一优先：初始化日志（在任何 Tauri 代码之前）
    // 这样即使 .build() 崩溃或 single-instance 插件退出，
    // 也能在日志文件中留下记录，便于排查。
    // 日志路径：%LOCALAPPDATA%/NeoBox/neobox.log
    // ═══════════════════════════════════════════════════════════════════
    init_early_logging();

    log::info!(
        "═══════════════════════════════════════════════════════════════"
    );
    log::info!(
        "[BOOT] neobox.exe 启动 | pid={} exe={:?} cwd={:?} args={:?}",
        std::process::id(),
        std::env::current_exe().ok(),
        std::env::current_dir().ok(),
        std::env::args().collect::<Vec<_>>()
    );

    // 开机自启修复：Windows 通过注册表 Run 键 / 计划任务启动程序时
    // 工作目录可能是 System32，导致 Tauri 加载资源和依赖失败。
    // 主动切换到 exe 所在目录。
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let _ = std::env::set_current_dir(exe_dir);
            log::info!("[BOOT] 工作目录已切换到: {}", exe_dir.display());
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    // 第二优先：MSIX 包内运行时显式设置进程 AUMID 为包 AUMID。
    // exe 位于 WindowsApps 时窗口默认按 exe 路径生成 AUMID，Shell 对这种
    // "有包身份但 AUMID 非包 AUMID"的窗口按 packaged 语义渲染图标，
    // 给任务栏/跳表图标垫系统强调色底板（用户看到的红底）。
    // 显式设为包 AUMID 后 Shell 解析 manifest 的 altform-unplated 资产，
    // 任务栏图标恢复无底板渲染（必须在任何窗口创建前调用）。
    // 非打包运行（exe 不在 WindowsApps）不设置，保持与手动快捷方式一致。
    // ═══════════════════════════════════════════════════════════════════
    #[cfg(windows)]
    set_packaged_aumid();

    log::info!("[BOOT] 即将进入 neobox_lib::run()");
    neobox_lib::run();
}

/// 命令行参数里是否带 `.nbmusic` / `.mka` 文件。
/// 这类启动走纯播放器模式，跳过 UAC，避免听歌也要管理员授权。
///
/// 注意：启动已改为不再自动提权（见 `main`），该判断暂未接入启动流程；
/// 保留以便后续恢复「音乐文件启动跳过提权」逻辑。
#[cfg(windows)]
#[allow(dead_code)]
fn is_music_file_launch() -> bool {
    std::env::args_os().skip(1).any(|arg| {
        std::path::Path::new(&arg)
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| {
                ext.eq_ignore_ascii_case("nbmusic") || ext.eq_ignore_ascii_case("mka")
            })
            .unwrap_or(false)
    })
}

/// 当前进程是否以管理员权限运行。
///
/// 为什么需要区分：NeoBox 曾经默认自动提权，但管理员进程受 UIPI
/// （用户界面特权隔离）约束，会阻断权限较低的输入法进程向窗口发消息，
/// 表现为「整个窗口按 Shift 无法切换中英文、输入法状态条毫无反应」。
/// 现在改为默认不提权，仅在用户主动点击「以管理员身份重启」时才提权。
#[cfg(windows)]
fn set_packaged_aumid() {
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    const APP_ID: &str = "NeoBox"; // MSIX 包清单中的 <Application Id="NeoBox">

    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return,
    };
    if !exe.to_string_lossy().to_lowercase().contains("\\windowsapps\\") {
        return; // 非 MSIX 运行：不设置，保持默认 exe 路径 AUMID
    }
    let dir_name = match exe
        .parent()
        .and_then(|d| d.file_name())
        .and_then(|n| n.to_str())
    {
        Some(n) => n,
        None => return,
    };
    let segs: Vec<&str> = dir_name.split('_').filter(|s| !s.is_empty()).collect();
    if segs.len() < 2 {
        log::warn!("[BOOT] 包目录名不符合预期，跳过 AUMID 设置: {dir_name}");
        return;
    }
    let family = format!("{}_{}", segs[0], segs[segs.len() - 1]);
    let aumid = format!("{}!{}", family, APP_ID);

    let wide: Vec<u16> = aumid.encode_utf16().chain(std::iter::once(0)).collect();
    let hr = unsafe { SetCurrentProcessExplicitAppUserModelID(wide.as_ptr()) };
    if hr == 0 {
        log::info!("[BOOT] 已设置进程 AUMID = {aumid}");
    } else {
        log::warn!("[BOOT] 设置进程 AUMID 失败 hr=0x{:08X}", hr);
    }
}

/// 在 main() 最开始初始化日志，确保 .build() 之前的崩溃也能被记录。
///
/// Release 模式：日志写入文件 `%LOCALAPPDATA%/NeoBox/neobox.log`
/// Debug 模式：日志同时输出到控制台和文件
fn init_early_logging() {
    // Debug 模式：由 tauri_plugin_log 处理日志（控制台输出）
    // Release 模式：初始化文件日志，因为开机自启时没有控制台
    if cfg!(debug_assertions) {
        return;
    }

    let log_dir = dirs::data_local_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("NeoBox");
    let _ = std::fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("neobox.log");

    // 限制日志文件大小，避免无限增长（超过 5MB 时截断）
    if let Ok(metadata) = std::fs::metadata(&log_path) {
        if metadata.len() > 5 * 1024 * 1024 {
            let _ = std::fs::remove_file(&log_path);
        }
    }

    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path);

    let mut builder = env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("info"),
    );

    if let Ok(file) = log_file {
        builder.target(env_logger::Target::Pipe(Box::new(file)));
    }

    let _ = builder.try_init();
}
