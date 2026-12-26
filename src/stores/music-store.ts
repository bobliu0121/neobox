import { create } from "zustand";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { listen, emit } from "@tauri-apps/api/event";
import { Store } from "@tauri-apps/plugin-store";
import type {
  Song,
  Artist,
  Playlist,
  LoginInfo,
  Lyrics,
  PlayMode,
  PlaybackQuality,
  SongUrlResult,
  KaraokeLine,
  MusicProvider,
  NbmusicLinkInfo,
  NbmusicPlaylistInfo,
  CommentPage,
  Album,
  Mv,
  ArtistDetail,
  ExternalPlayback,
  SmtcState,
  PlayHistoryEntry,
  LocalMusicFolder,
} from "@/types/music";
import { buildKaraokeLines } from "@/lib/karaoke-lyrics";
import { store } from "@/lib/store";
import { ensureAudioContextActive } from "@/lib/audio-spectrum";
import { configureLoudnessNormalize, onTrackStarted } from "@/lib/loudness-normalize";
import { onEffectTrackStarted } from "@/lib/audio-effects";
import {
  explainPlayFailure,
  explainMediaError,
  explainTrialNotice,
  failureToast,
  type PlayFailureInfo,
} from "@/lib/music-failure";
import {
  hasPendingMainFade,
  interruptTransition,
  onTransitionSeek,
  prepareTrackSwitch,
  setTransitionHost,
} from "@/lib/song-transition";
import {
  MAX_PERSIST_HISTORY,
  nbmusicLinkFromSong,
  playlistEntriesToSongs,
  sanitizeFileStem,
  serializeFavoriteSong,
  serializeHistorySong,
  serializeLocalSong,
  songFromNbmusicLink,
  withFavoriteIds,
} from "@/stores/music-serialize";

/** 汽水签名依赖探测/下载接口（对应 Rust 端 QishuiDepsStatus） */
interface QishuiDepsStatusPayload {
  ready: boolean;
  node_ready: boolean;
  bdms_ready: boolean;
  node_source: string;
  bdms_source: string;
  downloading: boolean;
}

/** `.nbmusic` 可选音轨（对应 Rust 端 NbmusicAudioTrackOption） */
export interface NbmusicAudioTrackOption {
  index: number;
  uid: string;
  codec: string;
  sampleRate: number;
  channels: number;
  language: string;
  title: string;
  default: boolean;
  dualRole: string | null;
}

/** `.nbmusic` 音轨切换结果（对应 Rust 端 NbmusicTrackPlayback） */
interface NbmusicTrackPlaybackPayload {
  playPath: string;
  durationMs: number;
  /** LRC 行级歌词 + YRC 逐字歌词（来自 .nbmusic 字幕轨的 chars 逐字时间） */
  lyrics: Lyrics;
  trackIndex: number | null;
}

// 模块级：无版权自动跳过控制
let isAutoSkipping = false;
let unplayableSkipCount = 0;
// 汽水扫码登录轮询进行中标记
let qishuiQrPolling = false;

/**
 * 汽水签名依赖缺失（后端 QISHUI_DEPS_MISSING 标记）的统一处理：
 * 取不到 Node 包时 qishui_song_url 会直接抛错，若只写控制台就成了「点了没反应」，
 * 这里把它转成可见提示并把 qishuiDeps 标成未就绪，让界面出现「下载 Node 包」引导。
 * 返回是否命中该错误，调用方据此决定是否再发通用失败提示。
 */
function notifyQishuiDepsMissing(e: unknown): boolean {
  if (!String(e).includes("QISHUI_DEPS_MISSING")) return false;
  const fail = explainPlayFailure({ provider: "qishui", error: e });
  useMusicStore.setState((s) => ({
    qishuiDeps: { ...s.qishuiDeps, checked: true, ready: false, downloading: false },
    musicToast: failureToast(fail),
  }));
  void useMusicStore.getState().checkQishuiDeps(true);
  return true;
}

/**
 * 播放失败统一出口：
 * - 单曲级受限（会员/登录/版权/平台限制等）→ 展示该类型的独立说明，并按队列自动跳下一首；
 * - 系统性故障（汽水缺少签名组件）→ 只说明不跳歌，避免整条队列被无意义地刷完。
 * 说明文案统一来自 `lib/music-failure.ts`，各平台同一类失败口径一致。
 */
function reportPlaybackFailure(fail: PlayFailureInfo): void {
  if (!fail.autoSkip) {
    isAutoSkipping = false;
    unplayableSkipCount = 0;
    useMusicStore.setState({ isPlaying: false, musicToast: failureToast(fail) });
    return;
  }
  useMusicStore.setState({ isPlaying: false });
  if (unplayableSkipCount < 10) {
    unplayableSkipCount++;
    isAutoSkipping = true;
    useMusicStore.setState({
      musicToast: { ...failureToast(fail), message: `${fail.label}（已自动切换下一首）` },
    });
    // 延迟跳转，让说明可见
    setTimeout(() => {
      if (useMusicStore.getState().playQueue.length > 1) {
        useMusicStore.getState().nextTrack();
      } else {
        // 队列只有这一首：停住并清零计数，让下次点击能正常再报一次
        isAutoSkipping = false;
        unplayableSkipCount = 0;
      }
    }, 1200);
  } else {
    // 连续跳过太多，停下
    isAutoSkipping = false;
    unplayableSkipCount = 0;
    useMusicStore.setState({
      musicToast: {
        ...failureToast(fail),
        message: `连续多首无法播放（${fail.label}），已停止自动切换`,
      },
    });
  }
}

/**
 * 各平台返回的音质 token 命名不统一（汽水 hi_res / highest，酷狗 exhigh，QQ master…），
 * 直接显示会在界面上露出英文。这里归一成中文档位名，认不出的原样显示，不猜。
 */
const QUALITY_LABELS: Record<string, string> = {
  jymaster: "超清母带",
  master: "超清母带",
  hi_res: "高清臻音",
  hires: "高清臻音",
  lossless: "无损",
  flac: "无损",
  exhigh: "极高",
  highest: "极高",
  higher: "较高",
  high: "较高",
  hq: "较高",
  standard: "标准",
  normal: "标准",
  medium: "标准",
};

function qualityLabel(raw: string): string {
  if (!raw) return "";
  return QUALITY_LABELS[raw.trim().toLowerCase()] ?? raw;
}

interface MusicState {
  // 播放状态
  currentSong: Song | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  prevVolume: number;
  /** 音量均衡（按每首歌的整首响度自动调整增益，移植自 cloudy 的 loudness normalization） */
  loudnessNormalize: boolean;
  playMode: PlayMode;
  playQueue: Song[];
  currentIndex: number;
  // 心动模式：基于当前歌曲的相似歌曲动态队列（仅网易云源）
  heartbeatQueue: Song[];
  heartbeatLoading: boolean;
  // 心动模式已播放过的歌曲 ID（用于去重，避免相似歌曲重复播放）
  heartbeatPlayedIds: Set<string>;
  // 实际成功播放的历史栈（末尾为最近一首）：「上一首」按此回溯真实播放顺序，会话级不持久化
  playHistory: Song[];
  /** 持久化播放历史（最近在前）：跨所有平台的完整播放时间线，供左侧「播放历史」列表 */
  playHistoryList: PlayHistoryEntry[];
  // 播放队列右侧抽屉是否展开（会话级）
  queuePanelOpen: boolean;

  // 本地导入歌曲
  localSongs: Song[];
  /** 本地红心：不依赖登录，按歌曲完整对象持久化（跨平台/本地导入均可用） */
  favoriteSongs: Song[];
  /** 本地导入的文件夹（显示为「本地导入的歌单」下的子文件夹） */
  localFolders: LocalMusicFolder[];
  // 本地导入进行中（文件夹/多文件导入耗时长，用于 UI 反馈避免误以为卡死）
  importingLocal: boolean;

  // 登录状态 (多平台)
  loginInfo: LoginInfo | null; // 当前播放源的登录信息 (向后兼容)
  loginInfos: Record<MusicProvider, LoginInfo | null>; // 所有平台登录信息
  playbackSource: MusicProvider; // 当前播放源
  // 搜索平台（独立于播放源，供搜索结果页切换不同平台：歌曲/歌单/歌手）
  searchProvider: MusicProvider;

  // 外部客户端播放（SMTC 接管系统媒体会话，供灵动岛显示）
  externalTrack: ExternalPlayback["track"];
  externalPlaying: boolean;
  externalPositionMs: number;
  externalDurationMs: number;

  // 数据
  searchResults: Song[];
  userPlaylists: Playlist[];
  userPlaylistsError: string;
  // 左侧「我的歌单」面板的曲目
  leftPlaylistTracks: Song[];
  leftPlaylistMeta: Playlist | null;
  // 右侧「推荐歌单」面板的曲目
  rightPlaylistTracks: Song[];
  rightPlaylistMeta: Playlist | null;
  // 歌单分页
  leftPlaylistTotalTrackIds: string[];
  rightPlaylistTotalTrackIds: string[];
  leftPlaylistLoadingMore: boolean;
  // 歌单内搜索时「先加载全部曲目」的进行中标记
  leftPlaylistLoadingAll: boolean;
  rightPlaylistLoadingMore: boolean;
  likedSongIds: Set<string>;
  currentLyrics: Lyrics | null;
  /// currentLyrics 所属的歌曲 id（运行时判定本地歌曲是否有歌词的兜底依据）
  currentLyricsSongId: string | null;
  recommendations: Playlist[];
  recommendSongs: Song[];
  dailyRecommendPlaylists: Playlist[];

  // 歌手搜索
  artistSearchResults: Artist[];
  artistSongs: Song[];
  selectedArtist: Artist | null;
  searchingArtists: boolean;
  loadingArtistSongs: boolean;
  artistDetail: ArtistDetail | null;
  artistAlbums: Album[];
  artistMvs: Mv[];
  albumDetailSongs: Song[];
  albumDetailMeta: Album | null;
  loadingArtistDetail: boolean;
  loadingArtistAlbums: boolean;
  loadingArtistMvs: boolean;
  loadingAlbumDetail: boolean;

  // 歌单搜索
  playlistSearchResults: Playlist[];
  searchingPlaylists: boolean;

  // 官方榜单
  officialCharts: Playlist[];

  // 音质
  playbackQuality: PlaybackQuality;
  currentQuality: string;
  currentBitrate: number;

  // 代理端口
  proxyPort: number;

  // 歌词字体大小
  lyricsFontSize: number;
  // 歌词高亮颜色
  lyricsHighlightColor: string;

  // 透明彩胶样式：胶片颜色模式（auto=跟随封面主色 / custom=手动固定色）与手动颜色
  vinylColorMode: "auto" | "custom";
  vinylCustomColor: string;

  // 桌面歌词设置
  desktopLyricsVisible: boolean;
  desktopLyricsFontSize: number;
  desktopLyricsFontFamily: string;
  desktopLyricsHighlightColor: string;
  desktopLyricsBaseColor: string;
  desktopLyricsLineCount: 1 | 2;
  desktopLyricsLocked: boolean;
  desktopLyricsShowTranslation: boolean;
  desktopLyricsHideUnlockBtn: boolean;

  // UI 状态
  searching: boolean;
  loadingPlaylists: boolean;
  loadingLeftTracks: boolean;
  loadingRightTracks: boolean;
  loadingLyrics: boolean;
  expandedStyle: "glass" | "modern" | "immersive" | "spectrum" | "vinyl" | "cover" | "analysis";
  dynamicEnabled: boolean;
  coverFilmEffect: boolean;
  // 键盘媒体键控制内置播放器（设置 → 高级 → 媒体键控制）
  mediaKeysEnabled: boolean;

  // .nbmusic 多音轨：可选音轨列表（null = 当前歌曲无需选择）与当前选中音轨（null = 双声道混音/默认轨）
  nbmusicTracks: NbmusicAudioTrackOption[] | null;
  nbmusicTrackIndex: number | null;
  /** 选中单轨后的专属字幕（可能为空），用于阻止容器整轨字幕覆盖 */
  nbmusicTrackLyrics: Lyrics | null;

  // Toast 通知
  musicToast: { type: "warning" | "success" | "error" | "info"; message: string; description?: string } | null;

  // 看广告解锁 VIP 歌曲：非空时前端显示广告弹窗
  adUnlockSong: Song | null;
  adUnlockCountdown: number;

  // 汽水「听歌模式」会话：用于播完一批后自动拉取下一批
  qishuiFeedSession: {
    sceneModeId: number | null;
    subQueueType: string | null;
    playedIds: string[];
  } | null;

  // 音频元素引用
  audioRef: HTMLAudioElement | null;

  // Actions
  init: () => Promise<void>;
  setAudioRef: (audio: HTMLAudioElement | null) => void;

  // 本地导入歌曲 Actions
  loadLocalSongs: () => Promise<void>;
  loadFavoriteSongs: () => Promise<void>;
  /** 切换本地红心（不依赖登录）；返回切换后的状态 */
  toggleFavoriteSong: (song: Song, liked?: boolean) => Promise<boolean>;
  importLocalSongs: (paths: string[]) => Promise<{ count: number; noCoverCount: number; songs: Song[] }>;
  importLocalFolder: (
    folder: string,
    recursive: boolean
  ) => Promise<{ count: number; noCoverCount: number }>;
  removeLocalFolder: (folderId: string) => Promise<void>;
  setImportingLocal: (importing: boolean) => void;
  removeLocalSong: (id: string) => Promise<void>;
  clearLocalSongs: () => Promise<void>;

  // 播放历史（持久化，跨平台）
  loadPlayHistoryList: () => Promise<void>;
  /** 删除一条历史：按平台 + 歌曲 id 定位，避开列表实时重排后下标错位删错条目 */
  removePlayHistoryEntry: (provider: string, id: string) => void;
  clearPlayHistoryList: () => Promise<void>;

  /** 当前搜索关键词（SearchBox 实时输入同步；切换搜索源时用于按当前词重新搜索） */
  currentSearchKeyword: string;
  search: (keywords: string) => Promise<void>;
  searchArtists: (keywords: string) => Promise<void>;
  loadArtistSongs: (artistId: string, offset?: number) => Promise<void>;
  loadArtistDetail: (artistId: string) => Promise<void>;
  loadArtistAlbums: (artistId: string, offset?: number) => Promise<void>;
  loadArtistMvs: (artistId: string, offset?: number) => Promise<void>;
  loadAlbumDetail: (albumId: string) => Promise<void>;
  clearArtistState: () => void;
  searchPlaylists: (keywords: string) => Promise<void>;
  playSong: (
    song: Song,
    queue?: Song[],
    opts?: { fromHistory?: boolean; transitionFadeIn?: number; startAt?: number }
  ) => Promise<void>;
  /** 追加歌曲到播放队列尾部（去重，上限 2000），返回实际新增数量 */
  appendToQueue: (songs: Song[]) => number;
  /** 从播放队列移除指定位置歌曲；移除当前播放歌曲时自动续播下一首，队列空则暂停 */
  removeFromQueue: (index: number) => void;
  /** 拖拽调整播放顺序：把 from 位置的歌曲移动到 to 位置，当前歌曲跟随 */
  reorderQueue: (from: number, to: number) => void;
  /** 清空播放队列（保留当前播放歌曲，不打断播放） */
  clearQueue: () => void;
  setQueuePanelOpen: (open: boolean) => void;
  togglePlay: () => void;
  /** 关闭播放：停止音频并清空当前歌曲/队列，底部播放条随之收起 */
  closePlayback: () => void;
  nextTrack: () => void;
  prevTrack: () => void;
  seekTo: (time: number) => void;
  setVolume: (v: number) => void;
  setLoudnessNormalize: (on: boolean) => void;
  togglePlayMode: () => void;
  /** 开始看广告解锁 VIP 歌曲（倒计时后自动重试播放） */
  startAdUnlock: () => void;
  /** 取消广告解锁 */
  cancelAdUnlock: () => void;
  /** 外部客户端控制命令（SMTC）：play-pause | prev | next | seek */
  externalControl: (action: "play-pause" | "prev" | "next" | "seek", valueMs?: number) => void;
  loadHeartbeatSongs: (baseSong: Song | null) => Promise<void>;
  setPlaybackQuality: (quality: PlaybackQuality) => Promise<void>;
  setLyricsFontSize: (size: number) => Promise<void>;
  /** 读取当前 `.nbmusic` 的音轨列表（仅多音轨时填充，单轨清空） */
  loadNbmusicTracks: (song: Song | null) => Promise<void>;
  /** 切换 `.nbmusic` 播放音轨；null 表示双声道混音/默认轨 */
  selectNbmusicTrack: (trackIndex: number | null) => Promise<void>;
  setLyricsHighlightColor: (color: string) => Promise<void>;
  setVinylColorMode: (mode: "auto" | "custom") => Promise<void>;
  setVinylCustomColor: (color: string) => Promise<void>;
  setExpandedStyle: (style: "glass" | "modern" | "immersive" | "spectrum" | "vinyl" | "cover" | "analysis") => Promise<void>;
  setDynamicEnabled: (enabled: boolean) => Promise<void>;
  setCoverFilmEffect: (enabled: boolean) => Promise<void>;
  // 键盘媒体键控制（仅更新内存态）
  setMediaKeysEnabled: (enabled: boolean) => void;
  // 立即重推一次 SMTC 播放状态（重新开启媒体键后马上恢复系统媒体会话）
  // 纯播放器（双击 .nbmusic）固定单曲循环，隐藏所有播放模式切换入口
  singleLoopOnly: boolean;
  refreshSmtc: () => void;
  setCurrentTime: (t: number) => void;
  setDuration: (d: number) => void;

  // 桌面歌词 Actions
  toggleDesktopLyrics: () => Promise<void>;
  setDesktopLyricsVisible: (visible: boolean) => Promise<void>;
  setDesktopLyricsFontSize: (size: number) => Promise<void>;
  setDesktopLyricsFontFamily: (family: string) => Promise<void>;
  setDesktopLyricsHighlightColor: (color: string) => Promise<void>;
  setDesktopLyricsBaseColor: (color: string) => Promise<void>;
  setDesktopLyricsLineCount: (count: 1 | 2) => Promise<void>;
  setDesktopLyricsLocked: (locked: boolean) => Promise<void>;
  setDesktopLyricsShowTranslation: (show: boolean) => Promise<void>;
  setDesktopLyricsHideUnlockBtn: (hide: boolean) => Promise<void>;
  toggleDesktopLyricsHideUnlockBtn: () => Promise<void>;
  emitDesktopLyricsSettings: () => void;
  emitDesktopLyricsData: () => void;

  loginStatus: () => Promise<void>;
  loginStatusFor: (provider: MusicProvider) => Promise<void>;
  loginWithCookie: (cookie: string) => Promise<boolean>;
  logout: () => Promise<void>;
  logoutFor: (provider: MusicProvider) => Promise<void>;
  openLoginWindow: (provider?: MusicProvider) => Promise<void>;
  switchPlaybackSource: (provider: MusicProvider) => Promise<void>;
  setSearchProvider: (provider: MusicProvider) => void;
  loadAllLoginStatuses: () => Promise<void>;

  // 汽水音乐扫码登录（全局弹窗状态）
  qishuiQrOpen: boolean;
  qishuiQrUrl: string;
  qishuiQrKey: string;
  qishuiQrLoading: boolean;
  qishuiQrStatus: string;
  openQishuiQr: () => Promise<void>;
  closeQishuiQr: () => void;
  // 汽水签名依赖（node.exe + bdms.node + metasecml.dll）状态：缺失时前端引导手动下载
  qishuiDeps: {
    checked: boolean;
    ready: boolean;
    nodeReady: boolean;
    bdmsReady: boolean;
    nodeSource: string;
    bdmsSource: string;
    downloading: boolean;
    progress: number;
    error: string;
  };
  checkQishuiDeps: (force?: boolean) => Promise<void>;
  downloadQishuiDeps: () => Promise<void>;

  loadUserPlaylists: () => Promise<void>;
  loadUserPlaylistsFor: (provider: MusicProvider) => Promise<void>;
  playQishuiFeed: (sceneModeId?: number, subQueueType?: string) => Promise<void>;
  loadMoreQishuiFeed: () => Promise<Song | null>;
  loadLeftPlaylistTracks: (id: string) => Promise<void>;
  loadMoreLeftPlaylistTracks: () => Promise<void>;
  // 歌单内搜索：一次性把当前歌单全部剩余曲目拉齐到 leftPlaylistTracks
  loadAllLeftPlaylistTracks: () => Promise<void>;
  loadRightPlaylistTracks: (id: string) => Promise<void>;
  loadRightRankTracks: (rankId: string) => Promise<void>;
  loadMoreRightPlaylistTracks: () => Promise<void>;
  /** 把右侧歌单剩余曲目全部拉齐（整张歌单保存前用） */
  loadAllRightPlaylistTracks: () => Promise<void>;
  loadLikedList: () => Promise<void>;
  toggleLike: (songId: string) => Promise<void>;
  loadLyrics: (songId: string) => Promise<void>;
  loadLyricsForSong: (song: Song) => Promise<void>;
  /** 保存模式选择弹窗当前针对的歌曲 */
  nbmusicSaveTarget: Song | null;
  requestSaveNbmusic: (song: Song) => void;
  closeNbmusicSaveDialog: () => void;
  /** 把在线平台歌曲保存为本地 `.nbmusic`；mode=link 时只记录平台链接，不下载音频 */
  savePlatformNbmusic: (song: Song, mode?: "audio" | "link") => Promise<void>;

  /** 平台歌单整体保存为 `.nbmusic` 歌单容器 */
  nbmusicPlaylistSaveTarget: { title: string; songs: Song[] } | null;
  /** 批量保存进度（null 表示没在跑） */
  nbmusicPlaylistSaveProgress: {
    done: number;
    total: number;
    current: string;
    /** 已完成里走链接模式（VIP/无版权兜底）的曲目数 */
    linked: number;
    failed: number;
  } | null;
  requestSavePlaylistNbmusic: (songs: Song[], title: string) => void;
  closeNbmusicPlaylistSaveDialog: () => void;
  /** mode=link：全部只存链接；mode=audio：能取流就存完整，取不到（VIP/下架）自动降级为链接 */
  savePlaylistNbmusic: (mode: "audio" | "link") => Promise<void>;
  cancelNbmusicPlaylistSave: () => void;
  loadRecommendations: () => Promise<void>;
  loadOfficialCharts: () => Promise<void>;
  togglePlaylistSubscribe: (playlistId: string, currentSubscribed: boolean) => Promise<void>;

  // 评论系统
  currentComments: CommentPage | null;
  loadingComments: boolean;
  sendingComment: boolean;
  commentError: string;
  loadComments: (songId: string, page?: number) => Promise<void>;
  sendComment: (songId: string, content: string) => Promise<boolean>;
  clearComments: () => void;
}

let storeInstance: Store | null = null;
const getStore = async (): Promise<Store> => {
  if (!storeInstance) {
    storeInstance = await Store.load("music-player-settings.json");
  }
  return storeInstance;
};

// 防抖落盘：每首歌播放时写一次文件太重，合并到 1.2s 窗口
let historySaveTimer: ReturnType<typeof setTimeout> | null = null;

async function writeHistoryList(): Promise<void> {
  try {
    const s = await getStore();
    await s.set(
      "playHistoryList",
      useMusicStore.getState().playHistoryList.map((e) => ({
        song: serializeHistorySong(e.song),
        playedAt: e.playedAt,
      })),
    );
    await s.save();
  } catch (e) {
    console.error("[Music] persist play history failed:", e);
  }
}

/** 防抖写入播放历史 */
function schedulePersistHistory(): void {
  if (historySaveTimer) clearTimeout(historySaveTimer);
  historySaveTimer = setTimeout(() => {
    historySaveTimer = null;
    void writeHistoryList();
  }, 1200);
}

/** 立即落盘（清空、页面卸载时用），同时取消未到期的防抖任务 */
function flushPersistHistory(): void {
  if (historySaveTimer) {
    clearTimeout(historySaveTimer);
    historySaveTimer = null;
  }
  void writeHistoryList();
}

