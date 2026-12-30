//! 主窗口几何（尺寸 + 位置 + 最大化状态）持久化模块
//!
//! 将窗口几何写入 settings.json，启动时恢复。
//!
//! 两套独立的记录，互不覆盖：
//! - `main-window`：正常启动的主窗口
//! - `nbmusic-window`：双击 `.nbmusic` / `.mka` 进入的「音乐专属模式」窗口
//!
//! 注意：音乐专属模式不是独立的窗口对象（label 同样是 `main`），
//! 它是另一个**独立进程**、前端布局不同。两个进程共用同一份 settings.json，
//! 所以必须按模式分键保存，否则主窗口调成大窗口后，双击 `.nbmusic`
//! 会以那个尺寸打开，反之亦然。

use std::sync::atomic::Ordering;
use std::sync::{LazyLock, Mutex};

use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Runtime};

/// 保存的窗口几何（全部为物理像素）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SavedWindow {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    /// 上次关闭时是否处于最大化
    pub maximized: bool,
}

/// 尺寸下限：小于此值的记录视为无效（防止 0×0 或历史脏数据）
const MIN_VALID_WIDTH: u32 = 200;
const MIN_VALID_HEIGHT: u32 = 150;

/// 判定「窗口还能被用户找到」的最小可见量：
/// 至少要有这么宽、这么高的一部分落在某个显示器内，
/// 否则（显示器被拔掉、换分辨率）就回到主显示器居中。
const MIN_VISIBLE_X: i32 = 120;
const MIN_VISIBLE_Y: i32 = 40;

/// 运行期间捕获的「非最大化几何」。
///
/// 为什么要单独记：窗口最大化时 `outer_size()` 返回的是**最大化后的尺寸**，
/// 拿不到「点还原按钮会回到的那个尺寸」。所以必须在用户拖动 / 缩放窗口时
/// 就把普通状态下的几何记下来，关闭时再配上当时的最大化标记一起存。
static NORMAL_GEOMETRY: LazyLock<Mutex<Option<SavedWindow>>> =
    LazyLock::new(|| Mutex::new(None));

/// 当前进程对应的配置键。
fn settings_key() -> &'static str {
    if crate::MUSIC_ONLY_MODE.load(Ordering::SeqCst) {
        "nbmusic-window"
    } else {
        "main-window"
    }
}

// ─────────────────────────── 读取 ───────────────────────────

