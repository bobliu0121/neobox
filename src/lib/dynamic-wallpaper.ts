import { invoke } from "@tauri-apps/api/core";

/**
 * 壁纸子系统前端 API 封装。
 * 后端底层实现改编自幻梦桌面 LivePaper（Apache-2.0），NeoBox 中：
 * - 静态图片 / GIF / 视频 / HTML 全部由桌面层壁纸窗口渲染（不写系统静态壁纸）
 * - 每块屏幕一个独立窗口，按物理像素摆位，支持混合 DPI
 * - 支持全屏暂停、锁屏/熄屏暂停、手动暂停、每屏独立定时切换
 */

/** 壁纸媒体类型（静态图片与 GIF 统一为 image，由 <img> 渲染） */
export type WallpaperKind = "image" | "video" | "html";

/** 屏幕信息 */
export interface ScreenInfo {
  label: string;
  name: string;
  /** 物理像素宽度 */
  width: number;
  /** 物理像素高度 */
  height: number;
  /** 该屏当前壁纸路径（无壁纸为 null） */
  wallpaperPath: string | null;
}

/** 批量应用 / 清除的结果 */
export interface BatchOutcome {
  /** 因启用定时切换而被跳过的屏幕 label */
  skippedTimed: string[];
}

/** 某屏壁纸窗口拉取到的媒体信息 */
export interface MediaInfo {
  path: string;
  kind: WallpaperKind;
  /** HTML 壁纸的本地静态服务地址 */
  url?: string;
  fullscreenPaused: boolean;
  userPaused: boolean;
  mouse: boolean;
  keyboard: boolean;
  audio: boolean;
}

/** HTML 壁纸交互设置 */
export interface HtmlInteraction {
  mouse: boolean;
  keyboard: boolean;
  audio: boolean;
}

/** 壁纸模块设置（wallpaper_settings.json） */
export interface WallpaperSettings {
  fullscreenPause: boolean;
  wallpaperAssignments: Record<string, string>;
  htmlInteraction: HtmlInteraction;
}

/** 定时切换素材条目 */
export interface TimedItem {
  path: string;
  /** 整点时刻 0-23（mode=0 使用） */
  hour?: number;
}

/** 定时模式：0 = 整点时刻表，1 = 间隔轮换 */
export const TIMED_MODE_HOUR = 0;
export const TIMED_MODE_INTERVAL = 1;

/** 间隔轮换可选的分钟数 */
export const TIMED_INTERVAL_OPTIONS = [5, 10, 15, 30, 60, 120] as const;

/** 单块屏幕的定时规则 */
export interface ScreenRule {
  enabled: boolean;
  mode: number;
  intervalMin: number;
  items: TimedItem[];
}

/** timed.json 全文 */
export interface TimedFile {
  version: number;
  screens: Record<string, ScreenRule>;
}

/** AV1 解码诊断结果 */
export interface Av1Diagnosis {
  isAv1: boolean;
  decoderAvailable: boolean;
  needsExtension: boolean;
}

/** 转码进度事件 */
export interface TranscodeProgress {
  path: string;
  percent: number;
}

/** 转码完成事件 */
export interface TranscodeDone {
  path: string;
  ok: boolean;
  cancelled: boolean;
  error?: string | null;
}

/** 定时切换通知事件 */
export interface TimedNotice {
  label: string;
  reason: string;
}

/** 根据扩展名判断是否可作为壁纸以及渲染类型（与后端 gallery.rs 保持一致）。 */
export function wallpaperKindOf(path: string): WallpaperKind | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "html" || ext === "htm") return "html";
  if (["mp4", "webm", "mov", "mkv", "avi", "m4v"].includes(ext)) return "video";
  if (["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff", "jfif"].includes(ext)) {
    return "image";
  }
  return null;
}

/** 兼容旧调用：动态壁纸判断（gif/html/video） */
export function dynamicWallpaperKind(path: string): "gif" | "html" | "video" | null {
  const kind = wallpaperKindOf(path);
  if (kind === "html") return "html";
  if (kind === "video") return "video";
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "gif") return "gif";
  return null;
}

/* ------------------------------- 屏幕与媒体 ------------------------------- */

/** 列出所有显示器及其当前壁纸状态 */
export function getScreens(): Promise<ScreenInfo[]> {
  return invoke<ScreenInfo[]>("get_screens");
}

/**
 * 在指定屏幕上应用壁纸（label 省略 = 应用到全部屏幕）。
 * 静态图片 / GIF / 视频 / HTML 统一走桌面层窗口渲染。
 */
export function setWallpaperOn(path: string, label?: string | null): Promise<BatchOutcome> {
  return invoke<BatchOutcome>("set_wallpaper_on", { path, label: label ?? null });
}

/** 清除指定屏幕的壁纸（label 省略 = 清除全部非定时屏幕），恢复系统静态壁纸 */
export function unsetWallpaperOn(label?: string | null): Promise<BatchOutcome> {
  return invoke<BatchOutcome>("unset_wallpaper_on", { label: label ?? null });
}

/** 清除全部非定时屏幕的壁纸 */
export function unsetWallpaper(): Promise<BatchOutcome> {
  return invoke<BatchOutcome>("unset_wallpaper");
}

/** 壁纸窗口拉取自己正在显示的媒体（页面挂载时调用） */
export function getWallpaperMedia(label: string): Promise<MediaInfo | null> {
  return invoke<MediaInfo | null>("get_wallpaper_media", { label });
}

/** 最近一次挂载失败的原因（启动恢复失败时用于红字提示） */
export function getLastAttachError(): Promise<string | null> {
  return invoke<string | null>("get_last_attach_error");
}

/* --------------------------------- 暂停 ---------------------------------- */

