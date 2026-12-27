//! `.nbmusic` 容器格式（v1.0）后端实现。
//!
//! 物理层是 Matroska/EBML 的受控 profile：
//! - 音频轨：A_AAC / A_MPEG/L3 / A_FLAC / A_PCM
//! - 字幕轨：`S_TEXT/NBMUSIC`，CodecPrivate 存轨道级 JSON，Block 存单条 Cue
//! - 封面 / 字体：Matroska Attachments
//! - 高潮标记：`NBMUSIC_CLIMAX` Tag
//!
//! v1 先实现「单文件多声道 + 多字幕轨 + 封面 + 字体 + 高潮」的读写与播放提取；
//! Cues/SeekHead 暂不写入（播放链路会先解封装到缓存文件，不依赖容器内 seek 索引）。

use crate::matroska::{
    parse_subtitle_import_events, prepare_audio, read_float, read_uint, read_vint_id,
    read_vint_size,
};
use crate::music_api::models::Lyrics;
use image::ImageEncoder;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

// ─────────────────────────── 常量 ───────────────────────────

const ID_EBML: &[u8] = &[0x1A, 0x45, 0xDF, 0xA3];
const ID_EBML_VERSION: &[u8] = &[0x42, 0x86];
const ID_EBML_READ_VERSION: &[u8] = &[0x42, 0xF7];
const ID_EBML_MAX_ID_LENGTH: &[u8] = &[0x42, 0xF2];
const ID_EBML_MAX_SIZE_LENGTH: &[u8] = &[0x42, 0xF3];
const ID_DOC_TYPE: &[u8] = &[0x42, 0x82];
const ID_DOC_TYPE_VERSION: &[u8] = &[0x42, 0x87];
const ID_DOC_TYPE_READ_VERSION: &[u8] = &[0x42, 0x85];

const ID_SEGMENT: &[u8] = &[0x18, 0x53, 0x80, 0x67];
const ID_INFO: &[u8] = &[0x15, 0x49, 0xA9, 0x66];
const ID_TIMECODE_SCALE: &[u8] = &[0x2A, 0xD7, 0xB1];
const ID_DURATION: &[u8] = &[0x44, 0x89];
const ID_MUXING_APP: &[u8] = &[0x4D, 0x80];
const ID_WRITING_APP: &[u8] = &[0x57, 0x41];
const ID_TITLE: &[u8] = &[0x7B, 0xA9];

const ID_TRACKS: &[u8] = &[0x16, 0x54, 0xAE, 0x6B];
const ID_TRACK_ENTRY: &[u8] = &[0xAE];
const ID_TRACK_NUMBER: &[u8] = &[0xD7];
const ID_TRACK_UID: &[u8] = &[0x73, 0xC5];
const ID_TRACK_TYPE: &[u8] = &[0x83];
const ID_FLAG_LACING: &[u8] = &[0x9C];
const ID_FLAG_DEFAULT: &[u8] = &[0x88];
const ID_CODEC_ID: &[u8] = &[0x86];
const ID_CODEC_PRIVATE: &[u8] = &[0x63, 0xA2];
const ID_TRACK_NAME: &[u8] = &[0x53, 0x6E];
const ID_LANGUAGE: &[u8] = &[0x22, 0xB5, 0x9C];
const ID_DEFAULT_DURATION: &[u8] = &[0x23, 0xE3, 0x83];
const ID_AUDIO: &[u8] = &[0xE1];
const ID_SAMPLING_FREQUENCY: &[u8] = &[0xB5];
const ID_CHANNELS: &[u8] = &[0x9F];

const ID_CLUSTER: &[u8] = &[0x1F, 0x43, 0xB6, 0x75];
const ID_TIMECODE: &[u8] = &[0xE7];
const ID_SIMPLE_BLOCK: &[u8] = &[0xA3];
const ID_BLOCK_GROUP: &[u8] = &[0xA0];
const ID_BLOCK: &[u8] = &[0xA1];
const ID_BLOCK_DURATION: &[u8] = &[0x9B];

const ID_ATTACHMENTS: &[u8] = &[0x19, 0x41, 0xA4, 0x69];
const ID_ATTACHED_FILE: &[u8] = &[0x61, 0xA7];
const ID_FILE_DESCRIPTION: &[u8] = &[0x46, 0x7E];
const ID_FILE_NAME: &[u8] = &[0x46, 0x6E];
const ID_FILE_MIME_TYPE: &[u8] = &[0x46, 0x60];
const ID_FILE_DATA: &[u8] = &[0x46, 0x5C];
const ID_FILE_UID: &[u8] = &[0x46, 0xAE];

const ID_TAGS: &[u8] = &[0x12, 0x54, 0xC3, 0x67];
const ID_TAG: &[u8] = &[0x73, 0x73];
const ID_TARGETS: &[u8] = &[0x63, 0xC0];
const ID_TARGET_TRACK_UID: &[u8] = &[0x63, 0xC5];
const ID_SIMPLE_TAG: &[u8] = &[0x67, 0xC8];
const ID_TAG_NAME: &[u8] = &[0x45, 0xA3];
const ID_TAG_STRING: &[u8] = &[0x44, 0x87];

const TRACK_TYPE_AUDIO: u64 = 2;
const TRACK_TYPE_SUBTITLE: u64 = 17;
const TIMECODE_SCALE_NS: u64 = 1_000_000;
const MAX_CLUSTER_MS: u64 = 30_000;
const MAX_FONT_BYTES: usize = 50 * 1024 * 1024;
const MAX_TOTAL_FONT_BYTES: usize = 100 * 1024 * 1024;
const MAX_COVER_BYTES: usize = 20 * 1024 * 1024;
const MAX_CUE_TEXT_BYTES: usize = 64 * 1024;
const MAX_CODEC_PRIVATE_BYTES: usize = 1024 * 1024;

