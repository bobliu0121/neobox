/**
 * 音量均衡（移植自 cloudy 的 loudness normalization / loudGain）。
 *
 * 原理：
 * - 播放每首歌时，用整首积分响度（BS.1770 / EBU R128，见 music-analysis.ts 的
 *   measureTrackLoudness）对齐到 -18 LUFS（ReplayGain 2），再 +4 dB 预增益；
 *   增益同时受 1/峰值 限制，避免削波。即 cloudy 的 loudGain()。
 * - 尚未测量过的歌先按「未知响度」-8 dB（+4 预增益 ≈ -4 dB）播放，测量完成后
 *   用 2 秒余弦缓动滑到实际增益（cloudy loudGlide = 2s）。
 * - 测得的 {响度, 峰值} 按曲目键缓存在 localStorage，下次播放同一首歌立刻用上。
 * - 实际增益通过 Web Audio 输出增益节点施加（audio-spectrum.ts 的 getOutputGain，
 *   位于 analyser 与 destination 之间）；若 AudioContext 未运行无法接管，则退回
 *   原生播放（不做均衡，不会静音）。
 * - 用户音量仍由 <audio>.volume 负责，两者相乘。
 */
import {
  ensureAudioContextActive,
  getAudioContext,
  getOutputGain,
  peekOutputGain,
} from "@/lib/audio-spectrum";
import {
  TRACK_UNKNOWN_GAIN,
  dbToGain,
  gainToDb,
  loudGainFor,
  measureTrackLoudness,
} from "@/lib/music-analysis";

export interface LoudnessTrackInfo {
  provider?: string;
  id?: string;
  _localPlayPath?: string;
  _localPath?: string;
  hash?: string;
}

export interface LoudnessNormalizeState {
  /** 音量均衡开关 */
  enabled: boolean;
  /** 当前曲目键 */
  key: string;
  /** 整首响度是否已知（缓存命中或测量完成） */
  known: boolean;
  /** 整首积分响度 LUFS（未知为 null） */
  lufs: number | null;
  /** 当前施加的均衡增益 dB（关闭时为 0；未测出时按未知响度约 -4 dB） */
  gainDb: number;
  /** 是否正在后台测量整首响度 */
  pending: boolean;
}

// ── 常量（与 cloudy 一致） ──
const MEASURE_DELAY_MS = 1500; // measureLater 等 1.5 秒再开第二个解码器
const GLIDE_SEC = 2.0; // loudGlide

// ── 持久化：localStorage 里存 { 曲目键: [lufs, peak] } ──
const LS_KEY = "neobox.loudness.v1";
const LS_LIMIT = 5000;

let stored: Map<string, [number, number]> | null = null;
let saveTimer: number | null = null;

function isValidStored(lufs: number, peak: number): boolean {
  return Number.isFinite(lufs) && Number.isFinite(peak) && lufs >= -70 && lufs <= 10 && peak >= 0 && peak <= 4;
}

function loadStored(): Map<string, [number, number]> {
  if (stored) return stored;
  stored = new Map();
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (Array.isArray(v) && v.length >= 2 && isValidStored(Number(v[0]), Number(v[1]))) {
          stored.set(k, [Number(v[0]), Number(v[1])]);
        }
      }
    }
  } catch {
    /* localStorage 不可用时只在本会话内缓存 */
  }
  return stored;
}

export function flushStoredLoudness(): void {
  if (saveTimer != null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    const m = loadStored();
    if (m.size > LS_LIMIT) {
      const over = m.size - LS_LIMIT;
      let i = 0;
      for (const k of m.keys()) {
        if (i++ >= over) break;
        m.delete(k);
      }
    }
    const obj: Record<string, [number, number]> = {};
    for (const [k, v] of m) obj[k] = v;
    window.localStorage.setItem(LS_KEY, JSON.stringify(obj));
  } catch {
    /* ignore */
  }
}

function scheduleSave(): void {
  if (saveTimer != null) return;
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    flushStoredLoudness();
  }, 1000);
}

