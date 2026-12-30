# Third-Party Notices（第三方组件与许可说明）

NeoBox 本身以 **GNU General Public License v3.0（GPL-3.0）** 发布（见根目录 `LICENSE`）。
NeoBox 是 **NexBox** 的衍生分支，并包含改编自下列第三方开源项目的代码；各原项目的版权与
许可声明在此保留。第三方组件的许可均与 GPL-3.0 兼容，具体兼容性说明见各节。

---

## 1. NexBox（原始项目）

- **原作者 / 版权方**：MuLiuSaMa 及 NexBox 项目贡献者
- **项目地址**：https://github.com/MuLiuSaMa/NexBox
- **官网**：https://nexbox.cn
- **许可协议**：GNU General Public License v3.0（GPL-3.0，全文见根目录 `LICENSE` 与 `licenses/GPL-3.0.txt`）
- **与 GPL-3.0 的关系**：与 NeoBox 使用同一协议（GPL-3.0）。NeoBox 作为 NexBox 的衍生分支，
  保留原项目的版权与许可声明，衍生作品的修改部分同样以 GPL-3.0 发布。

### NeoBox 与 NexBox 的关系

NeoBox 基于 [NexBox](https://github.com/MuLiuSaMa/NexBox) 派生而来：

- **保留并持续维护**：硬件监控、系统优化、桌面工具等模块，以及原有的界面与交互基础
  （React 19 + Tauri 2 + Rust + TypeScript 技术栈）。
- **移出**：游戏库、Steam / Epic 管理、手机远程控制等模块。
- **修改**：在上述基础上持续修复缺陷、新增功能与文档；改动部分同样以 GPL-3.0 发布。
- **保留声明**：根目录 `LICENSE` 与原始 NexBox 的 GPL-3.0 协议一致，原版权归 MuLiuSaMa
  及 NexBox 项目贡献者所有；「设置 → 关于 → 鸣谢」中也保留了对 NexBox 的致谢与协议入口。

---

## 2. 幻梦桌面 LivePaper（zm）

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

## 3. Cloudy

- **原作者 / 版权方**：nya-owo 及 Cloudy 项目贡献者
- **项目地址**：https://github.com/nya-owo/cloudy
- **官网**：https://cloudy-music.cn
- **许可协议**：GNU Affero General Public License v3.0（AGPL-3.0，全文见 `licenses/AGPL-3.0.txt`）
- **与 GPL-3.0 的兼容性**：AGPL-3.0 与 GPL-3.0 兼容。依据 GPL-3.0 第 13 条，NeoBox 可与
  AGPL-3.0 作品组合成一个作品发布；NeoBox 整体以 GPL-3.0 分发，但源自 Cloudy 的部分继续
  受 AGPL-3.0 约束（包括其第 13 条关于网络交互的要求）。NeoBox 保留 Cloudy 的原版权声明、
  许可声明与修改说明，相关源码随本仓库一并提供。

### NeoBox 中移植/改编自 Cloudy 的部分

NeoBox 音乐模块的「分析」播放样式、音量均衡、歌曲过渡与音效功能，移植自 Cloudy（Go）的
`internal/player/`（`effects.go`、`reverb.go`、`spatial.go`、`loudness.go`、`loudcurve.go`、
`analysis.go`、`transition.go`、`gapless.go`、`automix.go`）与 `internal/app/`
（`ui_analysis.go`、`ui_effects.go`）等模块，并以 TypeScript / AudioWorklet 重写。

| 文件 | 说明 |
| --- | --- |
| `public/audio-fx-worklet.js` | AudioWorklet 音效 DSP 链，逐样本移植自 Cloudy `internal/player/effects.go` 的 shaper（均衡、低音、声场、人声、混响、延迟等，处理顺序与 `shaper.sample` 一致） |
| `src/lib/audio-effects.ts` | 音效参数模型、预设与串联逻辑，移植自 `internal/player/effects.go` 与 `internal/app/ui_effects.go`（含 `effectPresets` / `usePreset`） |
| `src/lib/loudness-normalize.ts` | 音量均衡（整首响度对齐、峰值限幅、约 2 秒余弦缓动），移植自 Cloudy 的 loudness normalization / `loudGain()` |
| `src/lib/song-transition.ts` | 歌曲过渡（淡入淡出 / 交叉过渡 / 智能混音）规则，移植自 `internal/player/transition.go`、`gapless.go`、`automix.go`（含 `readEnvelope` / `endOf` / `startOf`、`fadeRoom`、响度/斜率/人声/歌词约束） |
| `src/lib/music-analysis.ts` | 实时音频分析引擎（响度、频谱等），移植自 Cloudy `internal/player/analysis.go` 等 |
| `src/components/MusicAnalysisView.tsx` | 「分析」播放样式视图，移植自 `internal/app/ui_analysis.go`（布局坐标与视图状态字段对齐） |
| `src/components/MusicEffectsModal.tsx` | 音效与歌曲过渡设置面板，移植自 `internal/app/ui_effects.go` |
| `src/stores/music-store.ts` | 音量均衡等音乐状态接入（移植自 Cloudy 的响度均衡逻辑） |

### 对 Cloudy 源码的主要修改说明（AGPL-3.0 要求保留修改声明）

1. **语言与运行环境**：由 Go 原生播放器（MyGo 绘制、多解码器管线）重写为 TypeScript + Web Audio
   / AudioWorklet，运行在 NeoBox 的 Tauri 2 WebView2 单 `<audio>` 架构中。
2. **DSP 迁移**：音效 DSP 逐样本移植到工作线程 `public/audio-fx-worklet.js`，主线程只负责参数
   与链路编排；预设、频段与常量保持与 Cloudy 一致。
3. **功能取舍**：受 WebView2 单 `<audio>` 架构限制，未移植双解码器帧级交叉淡化、鼓点网格对齐、
   变速 / 变调、回声与分轨等功能；歌曲过渡简化为单播放器上的淡入淡出 / 交叉过渡 / 智能混音
   （时长、起点、风格按 Cloudy 的响度 / 斜率 / 人声 / 歌词规则决定）。
4. **界面重写**：「分析」视图与音效面板以 React + Chakra UI 重写并融入 NeoBox 界面，文案通过
   i18next 提供中 / 繁 / 英三语；保留 Cloudy 的设计布局、交互与参数语义。
5. **保留的版权声明**：本文件及根目录 `LICENSE` 末尾的说明保留了 Cloudy 的原版权与许可声明；
   若后续修改移植自 Cloudy 的代码，应继续在此记录。

---

如需查看各组件完整许可文本，可在 NeoBox「设置 → 关于」页面的鸣谢区域点击「查看协议」。