/**
 * 播放成功后记一条历史：同一平台同一首歌去重（旧条目删掉、新的置顶），
 * 保证列表内不重复且播完立即反映到最新位置；不同平台的同名歌各留一条（不去重）。
 */
function appendPersistedHistory(song: Song): void {
  const now = Date.now();
  useMusicStore.setState((state) => {
    // 仅按 provider+id 去掉本平台已有的旧记录，跨平台不受影响
    const deduped = state.playHistoryList.filter(
      (e) => !(e.song.provider === song.provider && e.song.id === song.id)
    );
    const next = [{ song, playedAt: now }, ...deduped];
    return {
      playHistoryList: next.length > MAX_PERSIST_HISTORY ? next.slice(0, MAX_PERSIST_HISTORY) : next,
    };
  });
  schedulePersistHistory();
}

/// 后端 import_local_music / import_local_music_folder 返回的单首歌曲元信息
interface LocalSongInfoPayload {
  id: string;
  name: string;
  path: string;
  size: number;
  extension: string;
  title: string;
  artist: string;
  album: string;
  duration_ms: number;
  cover_path: string;
  cover_source: string;
  /// 是否存在同目录的同名歌词文件
  has_lyric: boolean;
  /// 实际播放路径（MKA 为解封装后的缓存文件；其它格式与 path 相同）
  play_path: string;
  /// 是否为 .nbmusic 歌单容器
  is_playlist: boolean;
  /// 链接模式 .nbmusic 的平台身份（无音频轨，播放时按它实时取流/取词）
  link?: NbmusicLinkInfo | null;
}

/// 把后端返回的本地歌曲元信息合并进 localSongs 并持久化（供单文件/文件夹导入复用）。
/// `folderId` 为空表示零散导入的单曲；同一首歌重复导入时保留原有分组。
async function mergeLocalSongInfos(
  infos: LocalSongInfoPayload[],
  set: (partial: (state: unknown) => unknown) => void,
  get: () => { localSongs: Song[] },
  folderId?: string
): Promise<{ count: number; noCoverCount: number; songs: Song[] }> {
  if (infos.length === 0) return { count: 0, noCoverCount: 0, songs: [] };

  // 封面代理端口（链接模式兜底直连平台封面时用）；拿不到就原样返回 URL
  const proxyPort = (get() as unknown as { proxyPort?: number }).proxyPort ?? 0;

  const newSongs: Song[] = infos.map((info) => ({
    provider: "local",
    id: info.id,
    // 优先使用音频标签中的标题，回退到文件名
    name: info.title || info.name,
    artist: info.artist || "本地音乐",
    artists: info.artist ? [{ name: info.artist }] : [],
    album: info.album,
    // 封面：后端缓存文件优先（链接模式的平台封面由后端下载落盘）；
    // 缓存缺失时退回封面代理直连平台 URL，避免列表里出现空白方块
    cover: info.cover_path
      ? convertFileSrc(info.cover_path)
      : info.link?.coverUrl
      ? coverProxyUrl(info.link.coverUrl, proxyPort)
      : "",
    duration: info.duration_ms,
    fee: 0,
    playable: true,
    language: 0,
    // 本地歌曲专用：文件绝对路径，用于 convertFileSrc 播放
    // 复用 hash 字段存放绝对路径，避免修改 Song 结构
    hash: info.path,
    _localPath: info.path,
    // MKA 解封装后的实际播放路径（其它格式与 path 相同）
    _localPlayPath: info.play_path && info.play_path !== info.path ? info.play_path : undefined,
    // 所属本地文件夹（用于「本地导入的歌单」子文件夹分组）
    _localFolderId: folderId,
    // 封面缓存文件绝对路径，用于持久化与重启后恢复封面
    _localCoverPath: info.cover_path || undefined,
    // 是否存在同目录歌词文件，播放器据此决定是否显示歌词面板
    _localHasLyric: info.has_lyric,
    // `.nbmusic` 歌单容器：播放时展开为多首歌曲
    _nbmusicPlaylist: info.is_playlist,
    // 链接模式平台身份：随歌曲一起持久化，播放/取词时不再读一遍 .nbmusic 文件
    _nbmusicLink: info.link ?? undefined,
  }));

  set((state) => {
    const st = state as { localSongs: Song[] };
    // 用 Map 以 id 为键做去重合并，O(n) 而非 O(n²)，避免大列表导入时卡顿
    const merged = new Map<string, Song>();
    for (const song of st.localSongs) {
      merged.set(song.id, song);
    }
    for (const song of newSongs) {
      const previous = merged.get(song.id);
      // 零散导入不覆盖已有文件夹归属
      const keepFolder = folderId ?? previous?._localFolderId;
      merged.set(song.id, keepFolder ? { ...song, _localFolderId: keepFolder } : song);
    }
    return { localSongs: Array.from(merged.values()) };
  });

  // 持久化完整 Song 对象，确保重启后 provider 等字段不丢失
  const s = await getStore();
  const finalList = get().localSongs.map(serializeLocalSong);
  await s.set("localSongs", finalList);
  await s.save();

  return { count: newSongs.length, noCoverCount: infos.filter((info) => !info.cover_path).length, songs: newSongs };
}

/// 持久化「本地导入的歌单」子文件夹列表
async function persistLocalFolders(folders: LocalMusicFolder[]) {
  const s = await getStore();
  await s.set("localMusicFolders", folders);
  await s.save();
}

// 桌面歌词时间同步定时器
let timeSyncTimer: ReturnType<typeof setInterval> | null = null;
// 防止 React Strict Mode 双重调用 init 导致重复注册 listener
let listenersRegistered = false;
// 页面关闭时仅注册一次 unload 清理，避免重复绑定
let unloadCleanupBound = false;
// 当前已绑定 SMTC 事件的 <audio> 元素，用于替换/卸载时解绑，防止监听残留
let smtcBoundAudio: HTMLAudioElement | null = null;
// SMTC 事件具名回调：绑定/解绑需引用同一函数
function onSmtcTimeUpdate() {
  pushSmtc();
}
function onSmtcPlay() {
  useMusicStore.setState({ isPlaying: true });
  pushSmtc(true);
}
function onSmtcPause() {
  useMusicStore.setState({ isPlaying: false });
  pushSmtc(true);
}
function onSmtcLoadedMetadata() {
  pushSmtc(true);
}
function onSmtcEnded() {
  pushSmtc(true);
}

/**
 * 清空 <audio> 的音频源（切歌前调用）。
 *
 * # 为什么不能用 `audio.src = ""`
 *
 * 实测（Chromium / WebView2）：把 `src` 赋为空字符串后
 *   - `audio.src` getter 并不返回空串，而是返回**解析后的文档 URL**
 *     （例如 `file:///.../index.html`、`http://127.0.0.1:3000/`），
 *     所以任何 `if (!audio.src)` 之类的判断都会失效；
 *   - 赋值本身会**立即派发一次 `error` 事件**，`error.code === 4`
 *     （MEDIA_ELEMENT_ERROR: Empty src attribute）。
 *
 * 这两点叠加会制造「假播放失败」：切歌时的正常清源被 error 监听器当成真实失败，
 * 于是提示「音频格式不受支持或链接已失效」并触发 `nextTrack()`，
 * 而 `nextTrack()` 又会清源 → 再次假 error …… 形成连环误跳。
 * 队列只有一首时不会 `nextTrack`，所以表现为「单曲正常、播放列表全部失败」。
 *
 * `removeAttribute("src")` + `load()` 不产生 error 事件（已实测验证），
 * 是规范推荐的卸载资源方式。
 */
function clearAudioSource(audio: HTMLAudioElement | null) {
  if (!audio) return;
  audio.pause();
  audio.removeAttribute("src");
  // load() 会把 networkState 复位为 NETWORK_EMPTY 并中止进行中的加载，
  // 不带 src 调用是安全的（不会产生 error）。
  audio.load();
}

/**
 * 曲目开始播放前的统一接线：
 * - 音量均衡（整首响度对齐，loudness-normalize.ts 的 onTrackStarted）
 * - 音效（AudioWorklet 链路挂接与状态复位，audio-effects.ts 的 onEffectTrackStarted）
 * - 智能过渡/专辑连曲的起播偏移（下一首从前导静音之后开始）
 * - 交叉淡化切歌时先把主元素音量压到 0，等 playing 事件由 song-transition 按 sin 曲线淡入
 */
function afterTrackAudioStarted(
  audio: HTMLAudioElement,
  song: Song,
  url: string | undefined,
  startAtSec = 0
) {
  onTrackStarted(audio, song, url);
  onEffectTrackStarted(audio);
  if (startAtSec > 0) {
    try {
      audio.currentTime = startAtSec;
    } catch {
      /* 元数据未就绪时忽略 */
    }
    audio.addEventListener(
      "loadedmetadata",
      () => {
        try {
          if (audio.currentTime < 0.3) audio.currentTime = startAtSec;
        } catch {
          /* ignore */
        }
      },
      { once: true }
    );
  }
  if (hasPendingMainFade()) {
    try {
      audio.volume = 0;
    } catch {
      /* ignore */
    }
  }
}

/**
 * 音频元素播放失败兜底。
 *
 * 为什么必须监听 `error`：`playSong` 里 `await audio.play()` 成功只代表
 * 「开始加载」，真正的失败（CDN 返回 403、音频代理转发失败、格式不被支持、
 * 链接过期）发生在之后，通过 `<audio>` 的 error 事件异步抛出。
 * 旧实现没有监听它 —— 于是界面表现为「点了播放，没声音、没提示、也不跳下一首」，
 * 用户只能判断为「这个软件无法播放该平台音乐」。
 */
function onAudioError() {
  const audio = smtcBoundAudio;
  const st = useMusicStore.getState();
  if (!audio) return;

  // ── 过滤「清源副作用」产生的 error ──────────────────────────
  //
  // 判定依据不能用 `audio.src`：清源后它返回的是**文档 URL**（恒非空），
  // 所以 `if (!audio.src) return` 这类守卫永远失效。
  // 可靠信号是 `currentSrc` —— 只有元素确实绑定了媒体资源时它才非空。
  // 不用时间窗做二次过滤：真实坏地址的解码失败也可能紧贴设置 src 发生，
  // 加窗口会连同真实失败一起吞掉（已实测验证）。
  if (!audio.currentSrc) return;

  if (!st.currentSong) return;

  const mediaErr = audio?.error;
  const fail = explainMediaError(st.currentSong.provider, mediaErr?.code ?? null);
  const codeText = fail.label;

  console.warn("[Music] audio error:", codeText, audio?.src);
  useMusicStore.setState({ isPlaying: false });

  if (fail.autoSkip && unplayableSkipCount < 10) {
    unplayableSkipCount++;
    isAutoSkipping = true;
    useMusicStore.setState({
      musicToast: { ...failureToast(fail), message: `${fail.label}，已自动切换下一首` },
    });
    setTimeout(() => {
      if (useMusicStore.getState().playQueue.length > 1) {
        useMusicStore.getState().nextTrack();
      }
    }, 1200);
  } else {
    // 连续失败过多：停下，避免无限循环重试
    isAutoSkipping = false;
    unplayableSkipCount = 0;
    useMusicStore.setState({
      musicToast: { ...failureToast(fail), message: `连续多首播放失败（${codeText}），已停止自动切换` },
    });
  }
}

function bindSmtcHandlers(audio: HTMLAudioElement) {
  audio.addEventListener("timeupdate", onSmtcTimeUpdate);
  audio.addEventListener("play", onSmtcPlay);
  audio.addEventListener("pause", onSmtcPause);
  audio.addEventListener("loadedmetadata", onSmtcLoadedMetadata);
  audio.addEventListener("ended", onSmtcEnded);
  audio.addEventListener("error", onAudioError);
}
function unbindSmtcHandlers(audio: HTMLAudioElement | null) {
  if (!audio) return;
  audio.removeEventListener("timeupdate", onSmtcTimeUpdate);
  audio.removeEventListener("play", onSmtcPlay);
  audio.removeEventListener("pause", onSmtcPause);
  audio.removeEventListener("loadedmetadata", onSmtcLoadedMetadata);
  audio.removeEventListener("ended", onSmtcEnded);
  audio.removeEventListener("error", onAudioError);
}
// 存储 Tauri 事件监听器的取消函数，防止内存泄漏
const unlistenFns: (() => void)[] = [];

function startTimeSync() {
  if (timeSyncTimer) return;
  timeSyncTimer = setInterval(() => {
    const state = useMusicStore.getState();
    // 仅桌面歌词可见且音频实际出声时同步（含暂停缓出期间，桌面歌词需跟随渐弱的音乐）
    if (state.audioRef && state.desktopLyricsVisible && !state.audioRef.paused) {
      emit("desktop-lyrics:time", {
        currentTime: state.audioRef.currentTime,
        isPlaying: true,
      });
    }
  }, 200);
}
export function stopTimeSync() {
  if (timeSyncTimer) {
    clearInterval(timeSyncTimer);
    timeSyncTimer = null;
  }
}

/** 清理所有 Tauri 事件监听器，防止内存泄漏 */
export function cleanupMusicListeners() {
  unlistenFns.forEach((fn) => fn());
  unlistenFns.length = 0;
  listenersRegistered = false;
  unbindSmtcHandlers(smtcBoundAudio);
  smtcBoundAudio = null;
  stopTimeSync();
  // 退出前把防抖窗口内的播放历史落盘，避免丢失最近一条
  flushPersistHistory();
}

/** 绑定页面卸载时的统一清理（只注册一次），避免 Tauri listener/音频监听残留在整个会话 */
function bindUnloadCleanup() {
  if (unloadCleanupBound) return;
  unloadCleanupBound = true;
  window.addEventListener("beforeunload", cleanupMusicListeners);
}

async function getProxyAudioUrl(rawUrl: string, proxyPort: number): Promise<string> {
  // 汽水解密的音频落在本机临时目录，后端给的是 file:// 直链。
  // 音频代理只接受 http(s)（file:// 会被 400 拒掉，表现为 audio error 后反复重播同一首），
  // 本地文件改走 asset 协议，与导入的本地歌曲同一条路。
  if (rawUrl.startsWith("file://")) {
    let p = rawUrl.slice("file://".length);
    // file:///C:/... 形式：去掉 asset 协议不认的前导斜杠
    if (p.startsWith("/")) p = p.slice(1);
    return convertFileSrc(p);
  }
  if (!proxyPort) {
    // 只有拿不到已知端口时才发 IPC（启动后端口已写入 store，正常路径不会走到这里）。
    // 这次 await 在点击播放的关键路径上，能省则省。
    proxyPort = getProxyPortCached() || (await invoke<number>("cmd_get_proxy_port"));
    setProxyPortCached(proxyPort);
  }
  return `http://127.0.0.1:${proxyPort}/audio?url=${encodeURIComponent(rawUrl)}`;
}

// 代理端口本地缓存：避免每次播放都走一次 IPC 往返（点击到出声的延迟有一部分来自这里）
let cachedProxyPort = 0;
function getProxyPortCached(): number {
  return cachedProxyPort;
}
function setProxyPortCached(p: number) {
  cachedProxyPort = p;
}

export function coverProxyUrl(url: string, proxyPort: number): string {
  if (!url) return "";
  if (url.startsWith("data:") || url.startsWith("blob:")) return url;
  // asset 协议 URL（convertFileSrc 生成的本地文件直链）仅在 WebView 内可访问，
  // 无法被后端代理解析，原样返回即可
  if (url.startsWith("http://asset.localhost/") || url.startsWith("https://asset.localhost/")) return url;
  if (!proxyPort) return url;
  return `http://127.0.0.1:${proxyPort}/cover?url=${encodeURIComponent(url)}`;
}

/**
 * 播放地址短时缓存：重复点同一首（链接模式 `.nbmusic` 每次都要走平台接口）
 * 时直接复用取址结果，避免二次等待。
 * TTL 取 90s —— 远小于平台直链有效期（网易云约 20 分钟），既不会拿到过期地址，
 * 又足以覆盖「暂停后重播 / 上下一首来回切」这段高频操作。
 */
const SONG_URL_CACHE_TTL = 90_000;
const songUrlCache = new Map<string, { result: SongUrlResult; at: number }>();

/** 按平台取歌曲播放地址（保存 `.nbmusic` 用；与 playSong 的取值参数保持一致） */
async function requestSongUrl(song: Song, quality: string): Promise<SongUrlResult> {
  const key = `${song.provider}:${song.id}:${quality}:${song.hash ?? ""}`;
  const hit = songUrlCache.get(key);
  if (hit && Date.now() - hit.at < SONG_URL_CACHE_TTL) {
    return hit.result;
  }
  const result = await requestSongUrlFromPlatform(song, quality);
  if (result?.playable && result.url) {
    songUrlCache.set(key, { result, at: Date.now() });
    if (songUrlCache.size > 200) {
      // 上限保护：超限时按时间清掉最旧的一半，避免长期挂机无限增长
      const entries = [...songUrlCache.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [oldKey] of entries.slice(0, 100)) songUrlCache.delete(oldKey);
    }
  }
  return result;
}

async function requestSongUrlFromPlatform(song: Song, quality: string): Promise<SongUrlResult> {
  if (song.provider === "kugou") {
    return invoke<SongUrlResult>("kugou_song_url", {
      hash: song.hash || song.id,
      albumId: song.album_id,
      albumAudioId: song.album_audio_id,
      quality,
      hqHash: song.hq_hash,
      sqHash: song.sq_hash,
      resHash: song.res_hash,
    });
  }
  if (song.provider === "qqmusic") {
    return invoke<SongUrlResult>("qq_song_url", {
      mid: song.mid || song.id,
      mediaMid: song.media_mid,
      quality,
    });
  }
  if (song.provider === "migu") {
    return invoke<SongUrlResult>("migu_song_url", {
      contentId: song.content_id || song.id,
      copyrightId: song.id,
      quality,
    });
  }
  if (song.provider === "qishui") {
    return invoke<SongUrlResult>("qishui_song_url", { id: song.id, quality });
  }
  return invoke<SongUrlResult>("music_song_url", { id: song.id, quality });
}

/** 按平台取歌词（保存 `.nbmusic` 用） */
async function requestSongLyrics(song: Song): Promise<Lyrics> {
  if (song.provider === "kugou") {
    return invoke<Lyrics>("kugou_lyric", {
      hash: song.hash || song.id,
      albumAudioId: song.album_audio_id,
      duration: Math.floor(song.duration / 1000),
    });
  }
  if (song.provider === "qqmusic") {
    return invoke<Lyrics>("qq_lyric", { mid: song.mid || song.id, id: song.id });
  }
  if (song.provider === "migu") {
    return invoke<Lyrics>("migu_lyric", {
      contentId: song.content_id || song.id,
      copyrightId: song.id,
    });
  }
  if (song.provider === "qishui") {
    return invoke<Lyrics>("qishui_lyric", { id: song.id });
  }
  return invoke<Lyrics>("music_lyric", { id: song.id });
}

/// 后端 verify_local_covers 返回的单条封面修复结果
interface CoverRepairPayload {
  id: string;
  cover_path: string;
  cover_source: string;
}

/**
 * 封面缓存自愈：把持有封面路径的本地歌曲交给后端校验，
 * 缓存文件已被清理（清除缓存/存储感知/磁盘清理工具）的歌曲从音频重新提取封面。
 * 启动后后台执行，不阻塞歌库加载；缓存完好时后端返回空数组，无任何写入。
 */
async function repairLocalCovers(
  set: (partial: (state: unknown) => unknown) => void,
  get: () => { localSongs: Song[] }
): Promise<void> {
  try {
    const candidates = get().localSongs.filter((song) => song._localCoverPath);
    if (candidates.length === 0) return;
    const repairs = await invoke<CoverRepairPayload[]>("verify_local_covers", {
      songs: candidates.map((song) => ({
        id: song.id,
        path: song._localPath ?? "",
        cover_path: song._localCoverPath ?? "",
      })),
    });
    if (repairs.length === 0) return;

    // 回填修复结果：重提取成功换新路径，彻底失败（音频也没了等）则清掉失效路径
    const repaired = new Map(repairs.map((r) => [r.id, r]));
    set((state) => {
      const st = state as { localSongs: Song[] };
      return {
        localSongs: st.localSongs.map((song) => {
          const fix = repaired.get(song.id);
          if (!fix) return song;
          return {
            ...song,
            cover: fix.cover_path ? convertFileSrc(fix.cover_path) : "",
            _localCoverPath: fix.cover_path || undefined,
          };
        }),
      };
    });

    // 持久化修复结果
    const s = await getStore();
    await s.set("localSongs", get().localSongs.map(serializeLocalSong));
    await s.save();
    console.info(
      `[Music] 封面自愈：修复 ${repairs.filter((r) => r.cover_path).length} 首`
    );
  } catch (e) {
    console.warn("[Music] 封面自愈失败:", e);
  }
}

// ── 内部播放器 SMTC（系统媒体传输控制）推送 ──────────────────────────
// 把当前播放状态推给后端注册的「NeoBox」媒体会话，供音量浮层/锁屏显示、
// 系统媒体键（播放/暂停/上一曲/下一曲）与浮层拖动进度控制内部播放器。
let lastSmtcPush = 0;
let smtcCleared = true;

// SMTC 控制事件去重：物理媒体键同时触发「低层键盘钩子」和 SMTC ButtonPressed
// 两条链路，毫秒级内对同一动作各 emit 一次；窗口期内忽略相同动作的重复事件。
let lastSmtcAction: string | null = null;
let lastSmtcActionTime = 0;
function shouldHandleSmtc(action: string): boolean {
  if (action === "seek") return true; // seek 来自浮层拖动，不会重复
  const now = Date.now();
  if (action === lastSmtcAction && now - lastSmtcActionTime < 150) return false;
  lastSmtcAction = action;
  lastSmtcActionTime = now;
  return true;
}

/**
 * 计算 SMTC 封面来源，交给后端下载（后端 reqwest 带防盗链 Referer，无 CORS 限制）：
 * - data URI：后端直接解码
 * - 本地歌曲：传封面缓存文件绝对路径（file:// 前缀，后端读文件）
 * - 在线歌曲：传原始封面 URL，后端带 Referer 下载（绕过防盗链）；网易云封面追加
 *   ?param=1024y1024 尺寸参数让 CDN 直接返回缩图（高清原图可达 5MB+，SMTC 只需 ~1024px）
 */
function smtcCoverSource(song: Song): string {
  if (!song.cover) return "";
  if (song.cover.startsWith("data:")) return song.cover;
  if (song._localCoverPath) return `file://${song._localCoverPath}`;
  if (/music\.126\.net\//.test(song.cover) && !song.cover.includes("?")) {
    return `${song.cover}?param=1024y1024`;
  }
  return song.cover;
}

/**
 * 推送一次 SMTC 状态。
 * force=true 忽略 1s 节流（元数据/播放状态变化时使用）；无歌时调 smtc_clear 让会话从浮层消失。
 */
async function pushSmtc(force = false) {
  const s = useMusicStore.getState();
  if (!s.currentSong || !s.audioRef) {
    if (!smtcCleared) {
      smtcCleared = true;
      invoke("smtc_clear").catch(() => {});
    }
    return;
  }
  smtcCleared = false;

  const now = Date.now();
  if (!force && now - lastSmtcPush < 1000) return; // 进度节流 1s
  lastSmtcPush = now;

  const posMs = Math.round((s.audioRef.currentTime || 0) * 1000);
  const durMs = Math.round((s.duration || s.audioRef.duration || s.currentSong.duration || 0) * 1000);
  const artist = s.currentSong.artist || s.currentSong.artists?.map((a) => a.name).join(" / ") || "";
  const payload: SmtcState = {
    title: s.currentSong.name,
    artist,
    album: s.currentSong.album || "",
    cover: smtcCoverSource(s.currentSong),
    playing: s.isPlaying,
    positionMs: posMs,
    durationMs: durMs,
    // 软件内歌词原文随状态顺路推给 Rust：手机远程端的歌词优先走这份精确数据
    lyricLrc: s.currentLyrics?.lyric || null,
  };
  invoke("smtc_update_state", { state: payload }).catch(() => {});
}

// 播放队列上限：防止内存无限增长
const MAX_PLAY_QUEUE = 2000;

