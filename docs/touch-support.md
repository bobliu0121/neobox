# 触屏（Windows 平板 / 触控笔记本）适配

> 本文记录 NeoBox 在触屏设备上的已知问题、根因与处理方式。

## 核心限制：原生拖动循环只认鼠标

Tauri 的 `startDragging()` 走 Windows 原生标题栏拖动循环
（向窗口发 `WM_NCLBUTTONDOWN` + `HTCAPTION`）。这套机制**只处理鼠标消息**，
手指按下产生的是触摸/指针事件，系统不会把它当作标题栏拖动，
因此「手指按在标题栏上拖不动窗口」是原生行为，与前端拖拽阈值无关。

另一个前提：WebView2 默认 `touch-action: auto`，会把手指拖动解释成滚动或缩放，
连 `pointermove` 都可能被浏览器先消费，所以只换事件不够，还必须显式设
`touch-action: none`。

## 处理方式：触摸走自实现的拖窗

`src/hooks/use-touch-drag-window.ts` 提供触摸拖窗：

- `pointerdown`（`pointerType === "touch"`）→ 记录手指**屏幕坐标**（`screenX/screenY`）与窗口当前坐标
- `pointermove` → `setPosition(起始窗口坐标 + 累计位移 × devicePixelRatio)`
- `pointerup` / `pointercancel` → 补交最后一帧并保存最终位置

鼠标路径保持原样（系统拖动循环，手感最佳），两条路互不干扰。

要点：

- **必须用 `screenX/screenY`，不能用 `clientX/clientY`**：`clientX` 相对窗口客户区，
  每帧 `setPosition` 后窗口原点变化，下一条 `pointermove` 的 `clientX` 会反向跳变，
  再用它和起点求差就把窗口甩回起点 → 形成「移动 → 坐标反向 → 回弹」的负反馈振荡，
  触摸输入在手指静止时仍持续派发 `pointermove`，表现就是窗口贴着手指不停抽搐。
  屏幕坐标与窗口自身位置无关，不会形成反馈环。
- `screenX/screenY` 是 CSS 像素，`outerPosition` / `setPosition` 是物理像素，
  位移需乘 `devicePixelRatio`；按事件累加浮点位移再取整，避免逐帧舍入漂移，也兼容跨缩放显示器。
- 监听挂在 `window` 的捕获阶段，手指移出元素边界仍能继续收到事件
- `pointermove` 用 `requestAnimationFrame` 合并到每帧一次 `setPosition`，
  避免 120Hz 触摸屏上高频 IPC 卡顿；松手时若还有未提交的一帧会立即补交
- 超过 6px 才算拖动，区分点按与拖动；只认发起拖动的那根 `pointerId`，
  第二根手指按下/抬起不会打断当前拖动
- 拖动结束后拦掉紧随的 `click`，避免松手误点下方按钮
- 触摸结束后浏览器会补发兼容鼠标事件（`sourceCapabilities.firesTouchEvents`），
  各窗口的 `mousedown` 拖动逻辑会忽略它们，避免重复触发原生拖动
- 桌面歌词窗在鼠标路径由 Rust `WM_MOVING` 钩子钳制在工作区内，
  触摸路径通过 `clampToWorkArea: true` 在每次 `setPosition` 前做同样的跨屏钳制

已接入：主窗口标题栏、桌面歌词窗、竖排悬浮窗。

## 把窗口的一部分拖出屏幕

- **鼠标**：`startDragging()` 走系统拖动循环，Windows 原生允许窗口部分越出屏幕边缘，
  松开后由窗口 `Moved` 事件记录几何；无任何钳制，表现与普通窗口一致。
- **触屏**：抓取点始终跟随手指（屏幕坐标），手指本身只能停在屏幕内，
  因此标题栏抓取点不会丢失，窗口可像鼠标一样部分越出屏幕并随时拖回；
  触屏主窗口不做钳制。
- **位置持久化**：关闭/重启时 `main_window::is_usable` 要求窗口与某块显示器
  至少相交 120×40 物理像素；部分越出但仍满足该条件的位置会原样恢复，
  只剩边角或完全离屏则回到上次可用位置/居中。
- **托盘唤起**：`ensure_main_onscreen` 已改为按窗口矩形交集判断（与 `is_usable` 同口径）。
  此前只看窗口左上角是否在显示器内，窗口向左/上拖出一部分时会被误判为离屏而强行挪走。

## 其他修复

| 问题 | 位置 | 处理 |
| --- | --- | --- |
| 卡片吃掉纵向滚动手势，工具页/优化页几乎滑不动 | `components/special/press-tilt.tsx` | `touchAction` 由 `none` 改为 `pan-y` |
| 排序手柄 `opacity: 0` + hover 显示，触屏上看不见也点不到 | `view-grid.tsx` / `view-list.tsx` + `index.css` | 加 `neobox-drag-handle` class，`pointer: coarse` 时常显并放大到 32px |
| dnd-kit 只注册 `PointerSensor`，触摸排序不可用 | 5 处 | 追加 `TouchSensor`（长按 220ms 触发，避免与滚动冲突） |
| MV 播放中控制栏 `pointerEvents: none` 且只能 hover 恢复，触屏死锁 | `MusicPage.tsx` | 播放中也可通过「轻触视频」把控制栏点出来 |
| 灵动岛进度条只监听 mousedown/mousemove | `dynamic-island.tsx` | 补 `pointerdown` / `pointermove` / `pointerup`，容器加 `touchAction: none` |
| 窗口控制按钮 36×36 且紧挨，易把「最小化」点成「关闭」 | `title-bar.tsx` | 放大到 44×44（触屏推荐最小点击区），间距 1→2 |
| 滚动条全局隐藏，触屏失去唯一可靠的快速定位手段 | `index.css` | `pointer: coarse` 时显示 12px 滚动条 |
| 滚动到边界会连带拉动整页 | `index.css` | `html, body { overscroll-behavior: none }` |