/// 从 settings.json 读出当前模式保存的窗口几何。
pub fn read_saved_window<R: Runtime>(app: &AppHandle<R>) -> Option<SavedWindow> {
    let dir = app.path().app_data_dir().ok()?;
    let content = std::fs::read_to_string(dir.join("settings.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&content).ok()?;
    let node = json.get(settings_key())?;

    // 位置是历史字段（旧版本只存位置），必须存在
    let x = node.get("position_x")?.as_i64()? as i32;
    let y = node.get("position_y")?.as_i64()? as i32;
    // 尺寸是新增字段，旧记录没有 → 0，调用方据此跳过尺寸恢复
    let width = node.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let height = node.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let maximized = node
        .get("maximized")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    Some(SavedWindow {
        x,
        y,
        width,
        height,
        maximized,
    })
}

/// 兼容旧接口：只取位置（tray 归位逻辑使用）。
pub fn read_saved_position<R: Runtime>(app: &AppHandle<R>) -> Option<(i32, i32)> {
    read_saved_window(app).map(|s| (s.x, s.y))
}

// ─────────────────────────── 写入 ───────────────────────────

/// 把窗口几何写入 settings.json 的当前模式键（保留其他所有 key）。
///
/// 注意：settings.json 同时被前端 plugin-store 与本进程读写，
/// 读到的可能是空串 / 半截 JSON。这里统一走
/// [`crate::vertical_overlay::update_settings_json`]，
/// 它在「读失败」时**放弃本次写入**而不是从空对象重建 —— 后者会把
/// 用户全部配置静默清空，只剩窗口坐标。
pub fn persist_window<R: Runtime>(app: &AppHandle<R>, state: SavedWindow) {
    let key = settings_key();
    crate::vertical_overlay::update_settings_json(app, key, |obj| {
        let slot = obj.entry(key).or_insert(serde_json::json!({}));
        if let Some(m) = slot.as_object_mut() {
            m.insert("position_x".to_string(), serde_json::json!(state.x));
            m.insert("position_y".to_string(), serde_json::json!(state.y));
            m.insert("width".to_string(), serde_json::json!(state.width));
            m.insert("height".to_string(), serde_json::json!(state.height));
            m.insert("maximized".to_string(), serde_json::json!(state.maximized));
        }
    });
    log::debug!(
        "[main-window] 保存几何 key={key} x={} y={} w={} h={} maximized={}",
        state.x,
        state.y,
        state.width,
        state.height,
        state.maximized
    );
}

// ─────────────────────────── 显示器判定 ───────────────────────────

/// 指定位置的窗口是否仍「能被用户找到」。
///
/// 判据：窗口矩形与某个显示器的交集，宽高都不小于
/// `min(MIN_VISIBLE_*, 窗口尺寸)`。也就是标题栏那一角必须露出来，
/// 用户能看见、能拖回来。只露出 1~2 像素的算不可用。
pub fn is_usable<R: Runtime>(app: &AppHandle<R>, pos: (i32, i32), size: (u32, u32)) -> bool {
    let Ok(monitors) = app.available_monitors() else {
        return false;
    };
    let (x, y) = pos;
    let w = size.0 as i32;
    let h = size.1 as i32;
    let need_w = MIN_VISIBLE_X.min(w);
    let need_h = MIN_VISIBLE_Y.min(h);
    monitors.iter().any(|m| {
        let r = m.position();
        let s = m.size();
        // 窗口矩形 ∩ 显示器矩形
        let left = x.max(r.x);
        let top = y.max(r.y);
        let right = (x + w).min(r.x + s.width as i32);
        let bottom = (y + h).min(r.y + s.height as i32);
        (right - left) >= need_w && (bottom - top) >= need_h
    })
}

/// 兼容旧接口：位置是否落在任一显示器内（tray 归位逻辑使用）。
pub fn is_on_any_monitor<R: Runtime>(app: &AppHandle<R>, pos: (i32, i32)) -> bool {
    is_usable(app, pos, (MIN_VISIBLE_X as u32, MIN_VISIBLE_Y as u32))
}

/// 该尺寸是否是「最大化后的尺寸」（用于拒绝把它当作普通几何）。
///
/// 判据不是「超过显示器」，因为最大化时客户区**正好等于**显示器尺寸减去
/// 边框，既不超过也放得下 —— 之前用「超过显示器」判断，2560×1536 的屏幕上
/// 最大化得到 2560×1510 完全通得过，所以没拦住。
///
/// 现在的判据：宽度几乎占满某块显示器（差值 ≤ 40px）**并且**高度也占到
/// 该显示器的 85% 以上。两个条件都要满足，避免把「用户手动拉得比较宽的
/// 普通窗口」误判成最大化。
fn looks_maximized<R: Runtime>(app: &AppHandle<R>, w: u32, h: u32) -> bool {
    const WIDTH_TOLERANCE: u32 = 40;
    let Ok(monitors) = app.available_monitors() else {
        // 读不到显示器信息时不拦截（宁可记一个可能偏大的值，
        // 也好过把用户的缩放操作全部丢掉）
        return false;
    };
    monitors.iter().any(|m| {
        let s = m.size();
        // 宽度贴近显示器全宽（最大化时一定如此）
        w.abs_diff(s.width) <= WIDTH_TOLERANCE
            // 高度也要够高（任务栏 48px + 边框，取 85% 作为宽松下限）
            && h as u64 * 100 >= s.height as u64 * 85
    })
}

/// 找出包含指定点的显示器（不包含则 None）。
fn monitor_at<R: Runtime>(
    app: &AppHandle<R>,
    pos: (i32, i32),
) -> Option<(i32, i32, u32, u32)> {
    let monitors = app.available_monitors().ok()?;
    monitors
        .iter()
        .find(|m| {
            let r = m.position();
            let s = m.size();
            pos.0 >= r.x
                && pos.0 < r.x + s.width as i32
                && pos.1 >= r.y
                && pos.1 < r.y + s.height as i32
        })
        .map(|m| {
            let r = m.position();
            let s = m.size();
            (r.x, r.y, s.width, s.height)
        })
}

/// 把窗口居中到主显示器。
fn center_on_primary<R: Runtime>(app: &AppHandle<R>, size: Option<(u32, u32)>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Some(monitor) = app.primary_monitor().ok().flatten() else {
        return;
    };
    // 优先用「即将套用的客户区尺寸」；没有就用当前客户区尺寸
    let (w, h) = size
        .or_else(|| window.inner_size().ok().map(|s| (s.width, s.height)))
        .unwrap_or((1230, 771));
    let p = monitor.position();
    let s = monitor.size();
    // set_position 定位的是外框左上角，而 w/h 是客户区尺寸，
    // 直接用会把窗口偏到右下一点。用边框差补回来。
    let (bw, bh) = window_frame_delta(&window);
    let x = p.x + (s.width as i32 - (w as i32 + bw)) / 2;
    let y = p.y + (s.height as i32 - (h as i32 + bh)) / 2;
    let _ = window.set_position(PhysicalPosition::new(x, y));
    log::info!("[main-window] 居中到主显示器 x={x} y={y} w={w} h={h}");
}

/// 读取窗口「外框 − 客户区」的差值（物理像素）。
/// 无边框窗口通常接近 0，但 Windows 仍可能计入 1~2px 的不可见边框。
fn window_frame_delta<R: Runtime>(window: &tauri::WebviewWindow<R>) -> (i32, i32) {
    let (Ok(outer), Ok(inner)) = (window.outer_size(), window.inner_size()) else {
        return (0, 0);
    };
    (
        outer.width as i32 - inner.width as i32,
        outer.height as i32 - inner.height as i32,
    )
}

// ─────────────────────────── 启动恢复 ───────────────────────────

/// 恢复主窗口几何：尺寸 → 位置 → 最大化状态。
///
/// 任一环节的保存值不可用（未保存 / 尺寸非法 / 位置已离屏）时，
/// 退回到「主显示器居中」，绝不会把窗口丢到屏幕外。
pub fn apply_saved_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Some(saved) = read_saved_window(app) else {
        center_on_primary(app, None);
        return;
    };

    // 1) 尺寸：有记录且在合法范围内才套用，并按所在显示器上限收敛
    let mut size: Option<(u32, u32)> = None;
    if saved.width >= MIN_VALID_WIDTH && saved.height >= MIN_VALID_HEIGHT {
        let mut w = saved.width;
        let mut h = saved.height;
        if let Some((_, _, mw, mh)) = monitor_at(app, (saved.x, saved.y)) {
            if w > mw || h > mh {
                log::info!("[main-window] 保存尺寸 {w}×{h} 超出显示器 {mw}×{mh}，已收敛");
                w = w.min(mw);
                h = h.min(mh);
            }
        }
        size = Some((w, h));
        let _ = window.set_size(PhysicalSize::new(w, h));
    }

    // 2) 位置：判定可见性时用「即将套用的尺寸」，避免尺寸变了还按旧尺寸算
    let probe_size = size.unwrap_or((saved.width.max(MIN_VALID_WIDTH), saved.height.max(MIN_VALID_HEIGHT)));
    if is_usable(app, (saved.x, saved.y), probe_size) {
        let _ = window.set_position(PhysicalPosition::new(saved.x, saved.y));
        log::info!(
            "[main-window] 恢复 key={} x={} y={} w={} h={} maximized={}",
            settings_key(),
            saved.x,
            saved.y,
            saved.width,
            saved.height,
            saved.maximized
        );
    } else {
        log::info!(
            "[main-window] 保存的位置 {:?} 已不可见（显示器变更？），改为居中",
            (saved.x, saved.y)
        );
        center_on_primary(app, size);
    }

    // 3) 最大化状态：放在尺寸/位置之后，Windows 才能记住正确的「还原尺寸」
    if saved.maximized {
        let _ = window.maximize();
        log::info!("[main-window] 恢复最大化状态");
    }

    // 4) 种下基线几何：本次启动后用户可能一次都不拖动就直接最大化再关闭，
    //    那时没有任何 Resized/Moved 记录可用，只能靠这里先存一份「普通尺寸」。
    //    必须在 maximize() 之后写入，且写入的是 saved 里的普通几何值，
    //    而不是 maximize 后的实际尺寸。
    if let Some((w, h)) = size.filter(|(w, h)| !looks_maximized(app, *w, *h)) {
        if let Ok(mut slot) = NORMAL_GEOMETRY.lock() {
            *slot = Some(SavedWindow {
                x: saved.x,
                y: saved.y,
                width: w,
                height: h,
                maximized: false,
            });
        }
    }
}

// ─────────────────────────── 运行期采集 / 关闭保存 ───────────────────────────

/// 窗口每次移动 / 缩放时调用，记录「非最大化」状态下的几何。
///
/// 最大化 / 最小化期间的几何不可靠（最大化返回的是最大化尺寸，
/// 最小化返回的是 -32000 之类的占位值），必须跳过。
pub fn capture_current<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_maximized().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    // 位置取外框左上角（与恢复时的 set_position 对应），
    // 尺寸取客户区（与恢复时的 set_size 对应 —— Tauri 的 set_size 设的是 inner size）。
    // 两者混用会让窗口每重启一次就放大一圈边框（实测 26×15 像素）。
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return;
    };
    // 尺寸为 0 说明窗口尚未真正成型，不记
    if size.width < MIN_VALID_WIDTH || size.height < MIN_VALID_HEIGHT {
        return;
    }
    // 兜底：最大化瞬间 `is_maximized()` 可能还没返回 true（Resized 事件先到），
    // 此时 inner size 已经是最大化尺寸。若这个尺寸正好等于某块显示器，
    // 说明我们抓到的不是「普通状态」几何，直接丢弃，保留之前记录的正确值。
    // 纯移动时尺寸没有变化，不必在每个 Moved 事件里重新枚举所有显示器。
    // 尺寸变化（包括跨屏 DPI 切换）仍走完整检查。
    let known_size = NORMAL_GEOMETRY
        .lock()
        .ok()
        .and_then(|g| *g)
        .is_some_and(|g| !g.maximized && g.width == size.width && g.height == size.height);
    if !known_size && looks_maximized(app, size.width, size.height) {
        return;
    }
    if let Ok(mut slot) = NORMAL_GEOMETRY.lock() {
        *slot = Some(SavedWindow {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            maximized: false,
        });
    }
}

