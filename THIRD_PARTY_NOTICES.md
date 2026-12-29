# Third-Party Notices（第三方组件与许可说明）

NeoBox 本身以 **GNU General Public License v3.0（GPL-3.0）** 发布（见根目录 `LICENSE`）。
下列第三方组件采用与 GPL-3.0 兼容的开源许可，NeoBox 对其的修改与衍生作品继续按 GPL-3.0 提供。

---

## 1. 幻梦桌面 LivePaper（zm）

- **原作者 / 版权方**：defeatedperson 及 zm 项目贡献者
- **项目地址**：https://github.com/defeatedperson/zm
- **官网**：https://zm.xmpanel.cn
- **许可协议**：Apache License, Version 2.0（全文见 `licenses/Apache-2.0.txt`）
- **与 GPL-3.0 的兼容性**：Apache-2.0 与 GPL-3.0 兼容（Apache-2.0 作品可并入 GPL-3.0 作品，
  合并后的整体按 GPL-3.0 发布；NeoBox 保留原版权声明、许可声明与修改说明）。

### NeoBox 中改编自 zm 的部分

NeoBox v1.5.0 起，桌面壁纸子系统移植/改编自 zm（幻梦桌面 LivePaper v0.3.1）的底层实现。
原始文件：`src-tauri/src/{av1,fullscreen,kfcheck,mfthumb,probe,settings,timed,timed_sched,transcode,wallpaper,lib}.rs`
及前端壁纸页面（Vue → React 重写）。

NeoBox 仓库内的以下文件包含 zm 的衍生代码：

| 文件 | 说明 |
| --- | --- |
| `src-tauri/src/wallpaper.rs` | 桌面层窗口挂载（WorkerW / DefView 形态探测、DPI 物理像素摆位、混合 DPI、贴屏裁剪、桌面残影清理）、多屏管理、退出清理；并合入 NeoBox 原有的 HTML 交互、图片编辑保存与文件夹扫描 |
| `src-tauri/src/fullscreen.rs` | 全屏应用检测与每屏自动暂停（2 秒轮询） |
| `src-tauri/src/timed.rs` | 每屏独立定时规则（整点时刻表 / 间隔轮换）模型 |
| `src-tauri/src/timed_sched.rs` | 无状态幂等的 2 秒 tick 定时调度 |
| `src-tauri/src/transcode.rs` | 视频优化 / 一键修复（MF 解码 → H.264 重编码，原件备份，可取消、有进度） |
| `src-tauri/src/mfthumb.rs` | Media Foundation 抓帧生成视频封面（480px JPEG、黑帧检测、失败轮换采样点） |
| `src-tauri/src/probe.rs` | Media Foundation 视频元数据探测（分辨率 / 帧率） |
| `src-tauri/src/kfcheck.rs` | 关键帧结构检查（识别无法正常循环的异常素材） |
| `src-tauri/src/av1.rs` | 内置 AV1 探针与解码引导 |
| `src-tauri/src/settings.rs` | 壁纸设置（全屏暂停、每屏分配、HTML 交互） |
| `src-tauri/src/gallery.rs` | 壁纸媒体库接口（封面缓存、视频类型判定、风险检查） |
| `src-tauri/resources/av1-probe.mp4` | AV1 解码能力探测用视频 |
| `src/pages/WallpaperPage.tsx`、`src/pages/WallpaperWindowPage.tsx`、`src/lib/dynamic-wallpaper.ts` | 壁纸管理页、壁纸窗口页与前端 API 封装（仿 zm 的壁纸视图与窗口渲染，以 React 重写并融入 NeoBox 界面） |

### 对 zm 源码的主要修改说明（Apache-2.0 第 4(b) 条要求）

1. **模块结构适配**：模块名由 `livepaper` 改为 `neobox`，临时文件前缀改为 `neobox-`；
   通过 `lib.rs` 顶层模块注册，与 NeoBox 现有的 Tauri 2 / React 19 前端共存。
2. **去掉受管素材库 / 迁移概念**：zm 的 `storage.rs` 未移植；壁纸直接引用用户本地路径。
   设置文件改存 `wallpaper_settings.json`（避免与 tauri-plugin-store 的 `settings.json` 冲突），
   定时规则存 `timed.json`。
3. **静态图片改为窗口层 `<img>` 渲染**：按用户需求，静态图片 / GIF / 视频 / HTML 统一由
   桌面层壁纸窗口渲染，不再写入 Windows 系统壁纸（SPI）。
4. **HTML 壁纸支持**：为每块屏幕启动独立的 127.0.0.1 本地静态服务器，并保留 NeoBox 原有的
   鼠标 / 键盘 / 音频交互开关；挂载后重新应用扩展样式。
5. **托盘集成**：NeoBox 使用原生 Win32 托盘菜单，在其通用托盘中新增「壁纸」二级菜单
   （暂停壁纸 / 恢复播放、启动桌面壁纸、恢复静态壁纸）。
6. **依赖与 API 适配**：NeoBox 使用 `windows` crate 0.58（zm 为 0.62），相应调整了 API 调用；
   JPEG 编码改用 NeoBox 已有的 `image` crate，不再引入 `jpeg-encoder`。
7. **语言与界面**：前端以 React + Chakra UI 重写，文案通过 i18next 提供中 / 繁 / 英三语；
   保留 zm 的功能逻辑。
8. **保留的版权声明**：本文件及根目录 `LICENSE` 末尾的说明保留了 zm 的原版权与许可声明。

---

如需查看各组件完整许可文本，可在 NeoBox「设置 → 关于」页面的鸣谢区域点击「查看协议」。