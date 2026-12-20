/**
 * 歌曲过渡（移植自 cloudy 的 internal/player/transition.go / gapless.go / automix.go）。
 *
 * cloudy 在解码端用双解码器 + deck 增益曲线做帧级交叉淡化；NeoBox 播放端是单个
 * WebView2 <audio>，这里用「主 <audio> + 临时尾音 <audio>」实现同样的听感：
 *   - 到达衔接点（at）时，把正在播的旧歌从当前位置复制到隐藏的尾音元素继续播放，
 *     走 Web Audio 独立增益按等功率 cos 曲线淡出（并带上当前响度均衡增益）；
 *   - 主 <audio> 立刻切到下一首，播放开始时音量按等功率 sin 曲线从 0 淡入。
 * 两路合成即等功率交叉淡化：任一时刻两首合计响度与单首相当。
 *
 * 三种模式（同 cloudy 设置 → 歌曲过渡）：
 *   - 关闭：一首放完再放下一首；
 *   - 淡入淡出：在歌尾前 fadeSec 秒开始交叉，时长 1/2/3/5/8 秒可选；
 *     受 cloudy fadeRoom 限制：不超过任一首的四分之一，短于 0.8 秒则不做。
 *   - 智能混音：离线分析当前歌结尾 30 秒 + 下一首开头 20 秒的 50 ms RMS 包络
 *     （完全移植 cloudy 的 readEnvelope / endOf / startOf），按 cloudy 的规则决定：
 *       下一首一开头就是满的 → 快速叠化；尾音渐弱 + 下一首有前奏 → 从尾音里托起；
 *       自身在渐弱 / 两首相叠 → 均匀叠化；
 *     去掉尾部静音，不盖住最后一句歌词（按最后一行歌词时间约束），
 *     专辑里连着的两首只去掉静音（200 ms 硬重叠，并从下一首前导静音之后起播）。
 * 与 cloudy 的差异（受 WebView2 单 <audio> 架构限制）：
 *   - 未做鼓点/小节网格对齐、变速过渡（tempo stretch/glide）、回声 throw 与 stems 分轨；
 *   - 具体衔接风格在听感上统一为等功率叠化，仅时长与起点按上面的规则决定。
 */
import { useSyncExternalStore } from "react";
import type { Lyrics, Song } from "@/types/music";
import { parseLrc } from "@/lib/music-utils";
import { getAudioContext, peekOutputGain } from "@/lib/audio-spectrum";

export type TransitionMode = "off" | "fade" | "smart";

export interface TransitionSettings {
  mode: TransitionMode;
  fadeSec: number;
}

export const CROSSFADE_CHOICES = [1, 2, 3, 5, 8];

// ── cloudy 常量 ──
const PLAIN_FADE = 3; // 未测出时的均匀淡入淡出
const HARD_OVERLAP = 0.2; // 200 ms
const LEAST_MIX = 0.8; // 短于 0.8 秒不算衔接
const LEAST_FADE = 0.8;
const SMART_LEAST = 60; // 2 * endWindow，短于此不测
const END_WINDOW = 30;
const START_WINDOW = 20;
const ENV_STEP = 0.05;
const SILENT_DB = -60;
const LEAST_BODY = -45;
const EDGE_SPAN = 4;
const SLOPE_SPAN = 8;
const HOT_DB = 4;
const HOT_RISE = 0.15;
const DEFAULT_OVERLAP = 5;
const MOST_MIX = 25;
const FADE_OUT_SLOPE = -1.5;
const INTRO_LEAD = 0.3;
const STEP_CEILING = 12;
const STEP_SCALE = 0.4;
const MAX_TAIL = 10;
const ENTRY_MARGIN = 0.1;

const LS_KEY = "neobox.transition.v1";

function loadSettings(): TransitionSettings {
  const s: TransitionSettings = { mode: "off", fadeSec: 3 };
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return s;
    const o = JSON.parse(raw) as Partial<TransitionSettings>;
    if (o.mode === "fade" || o.mode === "smart" || o.mode === "off") s.mode = o.mode;
    if (typeof o.fadeSec === "number" && CROSSFADE_CHOICES.includes(o.fadeSec)) s.fadeSec = o.fadeSec;
  } catch {
    /* ignore */
  }
  return s;
}

let settings: TransitionSettings = typeof window !== "undefined" ? loadSettings() : { mode: "off", fadeSec: 3 };
let settingsSnapshot: TransitionSettings = { ...settings };
const settingsListeners = new Set<() => void>();