// ─────────────────────────── 公共数据模型 ───────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioBinding {
    pub track_uid: String,
    pub channels: Option<Vec<u8>>,
    pub labels: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChannelProgram {
    pub channels: Vec<u8>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InlineTranslation {
    pub lang: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPoint {
    pub at_ms: u64,
    pub ratio: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CharSpan {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub mode: Option<String>,
    pub reading: Option<String>,
    pub progress: Option<Vec<ProgressPoint>>,
    pub confidence: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PronunciationSegment {
    pub source: String,
    pub reading: String,
    pub start_ms: Option<u64>,
    pub end_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Pronunciation {
    pub scheme: String,
    pub lang: Option<String>,
    pub text: String,
    pub segments: Option<Vec<PronunciationSegment>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CueStyle {
    pub font_family: Option<String>,
    pub font_attachment_uid: Option<String>,
    pub font_weight: Option<u16>,
    pub font_style: Option<String>,
    pub font_size_px: Option<u32>,
    pub color: Option<String>,
    pub align: Option<String>,
    pub position: Option<String>,
    pub margin_px: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Cue {
    pub id: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    #[serde(default)]
    pub chars: Vec<CharSpan>,
    #[serde(default)]
    pub pronunciations: Vec<Pronunciation>,
    #[serde(default)]
    pub translations: Vec<InlineTranslation>,
    pub style: Option<CueStyle>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClimaxMarker {
    pub id: Option<String>,
    pub track_uid: Option<String>,
    pub start_ms: u64,
    pub end_ms: Option<u64>,
    pub peak_ms: Option<u64>,
    pub kind: Option<String>,
    pub label: Option<String>,
    pub strength: Option<u8>,
    pub source: Option<String>,
    pub confidence: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FontAttachment {
    pub attachment_uid: String,
    pub file_name: String,
    pub mime: String,
    pub family: String,
    pub style: Option<String>,
    pub weight: Option<u16>,
    pub license: Option<String>,
    pub subset: Option<String>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicAudioInput {
    pub path: String,
    /// 编辑已有工程时保留原 UID；新建工程留空，由封装器按顺序分配。
    pub uid: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub default: Option<bool>,
    /// 双声道工程中的声道角色：left / right；缺省时按轨道顺序推断。
    pub dual_role: Option<String>,
    #[serde(default)]
    pub channel_programs: Vec<ChannelProgram>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FontInput {
    pub path: String,
    pub family: String,
    pub style: Option<String>,
    pub weight: Option<u16>,
    pub license: Option<String>,
    pub subset: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleTrackInput {
    pub uid: Option<String>,
    pub language: String,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub audio_bindings: Vec<AudioBinding>,
    pub pronunciation_scheme: Option<String>,
    pub source_subtitle_uid: Option<String>,
    pub title: Option<String>,
    pub default: Option<bool>,
    pub forced: Option<bool>,
    pub offset_ms: Option<i64>,
    /// 双声道工程中的字幕声道：left / right；缺省时按字幕轨顺序推断。
    pub dual_side: Option<String>,
    #[serde(default)]
    pub cues: Vec<Cue>,
}

/// 在线链接模式：容器内不存音频，只记录平台歌曲身份，播放时按平台再取流。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicLink {
    /// netease / kugou / qqmusic / migu / qishui
    pub provider: String,
    /// 平台侧主 id（网易云 id、酷狗 hash、QQ mid、咪咕 contentId、汽水 id）
    pub song_id: String,
    #[serde(default)]
    pub mid: Option<String>,
    #[serde(default)]
    pub media_mid: Option<String>,
    #[serde(default)]
    pub hash: Option<String>,
    #[serde(default)]
    pub album_id: Option<String>,
    #[serde(default)]
    pub album_audio_id: Option<String>,
    #[serde(default)]
    pub hq_hash: Option<String>,
    #[serde(default)]
    pub sq_hash: Option<String>,
    #[serde(default)]
    pub res_hash: Option<String>,
    #[serde(default)]
    pub content_id: Option<String>,
    #[serde(default)]
    pub qq_song_id: Option<i64>,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicPlaylistEntry {
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub duration_ms: u64,
    /// 内嵌的原始 `.nbmusic` 附件 UID
    pub attachment_uid: String,
    #[serde(default)]
    pub file_name: String,
}

/// 歌单容器：一个 `.nbmusic` 里嵌入多个原始 `.nbmusic`，打开时按顺序播放。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicPlaylist {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub entries: Vec<NbmusicPlaylistEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicPlaylistEntryInfo {
    pub index: usize,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    /// 解包到临时目录后的独立 `.nbmusic` 路径
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_path: Option<String>,
    /// 链接模式条目：容器里没有音频轨，播放/歌词都靠这里的平台身份实时获取。
    /// 歌单展开时必须一并带给前端，否则歌单里这类歌会变成「没有音频轨」无法播放。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<NbmusicLink>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicPlaylistInfo {
    pub title: String,
    pub entries: Vec<NbmusicPlaylistEntryInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicCombineResult {
    pub output_path: String,
    pub song_count: usize,
    pub duration_ms: u64,
    pub size: u64,
}

/// 歌单条目（内置工具列表用，只含展示字段，不含附件）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicPlaylistSummaryEntry {
    pub index: usize,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
}

/// 歌单容器概览（内置工具载入时用，不解包音频）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicPlaylistSummary {
    pub path: String,
    pub title: String,
    pub song_count: usize,
    pub duration_ms: u64,
    pub size: u64,
    pub entries: Vec<NbmusicPlaylistSummaryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicMuxOptions {
    pub output_path: String,
    /// 编辑已有工程时沿用原 NBMUSIC_ID，避免每保存一次就换一个身份。
    pub id: Option<String>,
    #[serde(default)]
    pub audio_tracks: Vec<NbmusicAudioInput>,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub cover_path: Option<String>,
    #[serde(default)]
    pub subtitle_tracks: Vec<SubtitleTrackInput>,
    #[serde(default)]
    pub fonts: Vec<FontInput>,
    #[serde(default)]
    pub climaxes: Vec<ClimaxMarker>,
    /// 在线链接模式：写入 NBMUSIC_LINK 标签，允许没有音频轨。
    #[serde(default)]
    pub link: Option<NbmusicLink>,
    /// 显式时长（毫秒）；链接模式没有音频帧，靠它给播放器一个正确的总时长。
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicMuxResult {
    pub output_path: String,
    pub duration_ms: u64,
    pub audio_track_count: usize,
    pub subtitle_track_count: usize,
    pub has_cover: bool,
    pub font_count: usize,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicAudioTrackInfo {
    pub uid: String,
    pub codec: String,
    pub sample_rate: f64,
    pub channels: u64,
    pub language: String,
    pub title: String,
    pub default: bool,
    pub dual_role: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicSubtitleTrackInfo {
    pub uid: String,
    pub language: String,
    pub roles: Vec<String>,
    pub audio_bindings: Vec<AudioBinding>,
    pub pronunciation_scheme: Option<String>,
    pub source_subtitle_uid: Option<String>,
    pub title: String,
    pub default: bool,
    pub forced: bool,
    pub offset_ms: Option<i64>,
    pub dual_side: Option<String>,
    pub cue_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicProbe {
    pub spec: String,
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub audio_tracks: Vec<NbmusicAudioTrackInfo>,
    pub subtitle_tracks: Vec<NbmusicSubtitleTrackInfo>,
    pub has_cover: bool,
    pub fonts: Vec<FontAttachment>,
    pub climaxes: Vec<ClimaxMarker>,
    /// 在线链接模式信息；为空表示普通（音频内嵌）工程
    pub link: Option<NbmusicLink>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicProjectAudio {
    /// 解封装到临时目录的音频路径，可直接作为下一次 mux 的输入。
    pub path: String,
    pub uid: String,
    pub codec: String,
    pub sample_rate: f64,
    pub channels: u64,
    pub language: String,
    pub title: String,
    pub default: bool,
    pub dual_role: Option<String>,
    #[serde(default)]
    pub channel_programs: Vec<ChannelProgram>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicProjectSubtitle {
    pub uid: String,
    pub language: String,
    pub roles: Vec<String>,
    pub audio_bindings: Vec<AudioBinding>,
    pub pronunciation_scheme: Option<String>,
    pub source_subtitle_uid: Option<String>,
    pub title: String,
    pub default: bool,
    pub forced: bool,
    pub offset_ms: Option<i64>,
    pub dual_side: Option<String>,
    pub cues: Vec<Cue>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicProjectFont {
    /// 解封装到临时目录的字体路径。
    pub path: String,
    pub file_name: String,
    pub mime: String,
    pub family: String,
    pub style: Option<String>,
    pub weight: Option<u16>,
    pub license: Option<String>,
    pub subset: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicProject {
    pub source_path: String,
    pub spec: String,
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub cover_path: Option<String>,
    pub audio_tracks: Vec<NbmusicProjectAudio>,
    pub subtitle_tracks: Vec<NbmusicProjectSubtitle>,
    pub fonts: Vec<NbmusicProjectFont>,
    pub climaxes: Vec<ClimaxMarker>,
    /// 在线链接模式信息；非空时工程没有音频轨，保存要原样带回
    pub link: Option<NbmusicLink>,
}

// ─────────────────────────── 内部类型 ───────────────────────────

struct PreparedAudio {
    number: u64,
    uid: u64,
    name: String,
    language: String,
    default: bool,
    dual_role: Option<String>,
    audio: crate::matroska::MuxAudio,
    channel_programs: Vec<ChannelProgram>,
}

#[derive(Debug)]
struct PreparedSubtitle {
    number: u64,
    uid: u64,
    name: String,
    language: String,
    default: bool,
    forced: bool,
    offset_ms: Option<i64>,
    dual_side: Option<String>,
    codec_private: Vec<u8>,
    cues: Vec<Cue>,
    bindings: Vec<AudioBinding>,
    roles: Vec<String>,
    source_subtitle_uid: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SubtitleCodecPrivate<'a> {
    v: u8,
    uid: &'a str,
    audio_bindings: &'a [AudioBinding],
    roles: &'a [String],
    language: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pronunciation_scheme: Option<&'a str>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SubtitleCodecMeta {
    #[serde(default)]
    v: u8,
    #[serde(default)]
    uid: String,
    #[serde(default)]
    audio_bindings: Vec<AudioBinding>,
    #[serde(default)]
    roles: Vec<String>,
    #[serde(default)]
    language: String,
    #[serde(default)]
    pronunciation_scheme: Option<String>,
}

#[derive(Debug)]
pub struct DemuxAudioTrack {
    pub uid: String,
    pub codec_id: String,
    pub codec_private: Vec<u8>,
    pub sample_rate: f64,
    pub channels: u64,
    pub bit_depth: u64,
    pub language: String,
    pub title: String,
    pub default: bool,
    pub dual_role: Option<String>,
    pub channel_programs: Vec<ChannelProgram>,
    pub frames: Vec<(u64, Vec<u8>)>,
}

#[derive(Debug)]
pub struct DemuxSubtitleTrack {
    pub uid: String,
    pub language: String,
    pub roles: Vec<String>,
    pub audio_bindings: Vec<AudioBinding>,
    pub pronunciation_scheme: Option<String>,
    pub source_subtitle_uid: Option<String>,
    pub title: String,
    pub default: bool,
    pub forced: bool,
    pub offset_ms: Option<i64>,
    pub dual_side: Option<String>,
    pub cues: Vec<Cue>,
}

#[derive(Debug, Clone)]
pub struct FoundFont {
    pub metadata: FontAttachment,
    pub data: Vec<u8>,
}

#[derive(Debug)]
pub struct NbmusicDemux {
    pub spec: String,
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub audio_tracks: Vec<DemuxAudioTrack>,
    pub subtitle_tracks: Vec<DemuxSubtitleTrack>,
    pub cover: Option<(String, Vec<u8>)>,
    pub fonts: Vec<FoundFont>,
    pub climaxes: Vec<ClimaxMarker>,
    /// 在线链接模式：只存平台身份，不含音频
    pub link: Option<NbmusicLink>,
    /// 歌单容器：内嵌多个 `.nbmusic`，按 entries 顺序播放
    pub playlist: Option<NbmusicPlaylist>,
}

#[derive(Debug)]
struct ParsedTrack {
    number: u64,
    uid: u64,
    track_type: u64,
    codec_id: String,
    codec_private: Vec<u8>,
    name: String,
    language: String,
    default: bool,
    sample_rate: f64,
    channels: u64,
    bit_depth: u64,
}

#[derive(Debug)]
struct RawBlock {
    ts: u64,
    data: Vec<u8>,
}

#[derive(Debug)]
struct AttachmentFile {
    uid: u64,
    name: String,
    mime: String,
    data: Vec<u8>,
}

// ─────────────────────────── EBML 写入工具 ───────────────────────────

fn write_size(out: &mut Vec<u8>, size: usize) {
    let mut len = 1usize;
    while len < 8 {
        let max = (1u64 << (7 * len)) - 1;
        if (size as u64) < max {
            break;
        }
        len += 1;
    }
    let mut buf = [0u8; 8];
    let mut value = size as u64;
    for i in (0..len).rev() {
        buf[i] = (value & 0xFF) as u8;
        value >>= 8;
    }
    buf[0] |= 1u8 << (8 - len);
    out.extend_from_slice(&buf[..len]);
}

fn elem(id: &[u8], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(id.len() + 8 + payload.len());
    out.extend_from_slice(id);
    write_size(&mut out, payload.len());
    out.extend_from_slice(payload);
    out
}

fn uint_payload(value: u64) -> Vec<u8> {
    if value == 0 {
        return vec![0];
    }
    let bytes = value.to_be_bytes();
    let start = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len() - 1);
    bytes[start..].to_vec()
}

fn uint_elem(id: &[u8], value: u64) -> Vec<u8> {
    elem(id, &uint_payload(value))
}

fn float_elem(id: &[u8], value: f64) -> Vec<u8> {
    elem(id, &value.to_be_bytes())
}

fn str_elem(id: &[u8], value: &str) -> Vec<u8> {
    elem(id, value.as_bytes())
}

fn concat(parts: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(parts.iter().map(Vec::len).sum());
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

fn write_vint(out: &mut Vec<u8>, value: u64) {
    let mut len = 1usize;
    while len < 8 && value >= (1u64 << (7 * len)) - 1 {
        len += 1;
    }
    let mut buf = [0u8; 8];
    let mut v = value;
    for i in (0..len).rev() {
        buf[i] = (v & 0xFF) as u8;
        v >>= 8;
    }
    buf[0] |= 1u8 << (8 - len);
    out.extend_from_slice(&buf[..len]);
}

fn build_block(
    track: u64,
    rel: i16,
    data: &[u8],
    keyframe: bool,
    duration: Option<u64>,
) -> Vec<u8> {
    let mut payload = Vec::with_capacity(4 + data.len());
    write_vint(&mut payload, track);
    payload.extend_from_slice(&rel.to_be_bytes());
    payload.push(if keyframe { 0x80 } else { 0x00 });
    payload.extend_from_slice(data);
    if let Some(duration) = duration {
        let block = elem(ID_BLOCK, &payload);
        let duration_elem = uint_elem(ID_BLOCK_DURATION, duration.max(1));
        elem(ID_BLOCK_GROUP, &concat(&[block, duration_elem]))
    } else {
        elem(ID_SIMPLE_BLOCK, &payload)
    }
}

fn build_track_entry(
    number: u64,
    uid: u64,
    track_type: u64,
    codec_id: &str,
    codec_private: &[u8],
    name: &str,
    language: &str,
    default: bool,
    audio: Option<(f64, u64)>,
    default_duration_ns: Option<u64>,
) -> Vec<u8> {
    let mut fields = vec![
        uint_elem(ID_TRACK_NUMBER, number),
        uint_elem(ID_TRACK_UID, uid),
        uint_elem(ID_TRACK_TYPE, track_type),
        uint_elem(ID_FLAG_LACING, 0),
        uint_elem(ID_FLAG_DEFAULT, if default { 1 } else { 0 }),
        str_elem(ID_CODEC_ID, codec_id),
        str_elem(ID_LANGUAGE, if language.is_empty() { "und" } else { language }),
        str_elem(ID_TRACK_NAME, if name.is_empty() { "Track" } else { name }),
    ];
    if !codec_private.is_empty() {
        fields.push(elem(ID_CODEC_PRIVATE, codec_private));
    }
    if let Some(duration) = default_duration_ns {
        fields.push(uint_elem(ID_DEFAULT_DURATION, duration.max(1)));
    }
    if let Some((sample_rate, channels)) = audio {
        let audio_fields = vec![
            float_elem(ID_SAMPLING_FREQUENCY, sample_rate),
            uint_elem(ID_CHANNELS, channels.max(1)),
        ];
        fields.push(elem(ID_AUDIO, &concat(&audio_fields)));
    }
    elem(ID_TRACK_ENTRY, &concat(&fields))
}

fn normalize_dual_side(value: Option<&str>) -> Option<String> {
    match value.map(|item| item.trim().to_ascii_lowercase()) {
        Some(side) if side == "left" || side == "right" => Some(side),
        _ => None,
    }
}

fn build_simple_tag(name: &str, value: &str) -> Vec<u8> {
    elem(
        ID_SIMPLE_TAG,
        &concat(&[str_elem(ID_TAG_NAME, name), str_elem(ID_TAG_STRING, value)]),
    )
}

fn build_tag(target_uid: Option<u64>, simple_tags: Vec<Vec<u8>>) -> Vec<u8> {
    let mut fields = Vec::new();
    if let Some(uid) = target_uid {
        fields.push(elem(ID_TARGETS, &uint_elem(ID_TARGET_TRACK_UID, uid)));
    }
    fields.extend(simple_tags);
    elem(ID_TAG, &concat(&fields))
}

fn build_attachment(uid: u64, name: &str, mime: &str, data: &[u8], description: &str) -> Vec<u8> {
    elem(
        ID_ATTACHED_FILE,
        &concat(&[
            str_elem(ID_FILE_DESCRIPTION, description),
            str_elem(ID_FILE_NAME, name),
            str_elem(ID_FILE_MIME_TYPE, mime),
            uint_elem(ID_FILE_UID, uid),
            elem(ID_FILE_DATA, data),
        ]),
    )
}

// ─────────────────────────── 图片 / 字体识别 ───────────────────────────

fn detect_image(data: &[u8]) -> Option<(&'static str, &'static str)> {
    if data.len() >= 8 && data[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        Some(("image/png", "png"))
    } else if data.len() >= 3 && data[..3] == [0xFF, 0xD8, 0xFF] {
        Some(("image/jpeg", "jpg"))
    } else if data.len() >= 6 && (&data[..6] == b"GIF87a" || &data[..6] == b"GIF89a") {
        Some(("image/gif", "gif"))
    } else if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some(("image/webp", "webp"))
    } else {
        None
    }
}

fn font_mime(path: &Path, data: &[u8]) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let declared = match ext.as_str() {
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        _ => None,
    };
    let actual = if data.starts_with(b"OTTO") {
        Some("font/otf")
    } else if data.starts_with(b"wOFF") {
        Some("font/woff")
    } else if data.starts_with(b"wOF2") {
        Some("font/woff2")
    } else if data.starts_with(&[0x00, 0x01, 0x00, 0x00]) || data.starts_with(b"true") {
        Some("font/ttf")
    } else {
        None
    };
    match (declared, actual) {
        (Some(declared), Some(actual)) if declared == actual => Some(actual),
        (None, Some(actual)) => Some(actual),
        _ => None,
    }
}

fn safe_file_name(name: &str, fallback: &str) -> String {
    Path::new(name)
        .file_name()
        .and_then(|value| value.to_str())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && !value.contains(".."))
        .unwrap_or_else(|| fallback.to_string())
}

fn channel_layout_for(channels: u64) -> &'static str {
    match channels {
        1 => "mono",
        2 => "stereo",
        6 => "5.1",
        8 => "7.1",
        _ => "x-multichannel",
    }
}

// ─────────────────────────── 封装 ───────────────────────────

pub fn mux_nbmusic_file(options: &NbmusicMuxOptions) -> Result<NbmusicMuxResult, String> {
    // 在线链接模式允许没有音频轨（播放时按平台取流），其余情况必须至少一条
    if options.audio_tracks.is_empty() && options.link.is_none() {
        return Err("至少需要一条音频轨".to_string());
    }
    if options.output_path.trim().is_empty() {
        return Err("输出路径不能为空".to_string());
    }

    let mut prepared_audio: Vec<PreparedAudio> = Vec::new();
    let mut used_uids: Vec<u64> = Vec::new();
    for (index, input) in options.audio_tracks.iter().enumerate() {
        if input.path.trim().is_empty() {
            return Err(format!("第 {} 条音频轨路径为空", index + 1));
        }
        let audio = prepare_audio(&input.path)?;
        if audio.frames.is_empty() {
            return Err(format!("音频轨 {} 没有可用帧", input.path));
        }
        let number = (index + 1) as u64;
        let uid = match input.uid.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => {
                let parsed = value
                    .parse::<u64>()
                    .map_err(|_| format!("音频轨 UID 非法：{value}"))?;
                if parsed == 0 {
                    return Err("音频轨 UID 不能为 0".to_string());
                }
                parsed
            }
            None => number,
        };
        if used_uids.contains(&uid) {
            return Err(format!("音频轨 UID 重复：{uid}"));
        }
        used_uids.push(uid);
        let name = input
            .title
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("Audio {}", index + 1));
        prepared_audio.push(PreparedAudio {
            number,
            uid,
            name,
            language: input.language.clone().unwrap_or_else(|| "und".to_string()),
            default: input.default.unwrap_or(index == 0),
            dual_role: normalize_dual_side(input.dual_role.as_deref()),
            audio,
            channel_programs: input.channel_programs.clone(),
        });
    }

    let audio_uids: Vec<String> = prepared_audio.iter().map(|track| track.uid.to_string()).collect();
    let mut prepared_subtitles: Vec<PreparedSubtitle> = Vec::new();
    for (index, input) in options.subtitle_tracks.iter().enumerate() {
        if input.cues.is_empty() {
            continue;
        }
        for cue in &input.cues {
            if cue.end_ms <= cue.start_ms {
                return Err(format!("字幕 Cue 时间非法：{} -> {}", cue.start_ms, cue.end_ms));
            }
            if cue.text.as_bytes().len() > MAX_CUE_TEXT_BYTES {
                return Err("单条 Cue 文本超过 64 KB".to_string());
            }
        }

        let bindings = if input.audio_bindings.is_empty() {
            prepared_audio
                .iter()
                .map(|track| AudioBinding {
                    track_uid: track.uid.to_string(),
                    channels: None,
                    labels: None,
                })
                .collect::<Vec<_>>()
        } else {
            input.audio_bindings.clone()
        };
        for binding in &bindings {
            if !audio_uids.iter().any(|uid| uid == &binding.track_uid) {
                return Err(format!("字幕绑定了不存在的音频轨 UID：{}", binding.track_uid));
            }
            if let Some(channels) = &binding.channels {
                let audio = prepared_audio
                    .iter()
                    .find(|track| track.uid.to_string() == binding.track_uid)
                    .ok_or_else(|| format!("字幕绑定了不存在的音频轨 UID：{}", binding.track_uid))?;
                if channels.is_empty()
                    || channels.iter().any(|channel| *channel == 0 || *channel as u64 > audio.audio.channels)
                {
                    return Err(format!(
                        "字幕声道选择越界：track {} channels {:?}（该轨共 {} 声道）",
                        binding.track_uid, channels, audio.audio.channels
                    ));
                }
            }
        }

        let mut roles = input.roles.clone();
        if roles.is_empty() {
            roles.push("original".to_string());
        }
        let number = (prepared_audio.len() + index + 1) as u64;
        let uid = match input.uid.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => {
                let parsed = value
                    .parse::<u64>()
                    .map_err(|_| format!("字幕轨 UID 非法：{value}"))?;
                if parsed == 0 {
                    return Err("字幕轨 UID 不能为 0".to_string());
                }
                parsed
            }
            None => number,
        };
        if used_uids.contains(&uid) {
            return Err(format!("字幕轨 UID 与其它轨道重复：{uid}"));
        }
        used_uids.push(uid);
        let name = input
            .title
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("Subtitle {}", index + 1));
        let language = if input.language.trim().is_empty() {
            "und".to_string()
        } else {
            input.language.clone()
        };
        let uid_text = uid.to_string();
        let private = SubtitleCodecPrivate {
            v: 1,
            uid: &uid_text,
            audio_bindings: &bindings,
            roles: &roles,
            language: &language,
            pronunciation_scheme: input.pronunciation_scheme.as_deref(),
        };
        let codec_private = serde_json::to_vec(&private)
            .map_err(|e| format!("序列化字幕轨头失败: {e}"))?;
        if codec_private.len() > MAX_CODEC_PRIVATE_BYTES {
            return Err("字幕轨 CodecPrivate 超过 1 MB".to_string());
        }

        let mut cues = input.cues.clone();
        for (cue_index, cue) in cues.iter_mut().enumerate() {
            if cue.id.is_none() {
                cue.id = Some(format!("c{}", cue_index + 1));
            }
        }

        prepared_subtitles.push(PreparedSubtitle {
            number,
            uid,
            name,
            language,
            default: input.default.unwrap_or(false),
            forced: input.forced.unwrap_or(false),
            offset_ms: input.offset_ms,
            dual_side: normalize_dual_side(input.dual_side.as_deref()),
            codec_private,
            cues,
            bindings,
            roles,
            source_subtitle_uid: input.source_subtitle_uid.clone(),
        });
    }

    // 封面与字体附件
    let mut attachment_blocks: Vec<Vec<u8>> = Vec::new();
    let mut has_cover = false;
    let mut font_attachments: Vec<FontAttachment> = Vec::new();
    let mut next_attachment_uid = 1000u64;

    if let Some(path) = options.cover_path.as_deref().filter(|value| !value.trim().is_empty()) {
        let data = std::fs::read(path).map_err(|e| format!("读取封面失败: {e}"))?;
        if data.len() > MAX_COVER_BYTES {
            return Err("封面超过 20 MB".to_string());
        }
        let Some((mime, ext)) = detect_image(&data) else {
            return Err("封面仅支持 PNG / JPEG / GIF / WebP".to_string());
        };
        let uid = next_attachment_uid;
        next_attachment_uid += 1;
        let name = format!("cover-front.{ext}");
        attachment_blocks.push(build_attachment(uid, &name, mime, &data, "Cover"));
        has_cover = true;
    }

    let mut total_font_bytes = 0usize;
    for (index, font) in options.fonts.iter().enumerate() {
        let path = Path::new(&font.path);
        if !path.is_file() {
            return Err(format!("字体不存在：{}", font.path));
        }
        let data = std::fs::read(path).map_err(|e| format!("读取字体失败: {e}"))?;
        if data.len() > MAX_FONT_BYTES {
            return Err(format!("字体超过 50 MB：{}", font.path));
        }
        total_font_bytes += data.len();
        if total_font_bytes > MAX_TOTAL_FONT_BYTES {
            return Err("内嵌字体总量超过 100 MB".to_string());
        }
        let Some(mime) = font_mime(path, &data) else {
            return Err(format!("不支持的字体格式：{}", font.path));
        };
        let uid = next_attachment_uid;
        next_attachment_uid += 1;
        let fallback = format!("font-{}.{}", index + 1, mime.rsplit('/').next().unwrap_or("bin"));
        let name = safe_file_name(
            path.file_name().and_then(|value| value.to_str()).unwrap_or_default(),
            &fallback,
        );
        attachment_blocks.push(build_attachment(uid, &name, mime, &data, "Font"));
        font_attachments.push(FontAttachment {
            attachment_uid: uid.to_string(),
            file_name: name,
            mime: mime.to_string(),
            family: font.family.clone(),
            style: font.style.clone(),
            weight: font.weight,
            license: font.license.clone(),
            subset: font.subset.clone(),
            sha256: None,
        });
    }

    // 全局标签
    let project_id = options
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut global_tags: Vec<Vec<u8>> = vec![
        build_simple_tag("NBMUSIC_SPEC", "1.0"),
        build_simple_tag("NBMUSIC_ID", &project_id),
    ];
    if let Some(title) = options.title.as_deref().filter(|value| !value.trim().is_empty()) {
        global_tags.push(build_simple_tag("TITLE", title));
    }
    if let Some(artist) = options.artist.as_deref().filter(|value| !value.trim().is_empty()) {
        global_tags.push(build_simple_tag("ARTIST", artist));
    }
    if let Some(album) = options.album.as_deref().filter(|value| !value.trim().is_empty()) {
        global_tags.push(build_simple_tag("ALBUM", album));
    }
    if !font_attachments.is_empty() {
        let json = serde_json::to_string(&font_attachments)
            .map_err(|e| format!("序列化字体清单失败: {e}"))?;
        global_tags.push(build_simple_tag("NBMUSIC_FONTS", &json));
    }
    if !options.climaxes.is_empty() {
        let json = serde_json::to_string(&options.climaxes)
            .map_err(|e| format!("序列化高潮标记失败: {e}"))?;
        global_tags.push(build_simple_tag("NBMUSIC_CLIMAX", &json));
    }
    if let Some(link) = options.link.as_ref() {
        if link.provider.trim().is_empty() || link.song_id.trim().is_empty() {
            return Err("在线链接模式缺少平台或歌曲 id".to_string());
        }
        let json = serde_json::to_string(link)
            .map_err(|e| format!("序列化在线链接失败: {e}"))?;
        global_tags.push(build_simple_tag("NBMUSIC_LINK", &json));
    }

    let mut tag_blocks: Vec<Vec<u8>> = vec![build_tag(None, global_tags)];

    for track in &prepared_audio {
        let mut simple = vec![build_simple_tag("NBMUSIC_CHANNEL_LAYOUT", channel_layout_for(track.audio.channels))];
        if !track.channel_programs.is_empty() {
            let json = serde_json::to_string(&track.channel_programs)
                .map_err(|e| format!("序列化声道信息失败: {e}"))?;
            simple.push(build_simple_tag("NBMUSIC_CHANNEL_PROGRAMS", &json));
        }
        if let Some(role) = track.dual_role.as_deref() {
            simple.push(build_simple_tag("NBMUSIC_DUAL_ROLE", role));
        }
        tag_blocks.push(build_tag(Some(track.uid), simple));
    }

    for subtitle in &prepared_subtitles {
        let mut simple = vec![
            build_simple_tag(
                "NBMUSIC_AUDIO_BINDINGS",
                &serde_json::to_string(&subtitle.bindings)
                    .map_err(|e| format!("序列化字幕绑定失败: {e}"))?,
            ),
            build_simple_tag(
                "NBMUSIC_SUBTITLE_ROLES",
                &serde_json::to_string(&subtitle.roles)
                    .map_err(|e| format!("序列化字幕角色失败: {e}"))?,
            ),
        ];
        if let Some(source) = subtitle.source_subtitle_uid.as_deref() {
            simple.push(build_simple_tag("NBMUSIC_SOURCE_SUBTITLE", source));
        }
        if let Some(offset) = subtitle.offset_ms {
            simple.push(build_simple_tag("NBMUSIC_LYRICS_OFFSET_MS", &offset.to_string()));
        }
        if subtitle.forced {
            simple.push(build_simple_tag("NBMUSIC_SUBTITLE_FORCED", "1"));
        }
        if let Some(side) = subtitle.dual_side.as_deref() {
            simple.push(build_simple_tag("NBMUSIC_DUAL_SIDE", side));
        }
        tag_blocks.push(build_tag(Some(subtitle.uid), simple));
    }

    let tags = elem(ID_TAGS, &concat(&tag_blocks));
    let attachments = if attachment_blocks.is_empty() {
        Vec::new()
    } else {
        elem(ID_ATTACHMENTS, &concat(&attachment_blocks))
    };

    // 音频与字幕块按时间合并
    enum PendingBlock {
        Audio { track: u64, frame: usize, ts: u64 },
        Subtitle { track: u64, cue: usize, ts: u64, dur: u64 },
    }

    let mut blocks: Vec<PendingBlock> = Vec::new();
    let mut max_end_ms = 0u64;
    for track in &prepared_audio {
        for (frame_index, frame) in track.audio.frames.iter().enumerate() {
            blocks.push(PendingBlock::Audio {
                track: track.number,
                frame: frame_index,
                ts: frame.ts_ms,
            });
            max_end_ms = max_end_ms.max(frame.ts_ms.saturating_add(frame.dur_ms));
        }
    }
    for subtitle in &prepared_subtitles {
        for (cue_index, cue) in subtitle.cues.iter().enumerate() {
            blocks.push(PendingBlock::Subtitle {
                track: subtitle.number,
                cue: cue_index,
                ts: cue.start_ms,
                dur: cue.end_ms.saturating_sub(cue.start_ms),
            });
            max_end_ms = max_end_ms.max(cue.end_ms);
        }
    }
    blocks.sort_by_key(|block| match block {
        PendingBlock::Audio { ts, .. } => (*ts, 0u8),
        PendingBlock::Subtitle { ts, .. } => (*ts, 1u8),
    });

    let mut cluster_payload = Vec::new();
    let mut clusters: Vec<u8> = Vec::new();
    let mut cluster_base: Option<u64> = None;
    let mut cluster_count = 0usize;

    let flush_cluster = |base: u64,
                         payload: &mut Vec<u8>,
                         clusters: &mut Vec<u8>,
                         count: &mut usize| {
        if payload.is_empty() {
            return;
        }
        let timecode = uint_elem(ID_TIMECODE, base);
        let body = concat(&[timecode, std::mem::take(payload)]);
        clusters.extend_from_slice(&elem(ID_CLUSTER, &body));
        *count += 1;
    };

    for block in &blocks {
        let ts = match block {
            PendingBlock::Audio { ts, .. } => *ts,
            PendingBlock::Subtitle { ts, .. } => *ts,
        };
        let base = *cluster_base.get_or_insert(ts);
        if ts.saturating_sub(base) > MAX_CLUSTER_MS && !cluster_payload.is_empty() {
            flush_cluster(base, &mut cluster_payload, &mut clusters, &mut cluster_count);
            cluster_base = Some(ts);
        }
        let base = cluster_base.unwrap_or(ts);
        let rel = ts.saturating_sub(base).min(i16::MAX as u64) as i16;
        match block {
            PendingBlock::Audio { track, frame, .. } => {
                if let Some(audio) = prepared_audio.iter().find(|item| item.number == *track) {
                    if let Some(frame_data) = audio.audio.frames.get(*frame) {
                        cluster_payload.extend_from_slice(&build_block(
                            *track,
                            rel,
                            &frame_data.data,
                            true,
                            None,
                        ));
                    }
                }
            }
            PendingBlock::Subtitle { track, cue, dur, .. } => {
                if let Some(subtitle) = prepared_subtitles.iter().find(|item| item.number == *track) {
                    if let Some(cue) = subtitle.cues.get(*cue) {
                        if let Ok(data) = serde_json::to_vec(cue) {
                            cluster_payload.extend_from_slice(&build_block(
                                *track,
                                rel,
                                &data,
                                false,
                                Some(*dur),
                            ));
                        }
                    }
                }
            }
        }
    }
    if let Some(base) = cluster_base {
        flush_cluster(base, &mut cluster_payload, &mut clusters, &mut cluster_count);
    }

    // 链接模式没有音频帧，用显式时长兜底，保证容器 Info 里的 Duration 是整首歌的长度
    let total_duration_ms = max_end_ms.max(options.duration_ms.unwrap_or(0));
    let mut info_fields = vec![
        uint_elem(ID_TIMECODE_SCALE, TIMECODE_SCALE_NS),
        float_elem(ID_DURATION, total_duration_ms as f64),
        str_elem(ID_MUXING_APP, "NeoBox"),
        str_elem(ID_WRITING_APP, "NeoBox"),
    ];
    if let Some(title) = options.title.as_deref().filter(|value| !value.trim().is_empty()) {
        info_fields.push(str_elem(ID_TITLE, title));
    }
    let info = elem(ID_INFO, &concat(&info_fields));

    let mut track_entries: Vec<Vec<u8>> = prepared_audio
        .iter()
        .map(|track| {
            build_track_entry(
                track.number,
                track.uid,
                TRACK_TYPE_AUDIO,
                &track.audio.codec_id,
                &track.audio.codec_private,
                &track.name,
                &track.language,
                track.default,
                Some((track.audio.sample_rate, track.audio.channels)),
                Some(track.audio.default_duration_ns),
            )
        })
        .collect();
    for subtitle in &prepared_subtitles {
        track_entries.push(build_track_entry(
            subtitle.number,
            subtitle.uid,
            TRACK_TYPE_SUBTITLE,
            "S_TEXT/NBMUSIC",
            &subtitle.codec_private,
            &subtitle.name,
            &subtitle.language,
            subtitle.default,
            None,
            None,
        ));
    }
    let tracks = elem(ID_TRACKS, &concat(&track_entries));

    let ebml = elem(
        ID_EBML,
        &concat(&[
            uint_elem(ID_EBML_VERSION, 1),
            uint_elem(ID_EBML_READ_VERSION, 1),
            uint_elem(ID_EBML_MAX_ID_LENGTH, 4),
            uint_elem(ID_EBML_MAX_SIZE_LENGTH, 8),
            str_elem(ID_DOC_TYPE, "matroska"),
            uint_elem(ID_DOC_TYPE_VERSION, 4),
            uint_elem(ID_DOC_TYPE_READ_VERSION, 2),
        ]),
    );

    let segment_body = concat(&[info, tracks, tags, attachments, clusters]);
    let segment = elem(ID_SEGMENT, &segment_body);
    let mut file = Vec::with_capacity(ebml.len() + segment.len());
    file.extend_from_slice(&ebml);
    file.extend_from_slice(&segment);

    // 先写同目录临时文件再替换：编辑工程时输出路径可能正是源文件，
    // 直接覆盖写入若中途失败会把原文件截断成半成品。
    let output_path = std::path::PathBuf::from(&options.output_path);
    let temp_path = output_path.with_extension(format!(
        "nbmusic.{}.part",
        std::process::id()
    ));
    std::fs::write(&temp_path, &file).map_err(|e| format!("写入 .nbmusic 失败: {e}"))?;
    if output_path.exists() {
        if let Err(error) = std::fs::remove_file(&output_path) {
            let _ = std::fs::remove_file(&temp_path);
            return Err(format!("覆盖原 .nbmusic 失败: {error}"));
        }
    }
    if let Err(error) = std::fs::rename(&temp_path, &output_path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("保存 .nbmusic 失败: {error}"));
    }
    let size = file.len() as u64;

    log::info!(
        "[NBMusic] 写出 {}：音频 {} 轨，字幕 {} 轨，封面 {}，字体 {}，高潮 {}，簇 {}，{} 字节",
        options.output_path,
        prepared_audio.len(),
        prepared_subtitles.len(),
        has_cover,
        font_attachments.len(),
        options.climaxes.len(),
        cluster_count,
        size
    );

    Ok(NbmusicMuxResult {
        output_path: options.output_path.clone(),
        duration_ms: total_duration_ms,
        audio_track_count: prepared_audio.len(),
        subtitle_track_count: prepared_subtitles.len(),
        has_cover,
        font_count: font_attachments.len(),
        size,
    })
}

// ─────────────────────────── 解封装 ───────────────────────────

fn parse_children(body: &[u8]) -> Result<Vec<(u32, &[u8])>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < body.len() {
        let id = read_vint_id(body, &mut pos)?;
        let size = read_vint_size(body, &mut pos)?;
        let end = match size {
            Some(size) => (pos + size as usize).min(body.len()),
            None => body.len(),
        };
        out.push((id, &body[pos..end]));
        pos = end;
    }
    Ok(out)
}

fn parse_track_entry(body: &[u8]) -> Option<ParsedTrack> {
    let mut track = ParsedTrack {
        number: 0,
        uid: 0,
        track_type: 0,
        codec_id: String::new(),
        codec_private: Vec::new(),
        name: String::new(),
        language: String::new(),
        default: false,
        sample_rate: 0.0,
        channels: 0,
        bit_depth: 0,
    };
    let mut pos = 0usize;
    while pos < body.len() {
        let id = read_vint_id(body, &mut pos).ok()?;
        let size = read_vint_size(body, &mut pos).ok()?? as usize;
        if pos + size > body.len() {
            return None;
        }
        let value = &body[pos..pos + size];
        match id {
            0xD7 => track.number = read_uint(value),
            0x73C5 => track.uid = read_uint(value),
            0x83 => track.track_type = read_uint(value),
            0x86 => track.codec_id = String::from_utf8_lossy(value).to_string(),
            0x63A2 => track.codec_private = value.to_vec(),
            0x536E => track.name = String::from_utf8_lossy(value).to_string(),
            0x22B59C => track.language = String::from_utf8_lossy(value).to_string(),
            0x88 => track.default = read_uint(value) != 0,
            0xE1 => {
                let mut audio_pos = 0usize;
                while audio_pos < value.len() {
                    let audio_id = read_vint_id(value, &mut audio_pos).ok()?;
                    let audio_size = read_vint_size(value, &mut audio_pos).ok()?? as usize;
                    if audio_pos + audio_size > value.len() {
                        return None;
                    }
                    let audio_value = &value[audio_pos..audio_pos + audio_size];
                    match audio_id {
                        0xB5 => track.sample_rate = read_float(audio_value),
                        0x9F => track.channels = read_uint(audio_value),
                        0x6264 => track.bit_depth = read_uint(audio_value),
                        _ => {}
                    }
                    audio_pos += audio_size;
                }
            }
            _ => {}
        }
        pos += size;
    }
    Some(track)
}

fn parse_tag(body: &[u8]) -> Result<(Option<u64>, Vec<(String, String)>), String> {
    let mut target_uid = None;
    let mut tags = Vec::new();
    for (id, value) in parse_children(body)? {
        match id {
            0x63C0 => {
                for (target_id, target_value) in parse_children(value)? {
                    if target_id == 0x63C5 {
                        target_uid = Some(read_uint(target_value));
                    }
                }
            }
            0x67C8 => {
                let mut name = String::new();
                let mut text = String::new();
                for (simple_id, simple_value) in parse_children(value)? {
                    match simple_id {
                        0x45A3 => name = String::from_utf8_lossy(simple_value).to_string(),
                        0x4487 => text = String::from_utf8_lossy(simple_value).to_string(),
                        _ => {}
                    }
                }
                if !name.is_empty() {
                    tags.push((name, text));
                }
            }
            _ => {}
        }
    }
    Ok((target_uid, tags))
}


fn parse_attachment_parts<'a>(
    body: &'a [u8],
) -> Result<(u64, String, String, Option<&'a [u8]>), String> {
    let mut uid = 0u64;
    let mut name = String::new();
    let mut mime = String::new();
    let mut data_slice: Option<&[u8]> = None;
    for (id, value) in parse_children(body)? {
        match id {
            0x46AE => uid = read_uint(value),
            0x466E => name = String::from_utf8_lossy(value).to_string(),
            0x4660 => mime = String::from_utf8_lossy(value).to_string(),
            0x465C => data_slice = Some(value),
            _ => {}
        }
    }
    Ok((uid, name, mime, data_slice))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DemuxScope {
    /// 只读标签与轨道信息，跳过所有 Cluster（打开/导入/枚举音轨用）
    Metadata,
    /// 只取字幕轨的 Cue，跳过音频数据拷贝（加载歌词用）
    Subtitles,
    /// 音频帧 + 字幕全部解析（播放提取/编辑工程用）
    Full,
}

pub fn demux_nbmusic(path: &str) -> Result<NbmusicDemux, String> {
    demux_nbmusic_scoped(path, DemuxScope::Full)
}

/// 轻量解析：不读 Cluster 音频数据，供导入扫描、音轨枚举、链接信息等场景使用。
pub fn demux_nbmusic_metadata(path: &str) -> Result<NbmusicDemux, String> {
    demux_nbmusic_scoped(path, DemuxScope::Metadata)
}

/// 只解析字幕 Cue：跳过音频轨道的数据拷贝，供播放器加载 LRC 使用。
pub fn demux_nbmusic_subtitles(path: &str) -> Result<NbmusicDemux, String> {
    demux_nbmusic_scoped(path, DemuxScope::Subtitles)
}

fn demux_nbmusic_scoped(path: &str, scope: DemuxScope) -> Result<NbmusicDemux, String> {
    let parts = read_demux_parts(path, scope)?;
    assemble_demux(parts)
}

/// 解封装过程中收集到的原始数据，交给 `assemble_demux` 组装成结构化结果。
struct DemuxParts {
    scope: DemuxScope,
    duration_ms: u64,
    info_title: String,
    tracks: Vec<ParsedTrack>,
    blocks: HashMap<u64, Vec<RawBlock>>,
    attachments: Vec<AttachmentFile>,
    global_tags: Vec<(String, String)>,
    track_tags: Vec<(u64, Vec<(String, String)>)>,
}

/// 带位置追踪的 EBML 顺序读取器。
///
/// 音频帧占了 `.nbmusic` 95% 以上的体积，而打开文件 / 导入扫描 / 加载歌词只需要
/// 头部标签、轨道表和字幕块。这里按元素头跳读：关心的小元素读进内存，
/// 其余（尤其是 Cluster 里的音频帧）直接 Seek 跳过，不再整份文件读入内存。
struct EbmlStream<R: std::io::Read + std::io::Seek> {
    inner: std::io::BufReader<R>,
    pos: u64,
    len: u64,
}

impl<R: std::io::Read + std::io::Seek> EbmlStream<R> {
    fn open(mut inner: R) -> Result<Self, String> {
        let len = inner
            .seek(std::io::SeekFrom::End(0))
            .map_err(|e| format!("读取 .nbmusic 失败: {e}"))?;
        inner
            .seek(std::io::SeekFrom::Start(0))
            .map_err(|e| format!("读取 .nbmusic 失败: {e}"))?;
        Ok(Self {
            inner: std::io::BufReader::with_capacity(1 << 20, inner),
            pos: 0,
            len,
        })
    }

    /// 元素结束位置：未知长度一律延伸到文件尾。
    fn end_of(&self, size: Option<u64>) -> u64 {
        match size {
            Some(size) => self.pos.saturating_add(size).min(self.len),
            None => self.len,
        }
    }

    fn seek_to(&mut self, target: u64) -> Result<(), String> {
        let target = target.min(self.len);
        if target != self.pos {
            self.inner
                .seek(std::io::SeekFrom::Start(target))
                .map_err(|e| format!("读取 .nbmusic 失败: {e}"))?;
            self.pos = target;
        }
        Ok(())
    }

    fn read_bytes(&mut self, buf: &mut [u8]) -> Result<(), String> {
        self.inner
            .read_exact(buf)
            .map_err(|e| format!("读取 .nbmusic 失败: {e}"))?;
        self.pos += buf.len() as u64;
        Ok(())
    }

    /// 跳到 `end`。小段跳跃直接顺序读掉：`BufReader` 每次 seek 都会丢弃缓冲区并触发
    /// 一次系统调用，逐帧 seek 反而比顺序读完慢一个数量级（一支 20 MB 的曲子有 2 万帧）。
    fn skip_forward(&mut self, end: u64) -> Result<(), String> {
        let end = end.min(self.len);
        if end <= self.pos {
            return Ok(());
        }
        let count = end - self.pos;
        if count > (1 << 16) {
            return self.seek_to(end);
        }
        let mut scratch = [0u8; 8192];
        let mut left = count;
        while left > 0 {
            let take = left.min(scratch.len() as u64) as usize;
            self.read_bytes(&mut scratch[..take])?;
            left -= take as u64;
        }
        Ok(())
    }

    fn read_id(&mut self) -> Result<u32, String> {
        let mut first = [0u8; 1];
        self.read_bytes(&mut first)?;
        let byte = first[0];
        if byte == 0 {
            return Err("EBML ID 非法（首字节为 0）".to_string());
        }
        let len = byte.leading_zeros() as usize + 1;
        if len > 4 {
            return Err("EBML ID 长度超过 4 字节".to_string());
        }
        // ID 在 EBML 里按自身长度左对齐存放，这里转成「右对齐」的 u32 再比较常量
        let mut raw = [0u8; 4];
        raw[0] = byte;
        if len > 1 {
            let mut tail = [0u8; 3];
            self.read_bytes(&mut tail[..len - 1])?;
            raw[1..len].copy_from_slice(&tail[..len - 1]);
        }
        let mut buf = [0u8; 4];
        buf[4 - len..].copy_from_slice(&raw[..len]);
        Ok(u32::from_be_bytes(buf))
    }

    fn read_size(&mut self) -> Result<Option<u64>, String> {
        let mut first = [0u8; 1];
        self.read_bytes(&mut first)?;
        let byte = first[0];
        if byte == 0 {
            return Err("EBML 长度非法（首字节为 0）".to_string());
        }
        let len = byte.leading_zeros() as usize + 1; // 1..=8
        let mask = 0xFFu64 >> len;
        let mut value = byte as u64 & mask;
        let mut all_ones = value == mask;
        if len > 1 {
            let mut tail = [0xFFu8; 7];
            self.read_bytes(&mut tail[..len - 1])?;
            for &item in &tail[..len - 1] {
                if item != 0xFF {
                    all_ones = false;
                }
                value = (value << 8) | item as u64;
            }
        }
        Ok(if all_ones { None } else { Some(value) })
    }

    /// 顺序读出下一个元素的 ID 与长度；到达文件尾返回 None。
    fn next_header(&mut self) -> Result<Option<(u32, Option<u64>)>, String> {
        if self.pos >= self.len {
            return Ok(None);
        }
        let id = self.read_id()?;
        let size = self.read_size()?;
        Ok(Some((id, size)))
    }

    /// 读出当前元素剩余的全部 payload（只用于标签、轨道表这类小元素）。
    fn read_payload(&mut self, end: u64) -> Result<Vec<u8>, String> {
        let size = end.saturating_sub(self.pos);
        let mut buf = vec![0u8; size as usize];
        self.read_bytes(&mut buf)?;
        Ok(buf)
    }
}

fn read_demux_parts(path: &str, scope: DemuxScope) -> Result<DemuxParts, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("读取 .nbmusic 失败: {e}"))?;
    let mut stream = EbmlStream::open(file)?;
    if stream.len < 4 {
        return Err("不是 EBML/Matroska 文件".to_string());
    }
    let mut magic = [0u8; 4];
    stream.read_bytes(&mut magic)?;
    if magic != *ID_EBML {
        return Err("不是 EBML/Matroska 文件".to_string());
    }
    stream.seek_to(0)?;

    let mut parts = DemuxParts {
        scope,
        duration_ms: 0,
        info_title: String::new(),
        tracks: Vec::new(),
        blocks: HashMap::new(),
        attachments: Vec::new(),
        global_tags: Vec::new(),
        track_tags: Vec::new(),
    };

    while let Some((id, size)) = stream.next_header()? {
        let end = stream.end_of(size);
        if id == 0x18538067 {
            read_segment(&mut stream, end, &mut parts)?;
        }
        stream.seek_to(end)?;
    }
    Ok(parts)
}

fn read_segment<R: std::io::Read + std::io::Seek>(
    stream: &mut EbmlStream<R>,
    end: u64,
    parts: &mut DemuxParts,
) -> Result<(), String> {
    let scope = parts.scope;
    let mut audio_numbers: Vec<u64> = Vec::new();
    while stream.pos < end {
        let Some((id, size)) = stream.next_header()? else {
            break;
        };
        let child_end = stream.end_of(size);
        match id {
            0x1549A966 => {
                let payload = stream.read_payload(child_end)?;
                for (info_id, info_value) in parse_children(&payload)? {
                    match info_id {
                        0x4489 => {
                            let ms = read_float(info_value);
                            if ms.is_finite() && ms > 0.0 {
                                parts.duration_ms = ms as u64;
                            }
                        }
                        0x7BA9 => parts.info_title = String::from_utf8_lossy(info_value).to_string(),
                        _ => {}
                    }
                }
            }
            0x1654AE6B => {
                let payload = stream.read_payload(child_end)?;
                for (track_id, track_body) in parse_children(&payload)? {
                    if track_id == 0xAE {
                        if let Some(track) = parse_track_entry(track_body) {
                            if track.track_type == TRACK_TYPE_AUDIO {
                                audio_numbers.push(track.number);
                            }
                            parts.tracks.push(track);
                        }
                    }
                }
            }
            0x1254C367 => {
                let payload = stream.read_payload(child_end)?;
                for (tag_id, tag_body) in parse_children(&payload)? {
                    if tag_id == 0x7373 {
                        let (target, tags) = parse_tag(tag_body)?;
                        if let Some(uid) = target {
                            parts.track_tags.push((uid, tags));
                        } else {
                            parts.global_tags.extend(tags);
                        }
                    }
                }
            }
            0x1941A469 => read_attachments(stream, child_end, &mut parts.attachments)?,
            0x1F43B675 => {
                if scope != DemuxScope::Metadata {
                    // 播放歌词只需要字幕块；跳过音频块，音频数据一个字节都不读。
                    let skip_tracks: &[u64] = if scope == DemuxScope::Subtitles {
                        &audio_numbers
                    } else {
                        &[]
                    };
                    read_cluster(stream, child_end, skip_tracks, &mut parts.blocks)?;
                }
            }
            _ => {}
        }
        stream.seek_to(child_end)?;
    }
    Ok(())
}

/// 顺序解析 Attachments：只把封面 / 字体数据读进内存。
/// 歌单容器会把整首 `.nbmusic`（几十到几百 MB）作为附件嵌入，这类数据必须跳过。
fn read_attachments<R: std::io::Read + std::io::Seek>(
    stream: &mut EbmlStream<R>,
    end: u64,
    out: &mut Vec<AttachmentFile>,
) -> Result<(), String> {
    while stream.pos < end {
        let Some((id, size)) = stream.next_header()? else {
            break;
        };
        let child_end = stream.end_of(size);
        if id == 0x61A7 {
            if let Some(attachment) = read_attachment(stream, child_end)? {
                out.push(attachment);
            }
        }
        stream.seek_to(child_end)?;
    }
    Ok(())
}

fn read_attachment<R: std::io::Read + std::io::Seek>(
    stream: &mut EbmlStream<R>,
    end: u64,
) -> Result<Option<AttachmentFile>, String> {
    let mut uid = 0u64;
    let mut name = String::new();
    let mut mime = String::new();
    let mut data_range: Option<(u64, u64)> = None;
    while stream.pos < end {
        let Some((id, size)) = stream.next_header()? else {
            break;
        };
        let field_end = stream.end_of(size);
        match id {
            0x46AE => {
                let payload = stream.read_payload(field_end)?;
                uid = read_uint(&payload);
            }
            0x466E => {
                let payload = stream.read_payload(field_end)?;
                name = String::from_utf8_lossy(&payload).to_string();
            }
            0x4660 => {
                let payload = stream.read_payload(field_end)?;
                mime = String::from_utf8_lossy(&payload).to_string();
            }
            // FileData 先记下区间：MIME 可能写在后面，读完元信息再决定是否回读。
            0x465C => data_range = Some((stream.pos, field_end)),
            _ => {}
        }
        stream.seek_to(field_end)?;
    }

    let keep_data = mime.starts_with("image/") || mime.starts_with("font/");
    let mut data = Vec::new();
    if keep_data {
        if let Some((start, data_end)) = data_range {
            stream.seek_to(start)?;
            data = stream.read_payload(data_end)?;
        }
    }
    stream.seek_to(end)?;
    if name.is_empty() && mime.is_empty() {
        return Ok(None);
    }
    Ok(Some(AttachmentFile {
        uid,
        name,
        mime,
        data,
    }))
}

fn read_cluster<R: std::io::Read + std::io::Seek>(
    stream: &mut EbmlStream<R>,
    end: u64,
    skip_tracks: &[u64],
    blocks: &mut HashMap<u64, Vec<RawBlock>>,
) -> Result<(), String> {
    let mut cluster_ts = 0u64;
    while stream.pos < end {
        let Some((id, size)) = stream.next_header()? else {
            break;
        };
        let child_end = stream.end_of(size);
        match id {
            0xE7 => {
                let payload = stream.read_payload(child_end)?;
                cluster_ts = read_uint(&payload);
            }
            0xA3 => read_block(stream, child_end, cluster_ts, skip_tracks, blocks)?,
            0xA0 => read_block_group(stream, child_end, cluster_ts, skip_tracks, blocks)?,
            _ => {}
        }
        stream.seek_to(child_end)?;
    }
    Ok(())
}

fn read_block_group<R: std::io::Read + std::io::Seek>(
    stream: &mut EbmlStream<R>,
    end: u64,
    cluster_ts: u64,
    skip_tracks: &[u64],
    blocks: &mut HashMap<u64, Vec<RawBlock>>,
) -> Result<(), String> {
    while stream.pos < end {
        let Some((id, size)) = stream.next_header()? else {
            break;
        };
        let child_end = stream.end_of(size);
        if id == 0xA1 {
            read_block(stream, child_end, cluster_ts, skip_tracks, blocks)?;
        }
        stream.seek_to(child_end)?;
    }
    Ok(())
}

/// 直接从流里读一个 Block：块头就地解析，帧数据一次性读进独立 Vec，
/// 不再「整块读进缓冲 → 再 to_vec 拷一份」，大文件的解封装内存和耗时都少一半。
fn read_block<R: std::io::Read + std::io::Seek>(
    stream: &mut EbmlStream<R>,
    end: u64,
    cluster_ts: u64,
    skip_tracks: &[u64],
    blocks: &mut HashMap<u64, Vec<RawBlock>>,
) -> Result<(), String> {
    let mut first = [0u8; 1];
    stream.read_bytes(&mut first)?;
    if first[0] == 0 {
        return Err("EBML Block 轨道号非法".to_string());
    }
    let len = first[0].leading_zeros() as usize + 1;
    if len > 8 {
        return Err("EBML Block 轨道号超过 8 字节".to_string());
    }
    let mut track = first[0] as u64 & ((1u64 << (8 - len)) - 1);
    if len > 1 {
        let mut tail = [0u8; 7];
        stream.read_bytes(&mut tail[..len - 1])?;
        for &item in &tail[..len - 1] {
            track = (track << 8) | item as u64;
        }
    }
    let mut head = [0u8; 3];
    stream.read_bytes(&mut head)?;
    let rel = i16::from_be_bytes([head[0], head[1]]);
    let flags = head[2];
    let ts = (cluster_ts as i64 + rel as i64).max(0) as u64;

    if flags & 0x06 == 0 && !skip_tracks.contains(&track) {
        let size = end.saturating_sub(stream.pos);
        let mut data = vec![0u8; size as usize];
        stream.read_bytes(&mut data)?;
        blocks.entry(track).or_default().push(RawBlock { ts, data });
    } else {
        // 跳过不关心的块（例如只看字幕时的音频帧）
        stream.skip_forward(end)?;
    }
    Ok(())
}

fn assemble_demux(parts: DemuxParts) -> Result<NbmusicDemux, String> {
    let DemuxParts {
        scope,
        mut duration_ms,
        info_title,
        tracks,
        mut blocks,
        attachments,
        global_tags,
        track_tags,
    } = parts;

    let spec = global_tags
        .iter()
        .find(|(name, _)| name == "NBMUSIC_SPEC")
        .map(|(_, value)| value.clone())
        .ok_or_else(|| "不是 .nbmusic：缺少 NBMUSIC_SPEC".to_string())?;
    let id = global_tags
        .iter()
        .find(|(name, _)| name == "NBMUSIC_ID")
        .map(|(_, value)| value.clone())
        .unwrap_or_else(|| "unknown".to_string());
    let title = global_tags
        .iter()
        .find(|(name, _)| name == "TITLE")
        .map(|(_, value)| value.clone())
        .filter(|value| !value.is_empty())
        .unwrap_or(info_title);
    let artist = global_tags
        .iter()
        .find(|(name, _)| name == "ARTIST")
        .map(|(_, value)| value.clone())
        .unwrap_or_default();
    let album = global_tags
        .iter()
        .find(|(name, _)| name == "ALBUM")
        .map(|(_, value)| value.clone())
        .unwrap_or_default();

    // 在线链接模式标记：必须在音频轨校验之前读出来，链接模式本来就没有音频轨
    let link = global_tags
        .iter()
        .find(|(name, _)| name == "NBMUSIC_LINK")
        .and_then(|(_, value)| serde_json::from_str::<NbmusicLink>(value).ok())
        .filter(|link| !link.provider.trim().is_empty() && !link.song_id.trim().is_empty());

    // 歌单容器：内嵌多个 .nbmusic 附件，没有自己的音频轨
    let playlist = global_tags
        .iter()
        .find(|(name, _)| name == "NBMUSIC_PLAYLIST")
        .and_then(|(_, value)| serde_json::from_str::<NbmusicPlaylist>(value).ok())
        .filter(|playlist| !playlist.entries.is_empty());

    let mut audio_tracks: Vec<DemuxAudioTrack> = Vec::new();
    for track in tracks.iter().filter(|track| track.track_type == TRACK_TYPE_AUDIO) {
        let mut frames: Vec<(u64, Vec<u8>)> = blocks
            .remove(&track.number)
            .map(|list| list.into_iter().map(|block| (block.ts, block.data)).collect())
            .unwrap_or_default();
        frames.sort_by_key(|(ts, _)| *ts);
        // 轻量解析时不带帧，但轨道仍要保留供音轨枚举/双声道判定使用。
        if frames.is_empty() && scope == DemuxScope::Full {
            continue;
        }
        let tags = track_tags
            .iter()
            .find(|(uid, _)| *uid == track.uid)
            .map(|(_, tags)| tags.clone())
            .unwrap_or_default();
        let channel_programs = tags
            .iter()
            .find(|(name, _)| name == "NBMUSIC_CHANNEL_PROGRAMS")
            .and_then(|(_, value)| serde_json::from_str::<Vec<ChannelProgram>>(value).ok())
            .unwrap_or_default();
        let dual_role = tags
            .iter()
            .find(|(name, _)| name == "NBMUSIC_DUAL_ROLE")
            .and_then(|(_, value)| normalize_dual_side(Some(value)));
        audio_tracks.push(DemuxAudioTrack {
            uid: track.uid.to_string(),
            codec_id: track.codec_id.clone(),
            codec_private: track.codec_private.clone(),
            sample_rate: if track.sample_rate > 0.0 { track.sample_rate } else { 44100.0 },
            channels: if track.channels > 0 { track.channels } else { 2 },
            bit_depth: track.bit_depth,
            language: track.language.clone(),
            title: track.name.clone(),
            default: track.default,
            dual_role,
            channel_programs,
            frames,
        });
    }
    // 在线链接 / 歌单模式本来就没有音频轨；既无音频又无链接/歌单才判定为损坏文件
    if audio_tracks.is_empty() && link.is_none() && playlist.is_none() {
        return Err(".nbmusic 中没有可用音频轨".to_string());
    }

    let mut subtitle_tracks: Vec<DemuxSubtitleTrack> = Vec::new();
    for track in tracks.iter().filter(|track| track.track_type == TRACK_TYPE_SUBTITLE && track.codec_id.eq_ignore_ascii_case("S_TEXT/NBMUSIC")) {
        let meta: SubtitleCodecMeta = serde_json::from_slice(&track.codec_private).unwrap_or_default();
        let mut cues: Vec<Cue> = blocks
            .remove(&track.number)
            .map(|list| {
                list.into_iter()
                    .filter_map(|block| serde_json::from_slice::<Cue>(&block.data).ok())
                    .collect()
            })
            .unwrap_or_default();
        cues.sort_by_key(|cue| cue.start_ms);
        let tags = track_tags
            .iter()
            .find(|(uid, _)| *uid == track.uid)
            .map(|(_, tags)| tags.clone())
            .unwrap_or_default();
        let tag_value = |name: &str| {
            tags.iter()
                .find(|(tag_name, _)| tag_name == name)
                .map(|(_, value)| value.clone())
        };
        let bindings = if !meta.audio_bindings.is_empty() {
            meta.audio_bindings
        } else if let Some(value) = tag_value("NBMUSIC_AUDIO_BINDINGS") {
            serde_json::from_str::<Vec<AudioBinding>>(&value).unwrap_or_default()
        } else {
            Vec::new()
        };
        let roles = if !meta.roles.is_empty() {
            meta.roles
        } else if let Some(value) = tag_value("NBMUSIC_SUBTITLE_ROLES") {
            serde_json::from_str::<Vec<String>>(&value).unwrap_or_default()
        } else {
            vec!["original".to_string()]
        };
        let offset_ms = tag_value("NBMUSIC_LYRICS_OFFSET_MS").and_then(|value| value.parse().ok());
        let forced = tag_value("NBMUSIC_SUBTITLE_FORCED")
            .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        log::debug!("[NBMusic] 字幕轨 v{}：{} 条 Cue", meta.v, cues.len());
        subtitle_tracks.push(DemuxSubtitleTrack {
            uid: if meta.uid.is_empty() { track.uid.to_string() } else { meta.uid },
            language: if meta.language.is_empty() { track.language.clone() } else { meta.language },
            roles,
            audio_bindings: bindings,
            pronunciation_scheme: meta
                .pronunciation_scheme
                .or_else(|| tag_value("NBMUSIC_PRONUNCIATION_SCHEME")),
            source_subtitle_uid: tag_value("NBMUSIC_SOURCE_SUBTITLE"),
            title: track.name.clone(),
            default: track.default,
            forced,
            offset_ms,
            dual_side: normalize_dual_side(tag_value("NBMUSIC_DUAL_SIDE").as_deref()),
            cues,
        });
    }

    let fonts_tag = global_tags
        .iter()
        .find(|(name, _)| name == "NBMUSIC_FONTS")
        .and_then(|(_, value)| serde_json::from_str::<Vec<FontAttachment>>(value).ok())
        .unwrap_or_default();
    let mut fonts = Vec::new();
    for attachment in attachments.iter().filter(|file| file.mime.starts_with("font/")) {
        let metadata = fonts_tag
            .iter()
            .find(|font| font.attachment_uid == attachment.uid.to_string())
            .cloned()
            .unwrap_or_else(|| FontAttachment {
                attachment_uid: attachment.uid.to_string(),
                file_name: attachment.name.clone(),
                mime: attachment.mime.clone(),
                family: Path::new(&attachment.name)
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or("Embedded Font")
                    .to_string(),
                style: None,
                weight: None,
                license: None,
                subset: None,
                sha256: None,
            });
        fonts.push(FoundFont {
            metadata,
            data: attachment.data.clone(),
        });
    }

    let climaxes = global_tags
        .iter()
        .find(|(name, _)| name == "NBMUSIC_CLIMAX")
        .and_then(|(_, value)| serde_json::from_str::<Vec<ClimaxMarker>>(value).ok())
        .unwrap_or_default();

    let cover = attachments
        .iter()
        .filter(|file| file.mime.starts_with("image/"))
        .max_by_key(|file| if file.name.to_ascii_lowercase().contains("front") { 1 } else { 0 })
        .map(|file| (file.mime.clone(), file.data.clone()));

    if duration_ms == 0 {
        duration_ms = audio_tracks
            .iter()
            .flat_map(|track| track.frames.iter().map(|(ts, _)| *ts))
            .max()
            .unwrap_or(0);
        duration_ms = duration_ms.max(
            subtitle_tracks
                .iter()
                .flat_map(|track| track.cues.iter().map(|cue| cue.end_ms))
                .max()
                .unwrap_or(0),
        );
    }

    Ok(NbmusicDemux {
        spec,
        id,
        title,
        artist,
        album,
        duration_ms,
        audio_tracks,
        subtitle_tracks,
        cover,
        fonts,
        climaxes,
        link,
        playlist,
    })
}


// ─────────────────────────── 查询 / 播放提取 ───────────────────────────

pub fn probe_nbmusic_file(path: &str) -> Result<NbmusicProbe, String> {
    let demux = demux_nbmusic_subtitles(path)?;
    Ok(NbmusicProbe {
        spec: demux.spec,
        id: demux.id,
        title: demux.title,
        artist: demux.artist,
        album: demux.album,
        duration_ms: demux.duration_ms,
        audio_tracks: demux
            .audio_tracks
            .iter()
            .map(|track| NbmusicAudioTrackInfo {
                uid: track.uid.clone(),
                codec: track.codec_id.clone(),
                sample_rate: track.sample_rate,
                channels: track.channels,
                language: track.language.clone(),
                title: track.title.clone(),
                default: track.default,
                dual_role: track.dual_role.clone(),
            })
            .collect(),
        subtitle_tracks: demux
            .subtitle_tracks
            .iter()
            .map(|track| NbmusicSubtitleTrackInfo {
                uid: track.uid.clone(),
                language: track.language.clone(),
                roles: track.roles.clone(),
                audio_bindings: track.audio_bindings.clone(),
                pronunciation_scheme: track.pronunciation_scheme.clone(),
                source_subtitle_uid: track.source_subtitle_uid.clone(),
                title: track.title.clone(),
                default: track.default,
                forced: track.forced,
                offset_ms: track.offset_ms,
                dual_side: track.dual_side.clone(),
                cue_count: track.cues.len(),
            })
            .collect(),
        has_cover: demux.cover.is_some(),
        fonts: demux.fonts.iter().map(|font| font.metadata.clone()).collect(),
        climaxes: demux.climaxes,
        link: demux.link,
    })
}

/// 轻量解析结果：只保留播放列表/播放器需要的字段，供进程内缓存复用。
#[derive(Clone)]
struct NbmusicSummary {
    title: String,
    artist: String,
    album: String,
    duration_ms: u64,
    is_dual: bool,
    link: Option<NbmusicLink>,
    playlist: Option<NbmusicPlaylist>,
    audio_tracks: Vec<NbmusicAudioTrackOption>,
}

struct SummaryEntry {
    mtime_ms: u128,
    size: u64,
    summary: NbmusicSummary,
}

/// 同一文件在导入扫描、播放取流、音轨枚举时会多次解析头部；
/// 按 mtime + size 失效的小缓存避免反复读整份容器。
static NBMUSIC_SUMMARY_CACHE: OnceLock<Mutex<HashMap<PathBuf, SummaryEntry>>> = OnceLock::new();

fn nbmusic_file_stamp(path: &Path) -> Option<(u128, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    Some((mtime, meta.len()))
}

fn nbmusic_summary(path: &str) -> Result<NbmusicSummary, String> {
    let file_path = PathBuf::from(path);
    let (mtime_ms, size) = nbmusic_file_stamp(&file_path)
        .ok_or_else(|| format!("无法读取 .nbmusic 信息：{path}"))?;
    let cache = NBMUSIC_SUMMARY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(entry) = guard.get(&file_path) {
            if entry.mtime_ms == mtime_ms && entry.size == size {
                return Ok(entry.summary.clone());
            }
        }
    }

    let demux = demux_nbmusic_metadata(path)?;
    // 旧文件若没写 Info/Duration，退回完整解析一次拿帧时间戳（仅这种文件会走慢路径）
    let mut duration_ms = demux.duration_ms;
    if duration_ms == 0 && !demux.audio_tracks.is_empty() {
        duration_ms = demux_nbmusic(path)
            .map(|full| full.duration_ms)
            .unwrap_or(0);
    }
    let summary = NbmusicSummary {
        title: demux.title.clone(),
        artist: demux.artist.clone(),
        album: demux.album.clone(),
        duration_ms,
        is_dual: declares_dual_project(&demux),
        link: demux.link.clone(),
        playlist: demux.playlist.clone(),
        audio_tracks: demux
            .audio_tracks
            .iter()
            .enumerate()
            .map(|(index, track)| NbmusicAudioTrackOption {
                index,
                uid: track.uid.clone(),
                codec: track.codec_id.clone(),
                sample_rate: track.sample_rate,
                channels: track.channels,
                language: track.language.clone(),
                title: track.title.clone(),
                default: track.default,
                dual_role: track.dual_role.clone(),
            })
            .collect(),
    };
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(
            file_path,
            SummaryEntry {
                mtime_ms,
                size,
                summary: summary.clone(),
            },
        );
    }
    Ok(summary)
}

pub fn read_basic_metadata(path: &str) -> Result<(String, String, String, u64), String> {
    let summary = nbmusic_summary(path)?;
    Ok((
        summary.title,
        summary.artist,
        summary.album,
        summary.duration_ms,
    ))
}

/// 一次轻量解析同时取出「基础元信息 + 在线链接」。
///
/// 导入 `.nbmusic` 时只需要读一遍标签：链接模式的容器本身没有音频/封面/字幕，
/// 元信息与封面都只能靠 NBMUSIC_LINK 里的平台身份补齐，若分两次解析等于把
/// 同一段文件读两遍。
pub fn read_basic_metadata_with_link(
    path: &str,
) -> Result<(String, String, String, u64, Option<NbmusicLink>), String> {
    let summary = nbmusic_summary(path)?;
    Ok((
        summary.title,
        summary.artist,
        summary.album,
        summary.duration_ms,
        summary.link,
    ))
}

/// 只取在线链接身份（不含其它标签），供封面兜底等只看链接的调用点使用。
pub fn read_link(path: &str) -> Option<NbmusicLink> {
    nbmusic_summary(path).ok().and_then(|summary| summary.link)
}

/// 编辑工程里音频轨对应的文件扩展名。
fn project_audio_ext(codec_id: &str) -> Option<&'static str> {
    let codec = codec_id.to_ascii_uppercase();
    if codec.starts_with("A_AAC") {
        Some("aac")
    } else if codec.starts_with("A_MPEG") {
        Some("mp3")
    } else if codec.starts_with("A_FLAC") {
        Some("flac")
    } else if codec.starts_with("A_PCM") {
        Some("wav")
    } else {
        None
    }
}

/// 工程缓存目录里已经解出的音频文件（按轨序 + 编码判断）。
fn project_audio_path(dir: &Path, index: usize, codec_id: &str) -> Option<PathBuf> {
    let ext = project_audio_ext(codec_id)?;
    let candidate = dir.join(format!("audio-{}.{}", index + 1, ext));
    if std::fs::metadata(&candidate)
        .map(|meta| meta.len() > 0)
        .unwrap_or(false)
    {
        Some(candidate)
    } else {
        None
    }
}

/// 把 `.nbmusic` 解成可编辑工程：音频 / 封面 / 字体落到临时目录，
/// 字幕 Cue 与标签直接转为结构化 JSON，供编辑页面加载后再次 mux。
pub fn load_nbmusic_project_file(path: &str) -> Result<NbmusicProject, String> {
    cleanup_stray_cover_files(path);
    // 工程缓存目录按「路径 + mtime + 文件大小」命名：同一份文件重复打开时
    // 直接复用已解出的音频文件，只重读字幕与标签，不再整份解封装一遍。
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut hasher);
    nbmusic_file_stamp(Path::new(path)).hash(&mut hasher);
    let work_dir = std::env::temp_dir().join(format!("neobox_nbmusic_edit_{:016x}", hasher.finish()));
    std::fs::create_dir_all(&work_dir).map_err(|e| format!("创建编辑临时目录失败: {e}"))?;

    // 先只解析元信息 + 字幕（跳过音频帧）；音频文件都在缓存里就到此为止。
    let mut demux = demux_nbmusic_subtitles(path)?;
    // 歌单容器由多个内嵌文件组成，不能当成单个工程打开并覆盖保存
    if demux.playlist.is_some() {
        return Err("这是歌单文件，只用于播放，不能作为工程编辑".to_string());
    }
    let audio_cached = !demux.audio_tracks.is_empty()
        && demux
            .audio_tracks
            .iter()
            .enumerate()
            .all(|(index, track)| project_audio_path(&work_dir, index, &track.codec_id).is_some());
    if !audio_cached {
        demux = demux_nbmusic(path)?;
    }
    let NbmusicDemux {
        spec,
        id,
        title,
        artist,
        album,
        duration_ms,
        audio_tracks: demux_audio_tracks,
        subtitle_tracks: demux_subtitle_tracks,
        cover,
        fonts: demux_fonts,
        climaxes,
        link,
        playlist: _,
    } = demux;
    // 轻量解析没有帧时间戳；Info 里没写时长时用摘要缓存兜底
    let duration_ms = if duration_ms > 0 {
        duration_ms
    } else {
        nbmusic_summary(path).map(|summary| summary.duration_ms).unwrap_or(0)
    };

    let mut audio_tracks = Vec::new();
    for (index, track) in demux_audio_tracks.into_iter().enumerate() {
        let output = match project_audio_path(&work_dir, index, &track.codec_id) {
            Some(existing) => existing,
            None => {
                let ext = project_audio_ext(&track.codec_id)
                    .ok_or_else(|| format!("暂不支持编辑 {} 音频轨", track.codec_id))?;
                let output = work_dir.join(format!("audio-{}.{}", index + 1, ext));
                crate::matroska::write_playable_audio_parts(
                    &track.codec_id,
                    &track.codec_private,
                    track.sample_rate,
                    track.channels,
                    track.bit_depth,
                    &track.frames,
                    &output,
                )?;
                output
            }
        };
        audio_tracks.push(NbmusicProjectAudio {
            path: output.to_string_lossy().to_string(),
            uid: track.uid,
            codec: track.codec_id,
            sample_rate: track.sample_rate,
            channels: track.channels,
            language: track.language,
            title: track.title,
            default: track.default,
            dual_role: track.dual_role,
            channel_programs: track.channel_programs,
        });
    }

    let cover_path = cover.as_ref().and_then(|(mime, data)| {
        let ext = match mime.as_str() {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => return None,
        };
        let output = work_dir.join(format!("cover-front.{ext}"));
        std::fs::write(&output, data).ok()?;
        Some(output.to_string_lossy().to_string())
    });

    let mut fonts = Vec::new();
    for (index, font) in demux_fonts.iter().enumerate() {
        let ext = font.metadata.mime.rsplit('/').next().unwrap_or("bin");
        let output = work_dir.join(format!("font-{}.{}", index + 1, ext));
        std::fs::write(&output, &font.data)
            .map_err(|e| format!("写入编辑字体缓存失败: {e}"))?;
        fonts.push(NbmusicProjectFont {
            path: output.to_string_lossy().to_string(),
            file_name: font.metadata.file_name.clone(),
            mime: font.metadata.mime.clone(),
            family: font.metadata.family.clone(),
            style: font.metadata.style.clone(),
            weight: font.metadata.weight,
            license: font.metadata.license.clone(),
            subset: font.metadata.subset.clone(),
        });
    }

    Ok(NbmusicProject {
        source_path: path.to_string(),
        spec,
        id,
        title,
        artist,
        album,
        duration_ms,
        cover_path,
        audio_tracks,
        subtitle_tracks: demux_subtitle_tracks
            .into_iter()
            .map(|track| NbmusicProjectSubtitle {
                uid: track.uid,
                language: track.language,
                roles: track.roles,
                audio_bindings: track.audio_bindings,
                pronunciation_scheme: track.pronunciation_scheme,
                source_subtitle_uid: track.source_subtitle_uid,
                title: track.title,
                default: track.default,
                forced: track.forced,
                offset_ms: track.offset_ms,
                dual_side: track.dual_side,
                cues: track.cues,
            })
            .collect(),
        fonts,
        climaxes,
        link,
    })
}

/// 是否显式声明了双声道工程：音频轨带 left/right 角色，或字幕轨带 dualSide。
/// 多音轨不等于双声道——原唱/伴奏/多语言这类工程必须按普通多音轨处理，
/// 否则会被错误地混成左右声道并合并两条字幕。
fn declares_dual_project(demux: &NbmusicDemux) -> bool {
    demux.audio_tracks.iter().any(|track| {
        matches!(track.dual_role.as_deref(), Some("left") | Some("right"))
    }) || demux
        .subtitle_tracks
        .iter()
        .any(|track| track.dual_side.is_some())
}

/// 外部判断：给播放缓存选择混音缓存还是单轨缓存
pub fn is_dual_project(path: &str) -> bool {
    nbmusic_summary(path)
        .map(|summary| summary.is_dual)
        .unwrap_or(false)
}

/// 是否为歌单容器（内嵌多个 `.nbmusic`，打开后按歌单播放）
pub fn is_playlist_container(path: &str) -> bool {
    nbmusic_summary(path)
        .map(|summary| summary.playlist.is_some())
        .unwrap_or(false)
}

fn dual_audio_tracks(demux: &NbmusicDemux) -> Option<(&DemuxAudioTrack, &DemuxAudioTrack)> {
    if demux.audio_tracks.len() < 2 || !declares_dual_project(demux) {
        return None;
    }
    let left = demux
        .audio_tracks
        .iter()
        .find(|track| track.dual_role.as_deref() == Some("left"))
        .or_else(|| demux.audio_tracks.first())?;
    let right = demux
        .audio_tracks
        .iter()
        .find(|track| track.dual_role.as_deref() == Some("right") && !std::ptr::eq(*track, left))
        .or_else(|| {
            demux
                .audio_tracks
                .iter()
                .find(|track| !std::ptr::eq(*track, left))
        })?;
    Some((left, right))
}

/// 双声道字幕对：优先读取 dualSide，缺失时回退到字幕轨顺序。
/// 非双声道工程返回空，避免把普通多轨的两条字幕当成左右声道合并。
fn dual_subtitle_tracks(demux: &NbmusicDemux) -> Vec<&DemuxSubtitleTrack> {
    if !declares_dual_project(demux) {
        return Vec::new();
    }
    let candidates: Vec<&DemuxSubtitleTrack> = demux
        .subtitle_tracks
        .iter()
        .filter(|track| !track.cues.is_empty())
        .collect();
    if candidates.len() < 2 {
        return candidates;
    }
    let left = candidates
        .iter()
        .find(|track| track.dual_side.as_deref() == Some("left"))
        .or_else(|| candidates.first())
        .copied();
    let left_uid = left.map(|track| track.uid.as_str());
    let right = candidates
        .iter()
        .find(|track| {
            track.dual_side.as_deref() == Some("right")
                && left_uid.map(|uid| track.uid != uid).unwrap_or(true)
        })
        .or_else(|| {
            candidates
                .iter()
                .find(|track| left_uid.map(|uid| track.uid != uid).unwrap_or(true))
        })
        .copied();
    match (left, right) {
        (Some(left), Some(right)) => vec![left, right],
        (Some(left), None) => vec![left],
        _ => Vec::new(),
    }
}

fn pick_subtitle<'a>(
    demux: &'a NbmusicDemux,
    audio: &DemuxAudioTrack,
) -> Option<&'a DemuxSubtitleTrack> {
    let candidates: Vec<&DemuxSubtitleTrack> = demux
        .subtitle_tracks
        .iter()
        .filter(|track| !track.cues.is_empty())
        .collect();
    // 普通多音轨工程：字幕轨常通过 audioBindings 绑定到具体音轨，先按绑定取，
    // 否则切到伴奏/另一语言轨时会显示默认轨的字幕。
    candidates
        .iter()
        .copied()
        .find(|track| {
            track
                .audio_bindings
                .iter()
                .any(|binding| binding.track_uid == audio.uid)
                && track.roles.iter().any(|role| role == "original")
        })
        .or_else(|| {
            candidates.iter().copied().find(|track| {
                track.roles.iter().any(|role| role == "original")
                    && (track.language == audio.language || audio.language == "und")
            })
        })
        .or_else(|| {
            candidates
                .iter()
                .copied()
                .find(|track| track.roles.iter().any(|role| role == "original"))
        })
        .or_else(|| {
            demux
                .subtitle_tracks
                .iter()
                .find(|track| !track.cues.is_empty())
        })
}

/// `.nbmusic` 封面缓存目录：放在系统临时目录（%TEMP%），
/// 封面只在显示期间使用，随系统临时文件清理自动回收，不占用 AppData 播放缓存。
pub fn cover_cache_dir() -> PathBuf {
    std::env::temp_dir().join("neobox-nbmusic-cover")
}

/// 只允许把封面缓存写进系统临时目录或 %LOCALAPPDATA% 下的缓存目录。
/// 用户音频/工程所在目录绝不能出现封面缓存文件。
fn is_cache_like_dir(dir: &Path) -> bool {
    let dir = dir.to_string_lossy().to_lowercase();
    if dir.starts_with(&std::env::temp_dir().to_string_lossy().to_lowercase()) {
        return true;
    }
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|value| dir.starts_with(&value.to_lowercase()))
        .unwrap_or(false)
}

