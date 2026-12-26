/**
 * 音效（移植自 cloudy 的 internal/player/effects.go 与 internal/app/ui_effects.go）。
 *
 * - DSP 全部跑在 AudioWorklet（public/audio-fx-worklet.js）里，逐样本对应 cloudy 的 shaper：
 *   10 段均衡、低音/高音、声场宽度、人声增强、纵深、8D / 360° 环绕、Freeverb 房间混响、
 *   响度压缩、软限幅。
 * - 主线程只负责：预设、状态持久化、把参数发给 worklet、把 worklet 节点插进
 *   audio-spectrum.ts 的 Web Audio 链路（source → fx → analyser → outGain → destination），
 *   这样与音量均衡（outGain）串在一起，互不冲突。
 * - 与 cloudy 一致：预设只改 10 段 + 低音 + 声场 + 人声 + 响度；空间/环境/纵深/高音
 *   "随预设保留"，可单独调整；手动拖动均衡或细调会切到「自定义」。
 */
import { useSyncExternalStore } from "react";
import {
  attachFxNode,
  ensureAudioContextActive,
  getAudioContext,
  getOutputGain,
} from "@/lib/audio-spectrum";

export const EFFECT_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EFFECT_RANGE = 12;
export const EFFECT_BAND_COUNT = 10;

export interface EffectsState {
  on: boolean;
  bands: number[];
  bass: number;
  width: number;
  treble: number;
  depth: number;
  room: string;
  vocal: number;
  loudness: number;
  spatial: string;
  orbit: number;
}

export interface EffectsPersisted extends EffectsState {
  preset: string;
}

export interface EffectsUiState extends EffectsPersisted {
  /** 按住「听原声」时临时旁路（不改变已保存的开关） */
  compare: boolean;
  /** 当前 WebView 是否支持 AudioWorklet 音效 */
  supported: boolean;
}

export interface EffectPreset {
  id: string;
  label: string;
  desc: string;
  bands: number[];
  bass: number;
  width: number;
  vocal: number;
  loudness: number;
}

/** 与 cloudy ui_effects.go 的 effectPresets 一致 */
export const EFFECT_PRESETS: EffectPreset[] = [
  { id: "flat", label: "原声", desc: "不做处理，保留录音原貌", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bass: 0, width: 0, vocal: 0, loudness: 0 },
  { id: "pop", label: "流行", desc: "人声靠前，节奏明快", bands: [-1, 0, 1.5, 3, 3.5, 2.5, 1, 0, 1, 1.5], bass: 0.15, width: 0.1, vocal: 0.2, loudness: 0 },
  { id: "rock", label: "摇滚", desc: "鼓点有力，吉他明亮", bands: [4, 3, 2, 0, -1.5, -1, 1, 2.5, 3.5, 4], bass: 0.2, width: 0.15, vocal: 0, loudness: 0 },
  { id: "jazz", label: "爵士", desc: "温暖松弛，像在小酒馆", bands: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3], bass: 0, width: 0.2, vocal: 0, loudness: 0 },
  { id: "classical", label: "古典", desc: "层次开阔，弦乐通透", bands: [4, 3, 2, 1, -1, -1, 0, 2, 3, 4], bass: 0, width: 0.3, vocal: 0, loudness: 0 },
  { id: "electronic", label: "电子", desc: "低频饱满，高频闪亮", bands: [4, 3.5, 1, 0, -2, 1.5, 1, 1, 3, 4], bass: 0.35, width: 0.25, vocal: 0, loudness: 0 },
  { id: "vocal", label: "人声", desc: "突出歌声，听清每个字", bands: [-2, -2, -1, 1, 3, 4, 3.5, 1.5, 0, -1], bass: 0, width: 0, vocal: 0.6, loudness: 0 },
  { id: "bass", label: "重低音", desc: "低频下潜，鼓点更震撼", bands: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0], bass: 0.5, width: 0, vocal: 0, loudness: 0 },
  { id: "night", label: "夜间", desc: "高音柔和，音量平稳不吵人", bands: [0, 0, 0, 0, 0, 0, -1, -2, -3.5, -5], bass: 0, width: 0, vocal: 0, loudness: 0.6 },
];

export const CUSTOM_PRESET = "custom";

export const EFFECT_ROOMS: { id: string; label: string }[] = [
  { id: "", label: "无" },
  { id: "bathroom", label: "浴室" },
  { id: "church", label: "教堂" },
  { id: "concert", label: "演唱会" },
  { id: "hall", label: "大厅" },
  { id: "room", label: "房间" },
];

