/**
 * 音乐数据的序列化与纯工具函数。
 *
 * 从 `music-store.ts` 抽出来的原因：这些函数只做「Song ↔ 可持久化对象」的字段白名单
 * 与字符串处理，不含任何 store 状态，也不需要 `get()` / `set()`。留在 4700 行的 store 里
 * 会让持久化格式这类高风险逻辑被播放控制代码淹没；独立成文件后它们可以单独被类型检查，
 * 也方便后续为它们补往返测试。
 *
 * 约定：这里只允许出现纯函数（相同输入 → 相同输出，无副作用）。
 * 注意：字段白名单就是持久化格式本身，改动会破坏老用户已存的本地歌库 / 历史，
 * 非必要不要动这些对象的键名与取值规则。
 */
import type { Song, NbmusicLinkInfo } from "@/types/music";

/** 持久化播放历史上限：每条含完整 Song，300 条约 100KB JSON */
export const MAX_PERSIST_HISTORY = 300;

// 序列化本地歌曲对象用于持久化，确保字段完整
export function serializeLocalSong(song: Song): Record<string, unknown> {
  return {
    provider: "local",
    id: song.id,
    name: song.name,
    artist: song.artist,
    artists: song.artists || [],
    album: song.album,
    cover: song.cover || "",
    duration: song.duration,
    fee: song.fee ?? 0,
    playable: song.playable ?? true,
    language: song.language ?? 0,
    hash: song.hash,
    _localPath: song._localPath,
    _localPlayPath: song._localPlayPath,
    _localFolderId: song._localFolderId,
    _localCoverPath: song._localCoverPath,
    _localHasLyric: song._localHasLyric,
    _nbmusicPlaylist: song._nbmusicPlaylist,
    _nbmusicLink: song._nbmusicLink,
  };
}

// 本地红心序列化：本地歌曲保留播放路径/封面缓存，在线歌曲复用历史序列化字段
export function serializeFavoriteSong(song: Song): Record<string, unknown> {
  return song.provider === "local" ? serializeLocalSong(song) : serializeHistorySong(song);
}

/** 把本地红心 id 合并进「已喜欢」集合，保证未登录时也能点亮红心 */
export function withFavoriteIds(remoteIds: Set<string>, favorites: Song[]): Set<string> {
  const merged = new Set(remoteIds);
  for (const song of favorites) merged.add(song.id);
  return merged;
}

/**
 * 序列化历史条目里的歌曲：白名单输出所有播放必需字段（跨平台 mid/hash/content_id 等），
 * 封面为 data URI 时不写入（单张封面就能上几百 KB，会把 store 文件撑爆），
 * 本地歌曲重启后靠 _localCoverPath 还原。
 */
export function serializeHistorySong(song: Song): Record<string, unknown> {
  return {
    provider: song.provider,
    id: song.id,
    mid: song.mid,
    media_mid: song.media_mid,
    name: song.name,
    artist: song.artist,
    artists: song.artists || [],
    album: song.album,
    cover: (song.cover || "").startsWith("data:") ? "" : song.cover || "",
    duration: song.duration,
    fee: song.fee ?? 0,
    playable: song.playable ?? true,
    language: song.language ?? 0,
    hash: song.hash,
    album_id: song.album_id,
    album_audio_id: song.album_audio_id,
    hq_hash: song.hq_hash,
    sq_hash: song.sq_hash,
    res_hash: song.res_hash,
    qq_song_id: song.qq_song_id,
    content_id: song.content_id,
    _localPath: song._localPath,
    _localPlayPath: song._localPlayPath,
    _localFolderId: song._localFolderId,
    _localCoverPath: song._localCoverPath,
    _localHasLyric: song._localHasLyric,
  };
}

/** 去掉 Windows 文件名非法字符，用于生成保存文件的主干名 */
export function sanitizeFileStem(name: string): string {
  return (name || "").replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
}

/** 用 `.nbmusic` 里的平台身份还原出一首“平台歌曲”，复用既有的取流/取词命令 */
export function songFromNbmusicLink(base: Song, link: NbmusicLinkInfo): Song {
  return {
    ...base,
    provider: link.provider,
    id: link.songId,
    mid: link.mid,
    media_mid: link.mediaMid,
    hash: link.hash,
    album_id: link.albumId,
    album_audio_id: link.albumAudioId,
    hq_hash: link.hqHash,
    sq_hash: link.sqHash,
    res_hash: link.resHash,
    content_id: link.contentId,
  };
}

/** 从平台歌曲收集写进 NBMUSIC_LINK 的身份字段（字段名按 Rust camelCase） */
export function nbmusicLinkFromSong(song: Song, coverUrl?: string): NbmusicLinkInfo {
  return {
    provider: song.provider,
    songId: song.id,
    mid: song.mid,
    mediaMid: song.media_mid,
    hash: song.hash,
    albumId: song.album_id,
    albumAudioId: song.album_audio_id,
    hqHash: song.hq_hash,
    sqHash: song.sq_hash,
    resHash: song.res_hash,
    contentId: song.content_id,
    qqSongId: song.qq_song_id,
    durationMs: song.duration > 0 ? Math.round(song.duration) : undefined,
    coverUrl,
  };
}

/** `.nbmusic` 歌单容器里的一条曲目（对应 Rust 端 NbmusicPlaylistEntry） */
export interface NbmusicPlaylistEntryLike {
  index: number;
  title?: string;
  artist?: string;
  album?: string;
  path: string;
  coverPath?: string;
  durationMs?: number;
  link?: NbmusicLinkInfo;
}

/**
 * 把 `.nbmusic` 歌单容器展开成可播放的 Song 列表。
 *
 * 从 `playSong` 里抽出来的原因：这段是「容器条目 → 歌曲」的纯映射，
 * 唯一的外部依赖是封面地址转换，用参数注入而不是在 store 里直接读闭包，
 * 这样它能在不启动应用的情况下被验证（条目数、id 拼接、封面回退都很容易写错）。
 */
export function playlistEntriesToSongs(
  container: Song,
  entries: NbmusicPlaylistEntryLike[],
  opts: {
    proxyPort: number;
    convertFileSrc: (path: string) => string;
    coverProxyUrl: (url: string, proxyPort: number) => string;
  },
): Song[] {
  const { proxyPort, convertFileSrc, coverProxyUrl } = opts;
  return entries.map((entry) => ({
    provider: "local",
    id: `${container.id}#nbpl${entry.index}`,
    name: entry.title || `第 ${entry.index + 1} 首`,
    artist: entry.artist || container.artist,
    artists: entry.artist ? [{ name: entry.artist }] : [],
    album: entry.album || container.album,
    // 链接模式条目没有内嵌封面，退回平台封面代理地址，别让歌单里出现空白方块
    cover: entry.coverPath
      ? convertFileSrc(entry.coverPath)
      : entry.link?.coverUrl
      ? coverProxyUrl(entry.link.coverUrl, proxyPort)
      : "",
    duration: entry.durationMs || entry.link?.durationMs || 0,
    fee: 0,
    playable: true,
    language: 0,
    hash: entry.path,
    _localPath: entry.path,
    _localCoverPath: entry.coverPath,
    _localFolderId: container._localFolderId,
    _localHasLyric: true,
    _nbmusicFromPlaylist: true,
    // 带上平台身份：歌单里的链接模式条目靠它取流取词，缺了就会「没有可用音频轨」
    _nbmusicLink: entry.link ?? undefined,
  }));
}
