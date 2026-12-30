# NeoBox

<p align="center">
  <img src="docs/images/logo.png" alt="NeoBox" width="128" height="128">
</p>

<p align="center">
  <b>Windows 桌面工具箱 · 硬件监控 / 系统优化 / 桌面工具</b>
</p>

<p align="center">
  <a href="https://github.com/bobliu0121/neobox/releases"><img src="https://img.shields.io/github/v/release/bobliu0121/neobox?style=flat-square&label=release&color=4B8BD6" alt="Release"></a>
  <a href="https://github.com/bobliu0121/neobox/stargazers"><img src="https://img.shields.io/github/stars/bobliu0121/neobox?style=flat-square&color=4B8BD6" alt="Stars"></a>
  <a href="https://github.com/bobliu0121/neobox/issues"><img src="https://img.shields.io/github/issues/bobliu0121/neobox?style=flat-square" alt="Issues"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/bobliu0121/neobox?style=flat-square&color=4B8BD6" alt="License"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0078D4?style=flat-square&logo=windows11&logoColor=white" alt="Platform">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri 2">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=white" alt="React 19">
  <img src="https://img.shields.io/badge/Rust-stable-DEA584?style=flat-square&logo=rust&logoColor=white" alt="Rust">
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/i18n-zh%20%2F%20zh--TW%20%2F%20en-4B8BD6?style=flat-square" alt="i18n">
</p>