/// 用 Win32 `GetWindowPlacement` 读出「还原矩形」与最大化状态。
///
/// 这是唯一能拿到「最大化状态下点还原按钮会回到的尺寸」的可靠途径：
/// `outer_size()` 在最大化时返回最大化尺寸，`GetWindowRect` 同理。
/// `rcNormalPosition` 正是窗口处于普通状态时的矩形。
#[cfg(windows)]
fn win32_placement<R: Runtime>(window: &tauri::WebviewWindow<R>) -> Option<SavedWindow> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowPlacement, SW_SHOWMAXIMIZED, WINDOWPLACEMENT, WPF_RESTORETOMAXIMIZED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, GetWindowRect};

    let raw = window.hwnd().ok()?;
    let hwnd = HWND(raw.0);
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    let ok = unsafe { GetWindowPlacement(hwnd, &mut placement) };
    if ok.is_err() {
        return None;
    }
    let r = placement.rcNormalPosition;
    let outer_w = (r.right - r.left).max(0);
    let outer_h = (r.bottom - r.top).max(0);

    // rcNormalPosition 是**外框**矩形，而 set_size 设的是**客户区**尺寸。
    // 直接把外框宽高存进去，恢复时就会把边框再算一遍，窗口每次重启放大一圈
    // （实测无边框窗口 26×15 物理像素）。这里换算成客户区尺寸后再返回。
    let mut client = windows::Win32::Foundation::RECT::default();
    let mut win_rect = windows::Win32::Foundation::RECT::default();
    let (border_w, border_h) =
        if unsafe { GetWindowRect(hwnd, &mut win_rect) }.is_ok()
            && unsafe { GetClientRect(hwnd, &mut client) }.is_ok()
        {
            (
                (win_rect.right - win_rect.left) - (client.right - client.left),
                (win_rect.bottom - win_rect.top) - (client.bottom - client.top),
            )
        } else {
            (0, 0)
        };
    let w = (outer_w - border_w).max(0) as u32;
    let h = (outer_h - border_h).max(0) as u32;
    if w < MIN_VALID_WIDTH || h < MIN_VALID_HEIGHT {
        return None;
    }
    // 最小化时 showCmd 是 SW_SHOWMINIMIZED，但「最小化前是最大化」这个事实
    // 存在 flags 的 WPF_RESTORETOMAXIMIZED 里 —— 两个都要认，
    // 否则「最大化 → 最小化 → 关闭」会丢掉最大化状态。
    let is_max = placement.showCmd == SW_SHOWMAXIMIZED.0 as u32
        || placement.flags.contains(WPF_RESTORETOMAXIMIZED);
    if is_max {
        // 当前处于最大化：rcNormalPosition 虽然名义上是「还原矩形」，
        // 但实测在无边框 + 自定义拖动窗口上会被写成最大化尺寸（-13,-13 /
        // 2560×1510），拿它当真只会把还原尺寸永久污染成全屏尺寸。
        // 返回 None，让调用方走「只更新 maximized 标记」的分支。
        return None;
    }
    Some(SavedWindow {
        x: r.left,
        y: r.top,
        width: w,
        height: h,
        maximized: false,
    })
}

