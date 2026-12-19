use image::{GenericImageView, ImageEncoder};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::tag::Accessor;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize)]
pub struct MusicFile {
    pub name: String,
    pub path: String,
}

/// 本地导入歌曲的元信息（provider 为 "local"）
#[derive(Debug, Clone, Serialize, Default)]
pub struct LocalSongInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub extension: String,
    /// 标题（来自音频标签，可能为空）
    pub title: String,
    /// 艺术家（来自音频标签，可能为空）
    pub artist: String,
    /// 专辑（来自音频标签，可能为空）
    pub album: String,
    /// 时长（毫秒，来自音频属性）
    pub duration_ms: u64,
    /// 封面缓存文件绝对路径（可能为空）
    pub cover_path: String,
    /// 封面来源："embedded" 内嵌 / "folder" 同目录图片 / "none" 无
    pub cover_source: String,
    /// 是否存在同目录的同名歌词文件（.lrc 优先，回退 .txt）
    pub has_lyric: bool,
    /// 实际用于播放的文件路径（MKA 会解封装为缓存音频；其它格式与 path 相同）
    pub play_path: String,
    /// `.nbmusic` 歌单容器：打开时展开为多首歌曲顺序播放
    pub is_playlist: bool,
    /// 链接模式 `.nbmusic` 的平台身份（播放时按它实时取流/取词，前端也不再重复读文件）
    pub link: Option<crate::nbmusic::NbmusicLink>,
}

/// 封面缓存目录：应用缓存目录下的 covers 子目录
fn cover_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("无法获取应用缓存目录: {e}"))?
        .join("covers");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建封面缓存目录: {e}"))?;
    Ok(dir)
}

/// 播放缓存目录：MKA 解封装出的音频放在这里（应用缓存目录下的 playback 子目录）
pub(crate) fn play_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("无法获取应用缓存目录: {e}"))?
        .join("playback");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建播放缓存目录: {e}"))?;
    Ok(dir)
}

/// 稳定的 FNV-1a 64 位哈希：保证同一输入在多次进程运行中得到相同结果。
/// 不能用 DefaultHasher（随机种子导致跨会话 hash 变化、重启后缓存路径失效）。
fn stable_hash(s: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in s.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// 递归查找 ISO BMFF（MP4 / M4A / MOV）里的指定 box，返回载荷区间。
/// 只对容器 box 下钻，避开 mdat 等大块媒体数据。
fn find_mp4_box(data: &[u8], start: usize, end: usize, target: &[u8], depth: usize) -> Option<(usize, usize)> {
    if depth > 10 {
        return None;
    }
    let mut pos = start;
    while pos + 8 <= end {
        let size32 = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
        let typ = &data[pos + 4..pos + 8];
        let mut header = 8usize;
        let size = if size32 == 1 {
            if pos + 16 > end {
                break;
            }
            header = 16;
            u64::from_be_bytes([
                data[pos + 8], data[pos + 9], data[pos + 10], data[pos + 11],
                data[pos + 12], data[pos + 13], data[pos + 14], data[pos + 15],
            ]) as usize
        } else if size32 == 0 {
            end - pos
        } else {
            size32 as usize
        };
        if size < header || pos + size > end {
            break;
        }
        if typ == target {
            return Some((pos + header, pos + size));
        }
        let container = matches!(
            typ,
            b"moov" | b"udta" | b"meta" | b"ilst" | b"trak" | b"mdia" | b"minf" | b"stbl"
        );
        if container {
            // meta 是 full box：载荷前 4 字节是 version + flags
            let inner = if typ == b"meta" { pos + header + 4 } else { pos + header };
            if let Some(found) = find_mp4_box(data, inner, pos + size, target, depth + 1) {
                return Some(found);
            }
        }
        pos += size;
    }
    None
}

/// 从 MP4 / M4A / MOV 的 `moov/udta/meta/ilst/covr` 读取内嵌封面。
/// 只读取 moov 所在字节区间，不把整个视频文件载入内存。
fn read_mp4_cover_from_file(path: &Path) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let mut pos: u64 = 0;
    while pos + 8 <= file_len {
        file.seek(SeekFrom::Start(pos)).ok()?;
        let mut head = [0u8; 16];
        file.read_exact(&mut head[..8]).ok()?;
        let size32 = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
        let typ = [head[4], head[5], head[6], head[7]];
        let mut header = 8u64;
        let size = if size32 == 1 {
            file.read_exact(&mut head[8..16]).ok()?;
            header = 16;
            u64::from_be_bytes([head[8], head[9], head[10], head[11], head[12], head[13], head[14], head[15]])
        } else if size32 == 0 {
            file_len.saturating_sub(pos)
        } else {
            size32 as u64
        };
        if size < header || pos.saturating_add(size) > file_len {
            break;
        }
        if typ == *b"moov" {
            let mut buf = vec![0u8; size as usize];
            file.seek(SeekFrom::Start(pos)).ok()?;
            file.read_exact(&mut buf).ok()?;
            let (start, end) = find_mp4_box(&buf, 8, buf.len(), b"covr", 0)?;
            // covr 下是一个或多个 data atom，跳过 4 字节 data type + 4 字节 locale
            let (payload, payload_end) = find_mp4_box(&buf, start, end, b"data", 0)?;
            if payload_end <= payload + 8 {
                return None;
            }
            return Some(buf[payload + 8..payload_end].to_vec());
        }
        pos = pos.saturating_add(size);
    }
    None
}

/// 读取音频 / 视频容器中的内嵌封面，返回（原始图片字节，MIME）。
/// 优先 lofty（MP3 / FLAC / M4A / MP4 标签），失败时对 ISO BMFF 手工解析 covr。
fn read_embedded_cover_data(path: &Path) -> Option<(Vec<u8>, &'static str)> {
    if let Ok(tagged_file) = lofty::read_from_path(path) {
        for tag in tagged_file.tags() {
            for pic in tag.pictures() {
                let data = pic.data();
                if data.is_empty() || data.len() > COVER_INPUT_MAX_BYTES {
                    continue;
                }
                return Some((data.to_vec(), detect_image_mime(data)));
            }
        }
    }

    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(ext.as_str(), "mp4" | "m4a" | "m4v" | "mov") {
        if let Some(data) = read_mp4_cover_from_file(path) {
            if !data.is_empty() && data.len() <= COVER_INPUT_MAX_BYTES {
                return Some((data.clone(), detect_image_mime(&data)));
            }
        }
    }
    None
}