function rememberLoudness(key: string, lufs: number, peak: number): void {
  if (!key || !isValidStored(lufs, peak)) return;
  const m = loadStored();
  const prev = m.get(key);
  const nextL = Math.round(lufs * 100) / 100;
  const nextP = Math.round(peak * 10000) / 10000;
  if (prev && Math.abs(prev[0] - nextL) < 0.005 && Math.abs(prev[1] - nextP) < 0.00005) return;
  m.delete(key);
  m.set(key, [nextL, nextP]);
  scheduleSave();
}

/** 曲目键：本地文件按路径+歌曲 id，在线歌曲按 平台:id */
export function loudnessKeyOf(song: LoudnessTrackInfo | null | undefined): string {
  if (!song) return "";
  if (song.provider === "local") {
    const path = (song._localPlayPath || song._localPath || song.hash || "").toLowerCase();
    return `f${path}|${song.id || ""}`;
  }
  return `${song.provider || "x"}:${song.id || ""}`;
}

// ── 运行时状态 ──
let enabled = true;
let currentAudio: HTMLAudioElement | null = null;
let currentKey = "";
let currentKnown = false;
let currentInfo: { lufs: number; peak: number } | null = null;
// 当前曲目的均衡目标增益（线性倍数；未测出时为未知响度增益，已关闭时仍保留目标值供再开启）
let currentGain = loudGainFor(null, 0);
let gen = 0;
let measureTimer: number | null = null;
let measureCtrl: AbortController | null = null;
let measuring = false;

const listeners = new Set<(s: LoudnessNormalizeState) => void>();

export function getLoudnessNormalizeState(): LoudnessNormalizeState {
  return {
    enabled,
    key: currentKey,
    known: currentKnown,
    lufs: currentInfo ? currentInfo.lufs : null,
    gainDb: enabled ? gainToDb(currentGain) : 0,
    pending: measuring || measureTimer != null,
  };
}

export function subscribeLoudnessNormalize(cb: (s: LoudnessNormalizeState) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function notify(): void {
  const s = getLoudnessNormalizeState();
  for (const cb of listeners) {
    try {
      cb(s);
    } catch {
      /* ignore */
    }
  }
}

// ── 增益施加 ──
function cosineCurve(from: number, to: number, n: number): Float32Array {
  const arr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    arr[i] = from + (to - from) * (0.5 - 0.5 * Math.cos(Math.PI * t));
  }
  return arr;
}

function rampGainNode(node: GainNode, target: number, glideSec: number): void {
  try {
    const ctx = node.context;
    const t0 = ctx.currentTime;
    const param = node.gain;
    const cur = param.value;
    const holdable = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
    if (typeof holdable.cancelAndHoldAtTime === "function") {
      holdable.cancelAndHoldAtTime(t0);
    } else {
      param.cancelScheduledValues(t0);
      param.setValueAtTime(cur, t0);
    }
    if (glideSec > 0.02 && Math.abs(target - cur) > 0.0005) {
      param.setValueAtTime(cur, t0);
      param.setValueCurveAtTime(cosineCurve(cur, target, 64), t0, glideSec);
    } else {
      param.setValueAtTime(target, t0);
    }
  } catch {
    try {
      node.gain.value = target;
    } catch {
      /* ignore */
    }
  }
}

function applyToOutput(audio: HTMLAudioElement, target: number, glideSec: number): void {
  // 均衡关闭且音频输出还没被 Web Audio 接管：保持原生播放，不主动接管
  if (target === 1 && glideSec === 0 && !peekOutputGain(audio)) return;
  const node = getOutputGain(audio);
  if (node) {
    rampGainNode(node, target, glideSec);
    return;
  }
  // AudioContext 未运行（无法接管音频输出）：尝试恢复一次，成功后立即挂接当前目标增益
  void ensureAudioContextActive().then((ok) => {
    if (!ok || currentAudio !== audio) return;
    const node2 = getOutputGain(audio);
    if (node2) {
      const t = enabled ? currentGain : 1;
      rampGainNode(node2, t, 0);
    }
  });
}

function cancelMeasurement(): void {
  if (measureTimer != null) {
    window.clearTimeout(measureTimer);
    measureTimer = null;
  }
  if (measureCtrl) {
    measureCtrl.abort();
    measureCtrl = null;
  }
  measuring = false;
}