#[cfg(not(windows))]
fn win32_placement<R: Runtime>(_: &tauri::WebviewWindow<R>) -> Option<SavedWindow> {
    None
}

/// 关闭 / 退出时保存窗口几何。
///
/// 取值优先级：
/// 1. 运行期记下的普通几何（`Resized` / `Moved` 事件累积）——
///    它与恢复时用的 `set_position` / `set_size` 处于同一坐标系（屏幕物理像素），
///    不会像 `GetWindowPlacement` 那样受工作区坐标（扣除任务栏）影响
/// 2. Win32 `GetWindowPlacement` 的还原矩形 —— 本次启动后没动过窗口、
///    也没有基线几何时的兜底，最大化状态下同样能拿到普通尺寸
/// 3. 当前实际 `outer_position` / `outer_size`（仅未最小化时可用）
pub fn save_current_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let minimized = window.is_minimized().unwrap_or(false);
    let maximized_now = window.is_maximized().unwrap_or(false);

    let mut geom = match NORMAL_GEOMETRY.lock().ok().and_then(|g| *g) {
        Some(g) => g,
        None => match win32_placement(&window) {
            Some(g) => g,
            // 当前正最大化且没有历史普通几何：win32 / 实际尺寸拿到的都不是
            // 「还原尺寸」，宁可不写几何，只记最大化标记（下面分支处理）。
            None if !minimized && !maximized_now => {
                // 最小化时 outer_position 是 -32000 之类的占位值，不能存
                let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
                    return;
                };
                SavedWindow {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    maximized: false,
                }
            }
            None => {
                log::info!(
                    "[main-window] 最大化/最小化且无历史几何，只更新最大化标记={}",
                    maximized_now
                );
                if let Some(mut prev) = read_saved_window(app) {
                    prev.maximized = maximized_now;
                    persist_window(app, prev);
                }
                return;
            }
        },
    };

    let geometry_ok = geom.width >= MIN_VALID_WIDTH
        && geom.height >= MIN_VALID_HEIGHT
        && !looks_maximized(app, geom.width, geom.height)
        && is_usable(app, (geom.x, geom.y), (geom.width, geom.height));

    // 最大化标记：Tauri 的 is_maximized() 在最小化时返回 false，
    // 会把「最大化 → 最小化 → 关闭」错记成普通状态。
    // 只有窗口处于正常可见状态时才用它覆盖 placement 的判断。
    if !minimized {
        geom.maximized = window.is_maximized().unwrap_or(geom.maximized);
    }

    if geometry_ok {
        persist_window(app, geom);
        return;
    }

    // 本次抓到的几何不可信（最大值 / 离屏 / 异常尺寸）：
    // 保留上一次保存的尺寸与位置，只更新最大化标记。
    // 否则「缩放一下 → 最大化 → 关闭」会把还原尺寸永久写成全屏尺寸。
    log::info!(
        "[main-window] 几何 {}×{} @ {:?} 不可信，只更新最大化标记={}",
        geom.width,
        geom.height,
        (geom.x, geom.y),
        geom.maximized
    );
    if let Some(mut prev) = read_saved_window(app) {
        prev.maximized = geom.maximized;
        persist_window(app, prev);
    } else {
        log::info!("[main-window] 无历史记录可保留，跳过保存");
    }
}