export function getTransitionSettings(): TransitionSettings {
  return settingsSnapshot;
}

export function subscribeTransitionSettings(cb: () => void): () => void {
  settingsListeners.add(cb);
  return () => {
    settingsListeners.delete(cb);
  };
}

export function useTransitionSettings(): TransitionSettings {
  return useSyncExternalStore(subscribeTransitionSettings, getTransitionSettings, getTransitionSettings);
}

function saveSettings(): void {
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
  settingsSnapshot = { ...settings };
  for (const cb of settingsListeners) {
    try {
      cb();
    } catch {
      /* ignore */
    }
  }
}

export function setTransitionMode(mode: TransitionMode): void {
  if (settings.mode === mode) return;
  settings.mode = mode;
  saveSettings();
  firedKey = "";
  if (mode === "smart") scheduleSmartAnalysis();
}

export function setCrossfadeSec(sec: number): void {
  if (!CROSSFADE_CHOICES.includes(sec) || settings.fadeSec === sec) return;
  settings.fadeSec = sec;
  saveSettings();
}

// ───────────────────────── 宿主（由 music-store 注册，避免循环依赖） ─────────────────────────

export interface TransitionHost {
  getAudio: () => HTMLAudioElement | null;
  getVolume: () => number;
  getPlayback: () => {
    currentSong: Song | null;
    playQueue: Song[];
    currentIndex: number;
    playMode: string;
    heartbeatQueue: Song[];
    currentLyrics: Lyrics | null;
    /** 汽水听歌模式：一批播完由 loadMoreQishuiFeed 续下一批，不能在队尾硬循环 */
    qishuiFeed?: boolean;
  };
  /** 调 playSong(next, undefined, { transitionFadeIn, startAt }) */
  playNext: (song: Song, fadeInSec: number, startAtSec: number) => void;
  /** 预解析下一首的音频 URL（智能分析开头用） */
  resolveUrl: (song: Song) => Promise<string | null>;
}

let host: TransitionHost | null = null;

export function setTransitionHost(h: TransitionHost): void {
  host = h;
  bindAudio(h.getAudio());
}

// ───────────────────────── 运行时状态 ─────────────────────────

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
}

function songKey(song: Song | null | undefined): string {
  if (!song) return "";
  if (song.provider === "local") {
    const path = (song._localPlayPath || song._localPath || song.hash || "").toLowerCase();
    return `f${path}|${song.id || ""}`;
  }
  return `${song.provider}:${song.id}`;
}

function nextOnAlbum(cur: Song, next: Song): boolean {
  return (
    cur.provider === next.provider &&
    !!cur.album_id &&
    !!next.album_id &&
    cur.album_id === next.album_id
  );
}

/** cloudy fadeRoom：不超过任一首的四分之一，剩不到 0.8 秒则不做 */
function fadeRoom(d: number, outLen: number, inLen: number): number {
  if (outLen > 0) d = Math.min(d, outLen / 4);
  if (inLen > 0) d = Math.min(d, inLen / 4);
  if (d < LEAST_FADE) return 0;
  return d;
}

function peekNextSong(pb: ReturnType<TransitionHost["getPlayback"]>): Song | null {
  const { currentSong, playQueue, currentIndex, playMode, heartbeatQueue } = pb;
  if (!currentSong || playQueue.length === 0) return null;
  if (playMode === "one") return null;
  let next: Song | undefined;
  if (playMode === "heartbeat") {
    next = heartbeatQueue[0] ?? playQueue[Math.floor(Math.random() * playQueue.length)];
  } else if (playMode === "shuffle") {
    if (playQueue.length > 1 && currentIndex >= 0) {
      let idx = Math.floor(Math.random() * (playQueue.length - 1));
      if (idx >= currentIndex) idx += 1;
      next = playQueue[idx];
    } else {
      next = playQueue[0];
    }
  } else {
    let idx = currentIndex + 1;
    if (idx >= playQueue.length) {
      if (pb.qishuiFeed) return null;
      idx = 0;
    }
    next = playQueue[idx];
  }
  if (!next) return null;
  if (next.provider === currentSong.provider && next.id === currentSong.id) return null;
  return next;
}

// ── 尾音元素 ──

interface Tail {
  el: HTMLAudioElement;
  gain: GainNode | null;
  source: MediaElementAudioSourceNode | null;
  normGain: number;
  startVol: number;
  sec: number;
  t0: number;
  timer: number | null;
  done: boolean;
  onEnded: (() => void) | null;
}

let tail: Tail | null = null;