/// 清理旧版本遗留在 `.nbmusic` 同目录的封面缓存（`{文件名}_cover.jpg` 等）。
/// 这些文件属于历史 bug 产物，确认模式匹配后才删除。
pub fn cleanup_stray_cover_files(path: &str) {
    let source = Path::new(path);
    let (Some(dir), Some(name)) = (
        source.parent(),
        source.file_name().and_then(|value| value.to_str()),
    ) else {
        return;
    };
    for ext in ["jpg", "jpeg", "png", "gif", "webp"] {
        let candidate = dir.join(format!("{name}_cover.{ext}"));
        if candidate.is_file() && std::fs::remove_file(&candidate).is_ok() {
            log::info!("[NBMusic] 已清理同目录残留封面 {}", candidate.display());
        }
    }
}

fn write_cover_cache(
    cache_dir: &Path,
    cache_key: &str,
    cover: &Option<(String, Vec<u8>)>,
) -> Option<String> {
    let (mime, data) = cover.as_ref()?;

    // 兜底守卫：任何调用方传进来的路径只要不是缓存/临时目录，一律改写回临时目录，
    // 避免把封面缓存写进用户放 .nbmusic 的文件夹。
    let fallback_dir;
    let cache_dir = if is_cache_like_dir(cache_dir) {
        cache_dir
    } else {
        fallback_dir = cover_cache_dir();
        log::warn!(
            "[NBMusic] 拒绝在非缓存目录写封面：{}，改写到 {}",
            cache_dir.display(),
            fallback_dir.display()
        );
        fallback_dir.as_path()
    };

    // 播放缓存不落 PNG：PNG 封面解码后统一转成 JPEG 写入。
    // 这样播放/导入 `.nbmusic` 时缓存目录只会有 jpg，不会每次生成大体积 png。
    // PNG 转码结果的所有权交给 `bytes`（变量活到函数末尾，切片始终有效）
    let jpeg: Vec<u8>;
    let (ext, bytes): (&str, &[u8]) = if mime == "image/png" {
        let img = match image::load_from_memory_with_format(data, image::ImageFormat::Png) {
            Ok(img) => img,
            Err(error) => {
                log::warn!("[NBMusic] 解码 PNG 封面失败，跳过封面缓存：{error}");
                return None;
            }
        };
        let rgb = img.to_rgb8();
        let (width, height) = rgb.dimensions();
        let mut out = Vec::new();
        {
            let mut cursor = std::io::Cursor::new(&mut out);
            if let Err(error) = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 90)
                .write_image(
                    rgb.as_raw(),
                    width,
                    height,
                    image::ExtendedColorType::Rgb8,
                )
            {
                log::warn!("[NBMusic] PNG 封面转 JPEG 失败，跳过封面缓存：{error}");
                return None;
            }
        }
        jpeg = out;
        ("jpg", jpeg.as_slice())
    } else if mime == "image/gif" {
        ("gif", data.as_slice())
    } else if mime == "image/webp" {
        ("webp", data.as_slice())
    } else {
        ("jpg", data.as_slice())
    };

    let _ = std::fs::create_dir_all(cache_dir);
    let path = cache_dir.join(format!("{cache_key}_cover.{ext}"));
    let intact = std::fs::metadata(&path)
        .map(|meta| meta.len() == bytes.len() as u64)
        .unwrap_or(false);
    if !intact {
        // 先写同目录唯一临时文件再原子替换：封面缓存会被多线程导入/并发播放同时写入，
        // 直接 std::fs::write 覆盖同一路径会先截断目标，另一线程可能读到半截图片，
        // 并发写入也可能互相交错写出损坏的 JPEG/PNG。
        let tmp = cache_dir.join(format!(
            "{cache_key}_cover.{ext}.{}.{}.tmp",
            std::process::id(),
            temp_nonce()
        ));
        if let Err(e) = std::fs::write(&tmp, bytes) {
            let _ = std::fs::remove_file(&tmp);
            log::warn!("[NBMusic] 写封面缓存失败：{} ({e})", path.display());
            return None;
        }
        if std::fs::rename(&tmp, &path).is_err() {
            // 目标被占用（不允许替换）时退回直接写入，保持原有可用性
            let _ = std::fs::remove_file(&tmp);
            if let Err(e) = std::fs::write(&path, bytes) {
                log::warn!("[NBMusic] 写封面缓存失败：{} ({e})", path.display());
                return None;
            }
        }
    }

    // 清掉旧版本遗留的 PNG 封面缓存，避免同一首歌同时留 png/jpg 两份。
    let stale_png = cache_dir.join(format!("{cache_key}_cover.png"));
    if stale_png != path && stale_png.is_file() {
        let _ = std::fs::remove_file(&stale_png);
    }

    Some(path.to_string_lossy().to_string())
}