export const SPATIAL_MODES: { id: string; label: string }[] = [
  { id: "", label: "关" },
  { id: "8d", label: "8D 环绕" },
  { id: "360", label: "360° 环绕" },
];

const LS_KEY = "neobox.effects.v1";

function defaultPersisted(): EffectsPersisted {
  return {
    on: false,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bass: 0,
    width: 0,
    treble: 0,
    depth: 0,
    room: "",
    vocal: 0,
    loudness: 0,
    spatial: "",
    orbit: 0,
    preset: "flat",
  };
}

function finite(v: unknown, d = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function loadPersisted(): EffectsPersisted {
  const p = defaultPersisted();
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return p;
    const o = JSON.parse(raw) as Partial<EffectsPersisted>;
    if (!o || typeof o !== "object") return p;
    p.on = !!o.on;
    if (Array.isArray(o.bands)) {
      for (let i = 0; i < EFFECT_BAND_COUNT; i++) p.bands[i] = clamp(finite(o.bands[i]), -EFFECT_RANGE, EFFECT_RANGE);
    }
    p.bass = clamp(finite(o.bass), -1, 1);
    p.width = clamp(finite(o.width), 0, 1);
    p.treble = clamp(finite(o.treble), -1, 1);
    p.depth = clamp(finite(o.depth), 0, 1);
    p.vocal = clamp(finite(o.vocal), 0, 1);
    p.loudness = clamp(finite(o.loudness), 0, 1);
    p.orbit = clamp(finite(o.orbit), 0, 1);
    p.room = EFFECT_ROOMS.some((r) => r.id === o.room) ? String(o.room) : "";
    p.spatial = SPATIAL_MODES.some((s) => s.id === o.spatial) ? String(o.spatial) : "";
    p.preset = typeof o.preset === "string" && o.preset ? o.preset : "flat";
  } catch {
    /* 存储损坏时用默认值 */
  }
  return p;
}

let persisted: EffectsPersisted = typeof window !== "undefined" ? loadPersisted() : defaultPersisted();
let compare = false;
let supported = true;

const listeners = new Set<() => void>();

function buildSnapshot(): EffectsUiState {
  return { ...persisted, bands: persisted.bands.slice(), compare, supported };
}

let snapshot: EffectsUiState = buildSnapshot();

export function getEffectsState(): EffectsUiState {
  return snapshot;
}

export function subscribeEffects(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** React hook：订阅音效状态（useSyncExternalStore，快照引用稳定） */
export function useEffectsState(): EffectsUiState {
  return useSyncExternalStore(subscribeEffects, getEffectsState, getEffectsState);
}

function savePersisted(): void {
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify(persisted));
  } catch {
    /* ignore */
  }
}

function refresh(save: boolean): void {
  if (save) savePersisted();
  snapshot = buildSnapshot();
  syncToWorklets();
  for (const cb of listeners) {
    try {
      cb();
    } catch {
      /* ignore */
    }
  }
}

// ───────────────────────── AudioWorklet 接线 ─────────────────────────

const fxNodes = new WeakMap<HTMLAudioElement, AudioWorkletNode>();
const attachedAudios = new Set<HTMLAudioElement>();
const watchedAudios = new WeakSet<HTMLAudioElement>();

let modulePromise: Promise<void> | null = null;
let lastAudio: HTMLAudioElement | null = null;
// 上次失败的时间戳（ms）；仅在冷却窗口内跳过重试，避免瞬时失败（资源未就绪/被占用）
// 后整个会话永久失效。旧实现是布尔锁存，一次失败后所有音效/预设/8D 环绕都不可用。
let workletFailedAt = 0;
const WORKLET_RETRY_COOLDOWN_MS = 2000;

function workletUrl(): string {
  const base = (import.meta.env.BASE_URL as string | undefined) || "/";
  return `${base}${base.endsWith("/") ? "" : "/"}audio-fx-worklet.js`;
}

function ensureWorkletModule(ctx: AudioContext): Promise<void> {
  if (!modulePromise) {
    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== "function") {
      supported = false;
      return Promise.reject(new Error("AudioWorklet unavailable"));
    }
    modulePromise = ctx.audioWorklet.addModule(workletUrl()).catch((e) => {
      // addModule 失败时不能把 rejected Promise 永久缓存：否则后续每次调用都直接
      // 复用同一个 rejected Promise，即使资源已恢复也无法重试。
      modulePromise = null;
      throw e;
    });
  }
  return modulePromise;
}