function endTail(t: Tail): void {
  if (t.done) return;
  t.done = true;
  if (t.timer != null) {
    window.clearInterval(t.timer);
    t.timer = null;
  }
  if (t.onEnded) {
    try {
      t.el.removeEventListener("ended", t.onEnded);
    } catch {
      /* ignore */
    }
  }
  try {
    t.el.pause();
    t.el.removeAttribute("src");
    t.el.load();
  } catch {
    /* ignore */
  }
  try {
    t.source?.disconnect();
    t.gain?.disconnect();
  } catch {
    /* ignore */
  }
  if (tail === t) tail = null;
}

export function stopTail(): void {
  if (tail) endTail(tail);
}

function startTail(primary: HTMLAudioElement, fadeSec: number): void {
  stopTail();
  const url = primary.currentSrc || primary.src;
  if (!url) return;
  const pos = primary.currentTime;
  const el = new Audio();
  el.crossOrigin = "anonymous";
  el.preload = "auto";
  el.src = url;
  try {
    el.currentTime = pos;
  } catch {
    /* ignore */
  }
  const userVol = clamp01(primary.volume);
  let ctx: AudioContext | null = null;
  let gain: GainNode | null = null;
  let source: MediaElementAudioSourceNode | null = null;
  let normGain = 1;
  try {
    const out = peekOutputGain(primary);
    if (out) normGain = out.gain.value > 0 ? out.gain.value : 1;
  } catch {
    /* ignore */
  }
  try {
    const c = getAudioContext();
    if (c && c.state === "running") {
      source = c.createMediaElementSource(el);
      gain = c.createGain();
      gain.gain.value = normGain;
      source.connect(gain);
      gain.connect(c.destination);
      ctx = c;
    }
  } catch (e) {
    console.warn("[transition] 尾音接入 WebAudio 失败，退回原生音量淡出:", e);
    try {
      source?.disconnect();
      gain?.disconnect();
    } catch {
      /* ignore */
    }
    source = null;
    gain = null;
    ctx = null;
  }
  // WebAudio 下元素音量兜底用户音量；无 WebAudio 时把均衡增益乘进元素音量
  el.volume = clamp01(gain ? userVol : userVol * normGain);

  const t: Tail = {
    el,
    gain,
    source,
    normGain,
    startVol: userVol,
    sec: Math.max(0.05, fadeSec),
    t0: performance.now(),
    timer: null,
    done: false,
    onEnded: null,
  };
  const onEnded = () => endTail(t);
  t.onEnded = onEnded;
  el.addEventListener("ended", onEnded);
  // 个别流在 READY 前设置 currentTime 不生效，元数据就绪后补一次
  el.addEventListener(
    "loadedmetadata",
    () => {
      if (!t.done && Math.abs(el.currentTime - pos) > 0.75 && el.currentTime < 1) {
        try {
          el.currentTime = pos;
        } catch {
          /* ignore */
        }
      }
    },
    { once: true }
  );
  tail = t;
  el.play().catch(() => endTail(t));

  t.timer = window.setInterval(() => {
    if (t.done) return;
    const u = Math.min(1, (performance.now() - t.t0) / (t.sec * 1000));
    const curve = Math.cos((u * Math.PI) / 2); // cloudy powerOut
    const curVol = host ? host.getVolume() : t.startVol;
    if (t.gain) {
      t.el.volume = clamp01(curVol);
      t.gain.gain.value = t.normGain * curve;
    } else {
      t.el.volume = clamp01(curVol * t.normGain * curve);
    }
    if (u >= 1) endTail(t);
  }, 30);
  void ctx;
}

// ── 主 <audio> 淡入 ──

let pendingMainFadeSec = 0;
let mainFadeTimer: number | null = null;
let mainFadeAudio: HTMLAudioElement | null = null;
let mainFadeSeq = 0;

/** 本次切歌是否处于交叉淡化（主音频需要从 0 淡入）；供 store 在设音量时判断 */
export function hasPendingMainFade(): boolean {
  return pendingMainFadeSec > 0.02;
}

function startMainFade(audio: HTMLAudioElement, sec: number): void {
  cancelMainFade();
  if (!(sec > 0.03)) return;
  const seq = ++mainFadeSeq;
  const t0 = performance.now();
  audio.volume = 0;
  mainFadeAudio = audio;
  mainFadeTimer = window.setInterval(() => {
    if (seq !== mainFadeSeq) return;
    const u = Math.min(1, (performance.now() - t0) / (sec * 1000));
    const vol = host ? host.getVolume() : 1;
    audio.volume = clamp01(vol * Math.sin((u * Math.PI) / 2)); // cloudy powerIn
    if (u >= 1) {
      if (mainFadeTimer != null) window.clearInterval(mainFadeTimer);
      mainFadeTimer = null;
      mainFadeAudio = null;
      audio.volume = clamp01(vol);
    }
  }, 30);
}