/** 是否处于用户手动暂停 */
export function getUserPaused(): Promise<boolean> {
  return invoke<boolean>("get_user_paused");
}

/** 切换用户手动暂停（广播给所有壁纸窗口） */
export function setUserPaused(paused: boolean): Promise<void> {
  return invoke("set_user_paused", { paused });
}

/* --------------------------------- 设置 ---------------------------------- */

export function getWallpaperSettings(): Promise<WallpaperSettings> {
  return invoke<WallpaperSettings>("get_wallpaper_settings");
}

/** 全屏应用占满某屏工作区时是否暂停该屏壁纸 */
export function setFullscreenPause(enabled: boolean): Promise<void> {
  return invoke("set_fullscreen_pause", { enabled });
}

/* ------------------------------ HTML 交互 -------------------------------- */

export function getHtmlInteraction(): Promise<HtmlInteraction> {
  return invoke<HtmlInteraction>("get_html_interaction");
}

export function setHtmlInteraction(value: HtmlInteraction): Promise<HtmlInteraction> {
  return invoke<HtmlInteraction>("set_html_interaction", {
    mouse: value.mouse,
    keyboard: value.keyboard,
    audio: value.audio,
  });
}

export function setWallpaperInteractive(
  label: string | null,
  mouse: boolean,
  keyboard: boolean,
): Promise<void> {
  return invoke("set_wallpaper_interactive", { label, mouse, keyboard });
}

/* -------------------------------- 定时切换 ------------------------------- */

export function getTimedRules(): Promise<TimedFile> {
  return invoke<TimedFile>("get_timed_rules");
}

/** 整份保存定时规则（后端会校验启用中的规则） */
export function setTimedRules(rules: TimedFile): Promise<void> {
  return invoke("set_timed_rules", { rules });
}

/* --------------------------------- 视频 ---------------------------------- */

/**
 * 后端用 Media Foundation 解码抓帧生成视频封面（480px JPEG，落盘缓存），
 * 返回封面文件绝对路径；图片 / GIF 直接使用原图（convertFileSrc），无需调用。
 * attempt：重新生成次数（用于轮换采样点）；retry：忽略已有缓存强制重算。
 */
export function getWallpaperVideoThumbnail(
  path: string,
  options?: { attempt?: number; retry?: boolean },
): Promise<string> {
  return invoke<string>("get_wallpaper_video_thumbnail", {
    path,
    attempt: options?.attempt ?? 0,
    retry: options?.retry ?? false,
  });
}

/** 兼容旧接口：图片 / GIF 直接使用原图，此命令原样返回传入路径 */
export function getWallpaperThumbnails(paths: string[]): Promise<string[]> {
  return invoke<string[]>("get_wallpaper_thumbnails", { paths });
}

/** 扫描壁纸文件夹（支持图片 / GIF / 视频 / HTML），返回绝对路径列表 */
export function scanWallpaperFolder(dir: string, recursive?: boolean): Promise<string[]> {
  return invoke<string[]>("scan_wallpaper_folder", { dir, recursive: recursive ?? false });
}

/** 保存图片编辑结果（dataURL 覆盖 / 另存为指定路径） */
export function saveWallpaperEdit(path: string, dataUrl: string): Promise<void> {
  return invoke("save_wallpaper_edit", { path, dataUrl });
}

/* ---------------------------- 视频优化 / 一键修复 ------------------------- */

/**
 * 开始视频优化 / 一键修复。
 * 目标规格传 0 表示保持原始：一键修复 = 全部传 0（按原始规格重编码修复异常素材）。
 */
export function optimizeStart(options: {
  path: string;
  targetWidth?: number;
  targetHeight?: number;
  fpsNum?: number;
  fpsDen?: number;
}): Promise<void> {
  return invoke("optimize_start", {
    path: options.path,
    targetWidth: options.targetWidth ?? 0,
    targetHeight: options.targetHeight ?? 0,
    fpsNum: options.fpsNum ?? 0,
    fpsDen: options.fpsDen ?? 0,
  });
}

export function optimizeCancel(): Promise<void> {
  return invoke("optimize_cancel");
}

/** 备份目录（优化 / 修复前的原件存放处） */
export function getBackupDir(): Promise<string> {
  return invoke<string>("get_backup_dir");
}

/** 在资源管理器中打开目录 */
export function openPathInExplorer(path: string): Promise<void> {
  return invoke("open_path_in_explorer", { path });
}

export function openUrlInBrowser(url: string): Promise<void> {
  return invoke("open_url_in_browser", { url });
}

/* ----------------------------- AV1 解码引导 ------------------------------- */

/** 诊断指定视频是否受 AV1 解码器缺失影响（内置 AV1 探针实测） */
export function diagnoseAv1(path: string): Promise<Av1Diagnosis> {
  return invoke<Av1Diagnosis>("diagnose_av1", { path });
}

/** 打开 Microsoft Store 的 AV1 视频扩展详情页 */
export function openAv1ExtensionStore(): Promise<void> {
  return invoke("open_av1_extension_store");
}

/** 用浏览器打开 AV1 扩展的商店网页（兜底入口） */
export function openAv1ExtensionPage(): Promise<void> {
  return invoke("open_av1_extension_page");
}

/* --------------------------------- 事件名 -------------------------------- */

export const WALLPAPER_EVENTS = {
  media: "wallpaper:media",
  clear: "wallpaper:clear",
  fullscreen: "wallpaper:fullscreen",
  userPaused: "wallpaper:user-paused",
  interaction: "wallpaper:interaction",
  screensChanged: "wallpaper:screens-changed",
  attachError: "wallpaper:attach-error",
  timedNotice: "timed:notice",
  transcodeProgress: "transcode:progress",
  transcodeDone: "transcode:done",
} as const;