/// 探测已经写好的可播放缓存（按扩展名优先级），命中即直接复用，不再解封装。
/// 顺序有讲究：`m4a` 最稳，`aac` 是裸 ADTS，部分 WebView 内核不支持，放最后兜底。
fn cached_playable(cache_dir: &Path, stem: &str) -> Option<PathBuf> {
    for ext in ["m4a", "mp3", "flac", "wav", "aac"] {
        let candidate = cache_dir.join(format!("{stem}.{ext}"));
        if std::fs::metadata(&candidate)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
        {
            return Some(candidate);
        }
    }
    None
}

/// 探测已经写好的封面缓存。
fn cached_cover(cache_dir: &Path, cache_key: &str) -> Option<String> {
    for ext in ["jpg", "png", "webp", "gif"] {
        let candidate = cache_dir.join(format!("{cache_key}_cover.{ext}"));
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

/// 轻量解析没有帧时间戳，Info 里缺时长时退回摘要缓存（旧文件才会走这一支）。
fn duration_of(path: &str, demux: &NbmusicDemux) -> u64 {
    if demux.duration_ms > 0 {
        demux.duration_ms
    } else {
        nbmusic_summary(path).map(|summary| summary.duration_ms).unwrap_or(0)
    }
}

/// 把 .nbmusic 的主音频解到缓存目录，返回可播放文件路径、封面缓存、时长。
/// 与 matroska::extract_playable_audio 保持相同的调用签名，便于音乐模块复用。
pub fn extract_playable_audio(
    path: &str,
    cache_dir: &Path,
    cache_key: &str,
) -> Result<(String, Option<String>, u64), String> {
    cleanup_stray_cover_files(path);
    std::fs::create_dir_all(cache_dir).map_err(|e| format!("创建播放缓存目录失败: {e}"))?;
    let started = std::time::Instant::now();

    // 快速路径：上次已经解封装过（导入 / 播放过）就直接复用缓存文件。
    // 这时只做一次「读字幕与附件、跳过音频帧」的流式解析，不再整份读入 + 重写音频。
    let dual = is_dual_project(path);
    let cached = if dual {
        cached_playable(cache_dir, &format!("{cache_key}.stereo"))
    } else {
        cached_playable(cache_dir, cache_key)
    };
    if let Some(playable) = cached {
        // M4A 缓存已就绪时，顺手删掉上一轮遗留的同名 WAV（当时可能正被播放器占用没删掉）
        if playable
            .extension()
            .map(|ext| ext.eq_ignore_ascii_case("m4a"))
            .unwrap_or(false)
        {
            let stale_wav = playable.with_extension("wav");
            if stale_wav.is_file() {
                let _ = std::fs::remove_file(&stale_wav);
            }
        }
        let demux = demux_nbmusic_subtitles(path)?;
        let lyrics_path = cache_dir.join(format!("{cache_key}.lyrics-v4.json"));
        if !lyrics_path.is_file() {
            let lyrics = default_playback_lyrics(&demux);
            if !lyrics.lyric.is_empty() || lyrics.yrc.is_some() {
                if let Ok(json) = serde_json::to_string(&lyrics) {
                    let _ = std::fs::write(&lyrics_path, json);
                }
            }
        }
        let cover_path = match cached_cover(&cover_cache_dir(), cache_key) {
            Some(existing) => Some(existing),
            None => write_cover_cache(&cover_cache_dir(), cache_key, &demux.cover),
        };
        for (index, font) in demux.fonts.iter().enumerate() {
            let ext = font.metadata.mime.rsplit('/').next().unwrap_or("bin");
            let font_path = cache_dir.join(format!("{cache_key}_font_{index}.{ext}"));
            if !font_path.is_file() {
                let _ = std::fs::write(font_path, &font.data);
            }
        }
        log::info!(
            "[NBMusic] 播放缓存命中 {}ms：{}",
            started.elapsed().as_millis(),
            playable.display()
        );
        return Ok((
            playable.to_string_lossy().to_string(),
            cover_path,
            duration_of(path, &demux),
        ));
    }
    let demux = demux_nbmusic(path)?;

    let audio = demux
        .audio_tracks
        .iter()
        .find(|track| track.default)
        .or_else(|| demux.audio_tracks.first())
        .ok_or_else(|| ".nbmusic 没有可用音频轨".to_string())?;

    let dual_pair = dual_audio_tracks(&demux);
    let default_lyrics = default_playback_lyrics(&demux);
    if !default_lyrics.lyric.is_empty() || default_lyrics.yrc.is_some() {
        if let Ok(json) = serde_json::to_string(&default_lyrics) {
            let _ = std::fs::write(
                cache_dir.join(format!("{cache_key}.lyrics-v4.json")),
                json,
            );
        }
    }

    // 双轨工程：把两条音轨分别解成 PCM，再合成为一个立体声文件，
    // 左轨只进左声道、右轨只进右声道，前端仍然只需一个 audio 元素。
    let playable = if dual_pair.is_some() {
        match build_dual_stereo_playable(&demux, cache_dir, cache_key) {
            Ok(path) => path,
            Err(error) => {
                log::warn!("[NBMusic] 双轨立体声合成失败，回退单轨播放：{error}");
                extract_single_track_playable(audio, &demux, cache_dir, cache_key)?
            }
        }
    } else {
        extract_single_track_playable(audio, &demux, cache_dir, cache_key)?
    };

    let cover_path = write_cover_cache(&cover_cache_dir(), cache_key, &demux.cover);

    // 字体缓存：为后续字幕渲染预留，失败不影响播放。
    for (index, font) in demux.fonts.iter().enumerate() {
        let ext = font.metadata.mime.rsplit('/').next().unwrap_or("bin");
        let font_path = cache_dir.join(format!("{cache_key}_font_{index}.{ext}"));
        let _ = std::fs::write(font_path, &font.data);
    }

    log::info!(
        "[NBMusic] 冷启动准备播放文件 {}ms（{}）：{}",
        started.elapsed().as_millis(),
        if dual_pair.is_some() { "双轨混音" } else { "单轨" },
        playable.display()
    );
    Ok((playable.to_string_lossy().to_string(), cover_path, demux.duration_ms))
}

// ─────────────────── 多音轨播放：列出 / 切换音轨 ───────────────────

/// 可播放音轨选项（前端音轨选择器用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicAudioTrackOption {
    pub index: usize,
    pub uid: String,
    pub codec: String,
    pub sample_rate: f64,
    pub channels: u64,
    pub language: String,
    pub title: String,
    pub default: bool,
    pub dual_role: Option<String>,
}

pub fn list_audio_tracks(path: &str) -> Result<Vec<NbmusicAudioTrackOption>, String> {
    let summary = nbmusic_summary(path)?;
    // 歌单容器没有自己的音轨，由播放器展开为多首歌曲
    if summary.playlist.is_some() {
        return Ok(Vec::new());
    }
    // 在线链接模式没有音频轨是正常状态，返回空列表让播放器隐藏音轨选择
    if summary.audio_tracks.is_empty() && summary.link.is_none() {
        return Err(".nbmusic 没有可用音频轨".to_string());
    }
    Ok(summary.audio_tracks)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicTrackPlayback {
    pub play_path: String,
    pub duration_ms: u64,
    /// LRC 行级歌词 + YRC 逐字歌词（来自字幕轨的 chars 逐字时间）
    pub lyrics: Lyrics,
    /// 实际播放的音轨序号；null 表示双声道混音/默认轨
    pub track_index: Option<usize>,
}

/// 取指定音轨对应的字幕轨：优先按 dualSide 标记找同侧字幕轨；
/// 旧文件没有 dualSide 时，按该音轨在左右对中的位置对应字幕轨顺序
/// （两条字幕轨都是 roles=[original]、语言一致，否则会一律取到左侧字幕）。
fn single_track_subtitle<'a>(
    demux: &'a NbmusicDemux,
    track: &DemuxAudioTrack,
) -> Option<&'a DemuxSubtitleTrack> {
    let side = track.dual_role.as_deref();
    let by_side = side.and_then(|side| {
        demux
            .subtitle_tracks
            .iter()
            .find(|subtitle| !subtitle.cues.is_empty() && subtitle.dual_side.as_deref() == Some(side))
    });
    let by_order = if by_side.is_none() {
        dual_audio_tracks(demux).and_then(|(left, right)| {
            let subtitles = dual_subtitle_tracks(demux);
            if subtitles.len() < 2 {
                return None;
            }
            if left.uid == track.uid {
                Some(subtitles[0])
            } else if right.uid == track.uid {
                Some(subtitles[1])
            } else {
                None
            }
        })
    } else {
        None
    };
    by_side
        .or(by_order)
        .or_else(|| pick_subtitle(demux, track))
        .or_else(|| {
            demux
                .subtitle_tracks
                .iter()
                .find(|subtitle| !subtitle.cues.is_empty())
        })
}