function cancelMainFade(): void {
  mainFadeSeq++;
  if (mainFadeTimer != null) {
    window.clearInterval(mainFadeTimer);
    mainFadeTimer = null;
  }
  if (mainFadeAudio) {
    const a = mainFadeAudio;
    mainFadeAudio = null;
    try {
      if (host) a.volume = clamp01(host.getVolume());
    } catch {
      /* ignore */
    }
  }
}

// ── 定时器 / 事件 ──

let timer: number | null = null;
let boundAudio: HTMLAudioElement | null = null;
let boundTrackKey = "";
let firedKey = "";
let analyzeTimer: number | null = null;
let analyzeCtrl: AbortController | null = null;
const watchedAudios = new WeakSet<HTMLAudioElement>();

function clearTimer(): void {
  if (timer != null) {
    window.clearInterval(timer);
    timer = null;
  }
}

function ensureTimer(): void {
  if (timer == null) timer = window.setInterval(tick, 50);
}

function currentTrackKey(): string {
  if (!host) return "";
  const a = host.getAudio();
  const pb = host.getPlayback();
  if (!a || !pb.currentSong) return "";
  const d = Number.isFinite(a.duration) ? a.duration : 0;
  return `${songKey(pb.currentSong)}|${d.toFixed(2)}`;
}

function bindAudio(audio: HTMLAudioElement | null): void {
  if (!audio || watchedAudios.has(audio)) {
    if (audio) boundAudio = audio;
    return;
  }
  watchedAudios.add(audio);
  boundAudio = audio;
  audio.addEventListener("playing", () => {
    if (pendingMainFadeSec > 0.02) {
      const sec = pendingMainFadeSec;
      pendingMainFadeSec = 0;
      startMainFade(audio, sec);
    }
    const tk = currentTrackKey();
    if (tk && tk !== boundTrackKey) {
      boundTrackKey = tk;
      firedKey = "";
      scheduleSmartAnalysis();
    }
    ensureTimer();
  });
  audio.addEventListener("pause", () => {
    clearTimer();
  });
  audio.addEventListener("ended", () => {
    clearTimer();
    stopTail();
  });
  audio.addEventListener("emptied", () => {
    clearTimer();
  });
  audio.addEventListener("loadedmetadata", () => {
    scheduleSmartAnalysis();
  });
  audio.addEventListener("durationchange", () => {
    scheduleSmartAnalysis();
  });
  audio.addEventListener("error", () => {
    pendingMainFadeSec = 0;
  });
  audio.addEventListener("seeked", () => {
    // 用户/流程跳转后允许再次触发衔接（在途的交叉淡化由 interruptTransition 收尾）
    if (pendingMainFadeSec <= 0.02 && mainFadeTimer == null) firedKey = "";
  });
}

// ── 衔接计划与触发 ──

function fire(next: Song, fadeSec: number, startAtSec: number, key: string): void {
  if (!host) return;
  firedKey = key;
  const audio = host.getAudio();
  if (audio && fadeSec > 0.05) startTail(audio, fadeSec);
  pendingMainFadeSec = fadeSec;
  host.playNext(next, fadeSec, startAtSec);
  // 兜底：若下一首加载失败没有进入 playing，过一会儿清掉挂起的淡入，避免后续永不触发
  const guardKey = key;
  window.setTimeout(() => {
    if (pendingMainFadeSec > 0.02 && firedKey === guardKey) {
      const a = host?.getAudio();
      if (!a || a.paused) {
        pendingMainFadeSec = 0;
        stopTail();
      }
    }
  }, 15000);
}