let playSongSeq = 0;
// 歌词请求序号：每次加载歌词自增；await 返回后若序号已变（切歌/再次加载）则丢弃结果，
// 避免慢请求把旧歌歌词写到新歌上，或旧请求失败清空新歌歌词。
let lyricsReqSeq = 0;
// 评论请求序号：每次 loadComments/clearComments 自增；await 返回后序号已变（切歌/清空）
// 则丢弃结果，避免旧歌的后续页被合并进新歌评论。
let commentsReqSeq = 0;
// 收藏落盘串行链：连续收藏/取消时按调用顺序依次写盘，且每次写入都取最新的
// favoriteSongs，避免两次调用各自基于旧快照落盘导致后写覆盖前写。
let favoritePersistChain: Promise<void> = Promise.resolve();
// 启动加载收藏期间用户取消过的歌曲 id：loadFavoriteSongs 合并磁盘列表时不得把它们复活。
const pendingFavoriteRemovals = new Set<string>();
// 持久化音量是否已读入内存。冷启动时 openAudioFile 可能早于 init() 开始播放，
// 若此时直接使用默认 0.7，会把用户上次保存的静音/低音量覆盖掉。
let persistedVolumeLoaded = false;

// ── 播放/暂停音量缓入缓出 ──
// 进度按已流逝时间计算：定时器被后台节流时只会跳变到终点，不会卡在半途
const VOLUME_FADE_MS = 350;
const VOLUME_FADE_TICK_MS = 16;
let volumeFadeTimer: ReturnType<typeof setInterval> | null = null;
let volumeFadeSeq = 0;
// 当前渐变是否为「渐出后暂停」：渐出中途调音量时需立即补上暂停，避免"已暂停"状态下仍出声
let volumeFadeIsPause = false;

// 广告解锁倒计时定时器：cancel 时必须能停掉，否则取消后仍会在倒计时结束时强行开播
let adUnlockTimer: ReturnType<typeof setInterval> | null = null;

function clearAdUnlockTimer() {
  if (adUnlockTimer) {
    clearInterval(adUnlockTimer);
    adUnlockTimer = null;
  }
}

/**
 * 歌词/元数据变化后统一补推一次。
 *
 * 为什么需要它：`timeupdate` 不会在暂停状态下触发，所以歌词晚到、音轨切换、封面就绪
 * 这些「不伴随播放进度变化」的时刻，必须主动推一次 SMTC 与桌面歌词，否则手机端与
 * 桌面歌词会一直停在上一条。这段逻辑原先在 store 里被抄了十几处（且推法略有出入，
 * 有的带了节流参数、有的漏了桌面歌词），收敛到一处避免改漏。
 */
function notifyLyricsAndOverlays(forceSmtc = true) {
  pushSmtc(forceSmtc);
  const s = useMusicStore.getState();
  if (s.desktopLyricsVisible) s.emitDesktopLyricsData();
}

function cancelVolumeFade() {
  volumeFadeSeq++;
  if (volumeFadeTimer) {
    clearInterval(volumeFadeTimer);
    volumeFadeTimer = null;
  }
}

/** 音量从当前值渐变到 to（smoothstep 缓入缓出曲线），结束时回调 onDone（如渐出后 pause） */
function startVolumeFade(audio: HTMLAudioElement, to: number, onDone?: () => void) {
  cancelVolumeFade();
  const seq = ++volumeFadeSeq;
  const from = audio.volume;
  const start = performance.now();
  volumeFadeTimer = setInterval(() => {
    if (seq !== volumeFadeSeq) {
      clearInterval(volumeFadeTimer!);
      volumeFadeTimer = null;
      return;
    }
    const t = Math.min(1, (performance.now() - start) / VOLUME_FADE_MS);
    const eased = t * t * (3 - 2 * t);
    audio.volume = from + (to - from) * eased;
    if (t >= 1) {
      clearInterval(volumeFadeTimer!);
      volumeFadeTimer = null;
      onDone?.();
    }
  }, VOLUME_FADE_TICK_MS);
}

// 播放历史上限：防止长期运行内存无限增长
const MAX_PLAY_HISTORY = 100;

// 最后一次真正成功播放的歌曲（模块级）：无版权跳过的中间曲不会更新此值，
// 确保历史栈记录的是用户实际听过的播放顺序
let lastPlayedSong: Song | null = null;

/** 播放成功后记录历史：把上一次实际播放的歌入栈；历史回溯与同曲重播不入栈 */
function recordPlayHistory(newSong: Song, fromHistory: boolean) {
  const prev = lastPlayedSong;
  lastPlayedSong = newSong;
  // 持久化时间线独立记账：「上一首」回溯也算一次播放，所以必须在下方 early return 之前
  appendPersistedHistory(newSong);
  if (fromHistory || !prev || prev.id === newSong.id) return;
  useMusicStore.setState((st) => {
    const next = [...st.playHistory, prev];
    return next.length > MAX_PLAY_HISTORY
      ? { playHistory: next.slice(next.length - MAX_PLAY_HISTORY) }
      : { playHistory: next };
  });
}

// ═══════════════════════════════════════════════════════════
// 平台歌曲 / 平台歌单 → `.nbmusic`
// ═══════════════════════════════════════════════════════════

/** 歌单批量保存的取消开关（单曲保存不受影响） */
let playlistSaveAborted = false;

interface PlatformSaveOptions {
  quality: string;
  proxyPort: number;
  /** 链接模式不校验能否取流：歌单里的 VIP 曲目本来就取不到，仍应存成链接 */
  skipPlayableCheck?: boolean;
  /** 完整模式下取不到流（VIP / 下架 / 无版权）时自动降级为链接模式 */
  fallbackToLink?: boolean;
}

/**
 * 单首平台歌曲落到指定路径：取流 →（完整模式）取词 → 封装。
 * 保存对话框、Toast 进度都由调用方负责，单曲保存与歌单批量保存共用这一条路径。
 */
async function savePlatformSongToPath(
  song: Song,
  targetPath: string,
  mode: "audio" | "link",
  options: PlatformSaveOptions
): Promise<{ mode: "audio" | "link"; cues: number }> {
  let effective: "audio" | "link" = mode;
  let audioUrl = "";

  if (mode === "audio") {
    const urlResult = await requestSongUrl(song, options.quality);
    if (urlResult?.playable && urlResult.url) {
      // 平台直链需要本地代理补 Referer/Cookie；汽水已是解密后的 file://，交给后端直接读盘
      audioUrl = urlResult.url.startsWith("file://")
        ? urlResult.url
        : await getProxyAudioUrl(urlResult.url, options.proxyPort);
    } else if (options.fallbackToLink) {
      effective = "link";
    } else {
      throw new Error(urlResult?.message || "无法获取播放地址（可能需要会员或已下架）");
    }
  } else if (!options.skipPlayableCheck) {
    const urlResult = await requestSongUrl(song, options.quality);
    if (!urlResult?.playable || !urlResult.url) {
      throw new Error(urlResult?.message || "该歌曲当前无法在平台取流，无法建立在线链接");
    }
  }

  const linkOnly = effective === "link";

  // 歌词转成 Cue：优先 YRC 逐字（buildKaraokeLines 内部处理）；链接模式不写字幕
  let cues: Array<{ startMs: number; endMs: number; text: string }> = [];
  if (!linkOnly) {
    try {
      const lyrics = await requestSongLyrics(song);
      const lines = buildKaraokeLines(lyrics).filter((line) => line.text.trim().length > 0);
      const totalMs = song.duration > 0 ? Math.round(song.duration) : 0;
      cues = lines.map((line, index) => {
        const start = Math.max(0, Math.round(line.time * 1000));
        // 末句结束时间取「下一句起点」，比固定 3 秒更贴歌词；末句用自身时长或 4 秒兜底
        const next = lines[index + 1];
        const nextStart = next ? Math.max(0, Math.round(next.time * 1000)) : 0;
        const fallbackEnd = start + Math.round((line.duration || (index === lines.length - 1 ? 4 : 3)) * 1000);
        let end = nextStart > start ? nextStart : fallbackEnd;
        if (totalMs > start) end = Math.min(end, totalMs);
        return { startMs: start, endMs: Math.max(start + 500, end), text: line.text.trim() };
      });
      // 兜底：平台只给了纯文本歌词（没有 [mm:ss] 时间轴），按整首歌均分生成字幕，
      // 否则「有歌词但存出来没有字幕」，用户会以为保存功能坏了。
      if (!cues.length) {
        const plainText = (lyrics.lyric || "").replace(/\r/g, "").trim();
        const hasStamp = /\[\d{1,2}:\d{1,2}/.test(plainText);
        const plainLines = plainText
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line && !/^[[{].*[\]}]$/.test(line));
        if (!hasStamp && plainLines.length > 0) {
          const total = song.duration > 0 ? Math.round(song.duration) : plainLines.length * 3000;
          const step = Math.max(1500, Math.floor(total / plainLines.length));
          cues = plainLines.map((text, index) => {
            const start = index * step;
            return { startMs: start, endMs: Math.max(start + 500, start + step), text };
          });
          console.info("[Music] 歌词无时间轴，已按均分生成字幕", cues.length);
        }
      }
    } catch (e) {
      console.warn("[Music] 保存 .nbmusic: 取词失败，本次不带字幕", e);
    }
  }

  // 链接模式只保留链接与基础元数据：不下载封面、不打包歌词
  const coverUrl = !linkOnly && song.cover ? coverProxyUrl(song.cover, options.proxyPort) : undefined;
  await invoke("save_platform_nbmusic", {
    request: {
      outputPath: targetPath,
      audioUrl,
      title: song.name,
      artist: song.artist || undefined,
      album: song.album || undefined,
      coverUrl,
      cues,
      durationMs: song.duration > 0 ? Math.round(song.duration) : undefined,
      linkOnly,
      link: linkOnly ? nbmusicLinkFromSong(song, song.cover || undefined) : undefined,
    },
  });

  return { mode: effective, cues: cues.length };
}