/// 单条音轨对应的播放歌词（LRC + 字幕轨里的逐字 YRC）。
fn single_track_lyrics(demux: &NbmusicDemux, track: &DemuxAudioTrack) -> Lyrics {
    single_track_subtitle(demux, track)
        .map(|subtitle| subtitle_track_lyrics(&subtitle.cues))
        .unwrap_or_default()
}

/// 不指定音轨（默认播放）时的歌词：双声道工程取左右混音歌词，否则取默认音轨。
fn default_playback_lyrics(demux: &NbmusicDemux) -> Lyrics {
    if dual_audio_tracks(demux).is_some() {
        let lyrics = dual_mix_lyrics(demux);
        if !lyrics.lyric.is_empty() || lyrics.yrc.is_some() {
            return lyrics;
        }
    }
    demux
        .audio_tracks
        .iter()
        .find(|track| track.default)
        .or_else(|| demux.audio_tracks.first())
        .map(|track| single_track_lyrics(demux, track))
        .unwrap_or_default()
}

/// 解出指定音轨（None = 双声道混音/默认轨）的可播放文件与配套字幕。
/// 选中单轨时缓存文件名带 `.t{index}` 后缀，与导入时的混音缓存互不覆盖。
pub fn prepare_track_playback(
    path: &str,
    cache_dir: &Path,
    cache_key: &str,
    track_index: Option<usize>,
) -> Result<NbmusicTrackPlayback, String> {
    std::fs::create_dir_all(cache_dir).map_err(|e| format!("创建播放缓存目录失败: {e}"))?;

    // 快速路径：该音轨的播放缓存已经存在（导入/播放过一次），直接复用。
    // 只做一次跳过音频帧的流式解析来取字幕与时长，冷启动秒开。
    let cached = match track_index {
        Some(index) => cached_playable(cache_dir, &format!("{cache_key}.t{index}")),
        None => {
            if is_dual_project(path) {
                cached_playable(cache_dir, &format!("{cache_key}.stereo"))
            } else {
                cached_playable(cache_dir, cache_key)
            }
        }
    };
    if let Some(playable) = cached {
        let demux = demux_nbmusic_subtitles(path)?;
        let lyrics = match track_index {
            Some(index) => demux
                .audio_tracks
                .get(index)
                .map(|track| single_track_lyrics(&demux, track))
                .unwrap_or_default(),
            None => default_playback_lyrics(&demux),
        };
        return Ok(NbmusicTrackPlayback {
            play_path: playable.to_string_lossy().to_string(),
            duration_ms: duration_of(path, &demux),
            lyrics,
            track_index,
        });
    }

    let demux = demux_nbmusic(path)?;
    if demux.audio_tracks.is_empty() {
        return Err(".nbmusic 没有可用音频轨".to_string());
    }

    match track_index {
        Some(index) => {
            let track = demux
                .audio_tracks
                .get(index)
                .ok_or_else(|| format!("音轨序号超出范围：{index}"))?;
            let playable = write_track_playable(
                track,
                demux.duration_ms,
                cache_dir,
                &format!("{cache_key}.t{index}"),
                true,
            )?;
            Ok(NbmusicTrackPlayback {
                play_path: playable.to_string_lossy().to_string(),
                duration_ms: demux.duration_ms,
                lyrics: single_track_lyrics(&demux, track),
                track_index: Some(index),
            })
        }
        None => {
            let (playable, lyrics) = if dual_audio_tracks(&demux).is_some() {
                (
                    build_dual_stereo_playable(&demux, cache_dir, cache_key)?,
                    dual_mix_lyrics(&demux),
                )
            } else {
                let track = demux
                    .audio_tracks
                    .iter()
                    .find(|track| track.default)
                    .or_else(|| demux.audio_tracks.first())
                    .ok_or_else(|| ".nbmusic 没有可用音频轨".to_string())?;
                (
                    write_track_playable(track, demux.duration_ms, cache_dir, cache_key, true)?,
                    single_track_lyrics(&demux, track),
                )
            };
            Ok(NbmusicTrackPlayback {
                play_path: playable.to_string_lossy().to_string(),
                duration_ms: demux.duration_ms,
                lyrics,
                track_index: None,
            })
        }
    }
}

fn audio_codec_extension(codec_id: &str) -> Result<(&'static str, bool), String> {
    let codec = codec_id.to_ascii_uppercase();
    if codec.starts_with("A_AAC") {
        Ok(("aac", true))
    } else if codec.starts_with("A_MPEG") {
        Ok(("mp3", false))
    } else if codec.starts_with("A_FLAC") {
        Ok(("flac", false))
    } else if codec.starts_with("A_PCM") {
        Ok(("wav", false))
    } else {
        Err(format!("暂不支持播放 .nbmusic 的 {codec_id} 编码"))
    }
}

/// 解封装单条音频轨到缓存，AAC 额外解码成 WAV（浏览器不能直接播 ADTS）。
///
/// 关键改动：以前这里用 Media Foundation 把 AAC **重新编码** 成 M4A，
/// 一首 65 秒的歌就要 7 秒以上，双击 `.nbmusic` 冷启动时表现为「卡在加载界面」。
/// 现在只解码成 PCM WAV（约 1 秒，浏览器原生可播），M4A 压缩交给后台线程，
/// 下次打开自然命中体积更小的 m4a 缓存。
fn write_track_playable(
    track: &DemuxAudioTrack,
    _duration_ms: u64,
    cache_dir: &Path,
    stem: &str,
    compress_in_background: bool,
) -> Result<PathBuf, String> {
    // 已经写过就直接复用，避免切音轨时重复解封装
    if let Some(cached) = cached_playable(cache_dir, stem) {
        return Ok(cached);
    }
    let (ext, needs_remux) = audio_codec_extension(&track.codec_id)?;
    let temp_audio = cache_dir.join(format!("{stem}.{ext}"));
    // 直接借用帧切片写盘：不再把整条音轨 clone 进 DemuxAudio，省一次几十 MB 的内存拷贝。
    crate::matroska::write_playable_audio_parts(
        &track.codec_id,
        &track.codec_private,
        track.sample_rate,
        track.channels,
        track.bit_depth,
        &track.frames,
        &temp_audio,
    )?;
    if !needs_remux {
        return Ok(temp_audio);
    }
    let wav = cache_dir.join(format!("{stem}.wav"));
    match crate::file_convert::decode_audio_to_wav(
        &temp_audio.to_string_lossy(),
        &wav.to_string_lossy(),
    ) {
        Ok(()) => {
            let _ = std::fs::remove_file(&temp_audio);
            if compress_in_background {
                // 后台压成 M4A：不阻塞播放，下次打开改用更小的缓存
                spawn_cache_compress(wav.clone(), cache_dir.join(format!("{stem}.m4a")));
            }
            Ok(wav)
        }
        Err(error) => {
            // 解码失败时退回原来的转码路径，保证至少能播
            log::warn!("[NBMusic] AAC 解码 WAV 失败，回退转码 M4A：{error}");
            let m4a = cache_dir.join(format!("{stem}.m4a"));
            match crate::file_convert::convert_audio_impl(
                &temp_audio.to_string_lossy(),
                &m4a.to_string_lossy(),
            ) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&temp_audio);
                    Ok(m4a)
                }
                Err(error) => {
                    log::warn!("[NBMusic] AAC 封装 M4A 失败，回退直接播放 ADTS：{error}");
                    Ok(temp_audio)
                }
            }
        }
    }
}

/// 后台把 WAV 播放缓存压成 M4A。
///
/// - 同一路径只排一次任务，避免批量导入时几十个线程一起抢 CPU；
/// - 先写 `.part.m4a` 再改名，进程中途退出不会留下能被误当成有效缓存的半截文件；
/// - WAV 可能正被播放器占用，删不掉就留着，下次启动的缓存清理会处理。
fn spawn_cache_compress(wav: PathBuf, m4a: PathBuf) {
    static IN_FLIGHT: OnceLock<Mutex<std::collections::HashSet<PathBuf>>> = OnceLock::new();
    let in_flight = IN_FLIGHT.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    if m4a.is_file() {
        return;
    }
    {
        let Ok(mut set) = in_flight.lock() else { return };
        if !set.insert(m4a.clone()) {
            return;
        }
    }
    let in_flight = IN_FLIGHT.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let partial = m4a.with_extension("part.m4a");
        let ok = crate::file_convert::convert_audio_impl(
            &wav.to_string_lossy(),
            &partial.to_string_lossy(),
        )
        .is_ok()
            && std::fs::rename(&partial, &m4a).is_ok();
        if ok {
            let _ = std::fs::remove_file(&wav);
            log::info!(
                "[NBMusic] 后台压缩缓存完成 {}ms：{}",
                started.elapsed().as_millis(),
                m4a.display()
            );
        } else {
            let _ = std::fs::remove_file(&partial);
            log::warn!("[NBMusic] 后台压缩缓存失败：{}", wav.display());
        }
        if let Ok(mut set) = in_flight.lock() {
            set.remove(&m4a);
        }
    });
}

fn extract_single_track_playable(
    audio: &DemuxAudioTrack,
    demux: &NbmusicDemux,
    cache_dir: &Path,
    cache_key: &str,
) -> Result<PathBuf, String> {
    write_track_playable(audio, demux.duration_ms, cache_dir, cache_key, true)
}