function tick(): void {
  if (!host) return;
  const audio = host.getAudio();
  if (!audio || audio.paused) return;
  const st = settingsSnapshot;
  if (st.mode === "off") return;
  const pb = host.getPlayback();
  const cur = pb.currentSong;
  if (!cur) return;
  if (pendingMainFadeSec > 0.02 || mainFadeTimer != null) return;
  const next = peekNextSong(pb);
  if (!next) return;
  const dur = audio.duration;
  if (!Number.isFinite(dur) || dur <= 0.5) return;
  const now = audio.currentTime;
  const key = `${songKey(cur)}|${dur.toFixed(2)}`;
  if (firedKey === key) return;
  const nextLen = next.duration > 0 ? next.duration / 1000 : 0;

  if (st.mode === "fade") {
    const d = fadeRoom(st.fadeSec, dur, nextLen);
    if (d <= 0) return;
    const at = Math.max(0, dur - d);
    if (now >= at - 0.08) fire(next, d, 0, key);
    return;
  }

  // 智能混音
  const album = nextOnAlbum(cur, next);
  const cachedCur = edgeCache.get(key)?.end;
  if (!cachedCur) {
    // 尚未测出：同 cloudy，未测出时均匀淡入淡出（专辑连曲不混音）
    if (album) return;
    const d = fadeRoom(PLAIN_FADE, dur, nextLen);
    if (d <= 0) return;
    const at = Math.max(0, dur - d);
    if (now >= at - 0.08) fire(next, d, 0, key);
    return;
  }
  const nextKey = `${songKey(next)}|${nextLen.toFixed(2)}`;
  const cachedStart = album ? null : edgeCache.get(nextKey)?.start ?? null;
  const plan = buildSmartPlan(
    cachedCur,
    cachedStart,
    !album && cachedStart != null,
    album,
    sungUntil(pb.currentLyrics),
    now
  );
  if (plan.kind === "none") return;
  if (now >= plan.at - 0.08) {
    const remain = Math.max(0, cachedCur.end - now);
    if (remain < 0.15) return;
    fire(next, Math.min(plan.out, remain), plan.skip, key);
  }
}

// ───────────────────────── 对外：切歌 / 打断钩子 ─────────────────────────

/**
 * playSong 开头调用（在 clearAudioSource 之前）：
 * - fadeInSec > 0：保留刚创建好的旧歌尾音，等待新歌 playing 时淡入；
 * - fadeInSec === 0：手动切歌/普通播放，立即停掉尾音与淡入并恢复音量。
 */
export function prepareTrackSwitch(fadeInSec: number, audio?: HTMLAudioElement | null): void {
  if (audio) bindAudio(audio);
  if (fadeInSec > 0.02) {
    pendingMainFadeSec = fadeInSec;
  } else {
    stopTail();
    pendingMainFadeSec = 0;
    cancelMainFade();
  }
  firedKey = "";
  clearTimer();
  if (settingsSnapshot.mode !== "smart") cancelSmartAnalysis();
}

/** 手动暂停 / 关播放器 / 切歌：立刻结束过渡（尾音硬停，主音量恢复） */
export function interruptTransition(audio?: HTMLAudioElement | null): void {
  if (audio) bindAudio(audio);
  stopTail();
  pendingMainFadeSec = 0;
  cancelMainFade();
  firedKey = "";
  clearTimer();
  cancelSmartAnalysis();
}

/** seek 后允许重新规划衔接（尾音停掉、淡入取消） */
export function onTransitionSeek(audio?: HTMLAudioElement | null): void {
  interruptTransition(audio);
}

// ───────────────────────── 智能分析（transition.go 包络 / endOf / startOf） ─────────────────────────

interface SongEnd {
  quiet: number;
  end: number;
  length: number;
  level: number;
  hot: boolean;
  slope: number;
}

interface SongStart {
  lead: number;
  rise: number;
  level: number;
  hot: boolean;
}

interface SmartPlan {
  kind: "none" | "fade";
  at: number;
  out: number;
  in: number;
  skip: number;
  style: string;
  why: string;
}

const edgeCache = new Map<string, { end?: SongEnd; start?: SongStart }>();

function trimCache(): void {
  if (edgeCache.size <= 60) return;
  let i = 0;
  for (const k of edgeCache.keys()) {
    if (i++ >= 20) break;
    edgeCache.delete(k);
  }
}

function cancelSmartAnalysis(): void {
  if (analyzeTimer != null) {
    window.clearTimeout(analyzeTimer);
    analyzeTimer = null;
  }
  if (analyzeCtrl) {
    analyzeCtrl.abort();
    analyzeCtrl = null;
  }
}

function scheduleSmartAnalysis(): void {
  if (settingsSnapshot.mode !== "smart" || !host) return;
  if (analyzeTimer != null) {
    window.clearTimeout(analyzeTimer);
    analyzeTimer = null;
  }
  analyzeTimer = window.setTimeout(() => {
    analyzeTimer = null;
    void runSmartAnalysis();
  }, 3500);
}