// ─────────────────────────── 触摸拖窗与顶部边缘缩放 ───────────────────────────

/// 只移动发起手势的窗口。tao 的 set_outer_position 会重置最大化标记、
/// 使用 SWP_ASYNCWINDOWPOS 并让整个窗口重绘。此处同步提交，前端等返回后
/// 再发下一帧或保存位置，避免松手时仍有旧位置排队。
#[tauri::command]
pub fn move_touch_window(
    window: tauri::WebviewWindow,
    x: i32,
    y: i32,
) -> Result<(), String> {
    if !matches!(window.label(), "main" | "desktop-lyrics" | "vertical-overlay") {
        return Err("该窗口不支持触摸拖动".into());
    }
    apply_touch_rect(window, x, y, None)
}

/// 主窗口顶部边缘触摸缩放：按**外框矩形**（物理像素）一次性完成移动 + 改尺寸。
///
/// 为什么需要单独的 Rust 命令：
/// - 前端 `setSize` / `setPosition` 是两次独立 IPC，先改尺寸再挪位置会出现
///   一帧「窗口先往下长、再被顶回去」的闪跳；
/// - `SetWindowPos` 一次调用同时提交位置和尺寸，对用户只呈现最终一帧。
///
/// 仅允许 `main` 窗口、仅在非最大化/最小化/全屏时生效，避免把还原几何写坏。
#[tauri::command]
pub fn set_main_window_outer_rect(
    window: tauri::WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("set_main_window_outer_rect 仅允许主窗口调用".into());
    }
    apply_touch_rect(window, x, y, Some((width, height)))
}