/// 把压缩后的封面数据写入缓存目录，返回文件绝对路径。
/// 文件已存在且长度一致时跳过写入直接返回路径，支持重复导入去重；
/// 长度不一致视为半截/损坏文件，覆盖重写以自修复。
fn save_cover_file(cache_dir: &Path, id: &str, data: &[u8], mime: &str) -> String {
    if data.is_empty() {
        return String::new();
    }
    let ext = match mime {
        "image/png" => "png",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/webp" => "webp",
        "image/avif" => "avif",
        _ => "jpg",
    };
    let name = format!("{:016x}.{}", stable_hash(id), ext);
    let file_path = cache_dir.join(&name);
    let intact = std::fs::metadata(&file_path)
        .map(|meta| meta.len() == data.len() as u64)
        .unwrap_or(false);
    if !intact {
        let _ = std::fs::write(&file_path, data);
    }
    file_path.to_string_lossy().to_string()
}

/// 链接模式 `.nbmusic` 的封面缓存。
///
/// 这类容器里没有 Attachments，封面只能按 NBMUSIC_LINK 里的平台封面地址下载。
/// 下载一次后按普通封面缓存落盘（文件名仍用歌曲 id 的稳定哈希），
/// 这样列表/悬浮歌词/桌面歌词都直接读本地文件：既不用每次打开都走网络，
/// 也避免 WebView 直连 CDN 被防盗链挡掉（这就是「封面加载不出来」的直接原因）。
fn link_cover_to_cache(raw_path: &str, id: &str, cache_dir: &Path) -> Option<String> {
    // 已缓存过就直接复用，不再发请求
    let name = format!("{:016x}", stable_hash(id));
    for ext in ["jpg", "png", "webp", "gif", "bmp", "avif"] {
        let candidate = cache_dir.join(format!("{name}.{ext}"));
        if std::fs::metadata(&candidate)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
        {
            return Some(candidate.to_string_lossy().to_string());
        }
    }

    let link = crate::nbmusic::read_link(raw_path)?;
    let mut target = link.cover_url?.trim().to_string();
    if target.is_empty() {
        return None;
    }
    // 网易云封面原图常有数 MB：带尺寸参数让 CDN 直接返回缩图（与 SMTC 一致）
    if target.contains("music.126.net/") && !target.contains('?') {
        target.push_str("?param=600y600");
    }
    let referer = if target.contains("kugou.com") {
        "https://www.kugou.com/"
    } else if target.contains("migu.cn") {
        "https://music.migu.cn/"
    } else if target.contains("qq.com") || target.contains("qpic.cn") || target.contains("gtimg.cn") {
        "https://y.qq.com/"
    } else {
        "https://music.163.com/"
    };

    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .ok()?;
    let resp = client
        .get(&target)
        .header("User-Agent", "Mozilla/5.0")
        .header("Referer", referer)
        .send()
        .ok()?;
    if !resp.status().is_success() {
        log::warn!("[Music] 链接封面下载失败 status={} url={target}", resp.status());
        return None;
    }
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("image/jpeg")
        .split(';')
        .next()
        .unwrap_or("image/jpeg")
        .trim()
        .to_string();
    // 平台返回错误页/JSON 时不要写进封面缓存
    if mime.starts_with("text/") || mime.contains("json") || mime.contains("xml") {
        log::warn!("[Music] 链接封面返回非图片 {mime}，忽略: {target}");
        return None;
    }
    let data = resp.bytes().ok()?.to_vec();
    if data.is_empty() {
        return None;
    }
    let (data, mime) = downscale_cover(&data, &mime);
    let path = save_cover_file(cache_dir, id, &data, &mime);
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

/// 常见的同目录专辑封面文件名（小写）
const FOLDER_COVER_NAMES: [&str; 8] = [
    "cover.jpg", "folder.jpg", "album.jpg", "front.jpg",
    "cover.png", "folder.png", "album.png", "front.png",
];

/// 在某个目录下查找同目录封面图片，写入封面缓存并返回缓存文件路径。
/// 优先固定封面名（cover/folder/album/front），其次返回空字符串表示无同目录通用封面。
/// 缓存 key 使用目录路径，同一目录的歌曲共享同一张通用封面缓存文件。
fn find_folder_generic_cover(dir: &Path, cache_dir: &Path) -> String {
    let key = dir.to_string_lossy().to_string();
    for name in FOLDER_COVER_NAMES {
        let candidate = dir.join(name);
        if candidate.is_file() {
            let cover = save_cover_from_file(cache_dir, &key, &candidate);
            if !cover.is_empty() {
                return cover;
            }
        }
    }
    String::new()
}

/// 从音频文件提取封面并写入缓存目录：内嵌封面优先，回退同目录图片。
/// 返回 (cover_path, cover_source)。
///
/// `folder_cover_cache`：同目录通用封面缓存（目录 → 封面缓存文件路径），避免对同一目录下
/// 的每首歌重复做磁盘探测与写入，大幅减少大文件夹导入时的重复 I/O。
/// `cache_dir`：封面缓存目录；为 None 时降级为不提取封面（不阻塞主流程）。
fn extract_song_cover(
    path: &Path,
    folder_cover_cache: &mut HashMap<PathBuf, String>,
    cache_dir: Option<&Path>,
    id: &str,
) -> (String, String) {
    let mut cover_path = String::new();
    let mut cover_source = "none".to_string();

    // NBMusic 的封面在 Matroska Attachments 中，lofty 不可靠，且不应回退到同目录图片。
    let is_nbmusic = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case("nbmusic"))
        .unwrap_or(false);
    if is_nbmusic {
        if let Some(cache_dir) = cache_dir {
            if let Some(cover) = crate::nbmusic::extract_cover_to_cache(
                &path.to_string_lossy(),
                cache_dir,
                id,
            ) {
                return (cover, "embedded".to_string());
            }
            // 链接模式没有内嵌封面：按 NBMUSIC_LINK 的平台封面地址重新下载，
            // 让「封面缓存被清理后的自愈」也能把封面找回来。
            if let Some(cover) = link_cover_to_cache(&path.to_string_lossy(), id, cache_dir) {
                return (cover, "link".to_string());
            }
        }
        return (cover_path, cover_source);
    }

    // 1. 内嵌封面：lofty 优先，MP4/M4A/MOV 回退到手工解析 covr。
    // 注意：必须先压缩再判结果——高清内嵌封面（无损 FLAC 常见 >1MB）压缩后仅数十 KB，
    // 若先按原始字节拦截会导致大封面全部丢失（历史上 >1MB 封面不显示即此因）。
    if let Some((data, mime)) = read_embedded_cover_data(path) {
        let (data, mime) = downscale_cover(&data, mime);
        if let Some(cache_dir) = cache_dir {
            cover_path = save_cover_file(cache_dir, id, &data, &mime);
        }
        if !cover_path.is_empty() {
            cover_source = "embedded".to_string();
        }
    }

    // 2. 兜底：音频没有内嵌封面时，尝试读取同目录的封面图片文件
    // 顺序：固定封面名（cover/folder/album/front）→ 与音频同名的图片
    if cover_path.is_empty() {
        if let (Some(dir), Some(cache_dir)) = (path.parent(), cache_dir) {
            // 2.1 通用固定封面：先查缓存，未命中才探测并写入缓存
            if !folder_cover_cache.contains_key(dir) {
                let cached = find_folder_generic_cover(dir, cache_dir);
                folder_cover_cache.insert(dir.to_path_buf(), cached);
            }
            let generic = folder_cover_cache.get(dir).cloned().unwrap_or_default();
            if !generic.is_empty() {
                cover_path = generic;
                cover_source = "folder".to_string();
            } else {
                // 2.2 与音频同名的图片（每首歌不同，用完整路径做缓存 key）
                if let Some(stem) = path.file_stem().and_then(|v| v.to_str()) {
                    for ext in ["jpg", "png", "jpeg", "webp", "bmp"] {
                        let candidate = dir.join(format!("{stem}.{ext}"));
                        if candidate.is_file() {
                            cover_path = save_cover_from_file(cache_dir, &candidate.to_string_lossy(), &candidate);
                            if !cover_path.is_empty() {
                                cover_source = "folder".to_string();
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    (cover_path, cover_source)
}

/// 读取单个音频文件的内嵌元数据（标题/艺术家/专辑/时长/封面）
/// 返回 (title, artist, album, duration_ms, cover_path, cover_source)
fn read_audio_metadata(
    path: &Path,
    folder_cover_cache: &mut HashMap<PathBuf, String>,
    cache_dir: Option<&Path>,
    id: &str,
) -> (String, String, String, u64, String, String) {
    let (mut title, mut artist, mut album) = (String::new(), String::new(), String::new());
    let mut duration_ms: u64 = 0;

    if let Ok(tagged_file) = lofty::read_from_path(path) {
        // 时长（秒 → 毫秒）
        let secs = tagged_file.properties().duration().as_secs();
        duration_ms = secs.saturating_mul(1000);

        // 标签字段：优先主标签，回退到第一个标签
        let tag = tagged_file.primary_tag().or_else(|| tagged_file.first_tag());
        if let Some(tag) = tag {
            title = tag.title().map(|v| v.to_string()).unwrap_or_default();
            artist = tag.artist().map(|v| v.to_string()).unwrap_or_default();
            album = tag.album().map(|v| v.to_string()).unwrap_or_default();
        }
    }

    let (cover_path, cover_source) = extract_song_cover(path, folder_cover_cache, cache_dir, id);

    log::debug!(
        "local music metadata: title={title:?} artist={artist:?} album={album:?} dur={duration_ms}ms cover_source={cover_source} cover_path={cover_path:?}",
    );

    (title, artist, album, duration_ms, cover_path, cover_source)
}

/// 支持的本地音频扩展名
pub const SUPPORTED_AUDIO_EXTENSIONS: [&str; 13] = [
    "mp3", "wav", "ogg", "m4a", "flac", "aac", "opus", "wma", "aiff", "ape", "oga", "mka", "nbmusic",
];

/// 检查某个扩展名是否受支持（传入时已去掉点号并小写）
fn is_supported_extension(ext: &str) -> bool {
    SUPPORTED_AUDIO_EXTENSIONS.iter().any(|item| *item == ext)
}

/// 通过图片数据的 magic bytes 判断 MIME 类型，比标签声明的 MIME 更可靠
fn detect_image_mime(data: &[u8]) -> &'static str {
    if data.len() >= 8 && data[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        "image/png"
    } else if data.len() >= 3 && data[..3] == [0xFF, 0xD8, 0xFF] {
        "image/jpeg"
    } else if data.len() >= 6 && (&data[..6] == b"GIF87a" || &data[..6] == b"GIF89a") {
        "image/gif"
    } else if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        "image/webp"
    } else if data.len() >= 2 && data[..2] == [0x42, 0x4D] {
        "image/bmp"
    } else if data.len() >= 12 && &data[..12] == b"AVIF" {
        "image/avif"
    } else {
        // 无法识别时回退到标签声明的类型
        "image/jpeg"
    }
}

/// 压缩封面：最大边 COVER_MAX_PX，输出 JPEG（PNG 源输出 PNG 保留透明）。
/// 数据 ≤ COVER_MIN_BYTES、尺寸已足够小、或解码/编码失败时原样返回（仅大小阈值保护）。
/// 返回压缩后的 (数据, mime)。
const COVER_MAX_PX: u32 = 256;
const COVER_MIN_BYTES: usize = 64 * 1024;
/// 封面进入解码前的硬上限：仅防御极端异常数据（如损坏的超大图片），
/// 正常高清内嵌封面（通常 ≤ 几 MB）不受影响。
const COVER_INPUT_MAX_BYTES: usize = 16 * 1024 * 1024;

fn downscale_cover(data: &[u8], mime: &str) -> (Vec<u8>, String) {
    if data.len() <= COVER_MIN_BYTES {
        return (data.to_vec(), mime.to_string());
    }
    let format = match mime {
        "image/png" => image::ImageFormat::Png,
        _ => image::ImageFormat::Jpeg,
    };
    let img = match image::load_from_memory_with_format(data, format) {
        Ok(img) => img,
        Err(_) => return (data.to_vec(), mime.to_string()),
    };
    let (w, h) = img.dimensions();
    let max = w.max(h);
    if max <= COVER_MAX_PX {
        return (data.to_vec(), mime.to_string());
    }
    let scale = COVER_MAX_PX as f32 / max as f32;
    let nw = ((w as f32) * scale).round().max(1.0) as u32;
    let nh = ((h as f32) * scale).round().max(1.0) as u32;
    let resized = img.resize(nw, nh, image::imageops::FilterType::Triangle);
    let mut out = Vec::new();
    let out_mime = if mime == "image/png" {
        let mut w = std::io::Cursor::new(&mut out);
        image::codecs::png::PngEncoder::new(&mut w)
            .write_image(resized.as_bytes(), resized.width(), resized.height(), resized.color().into())
            .map_err(|_| ())
            .map(|_| "image/png")
    } else {
        let mut w = std::io::Cursor::new(&mut out);
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut w, 80)
            .write_image(resized.as_bytes(), resized.width(), resized.height(), resized.color().into())
            .map_err(|_| ())
            .map(|_| "image/jpeg")
    };
    match out_mime {
        Ok(m) if !out.is_empty() => (out, m.to_string()),
        _ => (data.to_vec(), mime.to_string()),
    }
}

/// 将图片文件压缩后写入封面缓存，返回缓存文件绝对路径。
/// 用 `cache_key` 生成缓存文件名（同一目录通用封面用目录路径，同名封面用图片完整路径）。
fn save_cover_from_file(cache_dir: &Path, cache_key: &str, path: &Path) -> String {
    let mime = match path
        .extension()
        .and_then(|v| v.to_str())
        .map(|v| v.to_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    };
    match std::fs::read(path) {
        // 先压缩再写入（与内嵌封面一致）；仅拦截空文件与极端异常的巨型图片
        Ok(data) if !data.is_empty() && data.len() <= COVER_INPUT_MAX_BYTES => {
            let (data, mime) = downscale_cover(&data, mime);
            save_cover_file(cache_dir, cache_key, &data, &mime)
        }
        _ => String::new(),
    }
}

#[tauri::command]
pub async fn get_music_files() -> Result<Vec<MusicFile>, String> {
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let music_dir = cwd.join("public").join("music");

    if !music_dir.exists() {
        return Ok(Vec::new());
    }

    let mut files = Vec::new();

    let entries = std::fs::read_dir(&music_dir).map_err(|error| error.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }

        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_lowercase())
            .unwrap_or_default();

        if !is_supported_extension(&extension) {
            continue;
        }

        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .map(|value| value.to_string())
            .unwrap_or_default();

        if name.is_empty() {
            continue;
        }

        files.push(MusicFile {
            name: name.clone(),
            path: format!("music/{name}"),
        });
    }

    files.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
    Ok(files)
}

/// Matroska 系容器（MKA / NBMusic）播放缓存键：路径 + 大小 + 修改时间，文件变化后自动失效。
pub(crate) fn playback_cache_key(path: &Path, id: &str) -> String {
    let size = std::fs::metadata(path)
        .map(|meta| meta.len())
        .unwrap_or(0);
    let mtime = std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let kind = if path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case("nbmusic"))
        .unwrap_or(false)
    {
        "nbmusic"
    } else {
        "mka"
    };
    format!("{:016x}", stable_hash(&format!("{id}|{size}|{mtime}|{kind}")))
}

/// 从 Matroska 系容器中解出可播放音频：MKA → matroska，NBMusic → nbmusic。
fn extract_container_audio(
    extension: &str,
    raw_path: &str,
    play_dir: &Path,
    cache_key: &str,
) -> Result<(String, Option<String>, u64), String> {
    if extension == "nbmusic" {
        crate::nbmusic::extract_playable_audio(raw_path, play_dir, cache_key)
    } else {
        crate::matroska::extract_playable_audio(raw_path, play_dir, cache_key)
    }
}

/// 从 Matroska 系容器读取内嵌字幕并转为播放器歌词（LRC + 逐字 YRC）。
fn container_lyrics_from_path(
    extension: &str,
    path: &str,
) -> Result<crate::music_api::models::Lyrics, String> {
    if extension == "nbmusic" {
        crate::nbmusic::subtitle_lyrics_from_path(path)
    } else {
        Ok(crate::music_api::models::Lyrics {
            lyric: crate::matroska::subtitle_lrc_from_path(path)?,
            ..Default::default()
        })
    }
}

/// 读取单个音频文件的元信息并组装成 LocalSongInfo（供并行导入使用）。
fn build_local_song_info(
    raw_path: &str,
    folder_cover_cache: &mut HashMap<PathBuf, String>,
    cache_dir: Option<&Path>,
    play_cache_dir: Option<&Path>,
) -> Option<LocalSongInfo> {
    let path = Path::new(raw_path);
    if !path.is_file() {
        return None;
    }

    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_lowercase())
        .unwrap_or_default();

    if !is_supported_extension(&extension) {
        return None;
    }

    let name = path
        .file_stem()
        .and_then(|value| value.to_str())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            path.file_name()
                .and_then(|value| value.to_str())
                .map(|value| value.to_string())
                .unwrap_or_default()
        });

    let size = std::fs::metadata(&path)
        .map(|meta| meta.len())
        .unwrap_or(0);

    // 以绝对路径作为唯一 id，确保不同位置的同名文件可区分
    let id = match std::fs::canonicalize(path) {
        Ok(canon) => canon.to_string_lossy().to_string(),
        Err(_) => raw_path.to_string(),
    };

    // 读取内嵌元数据（标题/艺术家/专辑/时长/封面）
    let (mut title, mut artist, mut album, mut duration_ms, mut cover_path, mut cover_source) =
        read_audio_metadata(path, folder_cover_cache, cache_dir, &id);

    // MKA / NBMusic：Matroska 系列容器无法被 WebView 直接播放，也不被 lofty 识别；
    // 解封装出音轨写入缓存，播放时使用缓存文件。
    let mut play_path = raw_path.to_string();
    let mut has_lyric = find_local_lyric_path(path).is_some();
    let mut is_playlist = false;
    // 链接模式 `.nbmusic` 的平台身份（容器里没有音频/封面/字幕，全靠它补齐）
    let mut link: Option<crate::nbmusic::NbmusicLink> = None;
    if extension == "mka" || extension == "nbmusic" {
        // lofty 对 Matroska 的 pictures() 不可靠：读不到内嵌 cover 时会错误地
        // 走文件夹兜底，把同目录下的图片当成封面。对于这类容器一律清空 lofty 结果，
        // 只信任自己的 demux / probe 结果。
        cover_path.clear();
        cover_source.clear();

        if extension == "nbmusic" {
            // 旧版本会在 `.nbmusic` 同目录留下 `xxx.nbmusic_cover.jpg` 之类的封面文件；
            // 每次导入/打开顺手清掉，保证源目录只剩用户自己的文件。
            crate::nbmusic::cleanup_stray_cover_files(raw_path);
            is_playlist = crate::nbmusic::is_playlist_container(raw_path);
            // 一次解析同时取基础元信息与在线链接（链接模式：容器没有音频，时长只在 link 里）
            if let Ok((nb_title, nb_artist, nb_album, nb_duration, nb_link)) =
                crate::nbmusic::read_basic_metadata_with_link(raw_path)
            {
                if title.trim().is_empty() {
                    title = nb_title;
                }
                if artist.trim().is_empty() {
                    artist = nb_artist;
                }
                if album.trim().is_empty() {
                    album = nb_album;
                }
                if duration_ms == 0 {
                    duration_ms = nb_duration;
                }
                link = nb_link;
            }
        }

        // 歌单容器本身没有音频，播放时展开为多首歌曲；导入阶段不做解封装/缓存
        let effective_play_dir = if is_playlist { None } else { play_cache_dir };
        if let Some(play_dir) = effective_play_dir {
            let cache_key = playback_cache_key(path, &id);
            // 歌词缓存与播放器读取保持一致：`.nbmusic` 是内含行级 LRC + 逐字 YRC 的
            // v4 JSON，旧版 v3 LRC 丢掉了逐字时间；`.mka` 仍是行级 v2 LRC。
            let lyric_cache_name = if extension == "nbmusic" {
                "lyrics-v4.json"
            } else {
                "lyrics-v2.lrc"
            };
            // `.nbmusic` 的双轨工程必须使用合成后的立体声缓存；旧版单轨缓存
            // （{key}.mp3 等）不能再直接复用，否则会继续只播一条音轨、只显示一条字幕。
            let mut cached = None;
            if extension == "nbmusic" {
                // 只有显式声明双声道的工程才用混音缓存；普通多音轨用单轨缓存，
                // 否则会把原唱/伴奏这类工程错当成左右声道混音。
                let exts: &[&str] = if crate::nbmusic::is_dual_project(raw_path) {
                    &["stereo.m4a", "stereo.wav"]
                } else {
                    &["m4a", "aac", "mp3", "flac", "wav"]
                };
                for ext in exts {
                    let candidate = play_dir.join(format!("{cache_key}.{ext}"));
                    if candidate.is_file() {
                        cached = Some(candidate.to_string_lossy().to_string());
                        break;
                    }
                }
            } else {
                for ext in ["m4a", "aac", "mp3", "flac", "wav"] {
                    let candidate = play_dir.join(format!("{cache_key}.{ext}"));
                    if candidate.is_file() {
                        cached = Some(candidate.to_string_lossy().to_string());
                        break;
                    }
                }
            }
            match cached {
                Some(cached_path) => {
                    play_path = cached_path;
                    if play_dir.join(format!("{cache_key}.{lyric_cache_name}")).is_file() {
                        has_lyric = true;
                    }
                    // 缓存封面可能因清理工具缺失，重新解封装一次以提取封面。
                    // `.nbmusic` 的封面缓存在系统临时目录（%TEMP%），单独查找。
                    let mut cover_found = false;
                    let mut cover_dirs: Vec<PathBuf> = vec![play_dir.to_path_buf()];
                    if extension == "nbmusic" {
                        cover_dirs.push(crate::nbmusic::cover_cache_dir());
                    }
                    'cover: for dir in &cover_dirs {
                        for ext in ["jpg", "png", "webp", "gif"] {
                            let candidate = dir.join(format!("{cache_key}_cover.{ext}"));
                            if candidate.is_file() {
                                cover_path = candidate.to_string_lossy().to_string();
                                cover_source = "embedded".to_string();
                                cover_found = true;
                                break 'cover;
                            }
                        }
                    }
                    if !cover_found {
                        if extension == "nbmusic" {
                            // 封面缓存被清理时只读标签/附件取封面，避免为了封面再整份解封装 + 重写音频
                            if let Some(cover) =
                                crate::nbmusic::extract_cover_to_cache(raw_path, play_dir, &cache_key)
                            {
                                cover_path = cover;
                                cover_source = "embedded".to_string();
                            }
                        } else {
                            match extract_container_audio(&extension, raw_path, play_dir, &cache_key) {
                                Ok((_, container_cover, container_duration)) => {
                                    if duration_ms == 0 && container_duration > 0 {
                                        duration_ms = container_duration;
                                    }
                                    if let Some(container_cover) = container_cover {
                                        cover_path = container_cover;
                                        cover_source = "embedded".to_string();
                                    }
                                }
                                Err(error) => {
                                    log::warn!(
                                        "[Music] 重新提取容器封面失败 {}: {error}",
                                        path.display()
                                    );
                                }
                            }
                        }
                    }
                }
                None => match extract_container_audio(&extension, raw_path, play_dir, &cache_key) {
                    Ok((cached_path, container_cover, container_duration)) => {
                        play_path = cached_path;
                        // 缓存名按格式区分（`.nbmusic` 是 lyrics-v4.json，含逐字 YRC），
                        // 这里以前写死 v2，导致新保存的 `.nbmusic` 首次导入被判成「没有歌词」，
                        // 歌词面板要等播放时自愈一轮才出现。
                        if play_dir.join(format!("{cache_key}.{lyric_cache_name}")).is_file() {
                            has_lyric = true;
                        }
                        if duration_ms == 0 && container_duration > 0 {
                            duration_ms = container_duration;
                        }
                        if let Some(container_cover) = container_cover {
                            cover_path = container_cover;
                            cover_source = "embedded".to_string();
                        }
                    }
                    Err(error) => {
                        log::warn!("[Music] 解析容器失败 {}: {error}", path.display());
                        // 在线链接模式的 `.nbmusic` 没有音频轨，音频提取必然失败；
                        // 封面与歌词仍在容器里，单独兜底提取，避免本地列表丢封面。
                        if extension == "nbmusic" {
                            if let Some(cover) =
                                crate::nbmusic::extract_cover_to_cache(raw_path, play_dir, &cache_key)
                            {
                                cover_path = cover;
                                cover_source = "embedded".to_string();
                            }
                        }
                    }
                },
            }
        }
    }

    // 链接模式 `.nbmusic`：容器里没有音频轨（也不需要），但时长与封面必须从
    // NBMUSIC_LINK 补齐——否则列表里既没有封面，时长也是 0，播放条一开就跳。
    // 封面只在这里下载一次并落缓存，后续打开列表/歌词页都读本地文件。
    if let Some(nb_link) = link.as_ref() {
        if duration_ms == 0 {
            duration_ms = nb_link.duration_ms.unwrap_or(0);
        }
        if cover_path.trim().is_empty() {
            if let Some(cache_dir) = cache_dir {
                if let Some(cover) = link_cover_to_cache(raw_path, &id, cache_dir) {
                    cover_path = cover;
                    cover_source = "link".to_string();
                }
            }
        }
    }

    Some(LocalSongInfo {
        id,
        name,
        path: raw_path.to_string(),
        size,
        extension,
        title,
        artist,
        album,
        duration_ms,
        cover_path,
        cover_source,
        // 是否存在歌词：同目录 .lrc/.txt，或 MKA 内嵌字幕
        has_lyric,
        play_path,
        is_playlist,
        link,
    })
}