async function fetchDecode(url: string, signal: AbortSignal): Promise<AudioBuffer | null> {
  try {
    if (!url) return null;
    const resp = await fetch(url, { signal });
    if (!resp.ok) return null;
    const data = await resp.arrayBuffer();
    if (signal.aborted) return null;
    const OfflineCtor: typeof OfflineAudioContext | undefined =
      window.OfflineAudioContext ??
      (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (!OfflineCtor) return null;
    const octx = new OfflineCtor(2, 1, 48000);
    const buf = await octx.decodeAudioData(data);
    if (signal.aborted) return null;
    return buf;
  } catch {
    return null;
  }
}

function readEnvelope(buf: AudioBuffer, from: number, frames: number): number[] {
  const rate = buf.sampleRate;
  const chCount = Math.min(2, buf.numberOfChannels);
  if (chCount < 1 || rate <= 0) return [];
  const ch0 = buf.getChannelData(0);
  const ch1 = chCount > 1 ? buf.getChannelData(1) : null;
  const step = Math.max(1, Math.trunc(ENV_STEP * rate));
  const end = Math.min(buf.length, from + frames);
  const env: number[] = [];
  let sum = 0;
  let n = 0;
  for (let i = from; i < end; i++) {
    const a = ch0[i];
    sum += a * a;
    if (ch1) {
      const b = ch1[i];
      sum += b * b;
    }
    n++;
    if (n === step) {
      env.push(10 * Math.log10(sum / (n * chCount) + 1e-12));
      sum = 0;
      n = 0;
    }
  }
  if (n > 0) env.push(10 * Math.log10(sum / (n * chCount) + 1e-12));
  return env;
}

function envBody(env: number[]): number {
  if (env.length === 0) return -Infinity;
  const s = env.slice().sort((a, b) => a - b);
  return s[Math.trunc(((s.length - 1) * 85) / 100)];
}

/** 最后一个超过 db 的步进结束时刻（秒），没有返回 null */
function envAfter(env: number[], db: number): number | null {
  for (let i = env.length - 1; i >= 0; i--) {
    if (env[i] > db) return (i + 1) * ENV_STEP;
  }
  return null;
}

/** 第一个超过 db 的步进开始时刻（秒），没有返回 null */
function envBefore(env: number[], db: number): number | null {
  for (let i = 0; i < env.length; i++) {
    if (env[i] > db) return i * ENV_STEP;
  }
  return null;
}

function envMean(env: number[], from: number, to: number): number {
  from = Math.max(from, 0);
  to = Math.min(to, env.length);
  if (to <= from) return -Infinity;
  let p = 0;
  for (let i = from; i < to; i++) p += Math.pow(10, env[i] / 10);
  return 10 * Math.log10(p / (to - from) + 1e-12);
}

function envSlope(env: number[], from: number, to: number): number {
  from = Math.max(from, 0);
  to = Math.min(to, env.length);
  const n = to - from;
  if (n < 2) return 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const x = i * ENV_STEP;
    const v = Math.max(env[from + i], SILENT_DB);
    sx += x;
    sy += v;
    sxx += x * x;
    sxy += x * v;
  }
  const d = n * sxx - sx * sx;
  if (d === 0) return 0;
  return (n * sxy - sx * sy) / d;
}

/** endOf：从包络得出一首歌的结尾（移植自 transition.go） */
function endOfEnv(env: number[], start: number, length: number): SongEnd | null {
  const body = envBody(env);
  const end = envAfter(env, SILENT_DB);
  if (end == null || body < LEAST_BODY) return null;
  const quiet = envAfter(env, body - 20) ?? 0;
  const sound = Math.min(start + end, length);
  const e: SongEnd = {
    quiet: Math.min(start + quiet, sound),
    end: sound,
    length,
    level: -Infinity,
    hot: false,
    slope: 0,
  };
  const q = Math.trunc(quiet / ENV_STEP);
  e.level = envMean(env, q - Math.trunc(EDGE_SPAN / ENV_STEP), q);
  e.hot = e.level >= body - HOT_DB;
  const endIdx = Math.trunc(end / ENV_STEP);
  e.slope = envSlope(env, endIdx - Math.trunc(SLOPE_SPAN / ENV_STEP), endIdx);
  return e;
}