fn apply_touch_rect(
    window: tauri::WebviewWindow,
    x: i32,
    y: i32,
    size: Option<(u32, u32)>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            IsIconic, IsZoomed, SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
            SWP_NOSIZE, SWP_NOZORDER,
        };
        let raw = window.hwnd().map_err(|e| e.to_string())?;
        let hwnd = HWND(raw.0);
        if unsafe { IsZoomed(hwnd).as_bool() || IsIconic(hwnd).as_bool() }
            || window.is_fullscreen().map_err(|e| e.to_string())?
        {
            return Err("当前窗口状态不允许移动或缩放".into());
        }
        let mut flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
        let (w, h) = match size {
            Some((w, h)) => (
                w.clamp(MIN_VALID_WIDTH, i32::MAX as u32) as i32,
                h.clamp(MIN_VALID_HEIGHT, i32::MAX as u32) as i32,
            ),
            None => {
                flags |= SWP_NOSIZE;
                (0, 0)
            }
        };
        // 歌词窗与鼠标 WM_MOVING 共用钳制逻辑，按当下的实际尺寸处理跨屏 DPI 变化。
        let (x, y) = if window.label() == "desktop-lyrics" {
            let mut rect = windows_sys::Win32::Foundation::RECT {
                left: 0, top: 0, right: 0, bottom: 0,
            };
            unsafe {
                if windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect(hwnd.0, &mut rect) == 0 {
                    return Err("无法读取歌词窗口尺寸".into());
                }
                rect.right = x.checked_add(rect.right - rect.left).ok_or("无效的窗口横坐标")?;
                rect.bottom = y.checked_add(rect.bottom - rect.top).ok_or("无效的窗口纵坐标")?;
                rect.left = x;
                rect.top = y;
                crate::utils::cursor::clamp_rect_to_work_area(&mut rect);
            }
            (rect.left, rect.top)
        } else {
            (x, y)
        };
        unsafe { SetWindowPos(hwnd, HWND_TOP, x, y, w, h, flags) }
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, x, y, size);
        Ok(())
    }
}