/// 导入本地音频文件，返回所有歌曲的元信息数组。
/// 不复制文件，仅校验扩展名与存在性、读取元数据，并把封面压缩写入应用缓存目录。
///
/// 采用多线程并行解析 + mpsc 通道收集结果；封面只返回缓存文件路径（小字符串），
/// 避免超大 base64 payload 经 IPC 传输导致前端卡顿。
#[tauri::command]
pub async fn import_local_music(app: AppHandle, paths: Vec<String>) -> Result<Vec<LocalSongInfo>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }

    // 封面缓存目录；获取失败时降级为不提取封面（不阻塞导入主流程）
    let cache_dir = cover_cache_dir(&app).ok();
    // MKA 播放缓存目录
    let play_dir = play_cache_dir(&app).ok();

    // 共享的同目录封面缓存：目录 → 封面缓存文件路径
    let folder_cover_cache: Arc<Mutex<HashMap<PathBuf, String>>> =
        Arc::new(Mutex::new(HashMap::new()));
    // 并行 worker 数量：使用 CPU 最大可用线程（含超线程），尽量缩短导入耗时
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let total = paths.len();
    // 进度计数（仅用于日志，避免高频输出）
    let done = std::sync::atomic::AtomicUsize::new(0);

    let infos: Vec<LocalSongInfo> = std::thread::scope(|scope| {
        let (tx, rx) = std::sync::mpsc::channel::<LocalSongInfo>();
        // 将路径分片分配给各 worker，worker 解析后通过通道发送
        let chunk_size = (total + workers - 1) / workers;
        for chunk in paths.chunks(chunk_size) {
            let chunk = chunk.to_vec();
            let tx = tx.clone();
            let folder_cover_cache = Arc::clone(&folder_cover_cache);
            let cache_dir = cache_dir.as_deref();
            let play_dir = play_dir.as_deref();
            let done = &done;
            scope.spawn(move || {
                let mut local_cache = HashMap::new();
                for raw_path in chunk {
                    if let Some(info) =
                        build_local_song_info(&raw_path, &mut local_cache, cache_dir, play_dir)
                    {
                        let _ = tx.send(info);
                    }
                    let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                    if n % 50 == 0 || n == total {
                        log::info!("[Music] 本地导入进度 {n}/{total}");
                    }
                }
                // 合并该 worker 的同目录封面缓存
                {
                    let mut cache = folder_cover_cache.lock().unwrap();
                    for (dir, cover) in local_cache {
                        if !cover.is_empty() {
                            cache.entry(dir).or_insert(cover);
                        }
                    }
                }
            });
        }
        drop(tx); // 释放本线程的发送端，当所有 worker 结束后 rx 结束

        // 命令线程：收集全部解析结果
        let mut result: Vec<LocalSongInfo> = Vec::with_capacity(total);
        for info in rx {
            result.push(info);
        }
        result
    });

    Ok(infos)
}

