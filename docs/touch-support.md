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

- `pointerdown`（`pointerType === "touch"`）→ 记录手指坐标与窗口当前坐标
- `pointermove` → `setPosition(起始窗口坐标 + 位移)`
- `pointerup` / `pointercancel` → 保存最终位置

鼠标路径保持原样（系统拖动循环，手感最佳），两条路互不干扰。

要点：

- 监听挂在 `window` 的捕获阶段，手指移出元素边界仍能继续收到事件
- `pointermove` 用 `requestAnimationFrame` 合并到每帧一次 `setPosition`，
  避免 120Hz 触摸屏上高频 IPC 卡顿
- 超过 6px 才算拖动，区分点按与拖动
- 拖动结束后拦掉紧随的 `click`，避免松手误点下方按钮

已接入：主窗口标题栏、桌面歌词窗、竖排悬浮窗。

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

## 已知但尚未处理

- 音量滑条、字号滑条靠 `:hover` 展开，触屏上会卡在展开或收起状态
- 灵动岛展开/收起由 hover 驱动，触屏点开后可能收不回去
- 桌面歌词控制栏同样依赖 hover（`isHovered`）
- 全局禁用了 `user-select` 与 `contextmenu`，触屏无法长按复制日志/路径
- 取色器 SV 面板、色相条、EQ 旋钮、录制画布图层拖动仍只监听 mousedown
- 自定义滚动条（`floating-scrollbar.tsx`）仍为 6px，触屏上偏难命中