function scheduleMeasure(audio: HTMLAudioElement, myGen: number, delayMs: number, fixedUrl: string): void {
  if (measureTimer != null) {
    window.clearTimeout(measureTimer);
    measureTimer = null;
  }
  const run = () => {
    measureTimer = null;
    if (myGen !== gen) return;
    const url = fixedUrl || audio.currentSrc || audio.src;
    if (!url) return;
    const key = currentKey;
    const ctrl = new AbortController();
    measureCtrl = ctrl;
    measuring = true;
    notify();
    const rate = getAudioContext()?.sampleRate ?? 48000;
    void measureTrackLoudness(url, rate, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        if (measureCtrl === ctrl) {
          measureCtrl = null;
          measuring = false;
        }
        if (!res) {
          notify();
          return;
        }
        if (key) rememberLoudness(key, res.lufs, res.peak);
        if (myGen !== gen) {
          notify();
          return;
        }
        currentInfo = { lufs: res.lufs, peak: res.peak };
        currentKnown = true;
        currentGain = loudGainFor(res.lufs, res.peak);
        if (enabled) applyToOutput(audio, currentGain, GLIDE_SEC);
        notify();
      })
      .catch(() => {
        if (measureCtrl === ctrl) {
          measureCtrl = null;
          measuring = false;
        }
        notify();
      });
  };
  if (delayMs > 0) {
    measureTimer = window.setTimeout(run, delayMs);
  } else {
    run();
  }
}

/**
 * 切换到一首新歌（在 audio.src 赋值后调用）：
 * 命中缓存则立刻施加该曲目的均衡增益；否则先按未知响度增益播放，并在后台测量。
 */
export function onTrackStarted(
  audio: HTMLAudioElement,
  song: LoudnessTrackInfo | null | undefined,
  url?: string
): void {
  currentAudio = audio;
  currentKey = loudnessKeyOf(song);
  const myGen = ++gen;
  cancelMeasurement();
  currentKnown = false;
  currentInfo = null;
  const saved = currentKey ? loadStored().get(currentKey) : undefined;
  if (saved) {
    currentInfo = { lufs: saved[0], peak: saved[1] };
    currentKnown = true;
    currentGain = loudGainFor(saved[0], saved[1]);
  } else {
    currentGain = dbToGain(TRACK_UNKNOWN_GAIN + 4); // loudGain(未知) ≈ 0.631
  }
  applyToOutput(audio, enabled ? currentGain : 1, 0);
  if (!currentKnown) scheduleMeasure(audio, myGen, MEASURE_DELAY_MS, url || "");
  notify();
}

/** 分析样式需要整首响度读数时调用：即便均衡关闭也触发一次后台测量 */
export function ensureTrackLoudness(): void {
  if (!currentAudio || currentKnown || measuring || measureTimer != null) return;
  scheduleMeasure(currentAudio, gen, 0, "");
}

/** 开关音量均衡：立即生效（关闭 → 增益 1；开启 → 当前曲目目标增益或先按未知响度） */
export function configureLoudnessNormalize(on: boolean, audio?: HTMLAudioElement | null): void {
  const was = enabled;
  enabled = !!on;
  const a = audio ?? currentAudio;
  if (a) {
    if (enabled) {
      applyToOutput(a, currentGain, 0);
      if (a === currentAudio && !currentKnown && !measuring && measureTimer == null) {
        scheduleMeasure(a, gen, 0, "");
      }
    } else {
      applyToOutput(a, 1, 0);
    }
  }
  if (was !== enabled) notify();
}

/** 读取已缓存的整首响度（供其它模块查询；未命中返回 null） */
export function peekCachedLoudness(song: LoudnessTrackInfo | null | undefined): { lufs: number; peak: number } | null {
  const key = loudnessKeyOf(song);
  if (!key) return null;
  const v = loadStored().get(key);
  return v ? { lufs: v[0], peak: v[1] } : null;
}

// 退出前把待保存的测量结果落盘
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushStoredLoudness);
  window.addEventListener("beforeunload", flushStoredLoudness);
}