fn build_dual_stereo_playable(
    demux: &NbmusicDemux,
    cache_dir: &Path,
    cache_key: &str,
) -> Result<PathBuf, String> {
    let m4a = cache_dir.join(format!("{cache_key}.stereo.m4a"));
    if m4a.is_file() && std::fs::metadata(&m4a).map(|m| m.len() > 0).unwrap_or(false) {
        return Ok(m4a);
    }
    let stereo_wav = cache_dir.join(format!("{cache_key}.stereo.wav"));
    if stereo_wav.is_file() && std::fs::metadata(&stereo_wav).map(|m| m.len() > 0).unwrap_or(false) {
        return Ok(stereo_wav);
    }

    let (left, right) =
        dual_audio_tracks(demux).ok_or_else(|| "音频轨不足两条".to_string())?;
    let tracks = [left, right];

    // 立体声文件要保留；清理临时文件时按文件名排除（闭包会把 PathBuf move 出去）
    let kept_name = stereo_wav
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();

    let mut track_files: Vec<PathBuf> = Vec::new();
    let mut wav_files: Vec<PathBuf> = Vec::new();
    let result = (|| -> Result<PathBuf, String> {
        for (index, track) in tracks.iter().enumerate() {
            let stem = format!("{cache_key}.track{index}");
            // 临时轨不排后台压缩：这里只要 PCM，编成 m4a 完全是浪费
            let track_file = write_track_playable(track, demux.duration_ms, cache_dir, &stem, false)?;
            track_files.push(track_file.clone());
            if track_file.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("wav")).unwrap_or(false) {
                // 已经是解码好的 WAV，直接拿来混音，省一次 0.85 秒的解码
                wav_files.push(track_file);
                continue;
            }
            let wav = cache_dir.join(format!("{stem}.decoded.wav"));
            crate::file_convert::decode_audio_to_wav(
                &track_file.to_string_lossy(),
                &wav.to_string_lossy(),
            )?;
            wav_files.push(wav);
        }

        mix_dual_tracks_to_stereo_wav(&wav_files[0], &wav_files[1], &stereo_wav)?;
        // 先返回 WAV 让播放立即开始（混音完就有声音），M4A 压缩挪到后台：
        // 以前这里同步转码，65 秒的工程要卡 7 秒以上。
        spawn_cache_compress(stereo_wav.clone(), m4a.clone());
        Ok(stereo_wav)
    })();

    for path in track_files.iter().chain(wav_files.iter()) {
        // 不要删刚混出来的立体声文件本身
        if path
            .file_name()
            .map(|name| name.to_string_lossy() == kept_name)
            .unwrap_or(false)
        {
            continue;
        }
        let _ = std::fs::remove_file(path);
    }
    if result.is_err() {
        let _ = std::fs::remove_file(&m4a);
    }
    result
}

struct PcmWav {
    sample_rate: u32,
    channels: u16,
    bits: u16,
    is_float: bool,
    block_align: usize,
    data: Vec<u8>,
}

fn read_pcm_wav(path: &Path) -> Result<PcmWav, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取解码 WAV 失败: {e}"))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("解码结果不是标准 WAV".to_string());
    }
    let format = u16::from_le_bytes([bytes[20], bytes[21]]);
    let channels = u16::from_le_bytes([bytes[22], bytes[23]]);
    let sample_rate = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
    let bits = u16::from_le_bytes([bytes[34], bytes[35]]);
    let block_align = u16::from_le_bytes([bytes[32], bytes[33]]) as usize;
    if &bytes[36..40] != b"data" {
        return Err("解码 WAV 缺少 data 块".to_string());
    }
    let data_len = u32::from_le_bytes([bytes[40], bytes[41], bytes[42], bytes[43]]) as usize;
    let end = 44usize.saturating_add(data_len).min(bytes.len());
    if channels == 0 || block_align == 0 || sample_rate == 0 {
        return Err("解码 WAV 参数无效".to_string());
    }
    Ok(PcmWav {
        sample_rate,
        channels,
        bits,
        is_float: format == 3,
        block_align,
        data: bytes[44..end].to_vec(),
    })
}

fn wav_sample_at(wav: &PcmWav, frame: usize, channel: usize) -> f32 {
    let bytes_per_sample = (wav.bits as usize / 8).max(1);
    let offset = frame * wav.block_align + channel.min(wav.channels as usize - 1) * bytes_per_sample;
    if offset + bytes_per_sample > wav.data.len() {
        return 0.0;
    }
    let data = &wav.data[offset..offset + bytes_per_sample];
    if wav.is_float {
        return match wav.bits {
            32 => f32::from_bits(u32::from_le_bytes([data[0], data[1], data[2], data[3]])),
            64 => f64::from_le_bytes([
                data[0], data[1], data[2], data[3], data[4], data[5], data[6], data[7],
            ]) as f32,
            _ => 0.0,
        };
    }
    match wav.bits {
        8 => (data[0] as f32 - 128.0) / 128.0,
        16 => i16::from_le_bytes([data[0], data[1]]) as f32 / 32768.0,
        24 => i32::from_le_bytes([0, data[0], data[1], data[2]]) as f32 / 8_388_608.0,
        32 => i32::from_le_bytes([data[0], data[1], data[2], data[3]]) as f32 / 2_147_483_648.0,
        _ => 0.0,
    }
}

/// 两条轨都是「单声道内容复制到左右」的立体声容器：左轨取左声道，右轨取右声道。
fn mix_dual_tracks_to_stereo_wav(
    left_path: &Path,
    right_path: &Path,
    output: &Path,
) -> Result<(), String> {
    let left = read_pcm_wav(left_path)?;
    let right = read_pcm_wav(right_path)?;
    if left.sample_rate != right.sample_rate {
        return Err(format!(
            "两条音轨采样率不一致（{} / {}），无法直接合成",
            left.sample_rate, right.sample_rate
        ));
    }
    let frames = (left.data.len() / left.block_align).min(right.data.len() / right.block_align);
    let mut pcm = Vec::with_capacity(frames * 4);
    for frame in 0..frames {
        let l = wav_sample_at(&left, frame, 0);
        let r = wav_sample_at(&right, frame, 0);
        let l = (l.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        let r = (r.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        pcm.extend_from_slice(&l.to_le_bytes());
        pcm.extend_from_slice(&r.to_le_bytes());
    }

    let channels: u16 = 2;
    let bits: u16 = 16;
    let block_align = channels * (bits / 8);
    let byte_rate = left.sample_rate * block_align as u32;
    let data_len = pcm.len() as u32;
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&left.sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(&pcm);
    std::fs::write(output, out).map_err(|e| format!("写入立体声 WAV 失败: {e}"))
}

/// 把 `.nbmusic` 的 Cue 转成 LRC：正文第一行是歌词，内联翻译作为第二行，
/// 由前端 parseLrc 还原成主歌词 + 翻译两行显示。
fn subtitle_lrc_from_cues(cues: &[Cue]) -> String {
    let events: Vec<crate::matroska::SubtitleEvent> = cues
        .iter()
        .map(|cue| {
            let mut text = cue.text.trim().to_string();
            if let Some(translation) = cue
                .translations
                .iter()
                .find(|item| !item.text.trim().is_empty())
            {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(translation.text.trim());
            }
            crate::matroska::SubtitleEvent {
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                text,
            }
        })
        .collect();
    crate::matroska::subtitle_lrc_from_events(&events)
}

/// 双轨工程把两条字幕轨合并成一条 LRC：同一时间的第一条字幕作主行、
/// 第二条作翻译行，前端 parseLrc 会还原成上下两行同时显示。
fn dual_subtitle_lrc(demux: &NbmusicDemux) -> String {
    let tracks = dual_subtitle_tracks(demux);
    if tracks.len() < 2 {
        return tracks
            .first()
            .map(|track| subtitle_lrc_from_cues(&track.cues))
            .unwrap_or_default();
    }

    let cue_text = |cue: &Cue| cue.text.replace('\r', "").trim().to_string();
    let mut events: Vec<crate::matroska::SubtitleEvent> = Vec::new();

    if tracks[0].cues.len() == tracks[1].cues.len() {
        for (left, right) in tracks[0].cues.iter().zip(tracks[1].cues.iter()) {
            let mut lines = Vec::new();
            let left_text = cue_text(left);
            let right_text = cue_text(right);
            if !left_text.is_empty() {
                lines.push(left_text);
            }
            if !right_text.is_empty() && lines.iter().all(|line| line != &right_text) {
                lines.push(right_text);
            }
            if lines.is_empty() {
                continue;
            }
            events.push(crate::matroska::SubtitleEvent {
                start_ms: left.start_ms.min(right.start_ms),
                end_ms: left.end_ms.max(right.end_ms),
                text: lines.join("\n"),
            });
        }
    } else {
        let mut by_time: std::collections::BTreeMap<u64, (u64, Vec<String>)> =
            std::collections::BTreeMap::new();
        for track in &tracks {
            for cue in &track.cues {
                let text = cue_text(cue);
                if text.is_empty() {
                    continue;
                }
                let entry = by_time
                    .entry(cue.start_ms)
                    .or_insert_with(|| (cue.end_ms, Vec::new()));
                entry.0 = entry.0.max(cue.end_ms);
                if entry.1.last().map(|last| last != &text).unwrap_or(true) {
                    entry.1.push(text);
                }
            }
        }
        for (start_ms, (end_ms, lines)) in by_time {
            events.push(crate::matroska::SubtitleEvent {
                start_ms,
                end_ms,
                text: lines.join("\n"),
            });
        }
    }

    let lrc = crate::matroska::subtitle_lrc_from_events(&events);
    if lrc.is_empty() {
        lrc
    } else {
        format!("NBMUSIC_DUAL=1\n{lrc}")
    }
}

/// 字幕轨是否带逐字时间（任一 Cue 有 chars）。
fn cues_have_chars(cues: &[Cue]) -> bool {
    cues.iter()
        .any(|cue| cue.chars.iter().any(|span| !span.text.is_empty()))
}

/// 把含逐字时间（chars）的 Cue 转成 YRC 逐字歌词：
/// `[行开始ms,行时长ms](字开始ms,字时长ms,0)字...`
///
/// 没有 chars、或 chars 拼出的正文与 `Cue.text` 对不上的行，退化为整行一个词，
/// 保证正文原样显示（逐字高亮退化为整行进度）而不会丢行。
fn subtitle_yrc_from_cues(cues: &[Cue]) -> String {
    let mut out = String::new();
    for cue in cues {
        let line_start = cue.start_ms;
        let line_dur = cue.end_ms.saturating_sub(cue.start_ms).max(1);
        let line_text = cue
            .text
            .replace('\r', "")
            .replace('\n', " ");
        let line_text = line_text.trim();
        if line_text.is_empty() {
            continue;
        }
        let mut body = String::new();
        let mut joined = String::new();
        for span in &cue.chars {
            let text = span.text.replace('\r', "").replace('\n', " ");
            if text.is_empty() {
                continue;
            }
            let dur = span.end_ms.saturating_sub(span.start_ms).max(1);
            body.push_str(&format!("({},{},0){}", span.start_ms, dur, text));
            joined.push_str(&text);
        }
        let body = if joined.trim() == line_text {
            body
        } else {
            format!("({},{},0){}", line_start, line_dur, line_text)
        };
        out.push_str(&format!("[{},{}]{}\n", line_start, line_dur, body));
    }
    out
}

/// Cue 内联翻译 → 行级 LRC（供 YRC 逐字歌词分支按时间匹配翻译）。
fn subtitle_translation_lrc_from_cues(cues: &[Cue]) -> Option<String> {
    let events: Vec<crate::matroska::SubtitleEvent> = cues
        .iter()
        .filter_map(|cue| {
            let text = cue
                .translations
                .iter()
                .find(|item| !item.text.trim().is_empty())?
                .text
                .trim()
                .to_string();
            Some(crate::matroska::SubtitleEvent {
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                text,
            })
        })
        .collect();
    if events.is_empty() {
        return None;
    }
    let lrc = crate::matroska::subtitle_lrc_from_events(&events);
    if lrc.trim().is_empty() {
        None
    } else {
        Some(lrc)
    }
}

/// 单条字幕轨 Cue → 播放器歌词（LRC 行级 + 有逐字时间时的 YRC）。
fn subtitle_track_lyrics(cues: &[Cue]) -> Lyrics {
    let lyric = subtitle_lrc_from_cues(cues);
    if !cues_have_chars(cues) {
        return Lyrics {
            lyric,
            ..Default::default()
        };
    }
    Lyrics {
        lyric,
        translation: subtitle_translation_lrc_from_cues(cues),
        yrc: Some(subtitle_yrc_from_cues(cues)),
        ..Default::default()
    }
}

/// 双声道工程混音播放的歌词：左右声道字幕同时给出行级 LRC（旧行为）
/// 与两侧各自的逐字 YRC（左侧 yrc / 右侧 yrcRight）。
fn dual_mix_lyrics(demux: &NbmusicDemux) -> Lyrics {
    let tracks = dual_subtitle_tracks(demux);
    if tracks.len() < 2 {
        return tracks
            .first()
            .map(|track| subtitle_track_lyrics(&track.cues))
            .unwrap_or_default();
    }
    let lyric = dual_subtitle_lrc(demux);
    if !cues_have_chars(&tracks[0].cues) && !cues_have_chars(&tracks[1].cues) {
        return Lyrics {
            lyric,
            ..Default::default()
        };
    }
    Lyrics {
        lyric,
        translation: None,
        roma: None,
        yrc: Some(subtitle_yrc_from_cues(&tracks[0].cues)),
        yrc_right: Some(subtitle_yrc_from_cues(&tracks[1].cues)),
    }
}

/// 左侧/右侧（或默认）字幕轨对应的播放歌词。
pub fn subtitle_lyrics_from_path(path: &str) -> Result<Lyrics, String> {
    let demux = demux_nbmusic_subtitles(path)?;
    Ok(default_playback_lyrics(&demux))
}

pub fn subtitle_lrc_from_path(path: &str) -> Result<String, String> {
    Ok(subtitle_lyrics_from_path(path)?.lyric)
}

pub fn extract_cover_to_cache(
    path: &str,
    _cache_dir: &Path,
    cache_key: &str,
) -> Option<String> {
    // 缓存键已含文件 mtime 与大小，命中即同一版封面，不必再解一次 PNG
    if let Some(existing) = cached_cover(&cover_cache_dir(), cache_key) {
        return Some(existing);
    }
    let demux = demux_nbmusic_metadata(path).ok()?;
    // 封面统一写系统临时目录，忽略调用方传入的持久缓存目录
    write_cover_cache(&cover_cache_dir(), cache_key, &demux.cover)
}

// ─────────────────────────── 歌单容器：组合 / 展开 ───────────────────────────

/// 歌单解包目录（按源文件 mtime + size 分桶，文件改动后自动换目录）。
fn playlist_cache_location(path: &Path) -> Option<(PathBuf, String)> {
    let (mtime_ms, size) = nbmusic_file_stamp(path)?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.to_string_lossy().to_lowercase().hash(&mut hasher);
    mtime_ms.hash(&mut hasher);
    size.hash(&mut hasher);
    let tag = format!("{:016x}", hasher.finish());
    Some((
        std::env::temp_dir()
            .join("neobox-nbmusic-playlist")
            .join(&tag),
        tag,
    ))
}

/// 一次读完整份歌单容器，只取出需要的内嵌 `.nbmusic` 附件。
/// 避免逐首展开时把整个容器重复读 N 遍。
fn read_embedded_attachments(
    path: &str,
    wanted: &[u64],
) -> Result<HashMap<u64, Vec<u8>>, String> {
    let data = std::fs::read(path).map_err(|e| format!("读取歌单容器失败: {e}"))?;
    let mut out: HashMap<u64, Vec<u8>> = HashMap::new();
    for (id, body) in parse_children(&data)? {
        if id != 0x18538067 {
            continue;
        }
        for (sub_id, sub_body) in parse_children(body)? {
            if sub_id != 0x1941A469 {
                continue;
            }
            for (att_id, att_body) in parse_children(sub_body)? {
                if att_id != 0x61A7 {
                    continue;
                }
                let (uid, _name, _mime, bytes) = parse_attachment_parts(att_body)?;
                if wanted.contains(&uid) {
                    if let Some(bytes) = bytes {
                        out.insert(uid, bytes.to_vec());
                    }
                }
            }
        }
    }
    Ok(out)
}

/// 歌单容器概览：只读标签里的条目清单，不解包音频（内置工具刷新列表用）。
pub fn read_playlist_summary(path: &str) -> Result<Option<NbmusicPlaylistSummary>, String> {
    if !Path::new(path).is_file() {
        return Ok(None);
    }
    let summary = nbmusic_summary(path)?;
    let Some(playlist) = summary.playlist else {
        return Ok(None);
    };
    let entries: Vec<NbmusicPlaylistSummaryEntry> = playlist
        .entries
        .iter()
        .enumerate()
        .map(|(index, entry)| NbmusicPlaylistSummaryEntry {
            index,
            title: if entry.title.trim().is_empty() {
                format!("第 {} 首", index + 1)
            } else {
                entry.title.clone()
            },
            artist: entry.artist.clone(),
            album: entry.album.clone(),
            duration_ms: entry.duration_ms,
        })
        .collect();
    let total = if summary.duration_ms > 0 {
        summary.duration_ms
    } else {
        entries.iter().map(|entry| entry.duration_ms).sum()
    };
    Ok(Some(NbmusicPlaylistSummary {
        path: path.to_string(),
        title: if playlist.title.trim().is_empty() {
            summary.title
        } else {
            playlist.title
        },
        song_count: entries.len(),
        duration_ms: total,
        size: std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0),
        entries,
    }))
}

/// 展开歌单容器：把每个内嵌 `.nbmusic` 解到 `%TEMP%`（按源文件版本复用），
/// 返回可直接交给现有播放流程的独立文件列表。
pub fn read_nbmusic_playlist(path: &str) -> Result<Option<NbmusicPlaylistInfo>, String> {
    let summary = nbmusic_summary(path)?;
    let Some(playlist) = summary.playlist else {
        return Ok(None);
    };
    let source = Path::new(path);
    let (dir, tag) = playlist_cache_location(source)
        .ok_or_else(|| format!("无法读取歌单文件信息：{path}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建歌单缓存目录失败: {e}"))?;

    // 先算好哪些条目需要解包，再一次性读取容器，避免重复读整份文件
    let mut missing: Vec<u64> = Vec::new();
    for (index, entry) in playlist.entries.iter().enumerate() {
        let output = dir.join(format!("song-{}.nbmusic", index + 1));
        let valid = std::fs::metadata(&output)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false);
        if !valid {
            let uid = entry
                .attachment_uid
                .parse::<u64>()
                .map_err(|_| format!("歌单条目附件 UID 非法：{}", entry.attachment_uid))?;
            missing.push(uid);
        }
    }
    let mut packed = if missing.is_empty() {
        HashMap::new()
    } else {
        read_embedded_attachments(path, &missing)?
    };

    let mut entries = Vec::with_capacity(playlist.entries.len());
    for (index, entry) in playlist.entries.iter().enumerate() {
        let output = dir.join(format!("song-{}.nbmusic", index + 1));
        let valid = std::fs::metadata(&output)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false);
        if !valid {
            let uid = entry
                .attachment_uid
                .parse::<u64>()
                .map_err(|_| format!("歌单条目附件 UID 非法：{}", entry.attachment_uid))?;
            let bytes = packed
                .remove(&uid)
                .ok_or_else(|| format!("歌单容器里找不到附件 {uid}"))?;
            // 唯一临时名 + 原子替换：并发展开同一歌单时互不覆盖，也不会先删掉
            // 另一方正在读取/刚写好的 song-N.nbmusic。
            let temp = output.with_extension(format!(
                "part.{}.{}",
                std::process::id(),
                temp_nonce()
            ));
            std::fs::write(&temp, &bytes)
                .map_err(|e| format!("写入歌单缓存失败: {e}"))?;
            if let Err(error) = replace_file_with_backup(&temp, &output) {
                let _ = std::fs::remove_file(&temp);
                return Err(format!("保存歌单缓存失败: {error}"));
            }
        }
        let output_text = output.to_string_lossy().to_string();
        let cover_path = extract_cover_to_cache(
            &output_text,
            &dir,
            &format!("{tag}-{}", index + 1),
        );
        let title = if entry.title.trim().is_empty() {
            format!("第 {} 首", index + 1)
        } else {
            entry.title.clone()
        };
        entries.push(NbmusicPlaylistEntryInfo {
            index,
            title,
            artist: entry.artist.clone(),
            album: entry.album.clone(),
            duration_ms: entry.duration_ms,
            link: read_link(&output_text),
            path: output_text,
            cover_path,
        });
    }

    Ok(Some(NbmusicPlaylistInfo {
        title: if playlist.title.trim().is_empty() {
            summary.title
        } else {
            playlist.title
        },
        entries,
    }))
}

/// 把多个 `.nbmusic` 组合成一个歌单容器：每个原始文件作为附件原样嵌入，
/// 不重新编码音频，打开时再按顺序解包播放。
pub fn combine_nbmusic_files_impl(
    paths: &[String],
    output: &str,
    title: Option<&str>,
) -> Result<NbmusicCombineResult, String> {
    combine_nbmusic_files_with_min(paths, output, title, 2)
}

/// 组合实现：`min_files` 由调用方决定下限（内置工具要求 ≥2，
/// 「平台歌单整体保存」允许单曲歌单只装 1 首）。
pub fn combine_nbmusic_files_with_min(
    paths: &[String],
    output: &str,
    title: Option<&str>,
    min_files: usize,
) -> Result<NbmusicCombineResult, String> {
    if paths.len() < min_files {
        return Err(format!("至少需要 {min_files} 个 .nbmusic 文件"));
    }
    if output.trim().is_empty() {
        return Err("输出路径不能为空".to_string());
    }
    let output_path = PathBuf::from(output);
    let output_canon = std::fs::canonicalize(&output_path).ok();

    let mut entries: Vec<NbmusicPlaylistEntry> = Vec::new();
    let mut attachments: Vec<Vec<u8>> = Vec::new();
    let mut total_duration = 0u64;
    let mut seen: Vec<PathBuf> = Vec::new();
    for (index, path) in paths.iter().enumerate() {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        if !canonical.is_file() {
            return Err(format!("文件不存在：{path}"));
        }
        if let Some(out) = output_canon.as_ref() {
            if canonical == *out {
                return Err("输出文件不能和输入文件相同".to_string());
            }
        }
        if seen.contains(&canonical) {
            return Err(format!("重复选择了同一个文件：{path}"));
        }
        seen.push(canonical);

        let summary = nbmusic_summary(path)?;
        if summary.playlist.is_some() {
            return Err(format!("{path} 本身是歌单容器，请先选择其中的歌曲再组合"));
        }
        if summary.audio_tracks.is_empty() && summary.link.is_none() {
            return Err(format!("{path} 没有可播放的音频"));
        }
        let data = std::fs::read(path).map_err(|e| format!("读取 {path} 失败: {e}"))?;
        let uid = 1000 + index as u64;
        let file_name = format!("song-{}.nbmusic", index + 1);
        attachments.push(build_attachment(
            uid,
            &file_name,
            "application/x-nbmusic",
            &data,
            "PlaylistItem",
        ));
        let fallback_title = Path::new(path)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_string();
        entries.push(NbmusicPlaylistEntry {
            title: if summary.title.trim().is_empty() {
                fallback_title
            } else {
                summary.title
            },
            artist: summary.artist,
            album: summary.album,
            duration_ms: summary.duration_ms,
            attachment_uid: uid.to_string(),
            file_name,
        });
        total_duration = total_duration.saturating_add(summary.duration_ms);
    }

    let playlist_title = title
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            output_path
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("nbmusic 歌单")
                .to_string()
        });
    let entries_count = entries.len();
    let result = write_playlist_container(
        &output_path,
        &playlist_title,
        entries,
        attachments,
        total_duration,
    )?;
    log::info!(
        "[NBMusic] 组合歌单 {}：{} 首，{} 字节",
        output,
        entries_count,
        result.size
    );
    Ok(result)
}