export const useMusicStore = create<MusicState>((set, get) => ({
  currentSong: null,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: 0.7,
  prevVolume: 0.7,
  loudnessNormalize: true,
  playMode: "list",
  singleLoopOnly: false,
  playQueue: [],
  currentIndex: -1,
  heartbeatQueue: [],
  heartbeatLoading: false,
  heartbeatPlayedIds: new Set(),
  playHistory: [],
  playHistoryList: [],
  queuePanelOpen: false,

  localSongs: [],
  favoriteSongs: [],
  localFolders: [],
  importingLocal: false,

  loginInfo: null,
  loginInfos: { netease: null, kugou: null, qqmusic: null, migu: null, qishui: null },
  playbackSource: "netease",
  searchProvider: "netease",
  currentSearchKeyword: "",

  qishuiFeedSession: null,

  externalTrack: null,
  externalPlaying: false,
  externalPositionMs: 0,
  externalDurationMs: 0,

  searchResults: [],
  userPlaylists: [],
  userPlaylistsError: "",
  leftPlaylistTracks: [],
  leftPlaylistMeta: null,
  rightPlaylistTracks: [],
  rightPlaylistMeta: null,
  leftPlaylistTotalTrackIds: [],
  rightPlaylistTotalTrackIds: [],
  leftPlaylistLoadingMore: false,
  leftPlaylistLoadingAll: false,
  rightPlaylistLoadingMore: false,
  likedSongIds: new Set(),
  currentLyrics: null,
  currentLyricsSongId: null,
  recommendations: [],
  recommendSongs: [],
  dailyRecommendPlaylists: [],

  artistSearchResults: [],
  artistSongs: [],
  selectedArtist: null,
  searchingArtists: false,
  loadingArtistSongs: false,
  artistDetail: null,
  artistAlbums: [],
  artistMvs: [],
  albumDetailSongs: [],
  albumDetailMeta: null,
  loadingArtistDetail: false,
  loadingArtistAlbums: false,
  loadingArtistMvs: false,
  loadingAlbumDetail: false,

  playlistSearchResults: [],
  searchingPlaylists: false,

  officialCharts: [],

  playbackQuality: "hires",
  currentQuality: "",
  currentBitrate: 0,
  lyricsFontSize: 18,
  lyricsHighlightColor: "#fff0b8",
  vinylColorMode: "auto",
  vinylCustomColor: "#E8B04B",
  expandedStyle: "modern",
  musicToast: null,
  nbmusicSaveTarget: null,
  nbmusicPlaylistSaveTarget: null,
  nbmusicPlaylistSaveProgress: null,
  adUnlockSong: null,
  adUnlockCountdown: 0,
  dynamicEnabled: false,
  coverFilmEffect: false,
  mediaKeysEnabled: true,
  nbmusicTracks: null,
  nbmusicTrackIndex: null,
  nbmusicTrackLyrics: null,
  proxyPort: 0,

  qishuiQrOpen: false,
  qishuiQrUrl: "",
  qishuiQrKey: "",
  qishuiQrLoading: false,
  qishuiQrStatus: "",

  qishuiDeps: {
    checked: false,
    ready: false,
    nodeReady: false,
    bdmsReady: false,
    nodeSource: "",
    bdmsSource: "",
    downloading: false,
    progress: 0,
    error: "",
  },

  // 评论系统
  currentComments: null,
  loadingComments: false,
  sendingComment: false,
  commentError: "",

  desktopLyricsVisible: false,
  desktopLyricsFontSize: 36,
  desktopLyricsFontFamily: "",
  desktopLyricsHighlightColor: "#FFD700",
  desktopLyricsBaseColor: "rgba(255,255,255,0.35)",
  desktopLyricsLineCount: 2,
  desktopLyricsLocked: false,
  desktopLyricsShowTranslation: true,
  desktopLyricsHideUnlockBtn: false,

  searching: false,
  loadingPlaylists: false,
  loadingLeftTracks: false,
  loadingRightTracks: false,
  loadingLyrics: false,

  audioRef: null,

  // ── 本地导入歌曲 Actions ──
  loadLocalSongs: async () => {
    try {
      const s = await getStore();
      const stored = await s.get<Song[]>("localSongs");
      const storedFolders = await s.get<LocalMusicFolder[]>("localMusicFolders");
      // 恢复封面：有缓存文件路径时用 asset 协议 URL，否则保留原 cover（兼容历史 data URI）
      const restored = (Array.isArray(stored) ? stored : []).map((song) =>
        song._localCoverPath
          ? { ...song, cover: convertFileSrc(song._localCoverPath) }
          : song
      );
      const restoredFolders = (Array.isArray(storedFolders) ? storedFolders : []).filter(
        (folder): folder is LocalMusicFolder =>
          !!folder && typeof folder.id === "string" && typeof folder.path === "string"
      );
      // 与内存做并集而不是直接覆盖：冷启动时双击文件会先 import_local_music 把歌塞进内存，
      // 如果这条读盘的 Promise 晚一步落地，覆盖会把刚导入的歌抹掉 —— 表现就是
      // 「第一次打开某个 .nbmusic 一直卡在加载圈，关掉再开（歌已落盘）就很快」。
      set((state) => {
        const merged = new Map(state.localSongs.map((song) => [song.id, song]));
        for (const song of restored) {
          if (!merged.has(song.id)) merged.set(song.id, song);
        }
        return { localSongs: Array.from(merged.values()), localFolders: restoredFolders };
      });
      // 后台自愈：封面缓存文件可能已被清理，失效时从音频重新提取（不阻塞启动）
      void repairLocalCovers(set, get);
    } catch {
      set({ localSongs: [], localFolders: [] });
    }
  },

  loadFavoriteSongs: async () => {
    try {
      const s = await getStore();
      const stored = await s.get<Song[]>("favoriteSongs");
      const restored = (Array.isArray(stored) ? stored : []).map((song) =>
        song._localCoverPath
          ? { ...song, cover: convertFileSrc(song._localCoverPath) }
          : song
      );
      set((state) => {
        // 启动加载是异步的：若用户在磁盘列表返回前已经收藏/取消了歌曲，
        // 直接用磁盘快照覆盖会把刚才的操作抹掉。这里保留内存里用户刚改过的项：
        // 内存中比磁盘多出的（新收藏）放到最前，磁盘独有的（上次会话）保留；
        // 已被用户取消（磁盘有但内存记录为取消）的不复活。
        const restoredIds = new Set(restored.map((song) => song.id));
        const memOnly = state.favoriteSongs.filter((song) => !restoredIds.has(song.id));
        // 本次加载前内存里已有收藏且被用户移除的：记录在 pendingFavoriteRemovals 里
        const merged = [...memOnly, ...restored.filter((song) => !pendingFavoriteRemovals.has(song.id))];
        return {
          favoriteSongs: merged,
          likedSongIds: withFavoriteIds(state.likedSongIds, merged),
        };
      });
      // 若内存中有磁盘没有的改动，回写一次，避免下次启动丢失。
      const latest = get().favoriteSongs;
      if (latest.length !== restored.length || latest.some((song, i) => restored[i]?.id !== song.id)) {
        favoritePersistChain = favoritePersistChain.then(async () => {
          try {
            const st = await getStore();
            await st.set("favoriteSongs", get().favoriteSongs.map(serializeFavoriteSong));
            await st.save();
          } catch (e) {
            console.error("[Music] persist merged favorite songs failed:", e);
          }
        });
        await favoritePersistChain;
      }
    } catch (e) {
      console.error("[Music] loadFavoriteSongs failed:", e);
    }
  },

  toggleFavoriteSong: async (song, liked) => {
    const exists = get().favoriteSongs.some((item) => item.id === song.id);
    const nextLiked = liked ?? !exists;
    if (nextLiked === exists) {
      return nextLiked;
    }
    if (nextLiked) pendingFavoriteRemovals.delete(song.id);
    else pendingFavoriteRemovals.add(song.id);
    const next = nextLiked
      ? [song, ...get().favoriteSongs]
      : get().favoriteSongs.filter((item) => item.id !== song.id);
    set((state) => {
      const ids = new Set(state.likedSongIds);
      if (nextLiked) ids.add(song.id);
      else ids.delete(song.id);
      return { favoriteSongs: next, likedSongIds: ids };
    });
    // 串行落盘并取最新列表：await 期间若又有新的收藏/取消，前一次写入不会把
    // 后一次的内存结果覆盖成旧快照。
    favoritePersistChain = favoritePersistChain.then(async () => {
      try {
        const s = await getStore();
        const latest = get().favoriteSongs;
        await s.set("favoriteSongs", latest.map(serializeFavoriteSong));
        await s.save();
      } catch (e) {
        console.error("[Music] persist favorite songs failed:", e);
      }
    });
    await favoritePersistChain;
    return nextLiked;
  },

  importLocalSongs: async (paths) => {
    set({ importingLocal: true });
    try {
      const infos = await invoke<LocalSongInfoPayload[]>("import_local_music", { paths });
      return await mergeLocalSongInfos(infos, set, get);
    } catch (e) {
      console.error("Import local songs failed:", e);
      return { count: 0, noCoverCount: 0, songs: [] };
    } finally {
      set({ importingLocal: false });
    }
  },

  importLocalFolder: async (folder, recursive) => {
    set({ importingLocal: true });
    try {
      const infos = await invoke<LocalSongInfoPayload[]>("import_local_music_folder", {
        folder,
        recursive,
      });
      if (infos.length === 0) {
        return { count: 0, noCoverCount: 0, songs: [] };
      }
      // 每个文件夹作为一个子文件夹（以绝对路径为稳定 id）
      const name = folder.split(/[\\/]/).filter(Boolean).pop() || folder;
      const existing = get().localFolders.find((item) => item.id === folder);
      const nextFolders: LocalMusicFolder[] = [
        ...get().localFolders.filter((item) => item.id !== folder),
        {
          id: folder,
          name,
          path: folder,
          recursive,
          importedAt: existing?.importedAt ?? Date.now(),
        },
      ];
      set({ localFolders: nextFolders });
      await persistLocalFolders(nextFolders);
      return await mergeLocalSongInfos(infos, set, get, folder);
    } catch (e) {
      console.error("Import local music folder failed:", e);
      return { count: 0, noCoverCount: 0, songs: [] };
    } finally {
      set({ importingLocal: false });
    }
  },

  removeLocalFolder: async (folderId) => {
    set((state) => ({
      localSongs: state.localSongs.filter((song) => song._localFolderId !== folderId),
      localFolders: state.localFolders.filter((folder) => folder.id !== folderId),
    }));
    try {
      const s = await getStore();
      await s.set("localSongs", get().localSongs.map(serializeLocalSong));
      await s.set("localMusicFolders", get().localFolders);
      await s.save();
    } catch (e) {
      console.error("Remove local folder failed:", e);
    }
  },

  setImportingLocal: (importing) => set({ importingLocal: importing }),

  removeLocalSong: async (id) => {
    const victim = get().localSongs.find((s) => s.id === id);
    set((state) => ({ localSongs: state.localSongs.filter((s) => s.id !== id) }));
    try {
      const s = await getStore();
      const list = get().localSongs.map(serializeLocalSong);
      await s.set("localSongs", list);
      await s.save();
      // 清理孤儿封面缓存：仅当没有其他歌曲共用同一封面文件（同目录歌曲会共享）
      const orphan = victim?._localCoverPath;
      if (orphan && !get().localSongs.some((song) => song._localCoverPath === orphan)) {
        await invoke("delete_cover_cache_files", { paths: [orphan] }).catch(() => {});
      }
    } catch (e) {
      console.error("Remove local song persist failed:", e);
    }
  },

  clearLocalSongs: async () => {
    // 清空前收集全部封面缓存路径（去重），清空后同步删除，避免缓存目录无限膨胀
    const coverPaths = Array.from(
      new Set(
        get()
          .localSongs.map((s) => s._localCoverPath)
          .filter(Boolean)
      )
    ) as string[];
    set({ localSongs: [], localFolders: [] });
    try {
      const s = await getStore();
      await s.set("localSongs", []);
      await s.set("localMusicFolders", []);
      await s.save();
      if (coverPaths.length > 0) {
        await invoke("delete_cover_cache_files", { paths: coverPaths }).catch(() => {});
      }
    } catch (e) {
      console.error("Clear local songs persist failed:", e);
    }
  },

  // ── 播放历史 Actions（跨平台持久化）──
  loadPlayHistoryList: async () => {
    try {
      const s = await getStore();
      const stored = await s.get<PlayHistoryEntry[]>("playHistoryList");
      const diskList = (Array.isArray(stored) ? stored : []).filter((e) => e?.song?.name && e.playedAt);
      const diskHeadAt = diskList[0]?.playedAt ?? 0;
      // 读盘是异步的（Store.load 要等 IPC）：期间可能又播了歌，内存里已是新列表。
      // 直接拿磁盘快照覆盖会把刚播的那条抹掉（表现为「在列表里播了不更新，重进页面才更新」），
      // 所以这里做并集：同平台同曲只留 playedAt 更新的一条（同时自愈旧重复数据），跨平台互不影响
      const merged = new Map<string, PlayHistoryEntry>();
      for (const e of [...diskList, ...get().playHistoryList]) {
        const key = `${e.song.provider}-${e.song.id}`;
        const prev = merged.get(key);
        if (prev && prev.playedAt >= e.playedAt) continue;
        // 本地歌曲封面：存的是缓存文件路径，重新转 asset 协议 URL（与 loadLocalSongs 一致）
        merged.set(
          key,
          e.song._localCoverPath
            ? { ...e, song: { ...e.song, cover: convertFileSrc(e.song._localCoverPath) } }
            : e
        );
      }
      const list = Array.from(merged.values())
        .sort((a, b) => b.playedAt - a.playedAt)
        .slice(0, MAX_PERSIST_HISTORY);
      set({ playHistoryList: list });
      // 内存里有比磁盘更新的记录（上面的竞态）：回写一次，避免下次启动又读到旧快照
      const memHeadAt = list[0]?.playedAt ?? 0;
      if (memHeadAt > diskHeadAt) schedulePersistHistory();
    } catch {
      set({ playHistoryList: [] });
    }
  },

  removePlayHistoryEntry: (provider, id) => {
    set((state) => ({
      playHistoryList: state.playHistoryList.filter(
        (e) => !(e.song.provider === provider && e.song.id === id)
      ),
    }));
    schedulePersistHistory();
  },

  clearPlayHistoryList: async () => {
    // 只清记录，不动本地封面缓存文件：同一文件可能正被 localSongs 共享
    set({ playHistoryList: [] });
    flushPersistHistory();
  },

  init: async () => {
    // 加载本地导入的歌曲（不阻塞其余初始化）
    get().loadLocalSongs();
    // 加载本地红心（未登录也可用，独立于各平台账号）
    void get().loadFavoriteSongs();
    // 加载持久化播放历史（不阻塞，完成后左侧「播放历史」直接可用）
    void get().loadPlayHistoryList();

    try {
      const port = await invoke<number>("cmd_get_proxy_port");
      set({ proxyPort: port });
      // 同步写入本地缓存：后续 getProxyAudioUrl 直接命中，不再多发一次 IPC
      setProxyPortCached(port);
    } catch {
      console.warn("Failed to get proxy port");
    }

    // 加载设置
    try {
      const store = await getStore();
      const vol = await store.get<number>("volume");
      const mode = await store.get<PlayMode>("playMode");
      const quality = await store.get<PlaybackQuality>("quality");
      const fontSize = await store.get<number>("lyricsFontSize");
      const highlightColor = await store.get<string>("lyricsHighlightColor");
      const dlFontSize = await store.get<number>("desktopLyricsFontSize");
      const dlHighlightColor = await store.get<string>("desktopLyricsHighlightColor");
      const dlBaseColor = await store.get<string>("desktopLyricsBaseColor");
      const dlLineCount = await store.get<1 | 2>("desktopLyricsLineCount");
      const dlLocked = await store.get<boolean>("desktopLyricsLocked");
      const dlFontFamily = await store.get<string>("desktopLyricsFontFamily");
      const dlShowTranslation = await store.get<boolean>("desktopLyricsShowTranslation");
      const dlHideUnlockBtn = await store.get<boolean>("desktopLyricsHideUnlockBtn");
      if (vol != null) {
        set({ volume: vol, prevVolume: vol > 0 ? vol : 0.7 });
        // 音频元素可能已在播放页创建并被 playSong 提前使用：把持久化音量立即补到元素上，
        // 否则上次保存为静音(0)时，冷启动仍会按默认 0.7 发声。
        const audio = get().audioRef;
        if (audio) audio.volume = vol;
      }
      persistedVolumeLoaded = true;
      const normalizeOn = await store.get<boolean>("loudnessNormalize");
      if (normalizeOn != null) {
        set({ loudnessNormalize: normalizeOn });
        configureLoudnessNormalize(normalizeOn, get().audioRef);
      }
      if (mode) set({ playMode: mode });
      if (quality) set({ playbackQuality: quality });
      if (fontSize != null) set({ lyricsFontSize: fontSize });
      const expStyle = await store.get<string>("expandedStyle");
      if (highlightColor) set({ lyricsHighlightColor: highlightColor });
      const vinylMode = await store.get<"auto" | "custom">("vinylColorMode");
      const vinylColor = await store.get<string>("vinylCustomColor");
      if (vinylMode === "auto" || vinylMode === "custom") set({ vinylColorMode: vinylMode });
      if (vinylColor) set({ vinylCustomColor: vinylColor });
      // 恢复播放器样式（modern/glass/immersive/spectrum/vinyl 都需还原，否则切换后重启会退回默认 modern）
      if (expStyle === "modern" || expStyle === "glass" || expStyle === "immersive" || expStyle === "spectrum" || expStyle === "vinyl" || expStyle === "cover" || expStyle === "analysis") set({ expandedStyle: expStyle });
      const dynamic = await store.get<boolean>("dynamicEnabled");
      if (dynamic) set({ dynamicEnabled: true });
      const filmEffect = await store.get<boolean>("coverFilmEffect");
      if (filmEffect) set({ coverFilmEffect: true });
      if (dlFontSize != null) set({ desktopLyricsFontSize: dlFontSize });
      if (dlFontFamily != null) set({ desktopLyricsFontFamily: dlFontFamily });
      if (dlHighlightColor) set({ desktopLyricsHighlightColor: dlHighlightColor });
      if (dlBaseColor) set({ desktopLyricsBaseColor: dlBaseColor });
      if (dlLineCount) set({ desktopLyricsLineCount: dlLineCount });
      if (dlShowTranslation != null) set({ desktopLyricsShowTranslation: dlShowTranslation });
      if (dlHideUnlockBtn != null) set({ desktopLyricsHideUnlockBtn: dlHideUnlockBtn });
      if (dlLocked != null) {
        // 锁定状态仅在当前会话有效，启动时始终重置为 false
        // 防止跨会话残留导致桌面歌词未开但解锁按钮仍在的问题
        if (dlLocked) {
          await store.set("desktopLyricsLocked", false);
          await store.save();
        }
      }

      // 确保内存状态与持久化一致
      set({ desktopLyricsLocked: false });
    } catch {
      // ignore
    }

    // 键盘媒体键控制开关（设置 → 高级 → 媒体键控制，存于 settings.json）
    try {
      const mediaKeys = await store.get<boolean>("neobox_media_keys_enabled");
      if (mediaKeys != null) set({ mediaKeysEnabled: mediaKeys });
    } catch {
      // ignore
    }

    // 加载缓存的官方榜单（优先显示缓存；封面全空的旧缓存直接弃用，
    // 避免启动时闪现无封面榜单，等 loadOfficialCharts 拉到新数据）
    try {
      const s = await getStore();
      const cached = await s.get<Playlist[]>("officialCharts");
      if (cached && cached.length > 0 && cached.some((c) => c.cover)) {
        set({ officialCharts: cached });
      }
    } catch {}

    // 加载播放源 (重启后恢复上次使用的平台)
    try {
      const source = await invoke<MusicProvider>("music_get_playback_source");
      // 旧版本可能持久化过已移除的平台（如 spotify），回退到默认源
      const validProviders: MusicProvider[] = ["netease", "kugou", "qqmusic", "migu", "qishui"];
      const resolved = validProviders.includes(source) ? source : "netease";
      set({ playbackSource: resolved, searchProvider: resolved });
    } catch {}

    // 防止 React Strict Mode 双重调用导致重复注册
    if (listenersRegistered) {
      // 无论是否首次注册，确保绑定了页面卸载清理（唯一一次真实注册时绑定）
      bindUnloadCleanup();
      return;
    }
    listenersRegistered = true;
    bindUnloadCleanup();

    // 桌面歌词控制事件监听
    unlistenFns.push(
      await listen<{ action: string; value?: number }>("desktop-lyrics:control", (event) => {
        const { action, value } = event.payload;
        switch (action) {
          case "play-pause":
            get().togglePlay();
            break;
          case "prev":
            get().prevTrack();
            break;
          case "next":
            get().nextTrack();
            break;
          case "toggle-shuffle":
            get().togglePlayMode();
            break;
          case "volume":
            if (typeof value === "number") {
              get().setVolume(value);
            }
            break;
          case "font-size":
            if (typeof value === "number") {
              void get().setDesktopLyricsFontSize(value);
            }
            break;
          case "lock":
            get().setDesktopLyricsLocked(true);
            break;
          case "unlock":
            get().setDesktopLyricsLocked(false);
            break;
          case "close":
            get().setDesktopLyricsVisible(false);
            break;
        }
      })
    );

    // 全局音乐控制热键事件监听（上一曲/下一曲/播放暂停）
    unlistenFns.push(
      await listen<{ action: string }>("music-hotkey", (event) => {
        const { action } = event.payload;
        switch (action) {
          case "play-pause":
            get().togglePlay();
            break;
          case "prev":
            get().prevTrack();
            break;
          case "next":
            get().nextTrack();
            break;
        }
      })
    );

    // 系统媒体键 / 音量浮层控制事件（后端 SMTC 转发）→ 控制内部播放器
    // 注意：物理媒体键会同时触发「低层键盘钩子」与系统的 SMTC ButtonPressed 两条链路，
    // 毫秒级内会对同一动作各 emit 一次；这里在窗口期内忽略相同动作的重复事件，避免按一次跳两首/切换两次。
    unlistenFns.push(
      await listen<{ action: string; positionMs?: number }>("smtc:control", (event) => {
        const { action, positionMs } = event.payload;
        if (!shouldHandleSmtc(action)) return;
        // 设置 → 高级 → 键盘媒体键控制 关闭时不响应任何系统媒体控制事件
        if (!get().mediaKeysEnabled) return;
        switch (action) {
          case "play-pause":
            get().togglePlay();
            break;
          case "prev":
            get().prevTrack();
            break;
          case "next":
            get().nextTrack();
            break;
          case "stop":
            cancelVolumeFade();
            get().audioRef?.pause();
            // 直接暂停不经过缓出，需立即推送桌面歌词暂停态，否则副窗口会持续插值漂移
            if (get().desktopLyricsVisible) {
              emit("desktop-lyrics:state", { isPlaying: false, playMode: get().playMode, volume: get().volume });
            }
            break;
          case "seek":
            if (typeof positionMs === "number") {
              get().seekTo(positionMs / 1000);
            }
            break;
        }
      })
    );

    // 外部客户端播放状态监听已移至 DynamicIslandHost（全局常驻组件）注册，
    // 避免仅在音乐页打开时才生效导致灵动岛不显示。

    // 桌面歌词窗口就绪后请求数据
    // 解决窗口首次打开时 emit 早于 listen 注册的时序问题
    unlistenFns.push(
      await listen("desktop-lyrics:request-data", () => {
        setTimeout(() => {
          get().emitDesktopLyricsData();
          get().emitDesktopLyricsSettings();
          emit("desktop-lyrics:state", {
            isPlaying: get().isPlaying,
            playMode: get().playMode,
            volume: get().volume,
            singleLoopOnly: get().singleLoopOnly,
          });
        }, 50);
      })
    );

    // 监听解锁按钮显示/隐藏热键事件（Rust 端触发，切换 hideUnlockBtn 开关）
    unlistenFns.push(
      await listen("lyrics:toggle-hide-unlock-btn", () => {
        get().toggleDesktopLyricsHideUnlockBtn();
      })
    );

    // 监听网易云登录成功事件
    unlistenFns.push(
      await listen<LoginInfo>("netease-login-success", async (event) => {
        console.log("[Music] Netease login success", event.payload);
        const info = event.payload;
        if (info && info.logged_in) {
          // 如果当前播放源未登录, 自动切换到网易云
          const currentInfo = get().loginInfos[get().playbackSource];
          const shouldSwitch = !currentInfo?.logged_in;
          if (shouldSwitch) {
            set({ playbackSource: "netease" });
            try { await invoke("music_switch_provider", { provider: "netease" }); } catch {}
          }
          set((s) => ({
            loginInfo: (shouldSwitch || s.playbackSource === "netease") ? info : s.loginInfo,
            loginInfos: { ...s.loginInfos, netease: info }
          }));
          get().loadUserPlaylists();
          get().loadLikedList();
          get().loadOfficialCharts();
          get().loadRecommendations();
        }
      })
    );

    // 监听酷狗登录成功事件
    unlistenFns.push(
      await listen<LoginInfo>("kugou-login-success", async (event) => {
        console.log("[Music] Kugou login success", event.payload);
        const info = event.payload;
        if (info && info.logged_in) {
          // 如果当前播放源未登录, 自动切换到酷狗
          const currentInfo = get().loginInfos[get().playbackSource];
          const shouldSwitch = !currentInfo?.logged_in;
          if (shouldSwitch) {
            set({ playbackSource: "kugou" });
            try { await invoke("music_switch_provider", { provider: "kugou" }); } catch {}
          }
          set((s) => ({
            loginInfo: (shouldSwitch || s.playbackSource === "kugou") ? info : s.loginInfo,
            loginInfos: { ...s.loginInfos, kugou: info }
          }));
          // 加载歌单等数据
          get().loadUserPlaylists();
          get().loadLikedList();
          get().loadRecommendations();
          get().loadOfficialCharts();
        }
      })
    );

    // 监听登录失败事件
    unlistenFns.push(
      await listen<string>("netease-login-failed", (event) => {
        console.error("[Music] Netease login failed:", event.payload);
      })
    );
    unlistenFns.push(
      await listen<string>("kugou-login-failed", (event) => {
        console.error("[Music] Kugou login failed:", event.payload);
      })
    );

    // 监听 QQ 音乐登录成功事件
    unlistenFns.push(
      await listen<LoginInfo>("qqmusic-login-success", async (event) => {
        console.log("[Music] QQ music login success", event.payload);
        const info = event.payload;
        if (info && info.logged_in) {
          const currentInfo = get().loginInfos[get().playbackSource];
          const shouldSwitch = !currentInfo?.logged_in;
          if (shouldSwitch) {
            set({ playbackSource: "qqmusic" });
            try { await invoke("music_switch_provider", { provider: "qqmusic" }); } catch {}
          }
          set((s) => ({
            loginInfo: (shouldSwitch || s.playbackSource === "qqmusic") ? info : s.loginInfo,
            loginInfos: { ...s.loginInfos, qqmusic: info }
          }));
          get().loadUserPlaylists();
          get().loadLikedList();
          get().loadOfficialCharts();
        }
      })
    );
    unlistenFns.push(
      await listen<string>("qqmusic-login-failed", (event) => {
        console.error("[Music] QQ music login failed:", event.payload);
      })
    );

    // 监听咪咕登录成功事件
    unlistenFns.push(
      await listen<LoginInfo>("migu-login-success", async (event) => {
        console.log("[Music] Migu login success", event.payload);
        const info = event.payload;
        if (info && info.logged_in) {
          const currentInfo = get().loginInfos[get().playbackSource];
          const shouldSwitch = !currentInfo?.logged_in;
          if (shouldSwitch) {
            set({ playbackSource: "migu" });
            try { await invoke("music_switch_provider", { provider: "migu" }); } catch {}
          }
          set((s) => ({
            loginInfo: (shouldSwitch || s.playbackSource === "migu") ? info : s.loginInfo,
            loginInfos: { ...s.loginInfos, migu: info }
          }));
          get().loadUserPlaylists();
          get().loadOfficialCharts();
        }
      })
    );
    unlistenFns.push(
      await listen<string>("migu-login-failed", (event) => {
        console.error("[Music] Migu login failed:", event.payload);
      })
    );

    // 监听汽水音乐登录成功事件
    unlistenFns.push(
      await listen<LoginInfo>("qishui-login-success", async (event) => {
        console.log("[Music] Qishui login success", event.payload);
        const info = event.payload;
        if (info && info.logged_in) {
          const currentInfo = get().loginInfos[get().playbackSource];
          const shouldSwitch = !currentInfo?.logged_in;
          if (shouldSwitch) {
            set({ playbackSource: "qishui" });
            try { await invoke("music_switch_provider", { provider: "qishui" }); } catch {}
          }
          set((s) => ({
            loginInfo: (shouldSwitch || s.playbackSource === "qishui") ? info : s.loginInfo,
            loginInfos: { ...s.loginInfos, qishui: info }
          }));
          get().loadUserPlaylists();
          // 红心集合与其他平台登录回调对齐：不加载的话收藏列表/播放器红心全空
          get().loadLikedList();
          // 事件里的 info 可能只有 cookie 判定，再拉一次带个人信息的登录态
          void get().loginStatusFor("qishui");
          // 登录后探测签名依赖（缺失时前端提示手动下载 Node 包）
          void get().checkQishuiDeps(true);
        }
      })
    );
    unlistenFns.push(
      await listen<string>("qishui-login-failed", (event) => {
        console.error("[Music] Qishui login failed:", event.payload);
      })
    );

    // 加载所有平台登录状态
    await get().loadAllLoginStatuses();
    // 加载当前播放源的歌单
    if (get().loginInfo?.logged_in) {
      get().loadUserPlaylists();
      if (get().playbackSource === "netease") {
        await get().loadLikedList();
        get().loadOfficialCharts();
        get().loadRecommendations();
      } else if (get().playbackSource === "kugou") {
        await get().loadLikedList();
        get().loadOfficialCharts();
        get().loadRecommendations();
      } else if (get().playbackSource === "qqmusic") {
        await get().loadLikedList();
        get().loadOfficialCharts();
      } else if (get().playbackSource === "migu") {
        get().loadOfficialCharts();
        get().loadRecommendations();
      } else if (get().playbackSource === "qishui") {
        // 汽水：红心集合此前漏加载，导致收藏列表进入时全部无红心，
        // 直到手动点亮一首触发 toggleLike 内的回读才补齐
        await get().loadLikedList();
      }
    }
  },

  setAudioRef: (audio) => {
    if (smtcBoundAudio === audio) {
      set({ audioRef: audio });
      return;
    }
    // 若已有绑定元素且被替换，先解绑旧元素监听，避免监听残留
    unbindSmtcHandlers(smtcBoundAudio);
    smtcBoundAudio = audio;
    if (audio) {
      // 绑定 SMTC 推送与播放状态同步：无论音频被前端/系统媒体键/外部路径暂停或恢复，
      // isPlaying 都跟随 <audio> 真实状态，保证灵动岛/播放器按钮图标始终同步。
      bindSmtcHandlers(audio);
      // 新音频元素继承 store 当前音量，避免刚创建时用浏览器默认 1.0 出声。
      audio.volume = get().volume;
    }
    set({ audioRef: audio });
  },

  search: async (keywords) => {
    if (!keywords.trim()) return;
    const trimmed = keywords.trim();
    // 记录当前搜索词：切换搜索源时据此用同一关键词在新平台重新搜索
    set({ searching: true, currentSearchKeyword: trimmed });
    try {
      const provider = get().searchProvider;
      const cmd = provider === "kugou" ? "kugou_search"
        : provider === "qqmusic" ? "qq_search"
        : provider === "migu" ? "migu_search"
        : provider === "qishui" ? "qishui_search"
        : "music_search";
      const results = await invoke<Song[]>(cmd, { keywords, limit: 30 });
      // 仅当搜索平台与关键词均未变化时应用结果，避免切源/改词竞态下旧结果覆盖新结果
      if (get().searchProvider !== provider) return;
      if (get().currentSearchKeyword !== trimmed) return;
      set({ searchResults: results });
    } catch (e) {
      console.error("Search failed:", e);
    } finally {
      // 仅当仍是本次搜索时关闭 loading，防止旧请求误关新请求的 loading
      if (get().currentSearchKeyword === trimmed) set({ searching: false });
    }
  },

  searchArtists: async (keywords) => {
    if (!keywords.trim()) return;
    const trimmed = keywords.trim();
    set({ searchingArtists: true, artistSearchResults: [], selectedArtist: null, artistSongs: [], currentSearchKeyword: trimmed });
    try {
            const provider = get().searchProvider;
      if (provider === "qishui") {
        // 汽水歌手搜索：/luna/pc/search/artist
        const results = await invoke<Artist[]>("qishui_search_artists", { keywords, limit: 30 });
        // 仅当搜索平台与关键词均未变化时应用结果，避免切源/改词竞态覆盖
        if (get().searchProvider !== provider) return;
        if (get().currentSearchKeyword !== trimmed) return;
        // 回填搜索来源，供点击歌手后按来源加载歌曲
        set({ artistSearchResults: results.map((a) => ({ ...a, provider })) });
        return;
      }
      if (provider === "migu") {
        // 咪咕歌手搜索 (search_all.do singerResultData，无头像)
        const results = await invoke<Artist[]>("migu_artist_search", { keywords, limit: 30 });
        // 仅当搜索平台与关键词均未变化时应用结果，避免切源/改词竞态覆盖
        if (get().searchProvider !== provider) return;
        if (get().currentSearchKeyword !== trimmed) return;
        // 回填搜索来源，供点击歌手后按来源加载歌曲
        set({ artistSearchResults: results.map((a) => ({ ...a, provider })) });
        return;
      }
      const cmd = provider === "kugou" ? "kugou_artist_search"
        : provider === "qqmusic" ? "qq_artist_search"
        : "music_artist_search";
      const results = await invoke<Artist[]>(cmd, { keywords, limit: 30 });
      // 仅当搜索平台与关键词均未变化时应用结果，避免切源/改词竞态覆盖
      if (get().searchProvider !== provider) return;
      if (get().currentSearchKeyword !== trimmed) return;
      // 回填搜索来源，供点击歌手后按来源加载歌曲
      set({ artistSearchResults: results.map((a) => ({ ...a, provider })) });
    } catch (e) {
      console.error("Artist search failed:", e);
      set({ artistSearchResults: [] });
    } finally {
      // 仅当仍是本次搜索时关闭 loading，防止旧请求误关新请求的 loading
      if (get().currentSearchKeyword === trimmed) set({ searchingArtists: false });
    }
  },

  loadArtistSongs: async (artistId, offset = 0) => {
    set({ loadingArtistSongs: true });
    try {
      // 优先按歌手来源加载，跨平台搜索时保证点击歌手歌曲来自同一平台
      const provider = (get().selectedArtist?.provider as MusicProvider) || get().searchProvider;
      if (provider === "qishui") {
        // 汽水没有「歌手名下歌曲」接口（/luna/pc/artist/* 实测全部 404），
        // 与咪咕一样退化成按歌手名搜索再过滤，只做第一页
        if (offset > 0) return;
        const name = get().selectedArtist?.name || "";
        if (!name) return;
        const songs = await invoke<Song[]>("qishui_search", { keywords: name, limit: 50 });
        const key = name.toLowerCase();
        const mine = songs.filter((s) => (s.artist || "").toLowerCase().includes(key) || s.name.toLowerCase().includes(key));
        set({ artistSongs: mine });
        return;
      }
      if (provider === "migu") {
        // 咪咕歌手歌曲接口已失效：按歌手名搜索并精确匹配过滤
        const name = get().selectedArtist?.name || "";
        const songs = await invoke<Song[]>("migu_artist_songs", { artistName: name, limit: 50, offset });
        set((state) => ({
          artistSongs: offset === 0 ? songs : [...state.artistSongs, ...songs],
        }));
        return;
      }
      const cmd = provider === "kugou" ? "kugou_artist_songs"
        : provider === "qqmusic" ? "qq_artist_songs"
        : "music_artist_songs";
      const songs = await invoke<Song[]>(cmd, { artistId, limit: 50, offset });
      set((state) => ({
        artistSongs: offset === 0 ? songs : [...state.artistSongs, ...songs],
      }));
    } catch (e) {
      console.error("Load artist songs failed:", e);
    } finally {
      set({ loadingArtistSongs: false });
    }
  },

  loadArtistDetail: async (artistId) => {
    set({ loadingArtistDetail: true });
    try {
      const detail = await invoke<ArtistDetail>("music_artist_detail", { artistId });
      set({ artistDetail: detail });
    } catch (e) {
      console.error("Load artist detail failed:", e);
      set({ artistDetail: null });
    } finally {
      set({ loadingArtistDetail: false });
    }
  },

  loadArtistAlbums: async (artistId, offset = 0) => {
    set({ loadingArtistAlbums: true });
    try {
      const albums = await invoke<Album[]>("music_artist_albums", { artistId, limit: 50, offset });
      set((state) => ({ artistAlbums: offset === 0 ? albums : [...state.artistAlbums, ...albums] }));
    } catch (e) {
      console.error("Load artist albums failed:", e);
      set({ artistAlbums: [] });
    } finally {
      set({ loadingArtistAlbums: false });
    }
  },

  loadArtistMvs: async (artistId, offset = 0) => {
    set({ loadingArtistMvs: true });
    try {
      const mvs = await invoke<Mv[]>("music_artist_mvs", { artistId, limit: 50, offset });
      set((state) => ({ artistMvs: offset === 0 ? mvs : [...state.artistMvs, ...mvs] }));
    } catch (e) {
      console.error("Load artist mvs failed:", e);
      set({ artistMvs: [] });
    } finally {
      set({ loadingArtistMvs: false });
    }
  },

  loadAlbumDetail: async (albumId) => {
    set({ loadingAlbumDetail: true });
    try {
      const [meta, songs] = await invoke<[Album, Song[]]>("music_album_detail", { albumId });
      set({ albumDetailMeta: meta, albumDetailSongs: songs });
    } catch (e) {
      console.error("Load album detail failed:", e);
      set({ albumDetailMeta: null, albumDetailSongs: [] });
    } finally {
      set({ loadingAlbumDetail: false });
    }
  },

  clearArtistState: () => {
    set({
      artistSearchResults: [],
      artistSongs: [],
      selectedArtist: null,
      artistDetail: null,
      artistAlbums: [],
      artistMvs: [],
      albumDetailSongs: [],
      albumDetailMeta: null,
    });
  },

  searchPlaylists: async (keywords) => {
    if (!keywords.trim()) return;
    const trimmed = keywords.trim();
    set({ searchingPlaylists: true, playlistSearchResults: [], currentSearchKeyword: trimmed });
    try {
            const provider = get().searchProvider;
      if (provider === "qishui") {
        // 汽水歌单搜索：/luna/pc/search/playlist
        const results = await invoke<Playlist[]>("qishui_search_playlists", { keywords, limit: 30 });
        // 仅当搜索平台与关键词均未变化时应用结果，避免切源/改词竞态覆盖
        if (get().searchProvider !== provider) return;
        if (get().currentSearchKeyword !== trimmed) return;
        // 同步已收藏状态（汽水的 userPlaylists 已含收藏歌单）
        const subscribedIds = new Set(get().userPlaylists.filter((pl) => pl.subscribed).map((pl) => pl.id));
        set({
          playlistSearchResults: results.map((pl) =>
            ({ ...pl, subscribed: subscribedIds.has(pl.id) })
          ),
        });
        return;
      }
      const cmd = provider === "kugou" ? "kugou_playlist_search"
        : provider === "qqmusic" ? "qq_playlist_search"
        : provider === "migu" ? "migu_playlist_search"
        : "music_playlist_search";
      const results = await invoke<Playlist[]>(cmd, { keywords, limit: 30 });
      // 仅当搜索平台与关键词均未变化时应用结果，避免切源/改词竞态覆盖
      if (get().searchProvider !== provider) return;
      if (get().currentSearchKeyword !== trimmed) return;
      // 同步已收藏状态
      const subscribedIds = new Set(get().userPlaylists.filter((pl) => pl.subscribed).map((pl) => pl.id));
      set({
        playlistSearchResults: results.map((pl) =>
          ({ ...pl, subscribed: subscribedIds.has(pl.id) })
        ),
      });
    } catch (e) {
      console.error("Playlist search failed:", e);
      set({ playlistSearchResults: [] });
    } finally {
      // 仅当仍是本次搜索时关闭 loading，防止旧请求误关新请求的 loading
      if (get().currentSearchKeyword === trimmed) set({ searchingPlaylists: false });
    }
  },

  playSong: async (song, queue, opts) => {
    const state = get();
    const audio = state.audioRef;
    if (!audio) return;

    // 用户手势内激活 AudioContext（点击播放歌曲；音域回响真实频谱依赖）
    void ensureAudioContextActive();

    // 立即停止当前播放，防止旧歌在新 URL 获取期间播完并触发 ended → nextTrack 竞态
    // 同时递增序列号，使任何正在飞行中的 playSong 调用被忽略
    const mySeq = ++playSongSeq;
    // 冷启动时先等持久化音量读入：openAudioFile 的播放可能早于 init()，
    // 如果直接使用默认 0.7，会覆盖用户上次保存的静音(0)。
    if (!persistedVolumeLoaded) {
      try {
        const store = await getStore();
        const vol = await store.get<number>("volume");
        persistedVolumeLoaded = true;
        if (vol != null) {
          set({ volume: vol, prevVolume: vol > 0 ? vol : get().prevVolume });
          const currentAudio = get().audioRef;
          if (currentAudio) currentAudio.volume = vol;
        }
      } catch {
        // 读取失败则保留当前内存值，下次播放再试
      }
    }
    if (mySeq !== playSongSeq) return;
    // 取消进行中的音量渐变，防止旧定时器在切歌后拉低新歌音量甚至误暂停
    cancelVolumeFade();
    // 歌曲过渡：fadeInSec > 0 时保留旧歌尾音并准备淡入；否则结束在途过渡
    const transitionFadeIn = opts?.transitionFadeIn ?? 0;
    const startAt = opts?.startAt && opts.startAt > 0 ? opts.startAt : 0;
    prepareTrackSwitch(transitionFadeIn, audio);
    // 清源必须走 clearAudioSource（内部已 pause）：直接赋空串会立刻派发一次
    // error(code=4)，被 onAudioError 误判成「格式不支持/链接失效」并触发连跳
    clearAudioSource(audio);

    // 设置播放队列
    if (queue) {
      const idx = queue.findIndex((s) => s.id === song.id);
      set({ playQueue: queue, currentIndex: idx >= 0 ? idx : 0 });
    } else {
      // 手动切歌/上下首：在已有队列中找到对应位置
      const idx = state.playQueue.findIndex((s) => s.id === song.id);
      if (idx >= 0) set({ currentIndex: idx });
    }

    // `.nbmusic` 歌单容器：先展开为多首歌曲，再按歌单顺序播放
    if (song.provider === "local" && song._nbmusicPlaylist) {
      const containerPath = song._localPath || song.hash || "";
      if (/\.nbmusic$/i.test(containerPath)) {
        try {
          const playlist = await invoke<NbmusicPlaylistInfo | null>("nbmusic_playlist_info", {
            path: containerPath,
          });
          if (mySeq !== playSongSeq) return;
          const entries = playlist?.entries ?? [];
          if (entries.length > 0) {
            const playlistProxyPort = get().proxyPort ?? 0;
            const songs: Song[] = playlistEntriesToSongs(song, entries, {
              proxyPort: playlistProxyPort,
              convertFileSrc,
              coverProxyUrl,
            });
            // 歌单容器：播放模式默认列表循环（单曲循环会让整张歌单只播第一首），
            // 纯播放器页据此保留「播放队列 / 播放模式」等按钮
            set({ playMode: "list", singleLoopOnly: false });
            await get().playSong(songs[0], songs);
            return;
          }
        } catch (err) {
          console.warn("[Music] 展开 .nbmusic 歌单失败:", err);
        }
      }
    }

    // 参考 Mineradio: 在 URL 获取之前就 dispatch 歌词加载（与 URL 获取并行）
    // 不立即清空 currentLyrics，保留旧歌词避免闪烁，新歌词加载完成后自动替换
    // 用户手动点击时重置跳过计数
    if (!isAutoSkipping) {
      unplayableSkipCount = 0;
    }
    set({ currentSong: song, currentTime: 0, duration: 0, isPlaying: false });
    get().loadLyricsForSong(song);
    // `.nbmusic` 多音轨：读取可选音轨列表，供播放器音轨选择器使用（单轨会自动清空）
    void get().loadNbmusicTracks(song);
    // 心动模式：仅对"我喜欢"歌单生效。
    // 用户手动播放（传入 queue）且队列非"我喜欢"歌单时自动降级为随机播放；
    // 心动模式自动续播（不传 queue）不触发降级，保证相似歌曲连续播放
    if (get().playMode === "heartbeat") {
      if (queue && queue.length > 0 && !queue.every((s) => get().likedSongIds.has(s.id))) {
        // 非"我喜欢"歌单：降级为随机播放（保留已播放记录，重新回到心动时不重复）
        set({ playMode: "shuffle", heartbeatQueue: [] });
        getStore().then((s) => s.set("playMode", "shuffle").then(() => s.save()));
        if (get().desktopLyricsVisible) {
          emit("desktop-lyrics:state", { isPlaying: get().isPlaying, playMode: "shuffle", volume: get().volume });
        }
      } else if (song.provider === "netease") {
        // 记录已播放，用于去重（带上限，防止长期挂机集合无限增长）
        set((st) => {
          const next = new Set(st.heartbeatPlayedIds);
          next.add(song.id);
          if (next.size > 2000) {
            return { heartbeatPlayedIds: new Set([song.id]) };
          }
          return { heartbeatPlayedIds: next };
        });
        // 以当前播放歌曲为基准预拉相似歌曲，保证连续播放
        get().loadHeartbeatSongs(song);
      }
    }

    try {
      // ── 本地歌曲：直接播放本地文件，无需获取网络 URL ──
      if (song.provider === "local") {
        const localPath = song._localPlayPath || song._localPath || song.hash;
        if (!localPath) {
          set({ isPlaying: false });
          return;
        }
        if (mySeq !== playSongSeq) return;
        // 在线链接模式的 .nbmusic：容器里没有音频，按记录的平台身份实时取流
        if (/\.nbmusic$/i.test(localPath)) {
          // 平台身份在导入时已解析并持久化到歌曲上：优先直接用，
          // 省掉一次 IPC + 文件解析（点击到出声的关键路径上能省则省）
          let link: NbmusicLinkInfo | null = song._nbmusicLink ?? null;
          if (!link) {
            try {
              link = await invoke<NbmusicLinkInfo | null>("nbmusic_link_info", { path: localPath });
            } catch (e) {
              console.warn("[Music] 读取 .nbmusic 在线链接失败:", e);
            }
          }
          if (link) {
            if (mySeq !== playSongSeq) return;
            const linkSong = songFromNbmusicLink(song, link);
            try {
              const result = await requestSongUrl(linkSong, get().playbackQuality);
              if (mySeq !== playSongSeq) return;
              if (!result.playable || !result.url) {
                set({
                  isPlaying: false,
                  musicToast: failureToast(
                    explainPlayFailure({
                      provider: linkSong.provider,
                      reason: result.reason,
                      message: result.message,
                    })
                  ),
                });
                return;
              }
              // 代理会给平台直链补 Referer/Cookie；汽水的 file:// 由同一函数转成 asset 协议
              audio.src = await getProxyAudioUrl(result.url, state.proxyPort);
              audio.volume = get().volume;
              afterTrackAudioStarted(audio, song, audio.src, startAt);
              await audio.play();
              if (mySeq !== playSongSeq) return;
              set({
                isPlaying: true,
                currentQuality: result.quality || "在线链接",
                currentBitrate: result.br || 0,
                ...(result.trial ? { musicToast: explainTrialNotice(linkSong.provider) } : {}),
              });
              pushSmtc(true);
              recordPlayHistory(song, !!opts?.fromHistory);
            } catch (err) {
              if (mySeq !== playSongSeq) return;
              console.error("Play link-mode nbmusic failed:", err);
              set({
                isPlaying: false,
                musicToast: failureToast(
                  explainPlayFailure({ provider: linkSong.provider, error: err })
                ),
              });
            }
            return;
          }
        }
        // 歌单展开出来的 `.nbmusic` 还没有播放缓存：首次播放时解封装默认音轨
        let playablePath = localPath;
        if (/\.nbmusic$/i.test(localPath) && !song._localPlayPath) {
          try {
            const prepared = await invoke<NbmusicTrackPlaybackPayload>(
              "nbmusic_select_audio_track",
              { path: localPath, trackIndex: null }
            );
            if (mySeq !== playSongSeq) return;
            if (prepared.playPath) {
              playablePath = prepared.playPath;
              const updated: Song = {
                ...song,
                _localPlayPath: prepared.playPath,
                duration: prepared.durationMs || song.duration,
                _localHasLyric: true,
              };
              song = updated;
              set((st) => ({
                currentSong: st.currentSong?.id === song.id ? updated : st.currentSong,
                playQueue: st.playQueue.map((item) => (item.id === song.id ? updated : item)),
              }));
            }
          } catch (err) {
            console.warn("[Music] 解封装 .nbmusic 默认音轨失败:", err);
          }
        }
        // mka 容器格式在 WebView2 中 MIME 类型识别不一致，用 blob URL 强制正确类型
        const isMka = /\.mka$/i.test(playablePath);
        let audioUrl: string;
        if (isMka) {
          try {
            const resp = await fetch(convertFileSrc(playablePath));
            const blob = await resp.blob();
            audioUrl = URL.createObjectURL(blob);
          } catch {
            audioUrl = convertFileSrc(playablePath);
          }
        } else {
          audioUrl = convertFileSrc(playablePath);
        }
        audio.src = audioUrl;
        // 使用 await 后的最新音量：冷启动时音量可能在本次 playSong 等待期间才从磁盘恢复
        audio.volume = get().volume;
        afterTrackAudioStarted(audio, song, audioUrl, startAt);
        try {
          await audio.play();
          if (mySeq !== playSongSeq) return;
          set({ isPlaying: true, currentQuality: "本地", currentBitrate: 0 });
          pushSmtc(true);
          recordPlayHistory(song, !!opts?.fromHistory);
        } catch (err) {
          if (mySeq !== playSongSeq) return;
          console.error("Play local song failed:", err);
          set({
            isPlaying: false,
            musicToast: { type: "warning", message: "无法播放该本地音频文件，请检查格式是否受支持" },
          });
        }
        return;
      }

      // 根据歌曲 provider 调用对应 API
      const result = song.provider === "kugou"
        ? await invoke<SongUrlResult>("kugou_song_url", {
            hash: song.hash || song.id,
            albumId: song.album_id,
            albumAudioId: song.album_audio_id,
            quality: state.playbackQuality,
            hqHash: song.hq_hash,
            sqHash: song.sq_hash,
            resHash: song.res_hash,
          })
        : song.provider === "qqmusic"
        ? await invoke<SongUrlResult>("qq_song_url", {
            mid: song.mid || song.id,
            mediaMid: song.media_mid,
            quality: state.playbackQuality,
          })
        : song.provider === "migu"
        ? await invoke<SongUrlResult>("migu_song_url", {
            contentId: song.content_id || song.id,
            copyrightId: song.id,
            quality: state.playbackQuality,
          })
        : song.provider === "qishui"
        ? await invoke<SongUrlResult>("qishui_song_url", {
            id: song.id,
            quality: state.playbackQuality,
          })
        : await invoke<SongUrlResult>("music_song_url", {
            id: song.id,
            quality: state.playbackQuality,
          });

      // 检查是否有更新的 playSong 调用覆盖了本次请求
      if (mySeq !== playSongSeq) return;

      if (!result.playable || !result.url) {
        console.warn("Cannot play:", result.reason, result.message);
        // 按平台 reason 码 + message 归类出独立的失败说明（会员/登录/版权/平台限制等）
        reportPlaybackFailure(
          explainPlayFailure({
            provider: song.provider,
            reason: result.reason,
            message: result.message,
          })
        );
        return;
      }

      const audioUrl = await getProxyAudioUrl(result.url, state.proxyPort);

      if (mySeq !== playSongSeq) return;

      audio.src = audioUrl;
      audio.volume = get().volume;
      afterTrackAudioStarted(audio, song, audioUrl, startAt);
      await audio.play();

      if (mySeq !== playSongSeq) return;

      set({
        isPlaying: true,
        proxyPort: state.proxyPort || get().proxyPort,
        currentQuality: qualityLabel(result.quality),
        currentBitrate: result.br,
        // 只拿到试听片段时单独说明（如未登录/VIP 歌曲只给 30 秒）
        ...(result.trial ? { musicToast: explainTrialNotice(song.provider) } : {}),
      });
      pushSmtc(true);
      recordPlayHistory(song, !!opts?.fromHistory);
      // 推送桌面歌词状态
      // 歌词数据已由 loadLyricsForSong 并行加载完成后自动 emit，此处不再重复 emitDesktopLyricsData
      // 避免 loadLyricsForSong 未完成时推送旧歌词
      if (get().desktopLyricsVisible) {
        emit("desktop-lyrics:state", { isPlaying: true, playMode: get().playMode, volume: get().volume });
      }
      // 歌词已在 playSong 开始时并行加载，此处不再重复调用
    } catch (e) {
      if (mySeq !== playSongSeq) return;
      console.error("Play failed:", e);
      // 汽水签名组件缺失是系统性故障：专属说明 + 不自动跳歌
      if (notifyQishuiDepsMissing(e)) {
        set({ isPlaying: false });
        isAutoSkipping = false;
        unplayableSkipCount = 0;
        return;
      }
      // 其余异常按平台 + 文本归类后给出独立说明（会员/登录/版权/网络/超时等）
      reportPlaybackFailure(explainPlayFailure({ provider: song.provider, error: e }));
    }
  },

  appendToQueue: (songs) => {
    if (songs.length === 0) return 0;
    const state = get();
    const remaining = MAX_PLAY_QUEUE - state.playQueue.length;
    if (remaining <= 0) return 0;
    // 按 provider+id 去重（同一首歌可能来自不同平台，允许共存）
    const queueIds = new Set(state.playQueue.map((q) => `${q.provider}-${q.id}`));
    const unique = songs.filter((s) => !queueIds.has(`${s.provider}-${s.id}`));
    if (unique.length === 0) return 0;
    const toAdd = unique.slice(0, remaining);
    set({ playQueue: [...state.playQueue, ...toAdd] });
    return toAdd.length;
  },

  removeFromQueue: (index) => {
    const state = get();
    const queue = state.playQueue;
    if (index < 0 || index >= queue.length) return;
    const newQueue = queue.filter((_, i) => i !== index);
    if (index < state.currentIndex) {
      set({ playQueue: newQueue, currentIndex: state.currentIndex - 1 });
      return;
    }
    if (index > state.currentIndex) {
      set({ playQueue: newQueue });
      return;
    }
    // 移除的是当前播放歌曲
    if (newQueue.length === 0) {
      // 队列清空：停止播放，保留 currentSong 供界面显示
      state.audioRef?.pause();
      set({ playQueue: [], currentIndex: 0, isPlaying: false });
      pushSmtc(true);
      return;
    }
    // 自动续播该位置的新歌（业界惯例）
    const nextIdx = Math.min(index, newQueue.length - 1);
    const nextSong = newQueue[nextIdx];
    set({ playQueue: newQueue, currentIndex: nextIdx });
    if (nextSong) void get().playSong(nextSong, newQueue);
  },

  reorderQueue: (from, to) => {
    const state = get();
    const len = state.playQueue.length;
    if (from === to || from < 0 || from >= len || to < 0 || to >= len) return;
    const queue = [...state.playQueue];
    const [moved] = queue.splice(from, 1);
    queue.splice(to, 0, moved);
    // currentIndex 跟随当前歌曲的位置变化
    let cur = state.currentIndex;
    if (from === cur) cur = to;
    else if (from < cur && to >= cur) cur -= 1;
    else if (from > cur && to <= cur) cur += 1;
    set({ playQueue: queue, currentIndex: cur });
  },

  clearQueue: () => {
    const state = get();
    // 保留当前播放歌曲：清空其余，不打断播放
    if (state.currentSong) {
      set({ playQueue: [state.currentSong], currentIndex: 0 });
      return;
    }
    state.audioRef?.pause();
    set({ playQueue: [], currentIndex: 0, isPlaying: false });
    pushSmtc(true);
  },

  setQueuePanelOpen: (open) => set({ queuePanelOpen: open }),

  togglePlay: async () => {
    const { audioRef, isPlaying } = get();
    if (!audioRef) return;
    if (isPlaying) {
      // 正在交叉淡化的尾音硬停、主音频淡入收尾，再进入暂停渐出
      interruptTransition(audioRef);
      // 缓出：UI 立即翻转为暂停态，音量渐弱结束后才真正 pause；
      // 渐弱期间再次点播放会取消本次渐变并从当前音量继续渐入
      volumeFadeIsPause = true;
      startVolumeFade(audioRef, 0, () => {
        audioRef.pause();
        volumeFadeIsPause = false;
        // 恢复音量，避免未走渐入的播放路径（如单曲循环重播）静音
        audioRef.volume = useMusicStore.getState().volume;
        // 真正暂停后才推送桌面歌词暂停态（缓出期间歌词继续跟随音乐）
        if (get().desktopLyricsVisible) {
          emit("desktop-lyrics:state", { isPlaying: false, playMode: get().playMode, volume: get().volume });
        }
      });
      set({ isPlaying: false });
      pushSmtc(true);
      // 桌面歌词状态延迟到真正暂停时才推送 isPlaying:false：
      // 缓出期间副窗口保持插值与逐字填充，歌词跟随渐弱的音乐（时间校正如常）
    } else {
      // 用户手势内激活 AudioContext：音域回响真实频谱依赖它（resume 成功后才接管 audio）
      void ensureAudioContextActive();
      // 从暂停恢复：从 0 渐入；渐出中途恢复：从当前音量继续渐入
      if (audioRef.paused) audioRef.volume = 0;
      volumeFadeIsPause = false;
      try {
        await audioRef.play();
        startVolumeFade(audioRef, get().volume);
        set({ isPlaying: true });
        pushSmtc(true);
        if (get().desktopLyricsVisible) {
          emit("desktop-lyrics:state", { isPlaying: true, playMode: get().playMode, volume: get().volume });
        }
      } catch {
        // 播放失败，URL 可能已过期，尝试重新获取
        cancelVolumeFade();
        audioRef.volume = get().volume;
        const state = get();
        const song = state.currentSong;
        // 重试期间用户可能已切歌、暂停或关闭播放器：每个 await 之后都要确认
        // 仍是发起重试的同一首歌且未被新播放/关闭操作取代，否则直接放弃。
        const retrySeq = playSongSeq;
        const retrySongId = song?.id ?? null;
        const stillWanted = () =>
          retrySeq === playSongSeq && get().currentSong?.id === retrySongId;
        if (song) {
          const savedTime = audioRef.currentTime;
          // 本地歌曲：直接重设 src 重试
          if (song.provider === "local") {
            const localPath = song._localPlayPath || song._localPath || song.hash;
            if (localPath) {
              audioRef.src = convertFileSrc(localPath);
              audioRef.currentTime = savedTime;
              afterTrackAudioStarted(audioRef, song, audioRef.src);
              try {
                await audioRef.play();
                if (!stillWanted()) return;
                set({ isPlaying: true });
                if (get().desktopLyricsVisible) {
                  emit("desktop-lyrics:state", { isPlaying: true, playMode: get().playMode, volume: get().volume });
                }
                return;
              } catch {}
            }
            if (!stillWanted()) return;
            set({ isPlaying: false });
            if (get().desktopLyricsVisible) {
              emit("desktop-lyrics:state", { isPlaying: false, playMode: get().playMode, volume: get().volume });
            }
            return;
          }
          try {
            const result = song.provider === "kugou"
              ? await invoke<SongUrlResult>("kugou_song_url", {
                  hash: song.hash || song.id,
                  albumId: song.album_id,
                  albumAudioId: song.album_audio_id,
                  quality: state.playbackQuality,
                  hqHash: song.hq_hash,
                  sqHash: song.sq_hash,
                  resHash: song.res_hash,
                })
              : song.provider === "qqmusic"
              ? await invoke<SongUrlResult>("qq_song_url", {
                  mid: song.mid || song.id,
                  mediaMid: song.media_mid,
                  quality: state.playbackQuality,
                })
              : song.provider === "migu"
              ? await invoke<SongUrlResult>("migu_song_url", {
                  contentId: song.content_id || song.id,
                  copyrightId: song.id,
                  quality: state.playbackQuality,
                })
              : song.provider === "qishui"
              ? await invoke<SongUrlResult>("qishui_song_url", {
                  id: song.id,
                  quality: state.playbackQuality,
                })
              : await invoke<SongUrlResult>("music_song_url", {
                  id: song.id,
                  quality: state.playbackQuality,
                });
            if (!stillWanted()) return;
            if (result.playable && result.url) {
              const audioUrl = await getProxyAudioUrl(result.url, state.proxyPort);
              if (!stillWanted()) return;
              audioRef.src = audioUrl;
              audioRef.currentTime = savedTime;
              afterTrackAudioStarted(audioRef, song, audioUrl);
              await audioRef.play();
              if (!stillWanted()) return;
              set({ isPlaying: true });
              return;
            }
          } catch {}
        }
        if (!stillWanted()) return;
        set({ isPlaying: false });
        if (get().desktopLyricsVisible) {
          emit("desktop-lyrics:state", { isPlaying: false, playMode: get().playMode, volume: get().volume });
        }
      }
    }
  },

  closePlayback: () => {
    // 使在途 playSong 失效：其取址 await 返回后发现序号已变会直接放弃，
    // 否则关闭播放器后旧请求仍会写 audio.src 并 play()，出现“幽灵起播”。
    playSongSeq++;
    // 同样让在途歌词请求失效，避免关闭后又把歌词写回状态。
    lyricsReqSeq++;
    const state = get();
    // 取消进行中的音量渐变，防止残留定时器在清空后拉低音量
    cancelVolumeFade();
    interruptTransition(state.audioRef);
    if (state.audioRef) {
      // 同 playSong：清源用 clearAudioSource，避免空串赋值派发 error(code=4)
      clearAudioSource(state.audioRef);
      state.audioRef.currentTime = 0;
      // 清空后恢复音量，避免下次播放时音量被渐变置 0
      state.audioRef.volume = state.volume;
    }
    lastPlayedSong = null;
    set({
      currentSong: null,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      playQueue: [],
      currentIndex: -1,
      playHistory: [],
      heartbeatQueue: [],
      heartbeatPlayedIds: new Set(),
      currentLyrics: null,
      currentLyricsSongId: null,
      loadingLyrics: false,
    });
    // 无歌后 SMTC 会话自动清除，灵动岛不再显示音乐卡片
    pushSmtc(true);
    // 桌面歌词同步清空（若可见）
    if (state.desktopLyricsVisible) {
      get().emitDesktopLyricsData();
      emit("desktop-lyrics:state", { isPlaying: false, playMode: get().playMode, volume: get().volume });
    }
  },

  nextTrack: () => {
    const { playQueue, currentIndex, playMode, audioRef, heartbeatQueue } = get();
    if (playQueue.length === 0) return;
    // 手动/自然切歌前结束在途过渡（自然播完时无过渡，调用为空操作）
    interruptTransition(audioRef);

    // 单曲循环：重新播放当前歌曲
    if (playMode === "one") {
      if (audioRef) {
        audioRef.currentTime = 0;
        audioRef.play().catch(() => {});
      }
      return;
    }

    // 心动模式：从相似歌曲队列取下一首，队列空则回退随机（队列会由 playSong 自动补充）
    if (playMode === "heartbeat") {
      let heartbeatNext: Song | null = null;
      if (heartbeatQueue.length > 0) {
        const [first, ...rest] = heartbeatQueue;
        heartbeatNext = first;
        set({ heartbeatQueue: rest });
      } else {
        heartbeatNext = playQueue[Math.floor(Math.random() * playQueue.length)] || null;
      }
      if (heartbeatNext) {
        get().playSong(heartbeatNext);
      }
      return;
    }

    let next: number;
    if (playMode === "shuffle") {
      // 随机只作用于「下一首」：队列多于一首时排除当前曲目，避免随机到正在播放的同一首
      if (playQueue.length > 1 && currentIndex >= 0) {
        next = Math.floor(Math.random() * (playQueue.length - 1));
        if (next >= currentIndex) next += 1;
      } else {
        next = Math.floor(Math.random() * playQueue.length);
      }
    } else {
      next = currentIndex + 1;
      if (next >= playQueue.length) {
        // 汽水听歌模式：一批播完自动续下一批（把已播放曲目回传，避免循环同一批）
        if (get().qishuiFeedSession && get().playbackSource === "qishui") {
          void get()
            .loadMoreQishuiFeed()
            .then((song) => {
              if (song) {
                get().playSong(song);
              } else {
                const first = get().playQueue[0];
                if (first) get().playSong(first);
              }
            });
          return;
        }
        next = 0;
      }
    }

    const song = playQueue[next];
    if (song) {
      get().playSong(song);
    }
  },

  prevTrack: () => {
    // 手动上一首：结束在途过渡
    interruptTransition(get().audioRef);
    // 「上一首」不受随机影响：优先回溯真实播放历史栈，连按可逐级回退
    const history = get().playHistory;
    if (history.length > 0) {
      const prevSong = history[history.length - 1];
      set({ playHistory: history.slice(0, -1) });
      get().playSong(prevSong, undefined, { fromHistory: true });
      return;
    }
    // 无历史（如刚启动）时回退队列顺序
    const { playQueue, currentIndex } = get();
    if (playQueue.length === 0) return;
    let prev = currentIndex - 1;
    if (prev < 0) prev = playQueue.length - 1;
    const song = playQueue[prev];
    if (song) {
      get().playSong(song);
    }
  },

  seekTo: (time) => {
    const { audioRef, isPlaying } = get();
    if (audioRef) {
      onTransitionSeek(audioRef);
      audioRef.currentTime = time;
      set({ currentTime: time });
      pushSmtc(true);
      // 在线音频 seek 后需要重新缓冲，浏览器可能自动暂停
      // 如果之前是在播放状态，确保 seek 后继续播放
      if (isPlaying) {
        audioRef.play().catch(() => {});
      }
    }
  },

  // 外部客户端控制（SMTC 会话，供灵动岛在接管外部播放时使用）
  externalControl: (action, valueMs) => {
    // 播放/暂停：先本地乐观翻转图标（外部平台有淡出/缓动，状态回调慢），
    // 避免按钮反馈延迟；后续每秒 SMTC 轮询会自动校正为平台真实状态。
    if (action === "play-pause") {
      set((s) => ({ externalPlaying: !s.externalPlaying }));
    }
    invoke("external_control", {
      action,
      valueMs: action === "seek" ? valueMs ?? 0 : undefined,
    }).catch(() => {});
  },

  setVolume: (v) => {
    const { audioRef, prevVolume } = get();
    if (audioRef) {
      if (volumeFadeTimer && volumeFadeIsPause && !audioRef.paused) {
        // 渐出暂停中途调音量：视为放弃渐出，立即暂停并应用新音量
        cancelVolumeFade();
        audioRef.pause();
      } else {
        // 渐入中途/无渐变：直接应用新音量
        cancelVolumeFade();
      }
      audioRef.volume = v;
    }
    set({ volume: v, prevVolume: v > 0 ? v : prevVolume });
    getStore().then((s) => s.set("volume", v).then(() => s.save()));
    // 桌面歌词可见时回推音量，保持调节条状态同步
    if (get().desktopLyricsVisible) {
      emit("desktop-lyrics:state", { isPlaying: get().isPlaying, playMode: get().playMode, volume: v });
    }
  },

  setLoudnessNormalize: (on) => {
    set({ loudnessNormalize: on });
    configureLoudnessNormalize(on, get().audioRef);
    getStore().then((s) => s.set("loudnessNormalize", on).then(() => s.save()));
  },

  startAdUnlock: () => {
    const song = get().adUnlockSong;
    if (!song) return;
    // 先停掉上一轮倒计时，避免重复点「解锁」叠出多个定时器，
    // 那样倒计时会跳变、且每个定时器都会各触发一次 playSong
    clearAdUnlockTimer();
    set({ adUnlockCountdown: 5 });
    let remaining = 5;
    adUnlockTimer = setInterval(() => {
      remaining -= 1;
      set({ adUnlockCountdown: remaining });
      if (remaining <= 0) {
        clearAdUnlockTimer();
        set({ adUnlockSong: null, adUnlockCountdown: 0 });
        // 广告看完，重试播放（后端会尝试旧版接口获取标准音质 URL）
        void get().playSong(song);
      }
    }, 1000);
  },

  cancelAdUnlock: () => {
    // 必须同时停掉定时器：只清状态的话，倒计时会继续跑完并在 5 秒后
    // 调用 playSong 强行开播，等于「取消了还是播」
    clearAdUnlockTimer();
    set({ adUnlockSong: null, adUnlockCountdown: 0 });
  },

  // 心动模式：根据基准歌曲拉取相似歌曲并追加到心动队列（自动去重已播放/已排队歌曲）
  loadHeartbeatSongs: async (baseSong) => {
    if (!baseSong || baseSong.provider !== "netease") return;
    const state = get();
    // 一次只允许一个拉取任务，避免快速切歌时并发请求造成队列错乱
    if (state.heartbeatLoading) return;
    set({ heartbeatLoading: true });
    try {
      const songs = await invoke<Song[]>("music_simi_song", { id: baseSong.id, limit: 20 });
      // 去重：排除当前播放队列、心动队列、已播放过的相似歌曲
      const playedIds = new Set<string>([...state.playQueue.map((s) => s.id), ...state.heartbeatPlayedIds]);
      const queueIds = new Set(state.heartbeatQueue.map((s) => s.id));
      const currentId = get().currentSong?.id;
      const fresh = songs.filter(
        (s) => s.id && !playedIds.has(s.id) && !queueIds.has(s.id) && s.id !== currentId
      );
      if (fresh.length > 0) {
        set((st) => ({ heartbeatQueue: [...st.heartbeatQueue, ...fresh] }));
      }
    } catch (e) {
      console.error("[Music] loadHeartbeatSongs failed:", e);
    } finally {
      set({ heartbeatLoading: false });
    }
  },

  togglePlayMode: () => {
    const modes: PlayMode[] = ["list", "heartbeat", "shuffle", "one"];
    const current = modes.indexOf(get().playMode);
    const next = modes[(current + 1) % modes.length];
    // 心动模式：仅"我喜欢"歌单（网易云）可用，否则自动切换为随机播放
    if (next === "heartbeat") {
      const st = get();
      const usable = st.playbackSource === "netease"
        && st.playQueue.length > 0
        && st.playQueue.every((s) => st.likedSongIds.has(s.id));
      if (!usable) {
        set({ playMode: "shuffle", heartbeatQueue: [] });
        getStore().then((s) => s.set("playMode", "shuffle").then(() => s.save()));
        if (get().desktopLyricsVisible) {
          emit("desktop-lyrics:state", { isPlaying: get().isPlaying, playMode: "shuffle", volume: get().volume });
        }
        return;
      }
    }
    // 离开心动模式时清空相似歌曲队列，防止残留旧数据
    set({ playMode: next, heartbeatQueue: next === "heartbeat" ? get().heartbeatQueue : [] });
    getStore().then((s) => s.set("playMode", next).then(() => s.save()));
    // 进入心动模式：以当前歌曲为基准预拉相似歌曲
    if (next === "heartbeat") {
      get().loadHeartbeatSongs(get().currentSong);
    }
    if (get().desktopLyricsVisible) {
      emit("desktop-lyrics:state", { isPlaying: get().isPlaying, playMode: next, volume: get().volume });
    }
  },

  setCurrentTime: (t) => set({ currentTime: t }),
  setDuration: (d) => set({ duration: d }),

  setPlaybackQuality: async (quality) => {
    const state = get();
    set({ playbackQuality: quality });
    getStore().then((s) => s.set("quality", quality).then(() => s.save()));

    if (state.currentSong && state.audioRef && state.audioRef.src) {
      // 取址/取代理地址是异步的：期间用户可能已切到别的歌或关闭播放器，
      // 返回后必须确认仍是同一首歌且播放序号未变，否则不能改写共享的 audio.src。
      const song = state.currentSong;
      const mySeq = playSongSeq;
      const stillSameSong = () =>
        mySeq === playSongSeq && get().currentSong?.id === song.id;
      try {
        const result = song.provider === "kugou"
          ? await invoke<SongUrlResult>("kugou_song_url", {
              hash: song.hash || song.id,
              albumId: song.album_id,
              albumAudioId: song.album_audio_id,
              quality,
              hqHash: song.hq_hash,
              sqHash: song.sq_hash,
              resHash: song.res_hash,
            })
          : song.provider === "qqmusic"
          ? await invoke<SongUrlResult>("qq_song_url", {
              mid: song.mid || song.id,
              mediaMid: song.media_mid,
              quality,
            })
          : song.provider === "migu"
          ? await invoke<SongUrlResult>("migu_song_url", {
              contentId: song.content_id || song.id,
              copyrightId: song.id,
              quality,
            })
          : song.provider === "qishui"
          ? await invoke<SongUrlResult>("qishui_song_url", {
              id: song.id,
              quality,
            })
          : await invoke<SongUrlResult>("music_song_url", {
              id: song.id,
              quality,
            });
        if (!stillSameSong()) return;
        if (result.playable && result.url) {
          const audioUrl = await getProxyAudioUrl(result.url, state.proxyPort);
          if (!stillSameSong()) return;
          const resumeAt = state.audioRef.currentTime;
          const wasPlaying = state.isPlaying;
          prepareTrackSwitch(0, state.audioRef);
          state.audioRef.src = audioUrl;
          afterTrackAudioStarted(state.audioRef, state.currentSong, audioUrl);
          state.audioRef.currentTime = resumeAt;
          if (wasPlaying) state.audioRef.play().catch(() => {});
          set({ currentQuality: qualityLabel(result.quality), currentBitrate: result.br });
        } else {
          // 切换音质只影响正在播放的这一首：不自动跳歌，只给出该失败类型的说明
          set({
            musicToast: failureToast(
              explainPlayFailure({ provider: song.provider, reason: result.reason, message: result.message })
            ),
          });
        }
      } catch (e) {
        if (!stillSameSong()) return;
        console.error("Failed to switch quality:", e);
        if (!notifyQishuiDepsMissing(e)) {
          set({
            musicToast: failureToast(
              explainPlayFailure({ provider: get().currentSong?.provider ?? get().playbackSource, error: e })
            ),
          });
        }
      }
    }
  },

  loadNbmusicTracks: async (song) => {
    const path = song && song.provider === "local" ? song._localPath || song.hash || "" : "";
    if (!path || !/\.nbmusic$/i.test(path)) {
      if (get().nbmusicTracks !== null) set({ nbmusicTracks: null, nbmusicTrackIndex: null, nbmusicTrackLyrics: null });
      return;
    }
    try {
      const tracks = await invoke<NbmusicAudioTrackOption[]>("nbmusic_list_audio_tracks", { path });
      // 单轨工程没有可选项，直接清空，播放器不显示音轨入口
      set({
        nbmusicTracks: tracks.length > 1 ? tracks : null,
        nbmusicTrackIndex: null,
      });
    } catch (e) {
      console.warn("[Music] 读取 .nbmusic 音轨失败:", e);
      set({ nbmusicTracks: null, nbmusicTrackIndex: null, nbmusicTrackLyrics: null });
    }
  },

  selectNbmusicTrack: async (trackIndex) => {
    const state = get();
    const song = state.currentSong;
    if (!song || song.provider !== "local") return;
    const rawPath = song._localPath || song.hash || "";
    if (!rawPath) return;

    const audio = state.audioRef;
    const resumeAt = audio?.currentTime ?? state.currentTime ?? 0;
    const wasPlaying = !!audio && !audio.paused;

    const mySeq = playSongSeq;
    const stillSameSong = () =>
      mySeq === playSongSeq && get().currentSong?.id === song.id;
    try {
      const result = await invoke<NbmusicTrackPlaybackPayload>("nbmusic_select_audio_track", {
        path: rawPath,
        trackIndex,
      });
      // 音轨选择 IPC 期间可能已切歌/关闭播放器：旧结果不能覆盖新歌的 audio.src 与歌词。
      if (!stillSameSong()) return;
      const hasTrackLyrics = Boolean(
        result.lyrics
        && ((result.lyrics.lyric && result.lyrics.lyric.trim()) || (result.lyrics.yrc && result.lyrics.yrc.trim())),
      );
      const trackLyrics: Lyrics | null = hasTrackLyrics ? result.lyrics : null;
      // 只改当前歌曲的播放路径：不写入本地曲库，避免把临时选择持久化成默认音轨
      set((st) => ({
        currentSong:
          st.currentSong && st.currentSong.id === song.id
            ? { ...st.currentSong, _localPlayPath: result.playPath }
            : st.currentSong,
        nbmusicTrackIndex: result.trackIndex ?? null,
        nbmusicTrackLyrics: trackLyrics,
        currentLyrics: trackLyrics,
        currentLyricsSongId: song.id,
        duration: result.durationMs > 0 ? result.durationMs / 1000 : st.duration,
      }));
      notifyLyricsAndOverlays();

      if (audio) {
        prepareTrackSwitch(0, audio);
        audio.src = convertFileSrc(result.playPath);
        audio.volume = get().volume;
        afterTrackAudioStarted(audio, song, audio.src);
        const resume = () => {
          try {
            audio.currentTime = resumeAt;
          } catch {
            /* 元数据尚未就绪时忽略，交给播放器按 0 开始 */
          }
          if (wasPlaying) void audio.play().catch(() => {});
        };
        if (audio.readyState >= 1) resume();
        else audio.addEventListener("loadedmetadata", resume, { once: true });
        audio.load();
      }
    } catch (e) {
      console.error("[Music] 切换 .nbmusic 音轨失败:", e);
      set({ musicToast: { type: "warning", message: `切换音轨失败：${String(e)}` } });
    }
  },

  setLyricsFontSize: async (size) => {
    set({ lyricsFontSize: size });
    getStore().then((s) => s.set("lyricsFontSize", size).then(() => s.save()));
  },

  setLyricsHighlightColor: async (color) => {
    set({ lyricsHighlightColor: color });
    getStore().then((s) => s.set("lyricsHighlightColor", color).then(() => s.save()));
  },

  setExpandedStyle: async (style) => {
    set({ expandedStyle: style });
    getStore().then((s) => s.set("expandedStyle", style).then(() => s.save()));
  },

  setVinylColorMode: async (mode) => {
    set({ vinylColorMode: mode });
    getStore().then((s) => s.set("vinylColorMode", mode).then(() => s.save()));
  },

  setVinylCustomColor: async (color) => {
    set({ vinylCustomColor: color });
    getStore().then((s) => s.set("vinylCustomColor", color).then(() => s.save()));
  },

  setDynamicEnabled: async (enabled) => {
    set({ dynamicEnabled: enabled });
    getStore().then((s) => s.set("dynamicEnabled", enabled).then(() => s.save()));
  },

  setCoverFilmEffect: async (enabled) => {
    set({ coverFilmEffect: enabled });
    getStore().then((s) => s.set("coverFilmEffect", enabled).then(() => s.save()));
  },

  // 键盘媒体键控制（仅更新内存态；持久化由设置页「高级」开关负责）
  setMediaKeysEnabled: (enabled) => {
    set({ mediaKeysEnabled: enabled });
  },

  // 立即重推一次当前播放状态到系统媒体会话（无歌时清除会话）
  refreshSmtc: () => {
    pushSmtc(true);
  },

  // ══ 桌面歌词 Actions ══
  toggleDesktopLyrics: async () => {
    const visible = !get().desktopLyricsVisible;
    await get().setDesktopLyricsVisible(visible);
  },

  setDesktopLyricsVisible: async (visible) => {
    set({ desktopLyricsVisible: visible });
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const win = await WebviewWindow.getByLabel("desktop-lyrics");
      if (win) {
        if (visible) {
          await win.show();
          // 窗口在隐藏状态下恢复位置时可能仍停在旧分辨率/旧缩放坐标上，
          // show 之后再做一次物理像素钳制，确保确实落在当前显示器工作区内。
          await new Promise((resolve) => setTimeout(resolve, 120));
          try {
            await invoke("clamp_lyrics_window_position");
          } catch {}
          await win.setFocus();
          startTimeSync();
          // 发送当前歌曲数据（此时新窗口可能还没挂载，listener 尚未注册）
          get().emitDesktopLyricsData();
          get().emitDesktopLyricsSettings();
          emit("desktop-lyrics:state", {
            isPlaying: get().isPlaying,
            playMode: get().playMode,
            volume: get().volume,
            singleLoopOnly: get().singleLoopOnly,
          });
          // 延迟重推：给桌面歌词窗口足够时间完成 React 挂载和 listener 注册
          [1500, 3000].forEach((ms) => {
            setTimeout(() => {
              if (get().desktopLyricsVisible) {
                get().emitDesktopLyricsData();
                get().emitDesktopLyricsSettings();
                emit("desktop-lyrics:state", {
                  isPlaying: get().isPlaying,
                  playMode: get().playMode,
                  volume: get().volume,
                });
              }
            }, ms);
          });
        } else {
          await win.hide();
          stopTimeSync();
          // 关闭桌面歌词时同时重置锁定状态，防止重启后残留锁定状态
          await get().setDesktopLyricsLocked(false);
          // 通知桌面歌词页面解锁并停止轮询，防止在隐藏窗口后仍显示解锁按钮
          emit("desktop-lyrics:settings", {
            fontSize: get().desktopLyricsFontSize,
            highlightColor: get().desktopLyricsHighlightColor,
            baseColor: get().desktopLyricsBaseColor,
            lineCount: get().desktopLyricsLineCount,
            isLocked: false,
            showTranslation: get().desktopLyricsShowTranslation,
            hideUnlockBtn: get().desktopLyricsHideUnlockBtn,
          });
        }
      }
    } catch (e) {
      console.error("[DesktopLyrics] toggle failed:", e);
    }
  },

  setDesktopLyricsFontSize: async (size) => {
    set({ desktopLyricsFontSize: size });
    getStore().then((s) => s.set("desktopLyricsFontSize", size).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  setDesktopLyricsFontFamily: async (family) => {
    set({ desktopLyricsFontFamily: family });
    getStore().then((s) => s.set("desktopLyricsFontFamily", family).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  setDesktopLyricsHighlightColor: async (color) => {
    set({ desktopLyricsHighlightColor: color });
    getStore().then((s) => s.set("desktopLyricsHighlightColor", color).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  setDesktopLyricsBaseColor: async (color) => {
    set({ desktopLyricsBaseColor: color });
    getStore().then((s) => s.set("desktopLyricsBaseColor", color).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  setDesktopLyricsLineCount: async (count) => {
    set({ desktopLyricsLineCount: count });
    getStore().then((s) => s.set("desktopLyricsLineCount", count).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  setDesktopLyricsLocked: async (locked) => {
    set({ desktopLyricsLocked: locked });
    const s = await getStore();
    await s.set("desktopLyricsLocked", locked);
    await s.save();
  },

  setDesktopLyricsShowTranslation: async (show) => {
    set({ desktopLyricsShowTranslation: show });
    getStore().then((s) => s.set("desktopLyricsShowTranslation", show).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  setDesktopLyricsHideUnlockBtn: async (hide) => {
    set({ desktopLyricsHideUnlockBtn: hide });
    getStore().then((s) => s.set("desktopLyricsHideUnlockBtn", hide).then(() => s.save()));
    get().emitDesktopLyricsSettings();
  },

  toggleDesktopLyricsHideUnlockBtn: async () => {
    await get().setDesktopLyricsHideUnlockBtn(!get().desktopLyricsHideUnlockBtn);
  },

  emitDesktopLyricsSettings: () => {
    const s = get();
    emit("desktop-lyrics:settings", {
      fontSize: s.desktopLyricsFontSize,
      fontFamily: s.desktopLyricsFontFamily,
      highlightColor: s.desktopLyricsHighlightColor,
      baseColor: s.desktopLyricsBaseColor,
      lineCount: s.desktopLyricsLineCount,
      isLocked: s.desktopLyricsLocked,
      showTranslation: s.desktopLyricsShowTranslation,
      hideUnlockBtn: s.desktopLyricsHideUnlockBtn,
    });
  },

  emitDesktopLyricsData: () => {
    const s = get();
    const karaokeLines = buildKaraokeLines(s.currentLyrics);
    emit("desktop-lyrics:data", {
      song: s.currentSong,
      karaokeLines,
      currentTime: s.audioRef?.currentTime ?? 0,
      isPlaying: s.isPlaying,
    });
  },

  loginStatus: async () => {
    await get().loginStatusFor(get().playbackSource);
  },

  loginStatusFor: async (provider) => {
    try {
      const cmd = provider === "kugou" ? "kugou_login_status"
        : provider === "qqmusic" ? "qq_login_status"
        : provider === "migu" ? "migu_login_status"
        : provider === "qishui" ? "qishui_status"
        : "music_login_status";
      const info = await invoke<LoginInfo>(cmd);
      set((s) => ({
        loginInfos: { ...s.loginInfos, [provider]: info },
        loginInfo: s.playbackSource === provider ? info : s.loginInfo,
      }));
    } catch {
      set((s) => ({
        loginInfos: { ...s.loginInfos, [provider]: null },
        loginInfo: s.playbackSource === provider ? null : s.loginInfo,
      }));
    }
  },

  loadAllLoginStatuses: async () => {
    try {
      const statuses = await invoke<Record<string, LoginInfo>>("music_get_login_statuses");
      const currentSource = get().playbackSource;
      const loginInfos: Record<MusicProvider, LoginInfo | null> = {
        netease: statuses.netease || null,
        kugou: statuses.kugou || null,
        qqmusic: statuses.qqmusic || null,
        migu: statuses.migu || null,
        qishui: statuses.qishui || null,
      };
      set({
        loginInfos,
        loginInfo: loginInfos[currentSource],
      });
    } catch {
      // fallback to individual calls
      await get().loginStatusFor("netease");
      await get().loginStatusFor("kugou");
      await get().loginStatusFor("qishui");
    }
  },

  loginWithCookie: async (cookie) => {
    try {
      const info = await invoke<LoginInfo>("music_login_cookie", { cookie });
      set((s) => ({
        loginInfos: { ...s.loginInfos, netease: info },
        loginInfo: s.playbackSource === "netease" ? info : s.loginInfo,
      }));
      if (info.logged_in) {
        get().loadUserPlaylists();
        get().loadLikedList();
      }
      return info.logged_in;
    } catch {
      return false;
    }
  },

  logout: async () => {
    await get().logoutFor(get().playbackSource);
  },

  logoutFor: async (provider) => {
    try {
    const cmd = provider === "kugou" ? "kugou_logout"
      : provider === "qqmusic" ? "qq_logout"
      : provider === "migu" ? "migu_logout"
      : provider === "qishui" ? "qishui_logout"
      : "music_logout";
    await invoke(cmd);
      set((s) => ({
        loginInfos: { ...s.loginInfos, [provider]: null },
        loginInfo: s.playbackSource === provider ? null : s.loginInfo,
        userPlaylists: s.playbackSource === provider ? [] : s.userPlaylists,
        likedSongIds:
          s.playbackSource === provider
            ? withFavoriteIds(new Set(), s.favoriteSongs)
            : s.likedSongIds,
      }));
    } catch {
      // ignore
    }
  },

  openLoginWindow: async (provider?) => {
    const target = provider || get().playbackSource;
    // 汽水音乐走扫码登录（无内嵌登录窗口）
    if (target === "qishui") {
      await get().openQishuiQr();
      return;
    }
    // 如果已登录该平台，先退出
    if (get().loginInfos[target]?.logged_in) {
      await get().logoutFor(target);
    }
    try {
      await invoke("music_open_login_window", { provider: target });
    } catch (e) {
      console.error(`Failed to open ${target} login window:`, e);
    }
  },

  // ===== 汽水音乐扫码登录 + 签名依赖（全局弹窗状态） =====
  openQishuiQr: async () => {
    set({ qishuiQrOpen: true, qishuiQrLoading: true, qishuiQrStatus: "", qishuiQrKey: "", qishuiQrUrl: "" });
    try {
      const r = await invoke<{ token: string; qrcode_url: string; expire_time?: number }>("qishui_qr_get");
      set({ qishuiQrKey: r.token, qishuiQrUrl: r.qrcode_url, qishuiQrStatus: "请用 汽水音乐App 扫码并确认登录" });
    } catch (e) {
      console.error("qishui_qr_get failed:", e);
      // 保持弹窗并写明原因：直接收起弹窗会让「点汽水没反应」变成静默失败
      set({ qishuiQrLoading: false, qishuiQrStatus: `二维码获取失败：${String(e)}` });
      return;
    }
    set({ qishuiQrLoading: false });

    if (qishuiQrPolling) return;
    qishuiQrPolling = true;
    void (async () => {
      while (useMusicStore.getState().qishuiQrOpen) {
        const key = useMusicStore.getState().qishuiQrKey;
        if (!key) {
          await new Promise((res) => setTimeout(res, 1000));
          continue;
        }
        try {
          const r = await invoke<{ status: string; logged_in?: boolean; ok?: boolean; error_code?: number; message?: string; login_info?: LoginInfo }>("qishui_qr_check", { token: key });
          if (!useMusicStore.getState().qishuiQrOpen) break;
          if (r.ok || r.logged_in || r.status === "confirmed") {
            useMusicStore.setState({ qishuiQrStatus: "登录成功！" });
            try {
              const info = r.login_info || (await invoke<LoginInfo>("qishui_status"));
              if (info?.logged_in) {
                useMusicStore.setState((s) => ({
                  loginInfos: { ...s.loginInfos, qishui: info },
                  loginInfo: s.playbackSource === "qishui" ? info : s.loginInfo,
                }));
                const currentInfo = useMusicStore.getState().loginInfos[useMusicStore.getState().playbackSource];
                const shouldSwitch = !currentInfo?.logged_in;
                if (shouldSwitch) {
                  useMusicStore.setState({ playbackSource: "qishui" });
                  try { await invoke("music_switch_provider", { provider: "qishui" }); } catch {}
                }
                useMusicStore.getState().loadUserPlaylists();
                void useMusicStore.getState().checkQishuiDeps(true);
              }
            } catch {}
            useMusicStore.setState({ qishuiQrOpen: false, qishuiQrKey: "" });
            break;
          }
          if (r.status === "scanned") {
            useMusicStore.setState({ qishuiQrStatus: "已扫码，请在手机上确认登录" });
          } else if (r.status === "expired") {
            useMusicStore.setState({ qishuiQrStatus: "二维码已过期，点击重新获取" });
          } else if (r.status === "rate_limited") {
            useMusicStore.setState({ qishuiQrStatus: "登录频率过高，请稍后再试" });
          } else if (r.status === "mfa" || r.status === "mfa_cancelled") {
            useMusicStore.setState({ qishuiQrStatus: "需要二次验证，请在弹出窗口完成验证" });
          } else {
            useMusicStore.setState({ qishuiQrStatus: "请用 汽水音乐App 扫码并确认登录" });
          }
        } catch (e) {
          if (!useMusicStore.getState().qishuiQrOpen) break;
          useMusicStore.setState({ qishuiQrStatus: "二维码检测失败，重试中…" });
        }
        await new Promise((res) => setTimeout(res, 2500));
      }
      qishuiQrPolling = false;
    })();
  },

  closeQishuiQr: () => {
    set({ qishuiQrOpen: false, qishuiQrKey: "" });
  },

  // 汽水签名依赖：只读探测（不触发下载）
  checkQishuiDeps: async (force) => {
    const current = get().qishuiDeps;
    if (current.checked && !force) return;
    try {
      const r = await invoke<QishuiDepsStatusPayload>("qishui_deps_status");
      set({
        qishuiDeps: {
          ...get().qishuiDeps,
          checked: true,
          ready: r.ready,
          nodeReady: r.node_ready,
          bdmsReady: r.bdms_ready,
          nodeSource: r.node_source,
          bdmsSource: r.bdms_source,
        },
      });
    } catch (e) {
      console.error("qishui_deps_status failed:", e);
      set({ qishuiDeps: { ...get().qishuiDeps, checked: true } });
    }
  },

  // 汽水签名依赖：手动下载（带进度）
  downloadQishuiDeps: async () => {
    if (get().qishuiDeps.downloading) return;
    set({ qishuiDeps: { ...get().qishuiDeps, downloading: true, progress: 0, error: "" } });
    let unlisten: (() => void) | null = null;
    try {
      unlisten = await listen<{ received: number; total: number }>("qishui-deps-progress", (event) => {
        const received = Number(event.payload?.received) || 0;
        const total = Number(event.payload?.total) || 0;
        const progress = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
        set({ qishuiDeps: { ...get().qishuiDeps, progress } });
      });
    } catch {
      // 进度事件订阅失败不影响下载本身
    }
    try {
      const r = await invoke<QishuiDepsStatusPayload>("qishui_deps_download");
      set({
        qishuiDeps: {
          ...get().qishuiDeps,
          checked: true,
          downloading: false,
          progress: 100,
          error: "",
          ready: r.ready,
          nodeReady: r.node_ready,
          bdmsReady: r.bdms_ready,
          nodeSource: r.node_source,
          bdmsSource: r.bdms_source,
        },
        // 下载包里只有 node.exe；签名模块可能仍缺（专有二进制不入库），据实提示别说"已就绪"
        musicToast: r.ready
          ? { type: "success", message: "Node 包已就绪，可播放推荐流与 VIP 全曲" }
          : {
              type: "warning",
              message: r.node_ready
                ? "Node 已装好，但缺少签名模块 bdms.node（该文件应随安装包一起分发）"
                : "Node 包已下载但未生效，请重试",
            },
      });
    } catch (e) {
      console.error("qishui_deps_download failed:", e);
      set({
        qishuiDeps: { ...get().qishuiDeps, downloading: false, progress: 0, error: String(e) },
        musicToast: { type: "warning", message: "Node 包下载失败，请稍后重试" },
      });
    } finally {
      if (unlisten) unlisten();
    }
  },

  switchPlaybackSource: async (provider) => {
    set({ playbackSource: provider });
    try {
      await invoke("music_switch_provider", { provider });
    } catch {}
    // 心动模式仅支持网易云：切换到其他平台时自动降级为随机播放
    if (provider !== "netease" && get().playMode === "heartbeat") {
      set({ playMode: "shuffle", heartbeatQueue: [] });
      getStore().then((s) => s.set("playMode", "shuffle").then(() => s.save()));
    }
    // 更新 loginInfo 为当前平台的登录状态
    const info = get().loginInfos[provider];
    // 切换平台时立即清空榜单/推荐，避免旧平台数据残留闪烁
    set({ loginInfo: info, userPlaylists: [], userPlaylistsError: "", officialCharts: [], recommendations: [], recommendSongs: [], dailyRecommendPlaylists: [], qishuiFeedSession: null });
    // 重新加载当前平台的歌单
    if (info?.logged_in) {
      get().loadUserPlaylists();
      if (provider === "netease") {
        await get().loadLikedList();
        get().loadOfficialCharts();
        get().loadRecommendations();
      } else if (provider === "kugou") {
        await get().loadLikedList();
        get().loadRecommendations();
        get().loadOfficialCharts();
      } else if (provider === "qqmusic") {
        await get().loadLikedList();
        get().loadOfficialCharts();
      } else if (provider === "migu") {
        get().loadOfficialCharts();
        get().loadRecommendations();
      } else if (provider === "qishui") {
        // 汽水：切源时同样加载红心集合（此前漏掉，收藏列表进入时全空）
        await get().loadLikedList();
      }
    }
  },

  // 搜索平台切换：仅切换搜索结果来源，不影响播放源
  setSearchProvider: (provider) => {
    set({ searchProvider: provider });
  },

  loadUserPlaylists: async () => {
    await get().loadUserPlaylistsFor(get().playbackSource);
  },

  loadUserPlaylistsFor: async (provider) => {
    set({ loadingPlaylists: true, userPlaylistsError: "" });
    try {
      const cmd = provider === "kugou" ? "kugou_user_playlists"
        : provider === "qqmusic" ? "qq_user_playlists"
        : provider === "migu" ? "migu_user_playlists"
        : provider === "qishui" ? "qishui_user_playlists"
        : "music_user_playlist";
      const playlists = await invoke<Playlist[]>(cmd);
      set({ userPlaylists: playlists, userPlaylistsError: "" });
    } catch (e) {
      const msg = typeof e === "string" && e ? e : "歌单获取失败，登录可能已过期";
      set({ userPlaylists: [], userPlaylistsError: msg });
      // 酷狗/QQ/咪咕/汽水 登录态失效时刷新登录状态，让界面提示重新登录
      if (provider === "kugou" || provider === "qqmusic" || provider === "migu" || provider === "qishui") {
        get().loginStatusFor(provider);
      }
    } finally {
      set({ loadingPlaylists: false });
    }
  },

  // 汽水「听歌模式」：拉取指定模式推荐流并自动播放
  playQishuiFeed: async (sceneModeId, subQueueType) => {
    try {
      const songs = await invoke<Song[]>("qishui_feed", {
        limit: 40,
        sceneModeId: sceneModeId ?? null,
        subQueueType: subQueueType ?? null,
        playedIds: [],
      });
      if (!songs.length) {
        set({ musicToast: { type: "warning", message: "汽水听歌模式暂无歌曲" } });
        return;
      }
      if (get().playbackSource !== "qishui") {
        set({ playbackSource: "qishui" });
        try { await invoke("music_switch_provider", { provider: "qishui" }); } catch {}
      }
      // 听歌模式按推荐流顺序播放，避免随机打乱
      if (get().playMode !== "list") {
        set({ playMode: "list" });
        getStore().then((s) => s.set("playMode", "list").then(() => s.save()));
      }
      set({ playQueue: songs, currentIndex: 0 });
      await get().playSong(songs[0], songs);
      // playSong 传入 queue 会清空会话，播放开始后重新登记
      set({
        qishuiFeedSession: {
          sceneModeId: sceneModeId ?? null,
          subQueueType: subQueueType ?? null,
          playedIds: songs.map((s) => s.id),
        },
      });
    } catch (e) {
      console.error("playQishuiFeed failed:", e);
      if (!notifyQishuiDepsMissing(e)) {
        set({
          isPlaying: false,
          musicToast: failureToast(explainPlayFailure({ provider: "qishui", error: e })),
        });
      }
    }
  },

  // 汽水听歌模式续播：回传已播放曲目拉取下一批
  loadMoreQishuiFeed: async () => {
    const session = get().qishuiFeedSession;
    if (!session) return null;
    try {
      const songs = await invoke<Song[]>("qishui_feed", {
        limit: 40,
        sceneModeId: session.sceneModeId,
        subQueueType: session.subQueueType,
        playedIds: session.playedIds,
      });
      const existing = new Set(get().playQueue.map((s) => s.id));
      const fresh = songs.filter((s) => !existing.has(s.id));
      if (!fresh.length) {
        return null;
      }
      const playedIds = Array.from(new Set([...session.playedIds, ...songs.map((s) => s.id)]));
      set({
        playQueue: [...get().playQueue, ...fresh],
        qishuiFeedSession: { ...session, playedIds },
      });
      return fresh[0];
    } catch (e) {
      console.error("loadMoreQishuiFeed failed:", e);
      return null;
    }
  },

  loadLeftPlaylistTracks: async (id) => {
    set({ loadingLeftTracks: true, leftPlaylistTracks: [], leftPlaylistMeta: null });
    try {
      const provider = get().playbackSource;
      const cmd = provider === "kugou" ? "kugou_playlist_tracks"
        : provider === "qqmusic" ? "qq_playlist_tracks"
        : provider === "migu" ? "migu_playlist_tracks"
        : provider === "qishui" ? "qishui_playlist_tracks"
        : "music_playlist_tracks";
      const [meta, songs] = await invoke<[Playlist, Song[]]>(cmd, { id });
      set({ leftPlaylistMeta: meta, leftPlaylistTracks: songs });
    } catch {
      set({ leftPlaylistTracks: [] });
    } finally {
      set({ loadingLeftTracks: false });
    }
  },


  loadMoreLeftPlaylistTracks: async () => {
    const state = get();
    const id = state.leftPlaylistMeta?.id;
    const total = state.leftPlaylistMeta?.track_count ?? 0;
    if (!id || state.leftPlaylistLoadingMore) return;
    const start = state.leftPlaylistTracks.length;
    if (start >= total) return;
    set({ leftPlaylistLoadingMore: true });
    try {
      const provider = get().playbackSource;
      const cmd = provider === "kugou" ? "kugou_playlist_tracks_range"
        : provider === "qqmusic" ? "qq_playlist_tracks_range"
        : provider === "migu" ? "migu_playlist_tracks_range"
        : "music_playlist_tracks_range";
      const songs = await invoke<Song[]>(cmd, { id, start, count: 50 });
      set((s) => {
        // 如果当前播放队列是从左侧歌单播放的，同步追加（去重）
        const shouldSync = s.playQueue.length > 0
          && s.playQueue[s.currentIndex]?.id === s.currentSong?.id
          && s.leftPlaylistTracks.length > 0
          && s.leftPlaylistTracks[0]?.id === s.playQueue[0]?.id;
        if (shouldSync) {
          const queueIds = new Set(s.playQueue.map((q) => q.id));
          const unique = songs.filter((song) => !queueIds.has(song.id));
          return {
            leftPlaylistTracks: [...s.leftPlaylistTracks, ...songs],
            playQueue: unique.length > 0 ? [...s.playQueue, ...unique] : s.playQueue,
          };
        }
        return {
          leftPlaylistTracks: [...s.leftPlaylistTracks, ...songs],
        };
      });
    } catch (e) {
      console.error("loadMore left failed:", e);
    } finally {
      set({ leftPlaylistLoadingMore: false });
    }
  },

  // 歌单内搜索：一次性把当前歌单全部剩余曲目拉齐到 leftPlaylistTracks
  loadAllLeftPlaylistTracks: async () => {
    const state = get();
    const id = state.leftPlaylistMeta?.id;
    const total = state.leftPlaylistMeta?.track_count ?? 0;
    if (!id || total === 0) return;
    // 已加载完或已在加载中则直接返回
    if (state.leftPlaylistTracks.length >= total || state.leftPlaylistLoadingAll) return;
    set({ leftPlaylistLoadingAll: true });
    try {
      const provider = get().playbackSource;
      const cmd = provider === "kugou" ? "kugou_playlist_tracks_range"
        : provider === "qqmusic" ? "qq_playlist_tracks_range"
        : provider === "migu" ? "migu_playlist_tracks_range"
        : "music_playlist_tracks_range";
      // 循环拉取剩余所有页；任一页返回空或报错即退出，避免死循环
      for (;;) {
        const s = get();
        const start = s.leftPlaylistTracks.length;
        if (s.leftPlaylistMeta?.id !== id || start >= total) break;
        let songs: Song[] = [];
        try {
          songs = await invoke<Song[]>(cmd, { id, start, count: 50 });
        } catch (e) {
          console.error("loadAll left page failed:", e);
          break;
        }
        if (songs.length === 0) break;
        set((s) => {
          // 「播放全部」后台续载：若当前队列正是该歌单播放的，新页曲目去重后同步追加进队列
          const shouldSync = s.playQueue.length > 0
            && s.playQueue[s.currentIndex]?.id === s.currentSong?.id
            && s.leftPlaylistTracks.length > 0
            && s.leftPlaylistTracks[0]?.id === s.playQueue[0]?.id;
          if (shouldSync) {
            const queueIds = new Set(s.playQueue.map((q) => q.id));
            const unique = songs.filter((song) => !queueIds.has(song.id));
            const remaining = MAX_PLAY_QUEUE - s.playQueue.length;
            const toAdd = unique.slice(0, Math.max(0, remaining));
            return {
              leftPlaylistTracks: [...s.leftPlaylistTracks, ...songs],
              playQueue: toAdd.length > 0 ? [...s.playQueue, ...toAdd] : s.playQueue,
            };
          }
          return {
            leftPlaylistTracks: [...s.leftPlaylistTracks, ...songs],
          };
        });
      }
    } finally {
      set({ leftPlaylistLoadingAll: false });
    }
  },

  loadRightPlaylistTracks: async (id) => {
    set({ loadingRightTracks: true, rightPlaylistTracks: [], rightPlaylistMeta: null });
    try {
      const provider = get().playbackSource;
      const cmd = provider === "kugou" ? "kugou_playlist_tracks"
        : provider === "qqmusic" ? "qq_playlist_tracks"
        : provider === "migu" ? "migu_playlist_tracks"
        : provider === "qishui" ? "qishui_playlist_tracks"
        : "music_playlist_tracks";
      const [meta, songs] = await invoke<[Playlist, Song[]]>(cmd, { id });
      set({ rightPlaylistMeta: meta, rightPlaylistTracks: songs });
    } catch {
      set({ rightPlaylistTracks: [] });
    } finally {
      set({ loadingRightTracks: false });
    }
  },

  // QQ/咪咕榜单歌曲加载 (榜单不是普通歌单, 走各自榜单歌曲接口; meta 由前端提供)
  loadRightRankTracks: async (rankId) => {
    set({ loadingRightTracks: true, rightPlaylistTracks: [] });
    try {
      const provider = get().playbackSource;
      const songs = provider === "migu"
        ? await invoke<Song[]>("migu_rank_songs", { rankId, limit: 100 })
        : await invoke<Song[]>("qq_rank_songs", { rankId, limit: 99999 });
      set({ rightPlaylistTracks: songs });
    } catch {
      set({ rightPlaylistTracks: [] });
    } finally {
      set({ loadingRightTracks: false });
    }
  },

  loadMoreRightPlaylistTracks: async () => {
    const state = get();
    const id = state.rightPlaylistMeta?.id;
    const total = state.rightPlaylistMeta?.track_count ?? 0;
    if (!id || state.rightPlaylistLoadingMore) return;
    const start = state.rightPlaylistTracks.length;
    if (start >= total) return;
    set({ rightPlaylistLoadingMore: true });
    try {
      const provider = get().playbackSource;
      const cmd = provider === "kugou" ? "kugou_playlist_tracks_range"
        : provider === "qqmusic" ? "qq_playlist_tracks_range"
        : provider === "migu" ? "migu_playlist_tracks_range"
        : "music_playlist_tracks_range";
      const songs = await invoke<Song[]>(cmd, { id, start, count: 50 });
      set((s) => {
        const shouldSync = s.playQueue.length > 0
          && s.playQueue[s.currentIndex]?.id === s.currentSong?.id
          && s.rightPlaylistTracks.length > 0
          && s.rightPlaylistTracks[0]?.id === s.playQueue[0]?.id;
        if (shouldSync) {
          const queueIds = new Set(s.playQueue.map((q) => q.id));
          const unique = songs.filter((song) => !queueIds.has(song.id));
          return {
            rightPlaylistTracks: [...s.rightPlaylistTracks, ...songs],
            playQueue: unique.length > 0 ? [...s.playQueue, ...unique] : s.playQueue,
          };
        }
        return {
          rightPlaylistTracks: [...s.rightPlaylistTracks, ...songs],
        };
      });
    } catch (e) {
      console.error("loadMore right failed:", e);
    } finally {
      set({ rightPlaylistLoadingMore: false });
    }
  },

  loadAllRightPlaylistTracks: async () => {
    const meta = get().rightPlaylistMeta;
    const total = meta?.track_count ?? 0;
    if (!meta?.id || total === 0) return;
    // 逐页复用 loadMore（含队列同步与去重）；判据只在「长度不再增长」时退出，避免死循环
    for (let guard = 0; guard < 200; guard += 1) {
      if (get().rightPlaylistMeta?.id !== meta.id) break;
      const before = get().rightPlaylistTracks.length;
      if (before >= total) break;
      if (get().rightPlaylistLoadingMore) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      await get().loadMoreRightPlaylistTracks();
      if (get().rightPlaylistTracks.length === before && !get().rightPlaylistLoadingMore) break;
    }
  },

  loadLikedList: async () => {    try {
      const provider = get().playbackSource;
      const favorites = get().favoriteSongs;
      if (provider === "kugou") {
        // 酷狗: 从"我喜欢"歌单获取已喜欢的歌曲 hash 列表
        const hashes = await invoke<string[]>("kugou_liked_hashes").catch(() => []);
        console.log("[Music] kugou liked songs loaded:", hashes.length);
        set({ likedSongIds: withFavoriteIds(new Set(hashes), favorites) });
      } else if (provider === "qqmusic") {
        // QQ 音乐: 从"我喜欢"歌单获取已喜欢的歌曲 mid 列表
        const mids = await invoke<string[]>("qq_liked_hashes").catch(() => []);
        console.log("[Music] qq liked songs loaded:", mids.length);
        set({ likedSongIds: withFavoriteIds(new Set(mids), favorites) });
      } else if (provider === "migu") {
        // 咪咕暂不支持红心读取
        set({ likedSongIds: withFavoriteIds(new Set(), favorites) });
      } else if (provider === "qishui") {
        // 汽水: 读「我喜欢的音乐」歌单里的曲目 id。
        // 这里刻意不 catch：接口失败就抛给外层，保留已有红心，别被空集合清掉。
        const ids = await invoke<string[]>("qishui_liked_tracks");
        console.log("[Music] qishui liked songs loaded:", ids.length);
        set({ likedSongIds: withFavoriteIds(new Set(ids), favorites) });
      } else {
        const ids = await invoke<string[]>("music_likelist");
        console.log("[Music] liked songs loaded:", ids.length);
        set({ likedSongIds: withFavoriteIds(new Set(ids), favorites) });
      }
    } catch (e) {
      console.error("[Music] loadLikedList failed:", e);
    }
  },

  toggleLike: async (songId) => {
    const state = get();
    const provider = state.playbackSource;
    const findSong = (list: Song[]) => list.find((item) => item.id === songId);
    const song =
      (state.currentSong?.id === songId ? state.currentSong : null) ||
      findSong(state.playQueue) ||
      findSong(state.searchResults) ||
      findSong(state.leftPlaylistTracks) ||
      findSong(state.rightPlaylistTracks) ||
      findSong(state.recommendSongs) ||
      findSong(state.artistSongs) ||
      findSong(state.localSongs) ||
      findSong(state.favoriteSongs);
    if (!song) {
      console.warn("[Music] toggleLike: song not found in any list, using minimal object");
      // 兜底：至少让本地红心可用；在线平台需要的 hash/mid 只有部分场景能补齐
      // （心形按钮始终来自某个列表，正常不会走到这里）
      return;
    }

    const wasLiked = state.likedSongIds.has(songId);
    const desired = !wasLiked;
    // 先写本地红心：未登录、平台不支持云端红心时也能正常收藏并持久化
    await get().toggleFavoriteSong(song, desired);

    const loggedIn = !!state.loginInfo?.logged_in;
    const supportsRemote = !["qqmusic", "migu"].includes(provider);
    if (!loggedIn || !supportsRemote) {
      // 本地已保存，无需提示；未登录时红心即为本地收藏
      return;
    }

    try {
      if (provider === "kugou") {
        await invoke("kugou_like_toggle", { song, like: desired });
        await get().loadLikedList();
        get().loadUserPlaylists();
      } else if (provider === "qishui") {
        await invoke("qishui_like_toggle", { songId, like: desired });
        await get().loadLikedList();
        // 收藏列表接口可能有一小段延迟：写已经成功了，就不允许这次回读
        // 把刚点的红心抹掉（否则表现为"红心过一会消失"）
        const after = get().likedSongIds;
        if (after.has(songId) !== desired) {
          const patched = new Set(after);
          if (desired) patched.add(songId);
          else patched.delete(songId);
          set({ likedSongIds: patched });
        }
        get().loadUserPlaylists();
      } else {
        await invoke("music_like", { id: songId, like: desired });
        await get().loadLikedList();
        get().loadUserPlaylists();
      }
    } catch (e) {
      // 本地红心已写入：云端失败不回滚本地，避免「未登录能用、登录后反而丢收藏」
      console.error("Toggle like failed:", e, "provider:", provider, "songId:", songId, "like:", desired);
      if (provider === "qishui" && !notifyQishuiDepsMissing(e)) {
        set({ musicToast: { type: "warning", message: `云端同步失败，已保存到本地红心：${String(e)}` } });
      } else {
        set({ musicToast: { type: "warning", message: "云端同步失败，已保存到本地红心" } });
      }
    }
  },

  loadLyrics: async (songId) => {
    const mySeq = ++lyricsReqSeq;
    set({ loadingLyrics: true });
    try {
      const lyrics = await invoke<Lyrics>("music_lyric", { id: songId });
      if (mySeq !== lyricsReqSeq) return;
      set({ currentLyrics: lyrics });
      // 歌词到位后立刻补推一次 SMTC 状态：手机远程端的歌词走这份 LRC，
      // 暂停状态下没有 timeupdate 事件，不补推的话手机永远拿不到歌词
      notifyLyricsAndOverlays();
    } catch {
      if (mySeq !== lyricsReqSeq) return;
      set({ currentLyrics: null });
      if (get().desktopLyricsVisible) {
        get().emitDesktopLyricsData();
      }
    } finally {
      if (mySeq === lyricsReqSeq) set({ loadingLyrics: false });
    }
  },

  loadLyricsForSong: async (song) => {
    // 本次歌词请求的归属序号：await 后若已切歌/重新加载（序号变化）则丢弃结果。
    const mySeq = ++lyricsReqSeq;
    const stillCurrent = () => mySeq === lyricsReqSeq;
    // 本地导入歌曲：读取同目录的同名 .lrc 歌词文件
    if (song.provider === "local") {
      const localPath = song._localPath || song.hash || "";
      // `.nbmusic` 手动切过音轨：容器内置缓存字幕是整首/双声道版本，
      // 重新读取会把单轨字幕覆盖回去，导致字幕与正在播放的音轨对不上
      if (
        get().nbmusicTrackIndex !== null
        && get().currentSong?.id === song.id
        && /\.nbmusic$/i.test(localPath)
      ) {
        set({
          loadingLyrics: false,
          currentLyrics: get().nbmusicTrackLyrics,
          currentLyricsSongId: song.id,
        });
        return;
      }
      // 加载期间清空归属标记，避免用残留的旧歌词（切歌时 currentLyrics 不立即清空）误判布局
      set({ loadingLyrics: true, currentLyricsSongId: null });
      try {
        let hasLyric = false;
        if (localPath) {
          // 返回 LRC 行级歌词 + YRC 逐字歌词（.nbmusic 字幕轨带 chars 时），
          // 播放器 buildKaraokeLines 会优先用 YRC 做逐字高亮
          const localLyrics = await invoke<Lyrics>("get_local_lyric", { path: localPath });
          if (!stillCurrent()) return;
          if (localLyrics && ((localLyrics.lyric && localLyrics.lyric.trim()) || (localLyrics.yrc && localLyrics.yrc.trim()))) {
            hasLyric = true;
            set({ currentLyrics: localLyrics, currentLyricsSongId: song.id });
            // 歌词到位后立刻补推（同上：暂停状态无 timeupdate，手机端等不到）
            notifyLyricsAndOverlays();
          }
        }
        if (!hasLyric) {
          // 链接模式 `.nbmusic`：容器没有字幕轨，歌词只能按保存时的平台身份现取。
          // 以前这里只读同目录/缓存 LRC，链接模式必然空歌词。
          if (song._nbmusicLink) {
            try {
              const platformSong = songFromNbmusicLink(song, song._nbmusicLink);
              const lyrics = await requestSongLyrics(platformSong);
              if (!stillCurrent()) return;
              if (lyrics?.lyric && lyrics.lyric.trim()) {
                hasLyric = true;
                set({ currentLyrics: lyrics, currentLyricsSongId: song.id });
                notifyLyricsAndOverlays();
              }
            } catch (e) {
              console.warn("[Music] 链接模式歌词加载失败:", e);
            }
          }
        }
        if (!stillCurrent()) return;
        if (!hasLyric) {
          set({ currentLyrics: null, currentLyricsSongId: song.id });
          if (get().desktopLyricsVisible) {
            get().emitDesktopLyricsData();
          }
        }
        // 自愈：歌词文件在导入后被新增/删除时，同步歌曲标识并持久化
        if (hasLyric !== !!song._localHasLyric) {
          set((state) => {
            const st = state as { localSongs: Song[]; currentSong: Song | null };
            const nextLocal = st.localSongs.map((s) =>
              s.id === song.id ? { ...s, _localHasLyric: hasLyric } : s
            );
            const cur = st.currentSong;
            // 同步当前播放歌曲的标识：历史导入的歌曲首次播放时也能立即显示歌词面板
            return cur && cur.id === song.id
              ? { localSongs: nextLocal, currentSong: { ...cur, _localHasLyric: hasLyric } }
              : { localSongs: nextLocal };
          });
          try {
            const s = await getStore();
            await s.set("localSongs", get().localSongs.map(serializeLocalSong));
            await s.save();
          } catch (e) {
            console.error("Sync local lyric flag persist failed:", e);
          }
        }
      } catch {
        if (!stillCurrent()) return;
        set({ currentLyrics: null });
        if (get().desktopLyricsVisible) {
          get().emitDesktopLyricsData();
        }
      } finally {
        if (stillCurrent()) set({ loadingLyrics: false });
      }
      return;
    }
    set({ loadingLyrics: true });
    try {
      const lyrics = song.provider === "kugou"
        ? await invoke<Lyrics>("kugou_lyric", {
            hash: song.hash || song.id,
            albumAudioId: song.album_audio_id,
            duration: Math.floor(song.duration / 1000),
          })
        : song.provider === "qqmusic"
        ? await invoke<Lyrics>("qq_lyric", {
            mid: song.mid || song.id,
            id: song.id,
          })
        : song.provider === "migu"
        ? await invoke<Lyrics>("migu_lyric", {
            contentId: song.content_id || song.id,
            copyrightId: song.id,
          })
        : song.provider === "qishui"
        ? await invoke<Lyrics>("qishui_lyric", { id: song.id })
        : await invoke<Lyrics>("music_lyric", { id: song.id });
      if (!stillCurrent()) return;
      set({ currentLyrics: lyrics });
      // 歌词到位后立刻补推一次 SMTC 状态（暂停时无 timeupdate 事件，必须主动推）
      notifyLyricsAndOverlays();
    } catch {
      if (!stillCurrent()) return;
      set({ currentLyrics: null });
      if (get().desktopLyricsVisible) {
        get().emitDesktopLyricsData();
      }
    } finally {
      if (stillCurrent()) set({ loadingLyrics: false });
    }
  },

  requestSaveNbmusic: (song) => {
    if (song.provider === "local" || !song.provider) {
      set({ musicToast: { type: "warning", message: "本地歌曲已是本地文件，无需保存为 .nbmusic" } });
      return;
    }
    set({ nbmusicSaveTarget: song });
  },

  closeNbmusicSaveDialog: () => {
    set({ nbmusicSaveTarget: null });
  },

  savePlatformNbmusic: async (song, mode = "audio") => {
    const state = get();
    set({ nbmusicSaveTarget: null });
    if (song.provider === "local" || !song.provider) {
      set({ musicToast: { type: "warning", message: "本地歌曲已是本地文件，无需保存为 .nbmusic" } });
      return;
    }

    // 先让用户选好落点，取消就不再发起网络请求
    const { save } = await import("@tauri-apps/plugin-dialog");
    const stem = sanitizeFileStem(`${song.name}${song.artist ? ` - ${song.artist}` : ""}`) || "未命名";
    let target: string | null = null;
    try {
      target = await save({
        defaultPath: `${stem}.nbmusic`,
        filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
      });
    } catch (e) {
      console.error("[Music] open save dialog failed:", e);
      set({ musicToast: { type: "error", message: "无法打开保存对话框" } });
      return;
    }
    if (!target) return;

    set({
      musicToast: {
        type: "success",
        message: mode === "link" ? "正在保存在线链接 .nbmusic…" : "正在保存为 .nbmusic…",
      },
    });

    try {
      const result = await savePlatformSongToPath(song, target, mode, {
        quality: state.playbackQuality,
        proxyPort: state.proxyPort,
      });
      const usedLink = result.mode === "link";
      // 字幕是「保存成功但没歌词」的主要坑：明确告诉用户这次到底带没带字幕
      const subtitleNote = usedLink
        ? "（在线链接，不含字幕）"
        : result.cues > 0
        ? `（含字幕 ${result.cues} 行）`
        : "（平台未返回歌词，本次未含字幕）";
      set({
        musicToast: {
          type: !usedLink && result.cues === 0 ? "warning" : "success",
          message: `${usedLink ? "已保存在线链接" : "已保存"}为 .nbmusic${subtitleNote}：${target}`,
        },
      });
    } catch (e) {
      console.error("[Music] savePlatformNbmusic failed:", e);
      set({ musicToast: { type: "error", message: `保存失败：${String(e)}` } });
    }
  },

  requestSavePlaylistNbmusic: (songs, title) => {
    // 本地歌曲已是文件，歌单里只保留在线曲目；全本地时直接提示
    const platform = songs.filter((song) => song.provider && song.provider !== "local");
    if (platform.length === 0) {
      set({ musicToast: { type: "warning", message: "这个歌单里没有可保存的在线歌曲" } });
      return;
    }
    set({ nbmusicPlaylistSaveTarget: { title, songs: platform } });
  },

  closeNbmusicPlaylistSaveDialog: () => {
    set({ nbmusicPlaylistSaveTarget: null });
  },

  cancelNbmusicPlaylistSave: () => {
    playlistSaveAborted = true;
  },

  savePlaylistNbmusic: async (mode) => {
    const state = get();
    const target = state.nbmusicPlaylistSaveTarget;
    if (!target || target.songs.length === 0) return;
    set({ nbmusicPlaylistSaveTarget: null });

    const { save } = await import("@tauri-apps/plugin-dialog");
    const stem = sanitizeFileStem(target.title || "未命名歌单") || "未命名歌单";
    let output: string | null = null;
    try {
      output = await save({
        defaultPath: `${stem}.nbmusic`,
        filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
      });
    } catch (e) {
      console.error("[Music] open playlist save dialog failed:", e);
      set({ musicToast: { type: "error", message: "无法打开保存对话框" } });
      return;
    }
    if (!output) return;

    playlistSaveAborted = false;
    const total = target.songs.length;
    set({
      nbmusicPlaylistSaveProgress: {
        done: 0,
        total,
        current: target.songs[0]?.name ?? "",
        linked: 0,
        failed: 0,
      },
    });

    let workDir = "";
    const files: string[] = [];
    let linked = 0;
    let failed = 0;
    const failures: string[] = [];
    try {
      workDir = await invoke<string>("nbmusic_temp_dir", { prefix: "playlist" });
      for (let index = 0; index < total; index += 1) {
        if (playlistSaveAborted) break;
        const song = target.songs[index];
        set({
          nbmusicPlaylistSaveProgress: { done: index, total, current: song.name, linked, failed },
        });
        const file = await join(workDir, `${String(index + 1).padStart(3, "0")}.nbmusic`);
        try {
          const result = await savePlatformSongToPath(song, file, mode, {
            quality: state.playbackQuality,
            proxyPort: state.proxyPort,
            // 链接模式不必逐首验证能否取流：VIP / 无版权曲目本来就取不到
            skipPlayableCheck: mode === "link",
            // 完整模式遇到 VIP / 下架自动降级为链接，保证歌单不缺口
            fallbackToLink: mode === "audio",
          });
          files.push(file);
          if (result.mode === "link") linked += 1;
        } catch (e) {
          failed += 1;
          failures.push(`${song.name}：${String(e)}`);
          console.warn("[Music] 歌单保存跳过一首", song.name, e);
        }
      }

      if (playlistSaveAborted) {
        set({ musicToast: { type: "warning", message: "已取消歌单保存" } });
        return;
      }
      if (files.length === 0) {
        set({
          musicToast: {
            type: "error",
            message: `歌单保存失败：${failures[0] ?? "没有可保存的歌曲"}`,
          },
        });
        return;
      }

      const result = await invoke<{ outputPath: string; size: number }>("assemble_nbmusic_playlist", {
        paths: files,
        output,
        title: target.title || undefined,
      });
      const linkedNote = linked > 0 ? `，其中 ${linked} 首为在线链接` : "";
      const failedNote = failed > 0 ? `，${failed} 首跳过` : "";
      set({
        musicToast: {
          type: failed > 0 ? "warning" : "success",
          message: `已保存歌单 ${files.length} 首${linkedNote}${failedNote}：${result.outputPath}`,
        },
      });
    } catch (e) {
      console.error("[Music] savePlaylistNbmusic failed:", e);
      set({ musicToast: { type: "error", message: `歌单保存失败：${String(e)}` } });
    } finally {
      set({ nbmusicPlaylistSaveProgress: null });
      if (workDir) {
        void invoke("nbmusic_temp_cleanup", { path: workDir }).catch((e) => {
          console.warn("[Music] 清理歌单临时目录失败", e);
        });
      }
    }
  },

  loadComments: async (songId, page = 1) => {
    const mySeq = ++commentsReqSeq;
    set({ loadingComments: true, commentError: "" });
    try {
      const result = await invoke<CommentPage>("music_song_comments", { id: songId, page, pageSize: 20 });
      if (mySeq !== commentsReqSeq) return;
      // 分页时追加到已有列表（跳过已加载的 id），第一页直接替换
      set((state) => {
        if (page === 1 || !state.currentComments) {
          return { currentComments: result, loadingComments: false };
        }
        const seen = new Set(state.currentComments.comments.map((c) => c.comment_id));
        const merged = [...state.currentComments.comments, ...result.comments.filter((c) => !seen.has(c.comment_id))];
        return {
          currentComments: { ...result, comments: merged, hot_comments: state.currentComments.hot_comments },
          loadingComments: false,
        };
      });
    } catch (e) {
      if (mySeq !== commentsReqSeq) return;
      console.error("[Music] loadComments failed:", e);
      set({ loadingComments: false, commentError: String(e) || "加载评论失败" });
    }
  },

  sendComment: async (songId, content) => {
    const trimmed = content.trim();
    if (!trimmed) return false;
    set({ sendingComment: true });
    try {
      await invoke("music_send_comment", { id: songId, content: trimmed });
      // 发送成功后刷新第一页，让新评论出现在列表
      await get().loadComments(songId, 1);
      return true;
    } catch (e) {
      console.error("[Music] sendComment failed:", e);
      return false;
    } finally {
      set({ sendingComment: false });
    }
  },

  clearComments: () => {
    // 使在途评论请求失效，避免切歌后旧响应把旧歌评论写回。
    commentsReqSeq++;
    set({ currentComments: null });
  },

  loadRecommendations: async () => {
    try {
      const provider = get().playbackSource;
      if (provider === "kugou" || provider === "qqmusic") {
        // 酷狗/QQ 不显示推荐歌单 (QQ 推荐歌单接口受限, 与酷狗一致只显示榜单)
        set({ recommendations: [], recommendSongs: [], dailyRecommendPlaylists: [] });
      } else if (provider === "qishui") {
        // 汽水无推荐歌单接口：右侧面板改由「听歌模式」承担
        set({ recommendations: [], recommendSongs: [], dailyRecommendPlaylists: [] });
      } else if (provider === "migu") {
        // 咪咕: 歌单广场推荐 (填入 dailyRecommendPlaylists 由推荐区渲染)
        const playlists = await invoke<Playlist[]>("migu_recommend_playlists").catch(() => []);
        set({ recommendations: [], recommendSongs: [], dailyRecommendPlaylists: playlists });
      } else {
        const [songs, dailyPlaylists] = await Promise.all([
          invoke<Song[]>("music_recommend_songs").catch(() => []),
          invoke<Playlist[]>("music_recommend_resource").catch(() => []),
        ]);
        set({ recommendations: [], recommendSongs: songs, dailyRecommendPlaylists: dailyPlaylists });
      }
    } catch {
      // ignore
    }
  },

  loadOfficialCharts: async () => {
    // 酷狗平台: 加载酷狗官方排行榜
    if (get().playbackSource === "kugou") {
      try {
        const charts = await invoke<Playlist[]>("kugou_rank_list").catch(() => []);
        set({ officialCharts: charts });
        // 持久化缓存
        try {
          const s = await getStore();
          await s.set("officialCharts", charts);
          await s.save();
        } catch {}
      } catch {
        set({ officialCharts: [] });
      }
      return;
    }
    // QQ 音乐: 使用预设榜单 (榜单列表接口已失效, 后端返回实测可用的 topid)
    if (get().playbackSource === "qqmusic") {
      try {
        const charts = await invoke<Playlist[]>("qq_rank_list").catch(() => []);
        set({ officialCharts: charts });
        // 持久化缓存
        try {
          const s = await getStore();
          await s.set("officialCharts", charts);
          await s.save();
        } catch {}
      } catch {
        set({ officialCharts: [] });
      }
      return;
    }
    // 咪咕: 三个内置榜单 (热歌/新歌/原创)
    if (get().playbackSource === "migu") {
      try {
        const charts = await invoke<Playlist[]>("migu_rank_list").catch(() => []);
        set({ officialCharts: charts });
        try {
          const s = await getStore();
          await s.set("officialCharts", charts);
          await s.save();
        } catch {}
      } catch {
        set({ officialCharts: [] });
      }
      return;
    }
    const chartIds = [
      "3778678",      // 热歌榜
      "19723756",     // 飙升榜
      "3779629",      // 新歌榜
      "2884035",      // 原创榜
      "112504",       // 抖音排行榜
      "6723173524",   // 网络热歌榜
      "5453912201",   // VIP热歌榜
      "6886768100",   // 中文DJ榜
      "1978921795",   // 电音榜
      "2809513713",   // 说唱榜
      "71384707",     // 古典榜
    ];
    const chartNames = [
      "热歌榜", "飙升榜", "新歌榜", "原创榜",
      "抖音排行榜", "网络热歌榜", "VIP热歌榜", "中文DJ榜",
      "电音榜", "说唱榜", "古典榜",
    ];
    try {
      const results = await Promise.all(
        chartIds.map((id) =>
          invoke<Playlist>("music_playlist_detail", { id })
            .catch(() => ({
              provider: "netease" as const,
              id,
              name: chartNames[chartIds.indexOf(id)] || "",
              cover: "",
              track_count: 0,
              creator: "网易云音乐",
              subscribed: false,
            }))
        )
      );
      set({ officialCharts: results });
      // 持久化缓存
      try {
        const s = await getStore();
        await s.set("officialCharts", results);
        await s.save();
      } catch {}
    } catch {}
  },

  togglePlaylistSubscribe: async (playlistId, currentSubscribed) => {
    const newSubscribed = !currentSubscribed;
    try {
      await invoke("music_playlist_subscribe", { id: playlistId, subscribe: newSubscribed });
      // 刷新我的歌单列表
      await get().loadUserPlaylists();
      // 获取已收藏的歌单 ID 集合，同步到所有列表
      const subscribedIds = new Set(get().userPlaylists.filter((pl) => pl.subscribed).map((pl) => pl.id));
      set((state) => ({
        playlistSearchResults: state.playlistSearchResults.map((pl) =>
          ({ ...pl, subscribed: subscribedIds.has(pl.id) })
        ),
        recommendations: state.recommendations.map((pl) =>
          ({ ...pl, subscribed: subscribedIds.has(pl.id) })
        ),
        dailyRecommendPlaylists: state.dailyRecommendPlaylists.map((pl) =>
          ({ ...pl, subscribed: subscribedIds.has(pl.id) })
        ),
        officialCharts: state.officialCharts.map((pl) =>
          ({ ...pl, subscribed: subscribedIds.has(pl.id) })
        ),
        leftPlaylistMeta: state.leftPlaylistMeta?.id === playlistId
          ? { ...state.leftPlaylistMeta, subscribed: newSubscribed } : state.leftPlaylistMeta,
        rightPlaylistMeta: state.rightPlaylistMeta?.id === playlistId
          ? { ...state.rightPlaylistMeta, subscribed: newSubscribed } : state.rightPlaylistMeta,
      }));
    } catch (e) {
      console.error("Playlist subscribe failed:", e);
    }
  },
}));

// ═══════════════════════════════════════════════════════════
// 歌曲过渡（song-transition.ts）宿主接线
// ═══════════════════════════════════════════════════════════

/** 为智能混音预解析下一首的音频地址（与 playSong 相同的取址 + 代理逻辑） */
async function resolveTransitionUrl(song: Song): Promise<string | null> {
  const st = useMusicStore.getState();
  try {
    if (song.provider === "local") {
      const p = song._localPlayPath || song._localPath || song.hash;
      if (!p || /\.nbmusic$/i.test(p)) return null;
      return convertFileSrc(p);
    }
    const result = await requestSongUrl(song, st.playbackQuality);
    if (result?.playable && result.url) {
      return result.url.startsWith("file://")
        ? result.url
        : await getProxyAudioUrl(result.url, st.proxyPort);
    }
  } catch (e) {
    console.warn("[transition] 解析下一首地址失败:", e);
  }
  return null;
}

setTransitionHost({
  getAudio: () => useMusicStore.getState().audioRef,
  getVolume: () => useMusicStore.getState().volume,
  getPlayback: () => {
    const s = useMusicStore.getState();
    return {
      currentSong: s.currentSong,
      playQueue: s.playQueue,
      currentIndex: s.currentIndex,
      playMode: s.playMode,
      heartbeatQueue: s.heartbeatQueue,
      currentLyrics: s.currentLyrics,
      qishuiFeed: !!(s.qishuiFeedSession && s.playbackSource === "qishui"),
    };
  },
  playNext: (song, fadeInSec, startAtSec) => {
    void useMusicStore.getState().playSong(song, undefined, {
      transitionFadeIn: fadeInSec,
      startAt: startAtSec > 0 ? startAtSec : undefined,
    });
  },
  resolveUrl: resolveTransitionUrl,
});
