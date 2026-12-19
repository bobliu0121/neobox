/// 统一歌曲结构
export interface Song {
  provider: string;
  id: string;
  mid?: string;
  media_mid?: string;
  name: string;
  artist: string;
  artists: Artist[];
  album: string;
  cover: string;
  duration: number;
  fee: number;
  playable: boolean;
  language: number;
  // === 酷狗扩展字段 ===
  hash?: string;
  album_id?: string;
  album_audio_id?: string;
  hq_hash?: string;
  sq_hash?: string;
  res_hash?: string;
  // === QQ 音乐扩展字段 ===
  qq_song_id?: number;
  // === 咪咕扩展字段 (id 存 copyrightId，播放用 contentId) ===
  content_id?: string;
  // === 本地导入扩展字段 ===
  _localPath?: string;
  _localCoverPath?: string;
  /** MKA 等需要解封装的格式：实际用于播放的缓存文件路径 */
  _localPlayPath?: string;
  /** 所属的本地导入文件夹（对应 LocalMusicFolder.id）；未分组时为空 */
  _localFolderId?: string;
  /** 是否存在同目录的歌词文件（.lrc/.txt），决定播放器是否显示歌词面板 */
  _localHasLyric?: boolean;
  /** `.nbmusic` 歌单容器：打开时展开为多首歌曲顺序播放 */
  _nbmusicPlaylist?: boolean;
  /** 由歌单容器展开出来的单曲：播放器保持列表循环、显示队列相关按钮 */
  _nbmusicFromPlaylist?: boolean;
  /** 链接模式 `.nbmusic` 的平台身份（容器内无音频，播放时按它实时取流/取词） */
  _nbmusicLink?: NbmusicLinkInfo;
}

/** 本地导入的文件夹（「本地导入的歌单」下的子文件夹） */
export interface LocalMusicFolder {
  /** 以文件夹绝对路径作为稳定 id */
  id: string;
  name: string;
  path: string;
  /** 导入时是否包含子文件夹 */
  recursive: boolean;
  importedAt: number;
}

/** 持久化播放历史条目：一次成功播放记一条，列表按 playedAt 倒序（最近在前） */
export interface PlayHistoryEntry {
  song: Song;
  /** 播放成功时的毫秒时间戳 */
  playedAt: number;
}

export interface Artist {
  /** 来源平台（netease/kugou/qqmusic/migu），搜索回填，供点击后按来源加载歌曲 */
  provider?: string;
  id?: string;
  mid?: string;
  name: string;
  pic_url?: string;
  music_size?: number;
}

export interface Playlist {
  provider: string;
  id: string;
  name: string;
  cover: string;
  track_count: number;
  creator: string;
  subscribed: boolean;
}

export interface SongUrlResult {
  url: string | null;
  playable: boolean;
  trial: boolean;
  level: string;
  quality: string;
  br: number;
  reason?: string;
  message?: string;
  fee?: number;
}

export interface LoginInfo {
  provider: string;
  logged_in: boolean;
  user_id: string;
  nickname: string;
  avatar: string;
  vip_type: number;
  vip_level: string;
  is_vip: boolean;
  is_svip: boolean;
}

export interface Lyrics {
  lyric: string;
  translation?: string;
  roma?: string;
  yrc?: string; // YRC 逐字歌词
  /** 双声道工程右声道字幕的 YRC 逐字歌词（仅 .nbmusic 双声道逐字字幕） */
  yrcRight?: string;
}

/** `.nbmusic` 在线链接模式：只记录平台歌曲身份，播放时按平台重新取流 */
export interface NbmusicLinkInfo {
  provider: string;
  songId: string;
  mid?: string;
  mediaMid?: string;
  hash?: string;
  albumId?: string;
  albumAudioId?: string;
  hqHash?: string;
  sqHash?: string;
  resHash?: string;
  contentId?: string;
  qqSongId?: number;
  quality?: string;
  durationMs?: number;
  coverUrl?: string;
}