/** 发给 worklet 的有效参数：按住「听原声」时旁路 */
function effectiveFx(): EffectsState {
  const p = persisted;
  return {
    on: p.on && !compare,
    bands: p.bands,
    bass: p.bass,
    width: p.width,
    treble: p.treble,
    depth: p.depth,
    room: p.room,
    vocal: p.vocal,
    loudness: p.loudness,
    spatial: p.spatial,
    orbit: p.orbit,
  };
}

function postToNode(node: AudioWorkletNode, glide = false): void {
  try {
    node.port.postMessage({ type: "set", fx: effectiveFx(), glide });
  } catch {
    /* ignore */
  }
}

function syncToWorklets(): void {
  for (const audio of attachedAudios) {
    const node = fxNodes.get(audio);
    if (node) postToNode(node);
  }
}

/** 跳转（seeked）/切歌时清空滤波器、混响与延迟线的记忆，对应 cloudy shaper.SetPosition */
export function resetEffectState(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  const node = fxNodes.get(audio);
  if (!node) return;
  try {
    node.port.postMessage({ type: "reset" });
  } catch {
    /* ignore */
  }
}

/**
 * 确保音效节点已挂到 audio 的 Web Audio 链路上。
 * - 仅在音效开启（或用户曾打开并保留旁路节点）时创建 worklet，关闭且未挂接时不主动接管；
 * - AudioContext 未 running 时先尝试恢复（播放手势内调用）；
 * - 返回是否已挂接。
 */
export async function ensureEffectsAttached(audio: HTMLAudioElement | null): Promise<boolean> {
  if (!audio) return false;
  lastAudio = audio;
  watchAudio(audio);
  const existing = fxNodes.get(audio);
  if (existing) {
    postToNode(existing);
    return true;
  }
  if (!persisted.on && !compare) {
    // 音效关闭且从未挂接：不接管音频输出，保持原生播放
    return false;
  }
  // 冷却期内不反复重建 AudioContext/重试加载；超过冷却后允许再次尝试。
  if (workletFailedAt > 0 && Date.now() - workletFailedAt < WORKLET_RETRY_COOLDOWN_MS) return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) {
      supported = false;
      return false;
    }
    if (ctx.state !== "running") {
      const ok = await ensureAudioContextActive();
      if (!ok) return false;
      if (lastAudio !== audio) return false;
    }
    // 建立基础链路（source → analyser → outGain → destination）
    const out = getOutputGain(audio);
    if (!out) return false;
    await ensureWorkletModule(ctx);
    // 等待期间可能已被挂接
    const again = fxNodes.get(audio);
    if (again) {
      postToNode(again);
      return true;
    }
    const node = new AudioWorkletNode(ctx, "neobox-fx", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    if (!attachFxNode(audio, node)) return false;
    fxNodes.set(audio, node);
    attachedAudios.add(audio);
    workletFailedAt = 0;
    postToNode(node);
    return true;
  } catch (e) {
    workletFailedAt = Date.now();
    supported = false;
    console.warn("[effects] 加载音效 worklet 失败:", e);
    refresh(false);
    return false;
  }
}

function watchAudio(audio: HTMLAudioElement): void {
  if (watchedAudios.has(audio)) return;
  watchedAudios.add(audio);
  // 播放真正开始时再尝试挂接一次（AudioContext 可能刚被激活）
  audio.addEventListener("playing", () => {
    if (persisted.on || compare) void ensureEffectsAttached(audio);
  });
  // seek 后清空 DSP 记忆，避免上一段声音的混响/滤波残留
  audio.addEventListener("seeked", () => resetEffectState(audio));
}

/** 供切歌流程调用：新曲目上重置效果器状态 */
export function onEffectTrackStarted(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  lastAudio = audio;
  watchAudio(audio);
  resetEffectState(audio);
  if (persisted.on || compare) void ensureEffectsAttached(audio);
}

// ───────────────────────── 状态变更 API ─────────────────────────

/** 开关音效（不改预设） */
export function setEffectsEnabled(on: boolean): void {
  persisted.on = !!on;
  refresh(true);
  if (persisted.on) void ensureEffectsAttached(lastAudio);
}

function markCustom(): void {
  persisted.on = true;
  persisted.preset = CUSTOM_PRESET;
}

/** 选用一个预设：与 cloudy usePreset 一致，只覆盖 10 段 / 低音 / 声场 / 人声 / 响度，并开启音效 */
export function applyEffectsPreset(id: string): void {
  if (id === CUSTOM_PRESET) {
    markCustom();
    refresh(true);
    void ensureEffectsAttached(lastAudio);
    return;
  }
  const p = EFFECT_PRESETS.find((x) => x.id === id);
  if (!p) return;
  persisted.on = true;
  persisted.bands = p.bands.slice();
  persisted.bass = p.bass;
  persisted.width = p.width;
  persisted.vocal = p.vocal;
  persisted.loudness = p.loudness;
  persisted.preset = p.id;
  refresh(true);
  void ensureEffectsAttached(lastAudio);
}