/** startOf：从包络得出一首歌的开头（移植自 transition.go） */
function startOfEnv(env: number[]): SongStart | null {
  const body = envBody(env);
  const lead = envBefore(env, SILENT_DB);
  if (lead == null || body < LEAST_BODY) return null;
  const up = envBefore(env, body - 10) ?? 0;
  const l = Math.trunc(lead / ENV_STEP);
  const level = envMean(env, l, l + Math.trunc(EDGE_SPAN / ENV_STEP));
  const s: SongStart = {
    lead,
    rise: Math.max(0, up - lead),
    level,
    hot: false,
  };
  s.hot = s.rise <= HOT_RISE && envMean(env, l, l + Math.trunc(1 / ENV_STEP)) >= body - HOT_DB;
  return s;
}

function measureSongEnd(buf: AudioBuffer): SongEnd | null {
  const rate = buf.sampleRate;
  const total = buf.length;
  if (rate <= 0 || total <= 0) return null;
  const from = Math.max(0, total - Math.round(END_WINDOW * rate));
  const frames = Math.min(total - from, Math.round(2 * END_WINDOW * rate));
  const env = readEnvelope(buf, from, frames);
  if (env.length === 0) return null;
  return endOfEnv(env, from / rate, total / rate);
}

function measureSongStart(buf: AudioBuffer): SongStart | null {
  const rate = buf.sampleRate;
  if (rate <= 0 || buf.length <= 0) return null;
  const frames = Math.min(buf.length, Math.round(START_WINDOW * rate));
  const env = readEnvelope(buf, 0, frames);
  if (env.length === 0) return null;
  return startOfEnv(env.slice(0, Math.min(env.length, Math.trunc(START_WINDOW / ENV_STEP))));
}

/** 最后一句歌词唱完的时刻（秒），没有时间轴歌词返回 0 */
function sungUntil(lyrics: Lyrics | null): number {
  if (!lyrics || !lyrics.lyric) return 0;
  let lines;
  try {
    lines = parseLrc(lyrics.lyric, lyrics.translation);
  } catch {
    return 0;
  }
  if (!lines.length) return 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.text || !l.text.trim()) continue;
    // parseLrc 只有起始时间：按 cloudy 对仅有起始时间的行处理，留 4 秒
    return l.time + 4;
  }
  return 0;
}

function skipForStart(start: SongStart | null): number {
  if (!start) return 0;
  return Math.min(MAX_TAIL, Math.max(0, start.lead - ENTRY_MARGIN));
}

/**
 * 智能衔接计划（automix.go 的 chooseStyle + transition.go 的 planTransition 简化移植）。
 * 不做鼓点网格/变速/回声；时长、起点、风格取舍按 cloudy 的响度/斜率/人声/歌词规则。
 */
function buildSmartPlan(
  end: SongEnd,
  start: SongStart | null,
  known: boolean,
  album: boolean,
  sung: number,
  now: number
): SmartPlan {
  if (album) {
    if (end.length - end.end < 1) {
      return { kind: "none", at: 0, out: 0, in: 0, skip: 0, style: "album", why: "专辑连曲，原样接上" };
    }
    return {
      kind: "fade",
      at: end.end,
      out: HARD_OVERLAP,
      in: HARD_OVERLAP,
      skip: skipForStart(start),
      style: "album",
      why: "专辑连曲，只去掉尾部静音",
    };
  }
  let style = "bassSwap";
  let why = "两首叠在一起，低音自然交接";
  let styleScale = 1;
  if (known && start) {
    if (start.hot) {
      style = "hotCut";
      why = "下一首一开头就是满的，快速叠过去";
      styleScale = 0.25;
    } else if (!end.hot && (start.lead > INTRO_LEAD || !start.hot)) {
      style = "tailRide";
      why = "尾音渐弱、下一首有前奏，从尾音里托起";
      styleScale = 1.4;
    } else if (end.slope <= FADE_OUT_SLOPE) {
      style = "bassSwap";
      why = "这首歌自己在渐弱，接上下一首";
      styleScale = 1;
    }
  } else if (end.slope <= FADE_OUT_SLOPE) {
    why = "这首歌自己在渐弱，接上下一首";
  }

  let energy = 1;
  if (known && start && Number.isFinite(end.level) && Number.isFinite(start.level)) {
    const step = Math.min(STEP_CEILING, Math.abs(end.level - start.level));
    energy = 1 + (step / STEP_CEILING) * STEP_SCALE;
  }
  const last = Math.max(0, end.end - now);
  const voice = sung > 0 && end.end - sung >= LEAST_MIX ? end.end - sung : Number.POSITIVE_INFINITY;
  let d = DEFAULT_OVERLAP * styleScale * energy;
  const ceiling = Math.min(MOST_MIX, end.end / 4, voice, Math.max(last, 0.2));
  d = Math.min(d, ceiling);
  if (d < LEAST_MIX) {
    // plainEnd：均匀淡入淡出；没空间就在声音结束前 200 ms 直接接上
    const pd = Math.min(PLAIN_FADE, end.end / 4, last);
    if (pd < LEAST_MIX) {
      return {
        kind: "fade",
        at: Math.max(0, end.end - HARD_OVERLAP),
        out: HARD_OVERLAP,
        in: HARD_OVERLAP,
        skip: skipForStart(start),
        style: "cut",
        why: `${why}；没有叠化空间，在尾音处直接接上`,
      };
    }
    d = pd;
    style = "plainBlend";
    why = `${why}；空间不够，改为均匀淡入淡出`;
  }
  let at = Math.min(end.end - d, Math.max(end.quiet, end.end - MAX_TAIL, sung, now));
  at = Math.max(0, Math.min(at, end.end - d));
  return {
    kind: "fade",
    at,
    out: d,
    in: d,
    skip: skipForStart(start),
    style,
    why,
  };
}