## 第二轮：Win10 兼容性与遗留触控问题修复

> 本节记录对上述遗留项与 Win10 WebView2 兼容性复查后的处理结果。

| 问题 | 位置 | 处理 |
| --- | --- | --- |
| 音量/字号滑条靠 hover 展开，触屏点不到或卡在展开态 | `MusicPage.tsx`（主播放音量、MV 音量）、`NvidiaRecordingPage.tsx`（录制音量）、`LyricsControlBar.tsx`（桌面歌词音量/字号） | `@media (pointer: coarse)` 下主音量/MV 音量/录制音量常显；桌面歌词粗指针下改为点击按钮 toggle 展开（hover/enter 逻辑在粗指针下不参与，避免 pointerenter 先展开后被 click 立即收起） |
| 灵动岛 hover 展开/收起，触屏收不回 | `dynamic-island.tsx` | 兜底离开检测同时监听 `pointermove`；粗指针沿用点击展开、再点收起（原 `handleClick`） |
| 桌面歌词控制栏 pure hover 显隐 | `DesktopLyricsPage.tsx` | `barShown = isHovered \|\| isCoarse`：粗指针下控制栏常显，并补 `onPointerEnter/onPointerLeave` |
| 全局禁 `user-select` 与 `selectstart`，触屏无法长按复制 | `index.html`、`BsodLogPage.tsx`、`NbmusicCombinePage.tsx` | `input/textarea/pre/code/.selectable-text` 放开选择并放行 `selectstart`；蓝屏参数十六进制、合并列表文件路径加 `.selectable-text`；`contextmenu` 仍全局阻止 |
| 取色器 SV 面板/色相条、EQ 旋钮、录制画布图层/角点、自定义卡片拖动/缩放、壁纸裁剪框只监听 mousedown | `custom-color-picker.tsx`、`AudioEqPage.tsx`、`CanvasPreview.tsx`、`CustomPage.tsx`、`WallpaperEditor.tsx` | 统一改为 pointer 事件链路：`onPointerDown` → `window pointermove` → `pointerup`/`pointercancel`，只跟踪起始 `pointerId`，拖拽容器/手柄加 `touchAction: none`；鼠标行为不变 |
| `floating-scrollbar` 6px 滑块触屏难命中 | `floating-scrollbar.tsx` | `pointer: coarse` 下轨道 8→12px、滑块 6→14px |
| 录制预览控制栏播放中只能 hover 恢复 | `NvidiaRecordingPage.tsx` | `barVisible = !playing \|\| barRevealed \|\| isCoarse`，遮罩点按同时切换播放/暂停与 `barRevealed`；coarse 下常显 |
| 本地文件夹移除按钮 `opacity: 0` + hover 才显示 | `MusicPage.tsx` | `@media (pointer: coarse)` 下常显可点 |
| 搜索结果双击才打开（触屏无双击） | `SearchPage.tsx` | `useCoarsePointer()` 为真时单击即打开；鼠标保持单击选中、双击打开 |
| 旧 WebView2（Chromium < 92）`crypto.randomUUID` 报错 | `OverlayPanelPage.tsx` | 运行时判定后降级为时间戳 + 随机串 |

新增共用工具：`src/hooks/use-coarse-pointer.ts`（`(pointer: coarse)` 媒体查询，鼠标环境恒为 false）、`src/hooks/use-os-build.ts`（读后端 `feature_flags_status.os_build`，未知时放行全部条目）。

Win10 相关配套修复：

- 优化页 11 个 Win11 专属条目（Copilot、Recall×2、WindowsAI 策略组、搜索 WebView2、任务栏结束任务）在 build < 22000 时禁用并标注「仅 Windows 11」，单条切换与批量启用/恢复均跳过（`system-optimizer.ts`、`SystemOptimizerPage.tsx`）。
- 隐藏功能门槛口径统一为「Windows 10 2004（build 19041）及以上；内部门槛 build 18963」（`feature_flags.rs` 与三语言文案）。
- 运行库修复的 .NET 检测门槛由 4.8.1（533320）改为 4.8（528040），与传感器子进程 `net48` 对齐；build < 19042 的系统下载 4.8 安装包而不是无法安装的 4.8.1（`runtime_repair.rs`、`RuntimeRepairPage.tsx`）。
- `HardwareModelCard` 的 UA 兜底不再把 `NT 10.0` 误标为 Windows 10（Win11 同为 NT 10.0）。
- 虚拟声卡驱动路径改用 `SystemRoot` 拼接，不再硬编码 `C:\Windows`。

## 已知但尚未处理

- 大量 `size="xs"` 行内按钮与 12–16px 手柄仍偏小，触屏易误触（本轮仅加宽了自定义滚动条）
- 效果段双击归零（`MusicEffectsModal.tsx`）触屏无双击事件，尚无替代按钮
- 部分 `_hover` / `onMouseMove` 发光效果（`liquid-glass-menu-item.tsx`、`liquid-glass-tool-card.tsx`）在触屏上可能残留高亮（纯视觉）
- 右键菜单（壁纸页、自定义页、搜索页）在触屏上没有等价入口
- 鼠标侧键快捷键录制器（`mouse-hotkey-recorder.tsx`）只认鼠标按键，触屏无对应能力
- 标题栏双击最大化在触屏不可用（右上角最大化按钮已 44×44，可替代）
