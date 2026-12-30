# 文档索引

| 文档 | 内容 |
| --- | --- |
| [BUILD.md](BUILD.md) | 环境要求、前端/监视器/Rust 构建、便携版、常见构建问题 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 前端/后端分层、多窗口、命令注册、资源解析、代码约定 |
| [disk-health-smart.md](disk-health-smart.md) | 磁盘健康（SMART）实现方案 |
| [memory-clean.md](memory-clean.md) | 内存清理功能说明 |
| [storage-clean.md](storage-clean.md) | 存储清理功能说明 |
| [overlay-panel.md](overlay-panel.md) | 悬浮窗功能说明 |
| [hidden-features.md](hidden-features.md) | 隐藏功能（Feature Flags）说明 |
| [music-player.md](music-player.md) | 音乐中心与播放器说明（含 cloudy 移植与许可说明） |
| [wallpaper.md](wallpaper.md) | 壁纸模块（桌面层多屏渲染、暂停/定时切换、视频封面/优化等，底层改编自 zm） |
| [search.md](search.md) | 文件搜索：MFT 索引、目录遍历回退、范围与格式筛选、空关键词浏览 |
| [video-converter.md](video-converter.md) | 视频转 GIF / 静态图、音轨提取的实现与限制 |
| [mka.md](mka.md) | MKA 合成（音频 + 字幕 + 封面）与音乐模块播放 |
| [nbmusic-format.md](nbmusic-format.md) | `.nbmusic` 容器格式、多声道/声道级字幕、内嵌字体与高潮定位设计（v1.0 后端与专用编辑页已实现） |

文档更新约定：功能改名、页面路由调整、构建命令变化时，同步更新对应文档；删除功能时删除对应文档，避免保留指向不存在模块的说明。