export type EffectsFineKey = "bass" | "treble" | "vocal" | "loudness" | "depth" | "width";

/** 拖动均衡曲线 / 细调：开启音效并切到自定义 */
export function setEffectsFine(key: EffectsFineKey, value: number): void {
  const v = Number.isFinite(value) ? value : 0;
  switch (key) {
    case "bass":
      persisted.bass = clamp(v, -1, 1);
      break;
    case "treble":
      persisted.treble = clamp(v, -1, 1);
      break;
    case "vocal":
      persisted.vocal = clamp(v, 0, 1);
      break;
    case "loudness":
      persisted.loudness = clamp(v, 0, 1);
      break;
    case "depth":
      persisted.depth = clamp(v, 0, 1);
      break;
    case "width":
      persisted.width = clamp(v, 0, 1);
      break;
  }
  markCustom();
  refresh(true);
  void ensureEffectsAttached(lastAudio);
}

export function setEffectBand(index: number, gain: number): void {
  if (index < 0 || index >= EFFECT_BAND_COUNT) return;
  persisted.bands[index] = clamp(Number.isFinite(gain) ? gain : 0, -EFFECT_RANGE, EFFECT_RANGE);
  markCustom();
  refresh(true);
  void ensureEffectsAttached(lastAudio);
}

/** 重置六项细调（低音/高音/人声/响度/纵深/声场） */
export function resetEffectsFine(): void {
  persisted.bass = 0;
  persisted.treble = 0;
  persisted.vocal = 0;
  persisted.loudness = 0;
  persisted.depth = 0;
  persisted.width = 0;
  markCustom();
  refresh(true);
  void ensureEffectsAttached(lastAudio);
}

/**
 * 空间（8D / 360°）、转速、环境房间：与 cloudy 一样「随预设保留」，
 * 不改预设名；选 8D / 360° / 具体房间时自动开启音效。
 */
export function setEffectsSpace(patch: { spatial?: string; orbit?: number; room?: string }): void {
  if (patch.spatial !== undefined) {
    persisted.spatial = patch.spatial;
    if (patch.spatial) persisted.on = true;
  }
  if (patch.orbit !== undefined) {
    persisted.orbit = clamp(Number.isFinite(patch.orbit) ? patch.orbit : 0, 0, 1);
  }
  if (patch.room !== undefined) {
    persisted.room = patch.room;
    if (patch.room) persisted.on = true;
  }
  refresh(true);
  void ensureEffectsAttached(lastAudio);
}

/** 按住「听原声」：旁路音效但不改动开关与参数 */
export function setEffectsCompare(held: boolean): void {
  const next = !!held;
  if (compare === next) return;
  compare = next;
  refresh(false);
}

/** 预设显示名（智能/情绪自动预设不在 NeoBox 中，未知 id 回退为自定义） */
export function effectPresetLabel(preset: string): string {
  const hit = EFFECT_PRESETS.find((p) => p.id === preset);
  if (hit) return hit.label;
  if (preset === CUSTOM_PRESET) return "自定义";
  return "原声";
}

export function effectPresetDesc(preset: string): string {
  const hit = EFFECT_PRESETS.find((p) => p.id === preset);
  if (hit) return hit.desc;
  if (preset === CUSTOM_PRESET) return "拖动曲线上的点调整，双击归零";
  return "不做处理，保留录音原貌";
}

/** 频率标签：31、1k、16k（同 cloudy freqLabel） */
export function effectFreqLabel(f: number): string {
  if (f >= 1000) return `${Math.trunc(f / 1000)}k`;
  return String(Math.trunc(f));
}

/** 增益标签：+3、-2.5、0 */
export function effectGainLabel(g: number): string {
  if (g === 0) return "0";
  if (Number.isInteger(g)) return `${g > 0 ? "+" : ""}${g}`;
  return `${g > 0 ? "+" : ""}${g.toFixed(1)}`;
}

/** 细调数值文案：0、40%、+15%、−20% */
export function effectAmountLabel(v: number, lo: number): string {
  const n = Math.round(Math.abs(v) * 100);
  if (n === 0) return "0";
  if (lo >= 0) return `${n}%`;
  return `${v > 0 ? "+" : "−"}${n}%`;
}