/** `.nbmusic` 歌单容器展开后的单首歌曲 */
export interface NbmusicPlaylistEntryInfo {
  index: number;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  /** 解包到临时目录后的独立 `.nbmusic` 路径 */
  path: string;
  coverPath?: string;
  /** 链接模式条目：容器里没有音频，靠平台身份实时取流 */
  link?: NbmusicLinkInfo;
}

export interface NbmusicPlaylistInfo {
  title: string;
  entries: NbmusicPlaylistEntryInfo[];
}

/** 逐词数据 */
export interface LyricWord {
  text: string;
  t: number;     // 开始时间（秒）
  d: number;     // 持续时间（秒）
  c0: number;    // 在整行文本中的起始字符索引
  c1: number;    // 在整行文本中的结束字符索引
}

/** 卡拉OK歌词行 */
export interface KaraokeLine {
  time: number;          // 行开始时间（秒）
  duration: number;      // 行持续时间（秒）
  text: string;          // 整行文本
  translation?: string;  // 翻译 / 双声道右声道字幕
  /** 双声道工程：text 为左声道字幕，translation 为右声道字幕 */
  dual?: boolean;
  words?: LyricWord[];   // 逐词数据（有 YRC 时存在）
  /** 双声道右声道的逐词数据（与 yrcRight 对应） */
  rightWords?: LyricWord[];
  charCount: number;     // 字符数
  hasKaraoke: boolean;   // 是否有逐字数据
}

export interface QrCheckResult {
  code: number; // 801=等待扫码, 802=待确认, 803=成功, 800=过期
  message: string;
  cookie?: string;
  nickname?: string;
  avatar?: string;
}

/** 评论 */
export interface MusicComment {
  comment_id: number;
  content: string;
  time: number;       // 毫秒时间戳
  liked_count: number;
  liked: boolean;
  user_id: number;
  nickname: string;
  avatar: string;
}

/** 评论分页结果 */
export interface CommentPage {
  total: number;
  has_more: boolean;
  comments: MusicComment[];
  hot_comments: MusicComment[];
}

/** 专辑 */
export interface Album {
  id: string;
  name: string;
  cover: string;
  publish_time: number;
  song_count: number;
  artist_name: string;
}

/** 歌手 MV */
export interface Mv {
  id: string;
  name: string;
  cover: string;
  duration: number;
  play_count: number;
  artist_name: string;
}

/** 歌手简介 */
export interface ArtistDetail {
  id: string;
  name: string;
  brief_desc: string;
}

/// 播放模式: list=列表循环, heartbeat=心动模式(相似歌曲动态续播), shuffle=随机播放, one=单曲循环
export type PlayMode = "list" | "heartbeat" | "shuffle" | "one";

export type PlaybackQuality = "jymaster" | "hires" | "lossless" | "exhigh" | "standard";

/// 音乐平台类型
export type MusicProvider = "netease" | "kugou" | "qqmusic" | "migu" | "qishui" | "spotify";

/// 外部客户端播放状态（SMTC 接管，非登录平台）
export interface ExternalTrack {
  title: string;
  artist: string;
  album: string;
  cover: string | null;
  sourceAppId: string;
}

export interface ExternalPlayback {
  track: ExternalTrack | null;
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
}

/// 内部播放器推送给系统 SMTC 的状态（音量浮层/锁屏显示）
export interface SmtcState {
  title: string;
  artist: string;
  album: string;
  /** 封面来源：base64 data URI / http(s) URL / file:// 本地路径；空 = 不更新封面 */
  cover?: string | null;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  /** 软件内当前歌的 LRC 歌词原文（供手机远程端显示）；无歌词为 null */
  lyricLrc?: string | null;
}

/// 平台显示信息
export interface ProviderInfo {
  id: MusicProvider;
  name: string;
  icon: string;
  color: string;
}