/// 把歌单条目与内嵌附件写成容器文件（组合与增量追加共用）。
fn write_playlist_container(
    output_path: &Path,
    playlist_title: &str,
    entries: Vec<NbmusicPlaylistEntry>,
    attachments: Vec<Vec<u8>>,
    total_duration: u64,
) -> Result<NbmusicCombineResult, String> {
    if entries.len() != attachments.len() {
        return Err("歌单条目与附件数量不一致".to_string());
    }
    let playlist = NbmusicPlaylist {
        title: playlist_title.to_string(),
        entries,
    };
    let project_id = uuid::Uuid::new_v4().to_string();
    let global_tags: Vec<Vec<u8>> = vec![
        build_simple_tag("NBMUSIC_SPEC", "1.0"),
        build_simple_tag("NBMUSIC_ID", &project_id),
        build_simple_tag("TITLE", playlist_title),
        build_simple_tag(
            "NBMUSIC_PLAYLIST",
            &serde_json::to_string(&playlist)
                .map_err(|e| format!("序列化歌单失败: {e}"))?,
        ),
    ];
    let tags = elem(ID_TAGS, &concat(&[build_tag(None, global_tags)]));
    let attachments_block = elem(ID_ATTACHMENTS, &concat(&attachments));
    let info = elem(
        ID_INFO,
        &concat(&[
            uint_elem(ID_TIMECODE_SCALE, TIMECODE_SCALE_NS),
            float_elem(ID_DURATION, total_duration as f64),
            str_elem(ID_MUXING_APP, "NeoBox"),
            str_elem(ID_WRITING_APP, "NeoBox"),
            str_elem(ID_TITLE, playlist_title),
        ]),
    );
    let ebml = elem(
        ID_EBML,
        &concat(&[
            uint_elem(ID_EBML_VERSION, 1),
            uint_elem(ID_EBML_READ_VERSION, 1),
            uint_elem(ID_EBML_MAX_ID_LENGTH, 4),
            uint_elem(ID_EBML_MAX_SIZE_LENGTH, 8),
            str_elem(ID_DOC_TYPE, "matroska"),
            uint_elem(ID_DOC_TYPE_VERSION, 4),
            uint_elem(ID_DOC_TYPE_READ_VERSION, 2),
        ]),
    );
    let segment_body = concat(&[info, tags, attachments_block]);
    let segment = elem(ID_SEGMENT, &segment_body);
    let mut file = Vec::with_capacity(ebml.len() + segment.len());
    file.extend_from_slice(&ebml);
    file.extend_from_slice(&segment);

    // 临时名带 pid + 进程内序号：同一进程内连续/并发保存歌单不会共用同一 .part 互相覆盖。
    let temp_path = output_path.with_extension(format!(
        "nbmusic.{}.{}.part",
        std::process::id(),
        temp_nonce()
    ));
    std::fs::write(&temp_path, &file).map_err(|e| format!("写入歌单失败: {e}"))?;
    if let Err(error) = replace_file_with_backup(&temp_path, output_path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("保存歌单失败: {error}"));
    }

    Ok(NbmusicCombineResult {
        output_path: output_path.to_string_lossy().to_string(),
        song_count: playlist.entries.len(),
        duration_ms: total_duration,
        size: file.len() as u64,
    })
}

/// 增量写入歌单容器：支持「先建一个只含一两首的歌单，之后再陆续追加」。
///
/// - 目标文件不存在 / 为空：直接按 `paths` 新建，允许只放 1 首；
/// - 目标文件已是歌单：先把已有条目与内嵌附件原样读回，再加上新文件重写；
/// - `remove_indexes` 可同时删掉若干条目（内置工具里的「移除」按钮）。
pub fn append_nbmusic_playlist_impl(
    playlist_path: &str,
    paths: &[String],
    title: Option<&str>,
    remove_indexes: &[usize],
) -> Result<NbmusicCombineResult, String> {
    if playlist_path.trim().is_empty() {
        return Err("歌单文件路径不能为空".to_string());
    }
    let output_path = PathBuf::from(playlist_path);
    let output_canon = std::fs::canonicalize(&output_path).ok();

    let mut entries: Vec<NbmusicPlaylistEntry> = Vec::new();
    let mut attachment_bytes: Vec<Vec<u8>> = Vec::new();
    let mut total_duration = 0u64;
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut existing_title = String::new();
    let mut next_uid: u64 = 1000;

    let existed = std::fs::metadata(&output_path)
        .map(|meta| meta.len() > 0)
        .unwrap_or(false);
    if existed {
        let summary = nbmusic_summary(playlist_path)?;
        let Some(playlist) = summary.playlist else {
            return Err("目标文件不是歌单容器，请换一个文件名或先备份原文件".to_string());
        };
        existing_title = if playlist.title.trim().is_empty() {
            summary.title
        } else {
            playlist.title
        };
        let wanted: Vec<u64> = playlist
            .entries
            .iter()
            .filter_map(|entry| entry.attachment_uid.parse::<u64>().ok())
            .collect();
        let mut packed = if wanted.is_empty() {
            HashMap::new()
        } else {
            read_embedded_attachments(playlist_path, &wanted)?
        };
        for (index, entry) in playlist.entries.iter().enumerate() {
            if remove_indexes.contains(&index) {
                continue;
            }
            let uid = entry
                .attachment_uid
                .parse::<u64>()
                .map_err(|_| format!("歌单条目附件 UID 非法：{}", entry.attachment_uid))?;
            let Some(bytes) = packed.remove(&uid) else {
                return Err(format!("歌单容器里找不到第 {} 首的附件", index + 1));
            };
            next_uid = next_uid.max(uid + 1);
            total_duration = total_duration.saturating_add(entry.duration_ms);
            entries.push(entry.clone());
            attachment_bytes.push(build_attachment(
                uid,
                &entry.file_name,
                "application/x-nbmusic",
                &bytes,
                "PlaylistItem",
            ));
        }
    }

    let mut added = 0usize;
    for path in paths {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        if !canonical.is_file() {
            return Err(format!("文件不存在：{path}"));
        }
        if let Some(out) = output_canon.as_ref() {
            if canonical == *out {
                return Err("歌单文件本身不能作为条目加入".to_string());
            }
        }
        if seen.contains(&canonical) {
            return Err(format!("重复选择了同一个文件：{path}"));
        }
        seen.push(canonical);

        let summary = nbmusic_summary(path)?;
        if summary.playlist.is_some() {
            return Err(format!("{path} 本身是歌单容器，请展开后再添加"));
        }
        if summary.audio_tracks.is_empty() && summary.link.is_none() {
            return Err(format!("{path} 没有可播放的音频"));
        }
        let data = std::fs::read(path).map_err(|e| format!("读取 {path} 失败: {e}"))?;
        let uid = next_uid;
        next_uid += 1;
        let file_name = format!("song-{}.nbmusic", entries.len() + 1);
        attachment_bytes.push(build_attachment(
            uid,
            &file_name,
            "application/x-nbmusic",
            &data,
            "PlaylistItem",
        ));
        let fallback_title = Path::new(path)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_string();
        entries.push(NbmusicPlaylistEntry {
            title: if summary.title.trim().is_empty() {
                fallback_title
            } else {
                summary.title
            },
            artist: summary.artist,
            album: summary.album,
            duration_ms: summary.duration_ms,
            attachment_uid: uid.to_string(),
            file_name,
        });
        total_duration = total_duration.saturating_add(summary.duration_ms);
        added += 1;
    }

    if entries.is_empty() {
        return Err("歌单里至少要有一首歌".to_string());
    }

    let playlist_title = title
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| (!existing_title.trim().is_empty()).then(|| existing_title.clone()))
        .unwrap_or_else(|| {
            output_path
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("nbmusic 歌单")
                .to_string()
        });
    let count = entries.len();
    let result = write_playlist_container(
        &output_path,
        &playlist_title,
        entries,
        attachment_bytes,
        total_duration,
    )?;
    log::info!(
        "[NBMusic] 歌单写入 {}：共 {} 首（本次新增 {}，移除 {}），{} 字节",
        playlist_path,
        count,
        added,
        remove_indexes.len(),
        result.size
    );
    Ok(result)
}

// ─────────────────────────── 平台歌曲保存 ───────────────────────────

/// 把音乐平台的歌曲保存为 `.nbmusic`。
///
/// 前端负责按平台取播放地址、取歌词并解析成 Cue（含 LRC/YRC 逐行时间），
/// 后端只做「下载音频与封面 → 写临时文件 → 封装容器」，避免在 Rust 侧重复实现歌词解析。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformNbmusicRequest {
    pub output_path: String,
    /// 播放地址：可能是本地音频代理的 http 链接，也可能是平台直链或 `file://`（汽水解密落盘）
    #[serde(default)]
    pub audio_url: String,
    pub title: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub cues: Vec<Cue>,
    /// 平台返回的时长（毫秒），用于收尾字幕不越过歌曲结尾
    #[serde(default)]
    pub duration_ms: Option<u64>,
    /// true = 在线链接模式：只记录平台身份，不下载音频
    #[serde(default)]
    pub link_only: Option<bool>,
    #[serde(default)]
    pub link: Option<NbmusicLink>,
}

/// 临时工作目录：命令结束（含出错）时删除，不污染用户目录
struct TempWorkDir(PathBuf);

impl Drop for TempWorkDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 读取远端/本地 URL 的字节与 Content-Type；`file://` 直接读盘（汽水解密结果）
fn fetch_bytes(url: &str) -> Result<(Vec<u8>, String), String> {
    if let Some(path) = url.strip_prefix("file://") {
        let path = if path.starts_with('/')
            && path.len() > 2
            && path.as_bytes().get(2) == Some(&b':')
        {
            &path[1..]
        } else {
            path
        };
        let data = std::fs::read(path).map_err(|e| format!("读取本地音频失败: {e}"))?;
        return Ok((data, String::new()));
    }

    // 复用共享阻塞客户端（300s 超时 + 固定浏览器 UA）：保存工程时的音频/封面下载
    // 不再每次新建一个 reqwest 阻塞运行时线程与连接池。
    const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    let client = crate::utils::http::blocking_client(300, Some(UA))
        .ok_or_else(|| "创建下载客户端失败".to_string())?;
    let response = client
        .get(url)
        .send()
        .map_err(|e| format!("下载失败: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("下载失败：HTTP {}", response.status()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let bytes = response
        .bytes()
        .map_err(|e| format!("读取下载内容失败: {e}"))?
        .to_vec();
    Ok((bytes, content_type))
}

/// 推断音频临时文件扩展名：优先 Content-Type，其次 URL 路径
fn audio_extension(url: &str, content_type: &str) -> String {
    let ctype = content_type.to_ascii_lowercase();
    let from_type = if ctype.contains("mpeg") || ctype.contains("mp3") {
        Some("mp3")
    } else if ctype.contains("flac") {
        Some("flac")
    } else if ctype.contains("wav") {
        Some("wav")
    } else if ctype.contains("mp4") || ctype.contains("m4a") || ctype.contains("aac") {
        Some("m4a")
    } else {
        None
    };
    if let Some(ext) = from_type {
        return ext.to_string();
    }
    let path = url.split('?').next().unwrap_or(url);
    let ext = path
        .rsplit('.')
        .next()
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp3" | "flac" | "wav" | "m4a" | "aac" | "ogg" => ext,
        _ => "m4a".to_string(),
    }
}

fn truncate_cue_text(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

fn save_platform_nbmusic_blocking(request: PlatformNbmusicRequest) -> Result<NbmusicMuxResult, String> {
    let link_only = request.link_only.unwrap_or(false);
    let mut output = request.output_path.trim().to_string();
    if output.is_empty() {
        return Err("未选择保存路径".to_string());
    }
    if !output.to_ascii_lowercase().ends_with(".nbmusic") {
        output.push_str(".nbmusic");
    }
    if request.title.trim().is_empty() {
        return Err("歌曲标题为空".to_string());
    }

    let audio_url = request.audio_url.trim();
    if link_only {
        match request.link.as_ref() {
            Some(link)
                if !link.provider.trim().is_empty() && !link.song_id.trim().is_empty() => {}
            _ => return Err("在线链接模式缺少平台歌曲信息".to_string()),
        }
    } else if audio_url.is_empty() {
        return Err("播放地址为空，无法保存".to_string());
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let work = std::env::temp_dir().join(format!(
        "neobox-nbmusic-save-{}-{stamp}",
        std::process::id()
    ));
    std::fs::create_dir_all(&work).map_err(|e| format!("创建临时目录失败: {e}"))?;
    let _guard = TempWorkDir(work.clone());

    // 完整模式才下载音频；链接模式容器里只有元数据、封面与歌词
    let mut audio_tracks: Vec<NbmusicAudioInput> = Vec::new();
    if !link_only {
        let (audio_bytes, content_type) = fetch_bytes(audio_url)?;
        if audio_bytes.is_empty() {
            return Err("下载到的音频为空".to_string());
        }
        let audio_path = work.join(format!("audio.{}", audio_extension(audio_url, &content_type)));
        std::fs::write(&audio_path, &audio_bytes).map_err(|e| format!("写入临时音频失败: {e}"))?;
        drop(audio_bytes);
        audio_tracks.push(NbmusicAudioInput {
            path: audio_path.to_string_lossy().to_string(),
            uid: None,
            language: Some("und".to_string()),
            title: Some(request.title.clone()),
            default: Some(true),
            dual_role: None,
            channel_programs: Vec::new(),
        });
    }

    // 链接模式只存链接：不下载封面、不写歌词字幕，容器里除元数据和链接外不携带任何载荷
    let mut cover_path: Option<String> = None;
    if !link_only {
        if let Some(url) = request
            .cover_url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if let Ok((bytes, ctype)) = fetch_bytes(url) {
                if !bytes.is_empty() {
                    let ext = if ctype.to_ascii_lowercase().contains("png") {
                        "png"
                    } else {
                        "jpg"
                    };
                    let path = work.join(format!("cover.{ext}"));
                    if std::fs::write(&path, &bytes).is_ok() {
                        cover_path = Some(path.to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    let total_ms = request
        .duration_ms
        .or_else(|| request.link.as_ref().and_then(|link| link.duration_ms))
        .unwrap_or(0);
    let cues: Vec<Cue> = if link_only {
        Vec::new()
    } else {
        request
            .cues
            .into_iter()
            .filter_map(|mut cue| {
                if cue.text.trim().is_empty() {
                    return None;
                }
                let mut end = cue.end_ms;
                if end <= cue.start_ms {
                    end = cue.start_ms + 3000;
                }
                if total_ms > 0 && end > total_ms {
                    end = total_ms;
                }
                if end <= cue.start_ms {
                    end = cue.start_ms + 1000;
                }
                cue.end_ms = end;
                cue.text = truncate_cue_text(&cue.text, MAX_CUE_TEXT_BYTES);
                Some(cue)
            })
            .collect()
    };

    // 留痕：字幕条数直接决定「保存后有没有歌词」，出问题时不必再重编译打点
    if link_only {
        log::info!("[NBMusic] 链接模式保存（不写字幕）：{}", request.title);
    } else if cues.is_empty() {
        log::warn!("[NBMusic] 平台未返回可用歌词，保存为无字幕文件：{}", request.title);
    } else {
        log::info!("[NBMusic] 保存字幕 {} 条：{}", cues.len(), request.title);
    }

    let subtitle_tracks = if cues.is_empty() {
        Vec::new()
    } else {
        vec![SubtitleTrackInput {
            uid: None,
            language: "und".to_string(),
            roles: vec!["original".to_string()],
            audio_bindings: Vec::new(),
            pronunciation_scheme: None,
            source_subtitle_uid: None,
            title: Some("歌词".to_string()),
            default: Some(true),
            forced: Some(false),
            offset_ms: None,
            dual_side: None,
            cues,
        }]
    };

    let link = if link_only { request.link.clone() } else { None };
    let options = NbmusicMuxOptions {
        output_path: output,
        id: None,
        audio_tracks,
        title: Some(request.title.clone()),
        artist: request.artist,
        album: request.album,
        cover_path,
        subtitle_tracks,
        fonts: Vec::new(),
        climaxes: Vec::new(),
        link,
        duration_ms: if total_ms > 0 { Some(total_ms) } else { None },
    };

    mux_nbmusic_file(&options)
}

// ─────────────────────────── Tauri 命令 ───────────────────────────

#[tauri::command]
pub async fn save_platform_nbmusic(
    request: PlatformNbmusicRequest,
) -> Result<NbmusicMuxResult, String> {
    tauri::async_runtime::spawn_blocking(move || save_platform_nbmusic_blocking(request))
        .await
        .map_err(|error| format!("NBMusic 保存任务异常: {error}"))?
}

#[tauri::command]
pub async fn mux_nbmusic(options: NbmusicMuxOptions) -> Result<NbmusicMuxResult, String> {
    tauri::async_runtime::spawn_blocking(move || mux_nbmusic_file(&options))
        .await
        .map_err(|error| format!("NBMusic 合成任务异常: {error}"))?
}

#[tauri::command]
pub async fn nbmusic_link_info(path: String) -> Result<Option<NbmusicLink>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let link = nbmusic_summary(&path)?.link;
        // 链接读取本应是毫秒级（只读标签）；偏慢说明走到了整份解析，留一条痕迹便于定位
        let elapsed = started.elapsed().as_millis();
        if elapsed >= 300 {
            log::info!("[NBMusic] 读取在线链接 {elapsed}ms {path}");
        }
        Ok(link)
    })
    .await
    .map_err(|error| format!("NBMusic 链接读取任务异常: {error}"))?
}

#[tauri::command]
pub async fn nbmusic_playlist_info(
    path: String,
) -> Result<Option<NbmusicPlaylistInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || read_nbmusic_playlist(&path))
        .await
        .map_err(|error| format!("NBMusic 歌单读取任务异常: {error}"))?
}

#[tauri::command]
pub async fn combine_nbmusic_files(
    paths: Vec<String>,
    output: String,
    title: Option<String>,
) -> Result<NbmusicCombineResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        combine_nbmusic_files_impl(&paths, &output, title.as_deref())
    })
    .await
    .map_err(|error| format!("NBMusic 组合任务异常: {error}"))?
}

/// 平台歌单整体保存：逐首生成好的 `.nbmusic` 再组装成歌单容器，允许只有 1 首。
#[tauri::command]
pub async fn assemble_nbmusic_playlist(
    paths: Vec<String>,
    output: String,
    title: Option<String>,
) -> Result<NbmusicCombineResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        combine_nbmusic_files_with_min(&paths, &output, title.as_deref(), 1)
    })
    .await
    .map_err(|error| format!("NBMusic 歌单组装任务异常: {error}"))?
}

/// 平台歌单批量保存用的临时目录：逐首 `.nbmusic` 先落在系统临时目录，组装完即删。
#[tauri::command]
pub async fn nbmusic_temp_dir(prefix: Option<String>) -> Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let tag = prefix
        .as_deref()
        .map(|value| {
            value
                .chars()
                .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-')
                .take(24)
                .collect::<String>()
        })
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "playlist".to_string());
    let dir = std::env::temp_dir().join(format!(
        "neobox-nbmusic-{tag}-{}-{stamp}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// 进程内单调递增序号，用于生成不冲突的临时文件名（并发调用同一路径时互不覆盖）。
fn temp_nonce() -> u64 {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// 原子替换目标文件：`std::fs::rename` 在 Windows 上走 MoveFileExW(MOVEFILE_REPLACE_EXISTING)，
/// 会原子覆盖已存在的 `dest`。旧实现先 `remove_file(dest)` 再 `rename`，两步之间若 rename 失败
/// （杀软/索引器占用、目录权限变化）原文件已被删且临时文件被清理，歌单直接丢失。
fn replace_file_with_backup(temp: &Path, dest: &Path) -> std::io::Result<()> {
    std::fs::rename(temp, dest)
}

/// 清理批量保存的临时目录：只允许删除系统临时目录下的 neobox-nbmusic-* 目录。
#[tauri::command]
pub async fn nbmusic_temp_cleanup(path: String) -> Result<(), String> {
    let dir = PathBuf::from(&path);
    if !dir.exists() {
        return Ok(());
    }
    let temp = std::fs::canonicalize(std::env::temp_dir()).unwrap_or_else(|_| std::env::temp_dir());
    let target = std::fs::canonicalize(&dir).map_err(|e| format!("解析临时目录失败: {e}"))?;
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_string();
    if !target.starts_with(&temp) || !name.starts_with("neobox-nbmusic-") {
        return Err("拒绝清理非 NBMusic 临时目录".to_string());
    }
    std::fs::remove_dir_all(&target).map_err(|e| format!("清理临时目录失败: {e}"))?;
    Ok(())
}

/// 内置工具用：增量写入歌单（可新建、可追加、可删除条目）。
#[tauri::command]
pub async fn append_nbmusic_playlist(
    playlist_path: String,
    paths: Vec<String>,
    title: Option<String>,
    remove_indexes: Option<Vec<usize>>,
) -> Result<NbmusicCombineResult, String> {
    let remove = remove_indexes.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        append_nbmusic_playlist_impl(&playlist_path, &paths, title.as_deref(), &remove)
    })
    .await
    .map_err(|error| format!("NBMusic 歌单写入任务异常: {error}"))?
}

/// 内置工具用：只读歌单条目列表（不解包音频，毫秒级）。
#[tauri::command]
pub async fn nbmusic_playlist_summary(path: String) -> Result<Option<NbmusicPlaylistSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || read_playlist_summary(&path))
        .await
        .map_err(|error| format!("NBMusic 歌单读取任务异常: {error}"))?
}

#[tauri::command]
pub async fn probe_nbmusic(path: String) -> Result<NbmusicProbe, String> {
    tauri::async_runtime::spawn_blocking(move || probe_nbmusic_file(&path))
        .await
        .map_err(|error| format!("NBMusic 探测任务异常: {error}"))?
}

// ─────────────────────────── 内置工具：拆解 .nbmusic ───────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NbmusicExtractOutcome {
    /// "playlist"（拆成子歌单）或 "project"（拆出音频/字幕/封面等）
    pub kind: String,
    pub title: String,
    pub output_dir: String,
    pub files: Vec<String>,
}

/// 拆出来的文件名：去掉 Windows 非法字符、限长，保留可读性。
fn sanitize_extract_name(raw: &str) -> String {
    let mut out: String = raw
        .chars()
        .map(|ch| match ch {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            ch if (ch as u32) < 0x20 => '_',
            ch => ch,
        })
        .collect();
    out = out.trim().trim_end_matches('.').to_string();
    if out.chars().count() > 80 {
        out = out.chars().take(80).collect();
    }
    if out.is_empty() {
        out = "未命名".to_string();
    }
    out
}