/// 收集文件夹下受支持的音频文件路径。
/// `recursive` 为 false 时只收集当前目录，不进入子文件夹。
fn collect_audio_files(dir: &std::path::Path, out: &mut Vec<String>, recursive: bool) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if recursive {
                collect_audio_files(&path, out, true);
            }
        } else if path.is_file() {
            let ext = path
                .extension()
                .and_then(|value| value.to_str())
                .map(|value| value.to_lowercase())
                .unwrap_or_default();
            if is_supported_extension(&ext) {
                out.push(path.to_string_lossy().to_string());
            }
        }
    }
}

/// 导入文件夹下的音频文件。
/// `recursive` 缺省为 true（兼容旧调用）；false 时仅导入当前文件夹。
#[tauri::command]
pub async fn import_local_music_folder(
    app: AppHandle,
    folder: String,
    recursive: Option<bool>,
) -> Result<Vec<LocalSongInfo>, String> {
    let mut paths = Vec::new();
    collect_audio_files(
        Path::new(&folder),
        &mut paths,
        recursive.unwrap_or(true),
    );
    import_local_music(app, paths).await
}

/// 查找与音频同目录的同名歌词文件：.lrc 优先，回退 .txt。
/// 返回命中的歌词文件路径；未找到返回 None。
fn find_local_lyric_path(audio_path: &Path) -> Option<PathBuf> {
    let dir = audio_path.parent()?;
    let stem = audio_path.file_stem()?.to_str()?;
    for ext in ["lrc", "txt"] {
        let candidate = dir.join(format!("{stem}.{ext}"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// 读取本地音频文件的歌词。
/// 优先级：同目录同名 .lrc → 同名 .txt → MKA/NBMusic 内嵌字幕。
/// 返回 LRC 行级歌词 + YRC 逐字歌词（`.nbmusic` 字幕轨带 chars 逐字时间时），
/// 不存在时返回空歌词。
#[tauri::command]
pub async fn get_local_lyric(
    app: AppHandle,
    path: String,
) -> Result<crate::music_api::models::Lyrics, String> {
    let audio_path = std::path::Path::new(&path);
    if let Some(candidate) = find_local_lyric_path(audio_path) {
        return Ok(crate::music_api::models::Lyrics {
            lyric: std::fs::read_to_string(&candidate).unwrap_or_default(),
            ..Default::default()
        });
    }

    let extension = audio_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    if extension != "mka" && extension != "nbmusic" {
        return Ok(crate::music_api::models::Lyrics::default());
    }

    // MKA / NBMusic：优先读取导入时写好的歌词缓存，避免每次切歌都解析整个容器。
    // 缓存改为 v4 JSON：旧版 v3 只存了行级 LRC，会把逐字时间丢掉。
    if let Ok(play_dir) = play_cache_dir(&app) {
        let id = std::fs::canonicalize(audio_path)
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_else(|_| path.clone());
        let cache_key = playback_cache_key(audio_path, &id);
        let cache_name = format!("{cache_key}.lyrics-v4.json");
        let cached = play_dir.join(cache_name);
        if cached.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&cached) {
                if let Ok(lyrics) =
                    serde_json::from_str::<crate::music_api::models::Lyrics>(&raw)
                {
                    return Ok(lyrics);
                }
            }
        }
        let lyrics = container_lyrics_from_path(&extension, &path)?;
        if !lyrics.lyric.is_empty() || lyrics.yrc.as_deref().map(|v| !v.is_empty()).unwrap_or(false)
        {
            if let Ok(json) = serde_json::to_string(&lyrics) {
                let _ = std::fs::write(&cached, json);
            }
        }
        return Ok(lyrics);
    }

    container_lyrics_from_path(&extension, &path)
}

/// 封面自愈检查请求项：id 为歌曲唯一标识（决定缓存文件名），path 为音频绝对路径，
/// cover_path 为当前持久化的封面缓存路径（可能为空或已失效）。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct LocalCoverCheckItem {
    pub id: String,
    pub path: String,
    #[serde(default)]
    pub cover_path: String,
}

/// 封面自愈结果：返回需要更新的歌曲及其重新提取后的封面信息
#[derive(Debug, Clone, Serialize)]
pub struct CoverRepairInfo {
    pub id: String,
    pub cover_path: String,
    pub cover_source: String,
}

/// 校验本地歌曲封面缓存完整性并自愈：封面缓存文件被清除（清缓存/存储感知/磁盘清理工具等）
/// 后，歌库里持久化的封面路径会指向不存在的文件；本命令对失效的歌曲从音频文件重新提取封面
/// 并回填缓存。仅返回发生变化的条目（缓存完好或音频本体已丢失的歌曲不会出现在结果中）。
#[tauri::command]
pub async fn verify_local_covers(
    app: AppHandle,
    songs: Vec<LocalCoverCheckItem>,
) -> Result<Vec<CoverRepairInfo>, String> {
    if songs.is_empty() {
        return Ok(Vec::new());
    }
    let cache_dir = cover_cache_dir(&app).ok();

    // 过滤出真正需要处理的：无封面路径，或缓存文件已不存在
    let pending: Vec<&LocalCoverCheckItem> = songs
        .iter()
        .filter(|item| item.cover_path.is_empty() || !Path::new(&item.cover_path).is_file())
        .collect();
    let total = pending.len();
    if total == 0 {
        return Ok(Vec::new());
    }

    // 与导入一致的多线程并行解析，避免大歌库修复时长时间阻塞
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let folder_cover_cache: Arc<Mutex<HashMap<PathBuf, String>>> =
        Arc::new(Mutex::new(HashMap::new()));

    let repairs: Vec<CoverRepairInfo> = std::thread::scope(|scope| {
        let (tx, rx) = std::sync::mpsc::channel::<CoverRepairInfo>();
        let chunk_size = (total + workers - 1) / workers;
        for chunk in pending.chunks(chunk_size) {
            let tx = tx.clone();
            let folder_cover_cache = Arc::clone(&folder_cover_cache);
            let cache_dir = cache_dir.as_deref();
            scope.spawn(move || {
                let mut local_cache = HashMap::new();
                for item in chunk {
                    let path = Path::new(&item.path);
                    // 音频本体不在（移动盘未挂载/文件被删）：跳过，保留原状待下次检查
                    if !path.is_file() {
                        continue;
                    }
                    let extension = path
                        .extension()
                        .and_then(|v| v.to_str())
                        .map(|v| v.to_lowercase())
                        .unwrap_or_default();
                    if !is_supported_extension(&extension) {
                        continue;
                    }
                    let (cover_path, cover_source) =
                        extract_song_cover(path, &mut local_cache, cache_dir, &item.id);
                    let _ = tx.send(CoverRepairInfo {
                        id: item.id.clone(),
                        cover_path,
                        cover_source,
                    });
                }
                // 合并该 worker 的同目录封面缓存
                {
                    let mut cache = folder_cover_cache.lock().unwrap();
                    for (dir, cover) in local_cache {
                        if !cover.is_empty() {
                            cache.entry(dir).or_insert(cover);
                        }
                    }
                }
            });
        }
        drop(tx); // 释放本线程的发送端，当所有 worker 结束后 rx 结束

        rx.iter().collect()
    });

    log::info!(
        "[Music] 封面自愈完成：失效 {} 首，成功重提取 {} 首",
        total,
        repairs.iter().filter(|r| !r.cover_path.is_empty()).count()
    );
    Ok(repairs)
}

/// 删除指定的封面缓存文件（移除歌曲/清空歌库时同步清理孤儿封面）。
/// 仅允许删除封面缓存目录内的文件，防止误删其他路径。
#[tauri::command]
pub async fn delete_cover_cache_files(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    let cache_dir = cover_cache_dir(&app)?;
    // MKA 的封面写在播放缓存目录，同样允许清理
    let playback_dir = play_cache_dir(&app).ok();
    for raw in paths {
        let path = Path::new(&raw);
        let allowed = path.parent().map(|p| p == cache_dir).unwrap_or(false)
            || playback_dir
                .as_deref()
                .map(|dir| path.parent() == Some(dir))
                .unwrap_or(false);
        if allowed && path.is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
    Ok(())
}

/// 从音频 / 视频容器读取内嵌封面并写入缓存，供 `.nbmusic` 编辑页在添加音频时自动补封面。
/// 只认内嵌封面，不回退同目录图片，避免把无关图片带进工程。
#[tauri::command]
pub fn extract_audio_cover(app: AppHandle, path: String) -> Result<Option<String>, String> {
    let cache_dir = cover_cache_dir(&app)?;
    let source = Path::new(&path);
    if !source.is_file() {
        return Ok(None);
    }
    let Some((data, mime)) = read_embedded_cover_data(source) else {
        return Ok(None);
    };
    let (data, mime) = downscale_cover(&data, mime);
    if data.is_empty() {
        return Ok(None);
    }
    let id = std::fs::canonicalize(source)
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.clone());
    Ok(Some(save_cover_file(&cache_dir, &id, &data, &mime)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// >1MB 的高清内嵌封面：修复前被 1MiB 预判直接丢弃，现在应压缩后正常写入缓存
    #[test]
    fn large_embedded_cover_is_downscaled_and_saved() {
        let dir = std::env::temp_dir().join("neobox_cover_test");
        let _ = std::fs::create_dir_all(&dir);
        // 生成一张 2048x2048 的噪声 PNG（随机纹理不可压缩，编码后必然 >1MB）
        let mut pixels = vec![0u8; 2048 * 2048 * 3];
        let mut seed = 0x12345678u64;
        for chunk in pixels.chunks_mut(3) {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            chunk[0] = (seed >> 33) as u8;
            chunk[1] = (seed >> 41) as u8;
            chunk[2] = (seed >> 49) as u8;
        }
        let img = image::RgbImage::from_raw(2048, 2048, pixels).unwrap();
        let img = image::DynamicImage::ImageRgb8(img);
        let mut raw = Vec::new();
        image::codecs::png::PngEncoder::new(&mut std::io::Cursor::new(&mut raw))
            .write_image(img.as_bytes(), img.width(), img.height(), img.color().into())
            .unwrap();
        assert!(raw.len() > 1024 * 1024, "测试前置条件：原始封面应大于 1MB");

        assert!(raw.len() <= COVER_INPUT_MAX_BYTES);
        let mime = detect_image_mime(&raw);
        let (out, out_mime) = downscale_cover(&raw, mime);
        assert!(!out.is_empty());
        assert!(out.len() < raw.len(), "压缩后体积应显著缩小");
        let path = save_cover_file(&dir, "test-id", &out, &out_mime);
        assert!(!path.is_empty());
        let meta = std::fs::metadata(&path).unwrap();
        assert_eq!(meta.len() as usize, out.len(), "缓存文件应完整写入");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// MP4 的 moov/udta/meta/ilst/covr 应能手工解析出封面
    #[test]
    fn mp4_covr_cover_is_detected() {
        fn boxed(typ: &[u8; 4], body: Vec<u8>) -> Vec<u8> {
            let mut out = Vec::with_capacity(body.len() + 8);
            out.extend_from_slice(&((body.len() + 8) as u32).to_be_bytes());
            out.extend_from_slice(typ);
            out.extend_from_slice(&body);
            out
        }
        // 只要 PNG 魔数即可被 detect_image_mime 识别
        let png = b"\x89PNG\r\n\x1a\nfake-cover-bytes".to_vec();
        let mut data_body = vec![0u8, 0, 0, 0x0E, 0, 0, 0, 0]; // data type + locale
        data_body.extend_from_slice(&png);
        let covr = boxed(b"covr", boxed(b"data", data_body));
        let ilst = boxed(b"ilst", covr);
        let meta = boxed(b"meta", {
            let mut body = vec![0u8; 4];
            body.extend_from_slice(&ilst);
            body
        });
        let udta = boxed(b"udta", meta);
        let moov = boxed(b"moov", udta);
        let ftyp = boxed(b"ftyp", b"isom\x00\x00\x00\x00".to_vec());
        let path = std::env::temp_dir().join("neobox_mp4_cover_test.mp4");
        let mut file = ftyp;
        file.extend_from_slice(&moov);
        std::fs::write(&path, &file).unwrap();
        let extracted = read_mp4_cover_from_file(&path).expect("应识别 MP4 covr");
        assert_eq!(extracted, png);
        let _ = std::fs::remove_file(path);
    }

    /// 损坏的半截缓存文件（长度不一致）应被覆盖重写而非跳过
    #[test]
    fn corrupt_cache_file_is_repaired() {
        let dir = std::env::temp_dir().join("neobox_cover_test2");
        let _ = std::fs::create_dir_all(&dir);
        let data = vec![7u8; 1000];
        let first = save_cover_file(&dir, "repair-id", &data, "image/jpeg");
        std::fs::write(&first, &data[..500]).unwrap(); // 模拟半截写入
        let second = save_cover_file(&dir, "repair-id", &data, "image/jpeg");
        assert_eq!(first, second);
        let meta = std::fs::metadata(&second).unwrap();
        assert_eq!(meta.len(), 1000, "损坏文件应被重写为完整数据");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// detect_image_mime 对各格式魔数的识别
    #[test]
    fn mime_detection() {
        assert_eq!(
            detect_image_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(detect_image_mime(b"GIF89a...."), "image/gif");
    }
}