async function runSmartAnalysis(): Promise<void> {
  if (!host || settingsSnapshot.mode !== "smart") return;
  const audio = host.getAudio();
  if (!audio) return;
  const pb = host.getPlayback();
  const cur = pb.currentSong;
  if (!cur) return;
  const dur = audio.duration;
  if (!Number.isFinite(dur) || dur < SMART_LEAST) return;
  const next = peekNextSong(pb);
  if (!next) return;
  const album = nextOnAlbum(cur, next);
  const curKey = `${songKey(cur)}|${dur.toFixed(2)}`;
  const nextLen = next.duration > 0 ? next.duration / 1000 : 0;
  const nextKey = `${songKey(next)}|${nextLen.toFixed(2)}`;
  const curUrl = audio.currentSrc || audio.src;
  if (!curUrl) return;
  const needEnd = !edgeCache.get(curKey)?.end;
  const needStart = !album && nextLen >= SMART_LEAST && !edgeCache.get(nextKey)?.start;
  if (!needEnd && !needStart) return;
  if (analyzeCtrl) analyzeCtrl.abort();
  const ctrl = new AbortController();
  analyzeCtrl = ctrl;
  try {
    if (needEnd) {
      const buf = await fetchDecode(curUrl, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (buf) {
        const end = measureSongEnd(buf);
        if (end) {
          const e = edgeCache.get(curKey) ?? {};
          e.end = end;
          edgeCache.set(curKey, e);
          trimCache();
        }
      }
    }
    if (needStart && !ctrl.signal.aborted) {
      let nextUrl: string | null = null;
      try {
        nextUrl = await host.resolveUrl(next);
      } catch {
        nextUrl = null;
      }
      if (ctrl.signal.aborted) return;
      if (nextUrl) {
        const buf2 = await fetchDecode(nextUrl, ctrl.signal);
        if (!ctrl.signal.aborted && buf2) {
          const start = measureSongStart(buf2);
          if (start) {
            const e = edgeCache.get(nextKey) ?? {};
            e.start = start;
            edgeCache.set(nextKey, e);
            trimCache();
          }
        }
      }
    }
  } catch (e) {
    if (!ctrl.signal.aborted) console.warn("[transition] 智能分析失败:", e);
  } finally {
    if (analyzeCtrl === ctrl) analyzeCtrl = null;
  }
}

/** 调试/展示：最近一次已算出的衔接计划说明（没有返回 null） */
export function describeSmartPlanForCurrent(): { style: string; why: string; duration: number; startAt: number } | null {
  if (!host) return null;
  const audio = host.getAudio();
  const pb = host.getPlayback();
  const cur = pb.currentSong;
  if (!audio || !cur) return null;
  const dur = audio.duration;
  if (!Number.isFinite(dur) || dur <= 0) return null;
  const key = `${songKey(cur)}|${dur.toFixed(2)}`;
  const end = edgeCache.get(key)?.end;
  if (!end) return null;
  const next = peekNextSong(pb);
  if (!next) return null;
  const album = nextOnAlbum(cur, next);
  const nextLen = next.duration > 0 ? next.duration / 1000 : 0;
  const start = album ? null : edgeCache.get(`${songKey(next)}|${nextLen.toFixed(2)}`)?.start ?? null;
  const plan = buildSmartPlan(end, start, !album && start != null, album, sungUntil(pb.currentLyrics), audio.currentTime);
  return { style: plan.style, why: plan.why, duration: plan.out, startAt: plan.at };
}