/// 把歌单容器拆成一个个独立的子 `.nbmusic`（内容按原样复制，不重新封装）。
pub fn split_nbmusic_playlist_impl(
    path: &str,
    output_dir: &str,
) -> Result<NbmusicExtractOutcome, String> {
    let info = read_nbmusic_playlist(path)?
        .ok_or_else(|| "这个文件不是歌单容器，无法拆成子歌单".to_string())?;
    let dir = PathBuf::from(output_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建输出目录失败: {e}"))?;
    let mut files = Vec::new();
    for entry in &info.entries {
        let base = match entry.artist.trim() {
            "" => format!("{:02} - {}", entry.index + 1, entry.title),
            artist => format!("{:02} - {} - {artist}", entry.index + 1, entry.title),
        };
        let target = dir.join(format!("{}.nbmusic", sanitize_extract_name(&base)));
        std::fs::copy(&entry.path, &target).map_err(|e| format!("写出子歌单失败: {e}"))?;
        files.push(target.to_string_lossy().to_string());
    }
    Ok(NbmusicExtractOutcome {
        kind: "playlist".to_string(),
        title: info.title,
        output_dir: dir.to_string_lossy().to_string(),
        files,
    })
}

/// 把单个 `.nbmusic` 拆成可外部使用的音频 / 字幕 / 封面 / 元信息。
/// 音频按原编码直出（AAC/MP3/FLAC/WAV），字幕转 LRC，封面按原图写出。
pub fn extract_nbmusic_parts_impl(
    path: &str,
    output_dir: &str,
) -> Result<NbmusicExtractOutcome, String> {
    let demux = demux_nbmusic(path)?;
    if demux.playlist.is_some() {
        return Err("这是歌单容器：请先拆成子歌单，或对子文件逐首导出".to_string());
    }
    let dir = PathBuf::from(output_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建输出目录失败: {e}"))?;
    let stem = sanitize_extract_name(
        Path::new(path)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("nbmusic"),
    );
    let mut files: Vec<String> = Vec::new();

    for (index, track) in demux.audio_tracks.iter().enumerate() {
        let Some(ext) = project_audio_ext(&track.codec_id) else {
            log::warn!("[NBMusic] 拆解跳过不支持的音轨编码 {}", track.codec_id);
            continue;
        };
        let target = dir.join(format!("{stem} - audio-{}.{ext}", index + 1));
        crate::matroska::write_playable_audio_parts(
            &track.codec_id,
            &track.codec_private,
            track.sample_rate,
            track.channels,
            track.bit_depth,
            &track.frames,
            &target,
        )?;
        files.push(target.to_string_lossy().to_string());
    }

    for (index, subtitle) in demux.subtitle_tracks.iter().enumerate() {
        let lrc = subtitle_lrc_from_cues(&subtitle.cues);
        if lrc.trim().is_empty() {
            continue;
        }
        let target = dir.join(format!("{stem} - subtitle-{}.lrc", index + 1));
        if std::fs::write(&target, lrc).is_ok() {
            files.push(target.to_string_lossy().to_string());
        }
    }

    if let Some((mime, data)) = demux.cover.as_ref() {
        let ext = match mime.as_str() {
            "image/png" => "png",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => "jpg",
        };
        let target = dir.join(format!("{stem} - cover.{ext}"));
        if std::fs::write(&target, data).is_ok() {
            files.push(target.to_string_lossy().to_string());
        }
    }

    let meta = serde_json::json!({
        "title": demux.title,
        "artist": demux.artist,
        "album": demux.album,
        "durationMs": demux.duration_ms,
        "spec": demux.spec,
        "audioTracks": demux.audio_tracks.len(),
        "subtitleTracks": demux.subtitle_tracks.len(),
        "hasCover": demux.cover.is_some(),
        "link": demux.link.as_ref().map(|link| serde_json::json!({
            "provider": link.provider,
            "songId": link.song_id,
            "durationMs": link.duration_ms,
            "coverUrl": link.cover_url,
        })),
    });
    let meta_path = dir.join(format!("{stem} - meta.json"));
    if std::fs::write(
        &meta_path,
        serde_json::to_vec_pretty(&meta).unwrap_or_default(),
    )
    .is_ok()
    {
        files.push(meta_path.to_string_lossy().to_string());
    }

    if files.is_empty() {
        return Err("这个 .nbmusic 里没有可拆出的音频、字幕或封面".to_string());
    }

    Ok(NbmusicExtractOutcome {
        kind: "project".to_string(),
        title: demux.title,
        output_dir: dir.to_string_lossy().to_string(),
        files,
    })
}

/// 内置工具：歌单容器 → 子 `.nbmusic`。
#[tauri::command]
pub async fn split_nbmusic_playlist(
    path: String,
    output_dir: String,
) -> Result<NbmusicExtractOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || split_nbmusic_playlist_impl(&path, &output_dir))
        .await
        .map_err(|error| format!("拆解歌单任务异常: {error}"))?
}

/// 内置工具：单个 `.nbmusic` → 音频 / 字幕 / 封面 / 元信息。
#[tauri::command]
pub async fn extract_nbmusic_parts(
    path: String,
    output_dir: String,
) -> Result<NbmusicExtractOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || extract_nbmusic_parts_impl(&path, &output_dir))
        .await
        .map_err(|error| format!("拆解 NBMusic 任务异常: {error}"))?
}

#[tauri::command]
pub async fn load_nbmusic_project(path: String) -> Result<NbmusicProject, String> {
    tauri::async_runtime::spawn_blocking(move || load_nbmusic_project_file(&path))
        .await
        .map_err(|error| format!("NBMusic 编辑工程解包异常: {error}"))?
}

#[tauri::command]
pub async fn nbmusic_list_audio_tracks(path: String) -> Result<Vec<NbmusicAudioTrackOption>, String> {
    tauri::async_runtime::spawn_blocking(move || list_audio_tracks(&path))
        .await
        .map_err(|error| format!("NBMusic 音轨枚举任务异常: {error}"))?
}

#[tauri::command]
pub async fn nbmusic_select_audio_track(
    app: tauri::AppHandle,
    path: String,
    track_index: Option<usize>,
) -> Result<NbmusicTrackPlayback, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let audio_path = std::path::Path::new(&path);
        if !audio_path.is_file() {
            return Err(format!("文件不存在：{path}"));
        }
        let play_dir = crate::music::play_cache_dir(&app)?;
        let id = std::fs::canonicalize(audio_path)
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_else(|_| path.clone());
        let cache_key = crate::music::playback_cache_key(audio_path, &id);
        prepare_track_playback(&path, &play_dir, &cache_key, track_index)
    })
    .await
    .map_err(|error| format!("NBMusic 音轨切换任务异常: {error}"))?
}

fn contains_cjk(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xAC00..=0xD7AF
        )
    })
}

/// 双行字幕拆分：第一行作为歌词正文，其余行合并为翻译。
/// 语言按第二行文字判断：中文优先 `zh`，否则英文 `en`，无法判断则 `und`。
fn split_bilingual_subtitle(text: &str) -> (String, Vec<InlineTranslation>) {
    let normalized = text
        .replace("\\N", "\n")
        .replace("\\n", "\n")
        .replace("<br>", "\n")
        .replace("<br/>", "\n")
        .replace("<br />", "\n");
    let lines: Vec<&str> = normalized
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.len() < 2 {
        return (text.trim().to_string(), Vec::new());
    }
    let main = lines[0].to_string();
    let translation = lines[1..].join(" ");
    let lang = if contains_cjk(&translation) && !contains_cjk(&main) {
        "zh"
    } else if contains_cjk(&main) && !contains_cjk(&translation) {
        "en"
    } else {
        "und"
    };
    (
        main,
        vec![InlineTranslation {
            lang: lang.to_string(),
            text: translation,
        }],
    )
}

#[tauri::command]
pub async fn parse_nbmusic_subtitle(path: String) -> Result<Vec<Cue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let events = parse_subtitle_import_events(&path)?;
        Ok(events
            .into_iter()
            .enumerate()
            .map(|(index, event)| {
                // 有逐字进度时不拆行，避免拆行后 chars 与正文对不上
                let (text, translations) = if event.chars.is_empty() {
                    split_bilingual_subtitle(&event.text)
                } else {
                    (event.text, Vec::new())
                };
                Cue {
                    id: Some(format!("c{}", index + 1)),
                    start_ms: event.start_ms,
                    end_ms: event.end_ms,
                    text,
                    chars: event
                        .chars
                        .into_iter()
                        .map(|ch| CharSpan {
                            text: ch.text,
                            start_ms: ch.start_ms,
                            end_ms: ch.end_ms,
                            mode: ch.mode,
                            reading: None,
                            progress: None,
                            confidence: None,
                        })
                        .collect(),
                    pronunciations: Vec::new(),
                    translations,
                    style: None,
                }
            })
            .collect())
    })
    .await
    .map_err(|error| format!("NBMusic 字幕解析异常: {error}"))?
}

// ─────────────────────────── 测试 ───────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cue_json_uses_camel_case_and_roundtrips() {
        let cue = Cue {
            id: Some("c1".to_string()),
            start_ms: 1000,
            end_ms: 2000,
            text: "月亮".to_string(),
            chars: vec![CharSpan {
                text: "月".to_string(),
                start_ms: 1000,
                end_ms: 1500,
                mode: Some("linear".to_string()),
                reading: Some("yuè".to_string()),
                progress: None,
                confidence: None,
            }],
            pronunciations: Vec::new(),
            translations: Vec::new(),
            style: None,
        };
        let json = serde_json::to_value(&cue).unwrap();
        assert_eq!(json["startMs"], 1000);
        assert_eq!(json["chars"][0]["reading"], "yuè");
        let decoded: Cue = serde_json::from_value(json).unwrap();
        assert_eq!(decoded.text, "月亮");
        assert_eq!(decoded.chars.len(), 1);
    }

    #[test]
    fn bilingual_subtitle_splits_translation() {
        let (main, translations) = split_bilingual_subtitle(
            "Now for the official national weather service forecast.\n现在由国家气象局播报天气预报",
        );
        assert_eq!(main, "Now for the official national weather service forecast.");
        assert_eq!(translations.len(), 1);
        assert_eq!(translations[0].lang, "zh");
        assert_eq!(translations[0].text, "现在由国家气象局播报天气预报");
    }

    #[test]
    fn subtitle_codec_private_roundtrips() {
        let bindings = vec![AudioBinding {
            track_uid: "1".to_string(),
            channels: Some(vec![1]),
            labels: Some(vec!["L".to_string()]),
        }];
        let roles = vec!["original".to_string(), "karaoke".to_string()];
        let private = SubtitleCodecPrivate {
            v: 1,
            uid: "2",
            audio_bindings: &bindings,
            roles: &roles,
            language: "zh-CN",
            pronunciation_scheme: Some("pinyin"),
        };
        let bytes = serde_json::to_vec(&private).unwrap();
        let meta: SubtitleCodecMeta = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(meta.uid, "2");
        assert_eq!(meta.audio_bindings[0].channels.as_deref(), Some(&[1][..]));
        assert_eq!(meta.roles, roles);
    }

    #[test]
    fn png_cover_cache_is_written_as_jpeg() {
        let dir = std::env::temp_dir().join("neobox_nbmusic_cover_png_to_jpeg");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let img = image::RgbImage::from_fn(48, 32, |x, y| {
            image::Rgb([(x * 5) as u8, (y * 7) as u8, 180])
        });
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(
                img.as_raw(),
                img.width(),
                img.height(),
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();

        let path = write_cover_cache(
            &dir,
            "cover-test",
            &Some(("image/png".to_string(), png)),
        )
        .expect("PNG 封面应成功转 JPEG 并写入缓存");
        assert!(path.ends_with("cover-test_cover.jpg"), "缓存路径应为 jpg: {path}");
        assert!(
            !dir.join("cover-test_cover.png").exists(),
            "播放缓存不应生成 png"
        );
        let jpeg = std::fs::read(&path).unwrap();
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8], "输出应为 JPEG 数据");
        assert!(image::load_from_memory(&jpeg).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tag_roundtrip() {
        let tag = build_tag(
            Some(7),
            vec![build_simple_tag("NBMUSIC_AUDIO_BINDINGS", "[]")],
        );
        let parsed = parse_tag(&tag[4..]).unwrap();
        assert_eq!(parsed.0, Some(7));
        assert_eq!(parsed.1[0].0, "NBMUSIC_AUDIO_BINDINGS");
    }

    #[test]
    fn font_and_image_detection() {
        assert_eq!(detect_image(&[0xFF, 0xD8, 0xFF]).unwrap().0, "image/jpeg");
        assert_eq!(font_mime(Path::new("x.otf"), b"OTTO").unwrap(), "font/otf");
    }

    // ───────── 容器解析回归：手工拼一份 .nbmusic，验证流式解封装与缓存快路径 ─────────

    struct Sample {
        path: PathBuf,
        frames: Vec<Vec<u8>>,
        cue_count: usize,
    }

    fn sample_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "neobox_nbmusic_case_{}_{}_{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_millis())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 按 mux_nbmusic_file 的元素布局手工拼一个容器：
    /// Segment{ Info, Tracks, Tags, Attachments, Cluster }。
    /// 音频用 A_PCM，帧内容是任意字节，便于逐字节比对。
    fn write_sample(dir: &Path) -> Sample {
        let frames = vec![vec![1u8; 16], vec![2u8; 16], vec![3u8; 16]];
        let cues = vec![
            Cue {
                start_ms: 100,
                end_ms: 600,
                text: "第一句".to_string(),
                ..Default::default()
            },
            Cue {
                start_ms: 700,
                end_ms: 1200,
                text: "第二句".to_string(),
                ..Default::default()
            },
        ];
        let roles = vec!["original".to_string()];
        let sub_meta = serde_json::to_vec(&SubtitleCodecPrivate {
            v: 1,
            uid: "sub-1",
            audio_bindings: &[],
            roles: &roles,
            language: "zh",
            pronunciation_scheme: None,
        })
        .unwrap();

        let info = elem(
            ID_INFO,
            &concat(&[
                uint_elem(ID_TIMECODE_SCALE, TIMECODE_SCALE_NS),
                float_elem(ID_DURATION, 1500.0),
                str_elem(ID_MUXING_APP, "NeoBox"),
            ]),
        );
        let tracks = elem(
            ID_TRACKS,
            &concat(&[
                build_track_entry(
                    1,
                    111,
                    TRACK_TYPE_AUDIO,
                    "A_PCM",
                    &[],
                    "主音轨",
                    "zh",
                    true,
                    Some((8000.0, 1)),
                    Some(20_000_000),
                ),
                build_track_entry(
                    2,
                    222,
                    TRACK_TYPE_SUBTITLE,
                    "S_TEXT/NBMUSIC",
                    &sub_meta,
                    "歌词",
                    "zh",
                    true,
                    None,
                    None,
                ),
            ]),
        );
        let tags = elem(
            ID_TAGS,
            &concat(&[
                build_tag(
                    None,
                    vec![
                        build_simple_tag("NBMUSIC_SPEC", "1.0"),
                        build_simple_tag("NBMUSIC_ID", "test-id"),
                        build_simple_tag("TITLE", "测试曲目"),
                        build_simple_tag("ARTIST", "测试歌手"),
                        build_simple_tag("ALBUM", "测试专辑"),
                    ],
                ),
                build_tag(
                    Some(111),
                    vec![build_simple_tag("NBMUSIC_CHANNEL_LAYOUT", "mono")],
                ),
                build_tag(
                    Some(222),
                    vec![build_simple_tag("NBMUSIC_SUBTITLE_ROLES", "[\"original\"]")],
                ),
            ]),
        );
        let cover_bytes = vec![0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46];
        let attachments = elem(
            ID_ATTACHMENTS,
            &build_attachment(900, "cover-front.jpg", "image/jpeg", &cover_bytes, "Cover"),
        );

        let mut cluster_payload = uint_elem(ID_TIMECODE, 0);
        for (index, frame) in frames.iter().enumerate() {
            cluster_payload.extend(build_block(1, index as i16 * 10, frame, true, None));
        }
        for (index, cue) in cues.iter().enumerate() {
            let data = serde_json::to_vec(cue).unwrap();
            cluster_payload.extend(build_block(
                2,
                20 + index as i16 * 100,
                &data,
                false,
                Some(cue.end_ms - cue.start_ms),
            ));
        }
        let clusters = elem(ID_CLUSTER, &cluster_payload);

        let segment = elem(
            ID_SEGMENT,
            &concat(&[info, tracks, tags, attachments, clusters]),
        );
        let ebml = elem(
            ID_EBML,
            &concat(&[
                uint_elem(ID_EBML_VERSION, 1),
                uint_elem(ID_EBML_READ_VERSION, 1),
                str_elem(ID_DOC_TYPE, "matroska"),
            ]),
        );

        let path = dir.join("sample.nbmusic");
        let mut file = Vec::new();
        file.extend_from_slice(&ebml);
        file.extend_from_slice(&segment);
        std::fs::write(&path, &file).unwrap();

        Sample {
            path,
            frames,
            cue_count: cues.len(),
        }
    }

    #[test]
    fn streaming_demux_reads_all_scopes() {
        let dir = sample_dir("scopes");
        let sample = write_sample(&dir);
        let path = sample.path.to_string_lossy().to_string();

        let full = demux_nbmusic(&path).expect("完整解封装");
        assert_eq!(full.spec, "1.0");
        assert_eq!(full.id, "test-id");
        assert_eq!(full.title, "测试曲目");
        assert_eq!(full.artist, "测试歌手");
        assert_eq!(full.album, "测试专辑");
        assert_eq!(full.duration_ms, 1500);
        assert_eq!(full.audio_tracks.len(), 1);
        assert_eq!(full.audio_tracks[0].channels, 1);
        assert_eq!(full.audio_tracks[0].frames.len(), 3);
        for (index, frame) in full.audio_tracks[0].frames.iter().enumerate() {
            assert_eq!(frame.1, sample.frames[index]);
        }
        assert_eq!(full.subtitle_tracks.len(), 1);
        assert_eq!(full.subtitle_tracks[0].cues.len(), sample.cue_count);
        assert_eq!(full.subtitle_tracks[0].cues[0].text, "第一句");
        assert!(full.cover.is_some());

        // 轻量解析：不读音频帧，但轨道、封面、时长都在
        let meta = demux_nbmusic_metadata(&path).expect("轻量解析");
        assert_eq!(meta.duration_ms, 1500);
        assert_eq!(meta.audio_tracks.len(), 1);
        assert!(meta.audio_tracks[0].frames.is_empty());
        assert!(meta.cover.is_some());
        assert!(meta.subtitle_tracks[0].cues.is_empty());

        // 字幕解析：只要 Cue，同样不碰音频数据
        let subtitles = demux_nbmusic_subtitles(&path).expect("字幕解析");
        assert_eq!(subtitles.subtitle_tracks[0].cues.len(), sample.cue_count);
        assert!(subtitles.audio_tracks[0].frames.is_empty());
        assert_eq!(subtitles.duration_ms, 1500);

        // 探测 / 音轨枚举走同一套缓存摘要
        let probe = probe_nbmusic_file(&path).expect("探测");
        assert_eq!(probe.audio_tracks.len(), 1);
        assert_eq!(probe.subtitle_tracks[0].cue_count, sample.cue_count);
        assert!(probe.has_cover);
        let tracks = list_audio_tracks(&path).expect("音轨枚举");
        assert_eq!(tracks.len(), 1);
        assert!(!is_dual_project(&path));
        assert!(!is_playlist_container(&path));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn playable_cache_is_reused() {
        let dir = sample_dir("cache");
        let sample = write_sample(&dir);
        let path = sample.path.to_string_lossy().to_string();
        let play_dir = dir.join("play");
        std::fs::create_dir_all(&play_dir).unwrap();

        let (first, cover, duration) = extract_playable_audio(&path, &play_dir, "casecache").unwrap();
        assert!(Path::new(&first).is_file());
        assert_eq!(duration, 1500);
        let cover = cover.expect("封面缓存");
        assert!(Path::new(&cover).is_file());
        let stamp = std::fs::metadata(&first).unwrap().modified().unwrap();

        // 第二次必须命中缓存：文件不被重写，mtime 保持不变
        let (second, _cover2, duration2) = extract_playable_audio(&path, &play_dir, "casecache").unwrap();
        assert_eq!(first, second);
        assert_eq!(duration2, 1500);
        assert_eq!(stamp, std::fs::metadata(&second).unwrap().modified().unwrap());

        // 音轨播放：首次解封装，再次直接复用缓存，并且能给出歌词
        let prepared = prepare_track_playback(&path, &play_dir, "casetrack", None).unwrap();
        assert!(Path::new(&prepared.play_path).is_file());
        assert_eq!(prepared.duration_ms, 1500);
        assert!(!prepared.lyrics.lyric.is_empty());
        let track_stamp = std::fs::metadata(&prepared.play_path).unwrap().modified().unwrap();
        let prepared_again = prepare_track_playback(&path, &play_dir, "casetrack", None).unwrap();
        assert_eq!(prepared.play_path, prepared_again.play_path);
        assert_eq!(prepared.lyrics.lyric, prepared_again.lyrics.lyric);
        assert_eq!(
            track_stamp,
            std::fs::metadata(&prepared_again.play_path)
                .unwrap()
                .modified()
                .unwrap()
        );

        // 编辑工程：同一文件重复打开复用已解出的音频
        let project = load_nbmusic_project_file(&path).unwrap();
        assert_eq!(project.subtitle_tracks[0].cues.len(), sample.cue_count);
        assert_eq!(project.audio_tracks.len(), 1);
        let project_again = load_nbmusic_project_file(&path).unwrap();
        assert_eq!(project.audio_tracks[0].path, project_again.audio_tracks[0].path);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn subtitle_yrc_keeps_char_timings() {
        let cues = vec![
            Cue {
                start_ms: 1000,
                end_ms: 2000,
                text: "你好".to_string(),
                chars: vec![
                    CharSpan {
                        text: "你".to_string(),
                        start_ms: 1100,
                        end_ms: 1400,
                        ..Default::default()
                    },
                    CharSpan {
                        text: "好".to_string(),
                        start_ms: 1400,
                        end_ms: 1800,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
            Cue {
                start_ms: 2100,
                end_ms: 2600,
                text: "整行".to_string(),
                ..Default::default()
            },
        ];
        assert!(cues_have_chars(&cues));
        let yrc = subtitle_yrc_from_cues(&cues);
        assert!(yrc.contains("[1000,1000](1100,300,0)你(1400,400,0)好"), "{yrc}");
        // 没有 chars 的行退化为整行一个词，不能丢行
        assert!(yrc.contains("[2100,500](2100,500,0)整行"), "{yrc}");

        let lyrics = subtitle_track_lyrics(&cues);
        assert!(lyrics.yrc.is_some());
        assert!(lyrics.lyric.contains("你好") && lyrics.lyric.contains("整行"));
    }
}