> 当前版本：**v1.5.1** · 作者：**Bobliu** · 基于 [NexBox](https://github.com/MuLiuSaMa/NexBox) 定制维护

NeoBox 是一个基于 **Tauri 2 + React 19** 的 Windows 桌面工具箱。所有功能均在本地运行，把常用的系统监控、维护和桌面增强能力整合到一个轻量界面里，不依赖云端账号。

- 作者：[Bobliu](https://github.com/bobliu0121)
- 仓库（GitHub）：[bobliu0121/neobox](https://github.com/bobliu0121/neobox)
- 仓库（Gitee，国内镜像）：[bobliu0121/neobox](https://gitee.com/bobliu0121/neobox)
- 问题反馈：[GitHub Issues](https://github.com/bobliu0121/neobox/issues)
- 作者 QQ：3954720009

## 软件展示

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/wallpaper.webp" alt="壁纸功能" width="100%"><br>
      <sub><b>壁纸管理</b> · 文件夹持久化 / 缩略图预览 / GIF 与 HTML 动态壁纸</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/search.webp" alt="文件搜索" width="100%"><br>
      <sub><b>文件搜索</b> · MFT 索引 / 整盘秒搜 / 格式筛选 / 四种排序</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/music.webp" alt="音乐中心" width="100%"><br>
      <sub><b>音乐中心</b> · 多平台搜索播放 / 歌词点击跳转 / 高潮点标记</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/tools.webp" alt="内置工具" width="100%"><br>
      <sub><b>内置工具</b> · 运行库修复 / 驱动安装 / 格式转换 / 文件损坏测试</sub>
    </td>
  </tr>
</table>

## 功能

| 模块 | 说明 |
| --- | --- |
| 硬件监控 | CPU / GPU / 内存 / 磁盘 / 温度 / 风扇等传感器数据；悬浮窗、桌面歌词、灵动岛、竖排悬浮窗 |
| 系统优化 | 内存清理、启动项、服务、右键菜单、电源计划、网络优化、Windows 更新、CPU 调度、隐藏功能 |
| 存储与文件 | 垃圾清理、大文件扫描、磁盘健康（SMART）、图片 / 音频 / 视频格式转换（视频转 GIF）、MKA 合成、下载加速；转换 / 合成支持拖入文件并在后台完成 |
| 外设与显示 | 分辨率管理、屏幕检测、NVIDIA 录制、壁纸管理；壁纸文件夹持久化（单层 / 含子文件夹）、GIF / HTML 动态壁纸（BETA） |
| 音乐中心 | 网易云 / 酷狗 / QQ 音乐 / 咪咕 / 汽水 搜索与播放；本地音频导入（单层 / 含子文件夹）、拖入导入、本地搜索、MKA 播放与双行字幕；未登录也可匿名搜索试听，红心收藏保存在本地；MKA 可直接拖到 exe 打开；另有「分析」播放样式、音量均衡、歌曲过渡与音效 |
| 工具与扩展 | 运行库修复、驱动安装、蓝屏日志、时间校准、网络测速、应用管理 |
| 外观与背景 | 6 套 Minecraft 4K 默认壁纸、自动轮播、自定义背景图片（最多 12 张）、视频 / MR 背景、液态玻璃 |
| 文件搜索 | 类 Everything 的本地文件名即时搜索：MFT 索引、整盘 / 指定目录、按格式筛选、四种排序；关键词留空可浏览全部 |

动态壁纸中的 **GIF / HTML** 两种模式仍处于 BETA：GIF 通过置底透明窗口挂载到桌面壁纸层，HTML 由本地回环静态服务器提供页面与相对资源。多显示器、混合 DPI 等场景可能只覆盖主屏，详见 [壁纸文档](docs/wallpaper.md)。

## 下载

前往 [GitHub Releases](https://github.com/bobliu0121/neobox/releases) 或 [Gitee Releases](https://gitee.com/bobliu0121/neobox/releases) 下载最新便携版压缩包：

1. 解压到任意目录（路径建议使用纯英文，避免部分工具读取中文路径失败）。
2. 双击 `neobox.exe` 启动，按提示授予管理员权限。
3. 首次启动会在同目录创建配置与缓存，卸载时直接删除整个目录即可。
4. 便携版已内置 `resources\ffmpeg.exe`（含 dshow / gdigrab 采集与 libx264、AAC 编码），录制等功能无需另装 FFmpeg。

系统要求：Windows 10 1809+ / Windows 11（仅 x64），并满足以下运行库前提：

- **WebView2 Runtime**：Windows 11 与较新的 Windows 10 通常自带；旧版 Windows 10（如 1809 / 1903）若未自带，需先手动安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。
- **.NET Framework 4.8**：仅硬件传感器（`NeoBoxMonitor.exe`）需要。Windows 10 1903 及以上已内置；1809 及更早版本需自行安装 .NET Framework 4.8（可在应用内「运行库修复」中补齐）。

## 技术栈

- Tauri 2（Rust 后端，460+ IPC 命令）
- React 19 + Chakra UI + Vite 6
- TypeScript
- C# / .NET Framework 4.8（`monitor/` 硬件传感器辅助进程）
- 多语言：简体中文 / 繁体中文 / English

## 目录结构

```text
src/                 前端 React 应用（页面、组件、上下文、i18n）
src-tauri/           Tauri / Rust 后端与随包资源
  src/               后端模块
  nx-dl-engine/      独立下载引擎 crate
  resources/         运行时资源（驱动工具、词典等）
monitor/             C# 传感器监视器（NeoBoxMonitor.exe）
public/              前端静态资源（字体、图标、头像、预览图）
docs/                构建、架构与功能说明
scripts/             本地开发 / 发布辅助脚本
```

## 开发与构建

环境要求：Node.js 22+、Rust 1.77.2+、.NET SDK 8+（构建 `monitor/`）、WebView2 Runtime。

```bash
npm ci
npm run dev                 # 前端开发服务器（浏览器中带 Tauri mock）

# 完整发布构建
npm run build               # tsc + vite build
npm run build:monitor       # 构建 NeoBoxMonitor.exe
cd src-tauri
cargo build --release --features custom-protocol
```

生成可直接运行的便携目录：

```powershell
npm run build:portable
# 输出：artifacts\NeoBox-<version>-portable\ 与 artifacts\NeoBox-<version>-portable.zip
```

> Windows GNU 工具链下，源码路径与 `CARGO_HOME` 建议使用纯 ASCII 目录（例如 `C:\nexbox-src`、`C:\cargo-home`），否则 `windres` / `ring` 可能因中文路径失败。

更完整的依赖说明、工具链注意事项与打包流程见 [docs/BUILD.md](docs/BUILD.md)；目录职责与新增页面 / 命令的约定见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 更新

应用启动后会检查 [GitHub Releases](https://github.com/bobliu0121/neobox/releases) 中的最新版本（Gitee 镜像见 [Gitee Releases](https://gitee.com/bobliu0121/neobox/releases)）。当前正式版以便携压缩包发布，检测到新版本时会提示并打开 Release 页面。

## 文档

- [构建与打包](docs/BUILD.md)
- [架构与开发约定](docs/ARCHITECTURE.md)
- [功能文档索引](docs/README.md)
- [壁纸与动态壁纸](docs/wallpaper.md)
- [文件搜索](docs/search.md)
- [视频格式转换](docs/video-converter.md)
- [MKA 合成与播放](docs/mka.md)
- [音乐中心与播放器](docs/music-player.md)

## 致谢与许可

本项目源自 [NexBox](https://github.com/MuLiuSaMa/NexBox)（作者：MuLiuSaMa，同样以 **GPL-3.0** 协议发布），NeoBox 为其衍生分支，遵循 **GPL-3.0** 协议。本分支移除了游戏库、Steam / Epic、手机远程控制等模块，保留并持续维护硬件监控、系统优化与桌面工具。原作版权归原作者所有，本分支修改同样以 GPL-3.0 发布。

音乐模块的「分析」播放样式、音量均衡、歌曲过渡与音效功能（以及桌面壁纸模块）移植/改编自以下开源项目，相关版权与许可声明予以保留：

- [cloudy](https://github.com/nya-owo/cloudy)（nya-owo，**AGPL-3.0**）：音乐模块「分析」视图、音量均衡、歌曲过渡与音效 DSP 移植自 cloudy，已按 AGPL-3.0 保留声明；相关部分继续受 AGPL-3.0 约束。
- [幻梦桌面 LivePaper（zm）](https://github.com/defeatedperson/zm)（defeatedperson，**Apache-2.0**）：壁纸模块多屏、定时切换、视频封面/优化等底层实现改编自 zm。

详细文件清单与修改说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，各许可全文见 [licenses/](licenses/)（GPL-3.0 / Apache-2.0 / AGPL-3.0）。NeoBox 整体仍以 GPL-3.0 分发，亦可在「设置 → 关于 → 鸣谢 → 查看协议」查看。

许可证：[GPL-3.0](LICENSE)
