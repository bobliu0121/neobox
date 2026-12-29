# 壁纸与动态壁纸

壁纸页面路由：`/wallpaper`（`src/pages/WallpaperPage.tsx`）。
桌面壁纸窗口页面：`/wallpaper-window`（`src/pages/WallpaperWindowPage.tsx`，每块显示器一个独立窗口，label 为 `wallpaper-*`）。

> 自 v1.5.0 起，壁纸子系统底层实现改编自 **幻梦桌面 LivePaper（zm）**（Apache-2.0，作者 defeatedperson，
> https://github.com/defeatedperson/zm ），并按 GPL-3.0 发布；修改说明见仓库根目录 `THIRD_PARTY_NOTICES.md`，
> 许可全文见 `licenses/Apache-2.0.txt`，亦可在「设置 → 关于 → 鸣谢 → 查看协议」中查看。

## 功能范围

| 能力 | 实现方式 |
| --- | --- |
| 静态图片 / GIF | 桌面层壁纸窗口（`<img>`）渲染，**不写系统静态壁纸**（不再调用 SPI） |
| 视频壁纸（mp4 / webm / mov / mkv / avi / m4v） | 桌面层壁纸窗口 `<video loop>` 渲染 |
| HTML 壁纸 | 每屏独立本地静态服务器（127.0.0.1 随机端口）+ 透明 `<iframe>`，支持鼠标 / 键盘 / 音频交互开关 |
| 多显示器 | 每屏独立窗口、每屏独立壁纸，按物理像素精确摆位（`SetWindowPos` + DPI 重试），支持混合 DPI；每 2 秒处理显示器热插拔 |
| 全屏自动暂停 | 每 2 秒轮询可见窗口，覆盖某屏工作区则仅暂停该屏视频 |
| 锁屏 / 熄屏暂停 | `SHQueryUserNotificationState == QUNS_NOT_PRESENT` 时全部暂停 |
| 手动暂停 | 壁纸页按钮 + 托盘「壁纸」二级菜单（暂停壁纸 / 恢复播放） |
| 定时切换 | 每屏独立规则：整点时刻表 / 间隔轮换（5/10/15/30/60/120 分钟）；后端 2 秒 tick 无状态幂等调度 |
| 视频封面 | Media Foundation 解码抓帧（480px JPEG、黑帧检测、失败轮换采样点），图片 / GIF 直接用原图 |
| 视频优化 / 一键修复 | MF 解码 → 缩放 / 降帧 → H.264 重编码；原件移入 `backup/`，可取消、有进度；按原始规格修复异常素材 |
| AV1 解码引导 | 内置 AV1 探针（`src-tauri/resources/av1-probe.mp4`）实测解码能力并引导安装扩展 |
| 托盘菜单 | NeoBox 通用托盘新增「壁纸」二级菜单：暂停 / 恢复播放、启动桌面壁纸、恢复静态壁纸 |
| 退出清理 | 解除桌面层挂载 + `RedrawWindow` 重绘宿主，防桌面残影；单实例 |
| 图片编辑器 | 保留：旋转 / 翻转 / 亮度 / 对比度，保存覆盖或另存 PNG |
| 文件夹导入 / 历史记录 | 保留；文件夹与历史保存在 `settings.json`（`wallpaper_folders` / `wallpaper_history`） |

## 后端模块（`src-tauri/src/`）

| 模块 | 职责 |
| --- | --- |
| `wallpaper.rs` | 多屏窗口生命周期、WorkerW / DefView 挂载层探测、物理像素摆位与混合 DPI、热插拔、全屏/用户暂停应用、HTML 交互样式、退出清理、旧版扫描 / 图片保存命令 |
| `fullscreen.rs` | 2 秒轮询全屏应用与锁屏状态，按屏 emit `wallpaper:fullscreen` |
| `timed.rs` / `timed_sched.rs` | 定时规则模型（`timed.json`）与无状态幂等调度器（emit `timed:notice`） |
| `transcode.rs` | 视频优化 / 一键修复（事件 `transcode:progress` / `transcode:done`，备份目录 `app_local_data_dir/backup`） |
| `mfthumb.rs` / `probe.rs` / `kfcheck.rs` | 封面抓帧（缓存于 `app_data_dir/wallpaper_thumbnails`）、视频元数据探测、关键帧结构检查 |
| `av1.rs` | AV1 探针与扩展引导（命令 `diagnose_av1` 等） |
| `settings.rs` | 壁纸设置（`wallpaper_settings.json`：全屏暂停、每屏分配、HTML 交互） |
| `gallery.rs` | 壁纸媒体类型判定、封面命令、缓存失效 |
| `wallpaper_server.rs` | 本地静态文件服务器（供 HTML 壁纸使用） |

## 关键事件（后端 → 前端）

- `wallpaper:media`（per-label）— 壁纸窗口切换媒体 `{ path, kind, url?, fullscreenPaused, userPaused, mouse, keyboard, audio }`
- `wallpaper:clear`、`wallpaper:fullscreen`、`wallpaper:user-paused`、`wallpaper:interaction`
- `wallpaper:screens-changed`、`wallpaper:attach-error`、`timed:notice`、`transcode:progress`、`transcode:done`

## 关键命令

`set_wallpaper_on(path, label?)`、`unset_wallpaper_on(label?)`、`unset_wallpaper`、`get_screens`、`get_wallpaper_media(label)`、
`get_last_attach_error`、`get_user_paused` / `set_user_paused`、`scan_wallpaper_folder`、`save_wallpaper_edit`、
`set_html_interaction` / `get_html_interaction` / `set_wallpaper_interactive`、
`get_wallpaper_settings` / `set_fullscreen_pause`、`get_timed_rules` / `set_timed_rules`、
`get_wallpaper_video_thumbnail`、`optimize_start` / `optimize_cancel` / `get_backup_dir`、
`diagnose_av1`、`open_av1_extension_store` / `open_av1_extension_page`、`open_path_in_explorer` / `open_url_in_browser`。

## 前端 API 封装与持久化

`src/lib/dynamic-wallpaper.ts` 封装全部壁纸命令与类型；壁纸设置由后端保存为
`app_config_dir/wallpaper_settings.json` 与 `timed.json`，壁纸文件夹与历史仍存于主 `settings.json`
（`wallpaper_folders` / `wallpaper_history`）。轮换播放列表由后端定时调度替代，主窗口最小化 / 关闭后照常运行。

## 退出清理

退出（含托盘退出）时 `wallpaper::shutdown_cleanup` 解除所有壁纸窗口的桌面层挂载并
`RedrawWindow` 重绘宿主，避免桌面残留残影；托盘「恢复静态壁纸」等价于 `unset_wallpaper_on(None)`。