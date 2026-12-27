import { memo, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import type { LyricLine } from "@/lib/music-utils";
import { ensureAudioContextActive, getAudioContext, getMediaSource } from "@/lib/audio-spectrum";
import {
  AN_BANDS,
  MusicAnalyzer,
  makeAnalysisSample,
  keyName,
  type AnalysisSample,
} from "@/lib/music-analysis";
import {
  ensureTrackLoudness,
  getLoudnessNormalizeState,
  subscribeLoudnessNormalize,
  type LoudnessNormalizeState,
} from "@/lib/loudness-normalize";
import { useMusicStore } from "@/stores/music-store";

/**
 * 音乐播放器「分析」样式（移植自 cloudy 的 Now Playing → 分析页）。
 *
 * 布局按 1280×1036 的设计稿绘制后整体缩放：顶部歌曲卡片（封面 + 探出的唱片 +
 * 正在播放信息 / 音源 chips / 播放控制 / 进度 / 迷你频谱），中部分析卡片
 * （立体声频谱、频谱瀑布、响度曲线、速度 / 调性、电平 / 平衡 / 宽度、12 项读数），
 * 下方当前歌词与下一句。
 *
 * 音频分析：经同一条 Web Audio 链路旁路接入 ScriptProcessorNode，拿到真实 PCM
 * 后由 MusicAnalyzer 实时计算（见 @/lib/music-analysis）；整首响度在后台拉取并
 * 解码整个音频后按 EBU R128 积分。
 */

// ── 设计稿坐标（与 cloudy ui_analysis.go 对齐） ──
const AW = 1280;
const AW_MOST = 1560;
const AH = 1036;
const TIGHT_H = 421 + 420 + 16; // 857：不含歌词行
const TIGHT = 0.62;
const INFO_Y = 18;
const INFO_H = 360;
const CARD_Y = 421;
const CARD_H = 420;
const LYRIC_Y = 898;
const TEXT_X = 615;
const LX = 43;
const LOUD_Y = 324;
const LOUD_H = 76;
const COVER = 396;
const SLEEVE_X = 32;
const REC_X = 187;
const REC_Y = 22;
const REC_D = 352;
const METER_Y = 128;
const METER_GAP = 26;
const READ_Y = 236;
const READ_GAP = 60;
const READ_X = [0, 82, 165, 247];
const READ_NAMES = [
  "短期响度",
  "瞬时响度",
  "峰值 dB",
  "削波",
  "低频",
  "中频",
  "高频",
  "亮度",
  "动态 dB",
  "相关",
  "主频 Hz",
  "剩余",
];
const READ_HINTS = [
  "最近 3 秒的响度，按 EBU R128 标准测量；流媒体上的歌大多在 -14 左右",
  "最近 0.4 秒的响度（LUFS），跟着每一拍起伏",
  "最近 0.3 秒里最大的采样值；0 是满幅，到了 0 就可能削波失真，旁边会亮红点",
  "这首歌到现在有几次达到满幅（0 dBFS），次数越多越可能听到失真",
  "约 100 Hz 以下（鼓、贝斯）的能量",
  "约 100 Hz 到 1 kHz（人声、大部分乐器）的能量",
  "约 1 kHz 以上（镲片、齿音、空气感）的能量",
  "声音的重心偏高还是偏低，越大听起来越明亮",
  "近 30 秒里响的地方和轻的地方差多少 dB，越大起伏越大，压缩得越狠越小",
  "左右声道有多像：1 是完全一样（单声道），0 是毫不相关，负数说明相位相反",
  "此刻最响的频率",
  "这首歌还剩多久",
];
const METER_NAMES = ["左", "右", "平衡", "宽度"];
const METER_HINTS = [
  "左声道此刻的电平，竖线是刚才的峰值",
  "右声道此刻的电平，竖线是刚才的峰值",
  "左右哪边更响：圆点偏左是左声道更响，在中线上是一样响",
  "立体声有多宽：0 是单声道，越大左右两边差得越多",
];
const TICKS: ReadonlyArray<{ hz: number; name: string }> = [
  { hz: 50, name: "50" },
  { hz: 100, name: "100" },
  { hz: 200, name: "200" },
  { hz: 500, name: "500" },
  { hz: 1000, name: "1k" },
  { hz: 2000, name: "2k" },
  { hz: 5000, name: "5k" },
  { hz: 10000, name: "10k" },
];
const GRAM_W = 220;
const AN_FULL = 0.999;
const OUT_WAIT = 0.22;
const OUT_DUR = 0.62;
const TUCK = 165;


function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : Number.isFinite(v) ? v : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function easeOutCubic(x: number): number {
  const t = 1 - x;
  return 1 - t * t * t;
}

function anPitch(hz: number): number {
  return Math.log(hz / 30) / Math.log(16000 / 30);
}

function lufsShown(lufs: number): number {
  return clamp01((lufs + 30) / 26);
}

function clock(sec: number): string {
  let s = Math.floor(Number.isFinite(sec) && sec > 0 ? sec : 0);
  const m = Math.floor(s / 60);
  s = s % 60;
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

function cols(W: number): { textW: number; rc: number; lw: number; lr: number } {
  const rc = W - 361;
  const lw = rc - 48 - LX;
  return { textW: W - TEXT_X - 56, rc, lw, lr: rc - 48 };
}

function parseRgb(c: string): [number, number, number] {
  if (!c) return [255, 255, 255];
  const s = c.trim();
  const m = s.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const p = m[1].split(",").map((v) => parseFloat(v));
    if (p.length >= 3 && p.every((v) => Number.isFinite(v))) return [p[0], p[1], p[2]];
  }
  const h = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (h) {
    let x = h[1];
    if (x.length === 3) x = x[0] + x[0] + x[1] + x[1] + x[2] + x[2];
    return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16)];
  }
  return [255, 255, 255];
}

function rrect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

// ── 视图状态（与 cloudy anView 字段一一对应，跨帧保留缓动与历史） ──
class ViewState {
  stepped = 0;
  lastPos = 0;
  wasPlaying = false;
  l = new Float32Array(AN_BANDS);
  r = new Float32Array(AN_BANDS);
  pkL = new Float32Array(AN_BANDS);
  pkR = new Float32Array(AN_BANDS);
  lvL = 0;
  lvR = 0;
  holdL = 0;
  holdR = 0;
  holdLAt = -1e9;
  holdRAt = -1e9;
  bal = 0;
  wid = 0;
  low = 0;
  mid = 0;
  high = 0;
  bright = 0;
  corr = 0;
  peakBand = -1;
  peakHz = 0;
  live = false;
  liveAt = -1e9;
  loud = new Float32Array(300);
  loudLin = new Float32Array(300);
  loudN = 0;
  loudI = 0;
  loudAt = 0;
  lufsAt = 0;
  loudNow = 0;
  loudNowOK = false;
  loudTarget = 0;
  loudShown = 0;
  loudPeak = 0;
  dr = 0;
  readAt = 0;
  lufsM = 0;
  lufsS = 0;
  lufsOK = false;
  peak = 0;
  peakSong = 0;
  clips = 0;
  clipAt = -1e9;
  songLUFS = 0;
  songGain = 0;
  songOK = false;
  key = "";
  keySure = 0;
  paused = 0;
  bpm = 0;
  bpmConf = 0;
  beat = 0;
  beatAt = -1e9;
  flux = 0;
  lastLow = 0;
  turn = 0;
  spin = 0;
  recAt = 0;
  outAt = 0;
  gramAt = 0;

  /** 换歌：清掉属于上一首的读数（缓动图形保留，和 Go 一样自然回落） */
  resetSong(): void {
    this.peakSong = 0;
    this.clips = 0;
    this.key = "";
    this.keySure = 0;
    this.readAt = 0;
    this.peak = 0;
    this.lufsOK = false;
    this.lufsM = 0;
    this.lufsS = 0;
    this.loudN = 0;
    this.loudI = 0;
    this.lufsAt = 0;
    this.loudAt = 0;
    this.loudPeak = 0;
    this.loudShown = 0;
    this.loudTarget = 0;
    this.dr = 0;
    this.bpm = 0;
    this.bpmConf = 0;
    this.beat = 0;
    this.flux = 0;
    this.lastLow = 0;
    this.wasPlaying = false;
    this.pkL.fill(0);
    this.pkR.fill(0);
  }
}

interface Readout {
  bpm: number;
  bpmSure: string;
  key: string;
  keySure: string;
  vals: string[];
  loudNote: string;
  clipLight: boolean;
}

interface LayoutState {
  s: number;
  W: number;
  tall: number;
  showLyrics: boolean;
  x0: number;
  y0: number;
}

export interface MusicAnalysisViewProps {
  active: boolean;
  audio: HTMLAudioElement | null;
  songId: string;
  songName: string;
  artistName: string;
  albumName: string;
  coverUrl: string;
  accent: string;
  lyrics: LyricLine[];
  lyricsLoading: boolean;
  qualityLabel: string;
  bitrate: number;
  localPath: string;
  provider: string;
  /** 本地歌曲且没有歌词：不留歌词行，整块布局收紧 */
  noLyrics?: boolean;
}

function MusicAnalysisViewInner(props: MusicAnalysisViewProps) {
  const {
    active,
    audio,
    songName,
    artistName,
    albumName,
    coverUrl,
    accent,
    qualityLabel,
    bitrate,
    localPath,
    provider,
    noLyrics = false,
  } = props;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<HTMLCanvasElement | null>(null);
  const miniRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const recLabelRef = useRef<HTMLDivElement | null>(null);
  const recWrapRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const curTimeRef = useRef<HTMLDivElement | null>(null);
  const durTimeRef = useRef<HTMLDivElement | null>(null);

  const propsRef = useRef(props);
  propsRef.current = props;

  const viewRef = useRef<ViewState | null>(null);
  if (!viewRef.current) viewRef.current = new ViewState();
  const sampleRef = useRef<AnalysisSample | null>(null);
  if (!sampleRef.current) sampleRef.current = makeAnalysisSample();

  const engineRef = useRef<MusicAnalyzer | null>(null);
  const gramRef = useRef<{ a: HTMLCanvasElement | null; b: HTMLCanvasElement | null; front: 0 | 1 }>({
    a: null,
    b: null,
    front: 0,
  });
  const dragRef = useRef<number | null>(null);
  const lyricShownRef = useRef({ main: "", next: "" });
  const normRef = useRef<LoudnessNormalizeState>(getLoudnessNormalizeState());
  const firstSongRef = useRef(true);

  const [layout, setLayout] = useState<LayoutState>({
    s: 1,
    W: AW,
    tall: AH,
    showLyrics: !noLyrics,
    x0: 0,
    y0: 0,
  });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [sampleRate, setSampleRate] = useState(48000);
  const isPlaying = useMusicStore((s) => s.isPlaying);
  // 音量均衡 / 整首响度状态（由 loudness-normalize 统一测量与缓存，与播放增益同源）
  const [norm, setNorm] = useState<LoudnessNormalizeState>(getLoudnessNormalizeState);
  normRef.current = norm;

  const [readout, setReadout] = useState<Readout>({
    bpm: 0,
    bpmSure: "把握低",
    key: "",
    keySure: "把握低",
    vals: Array(12).fill("--"),
    loudNote: "瞬时 LUFS · 近 30 秒",
    clipLight: false,
  });
  const [lyric, setLyric] = useState({ main: "", next: "" });

  // ── 尺寸 / 缩放（对应 analysisScale + anCols） ──
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth || 1;
      const h = el.clientHeight || 1;
      const fit = (tallH: number) => Math.max(0.4, Math.min(1.1, (w - 72) / AW, (h - 24) / tallH));
      let tall = AH;
      let s = fit(AH);
      if (noLyrics || s < TIGHT) {
        tall = TIGHT_H;
        s = fit(TIGHT_H);
      }
      const W = Math.max(AW, Math.min(AW_MOST, (w - 96) / s));
      const x0 = (w - W * s) / 2;
      const y0 = Math.max(0, (h - tall * s) / 2);
      setLayout((prev) => {
        if (
          prev.s === s &&
          prev.W === W &&
          prev.tall === tall &&
          prev.x0 === x0 &&
          prev.y0 === y0 &&
          prev.showLyrics === (tall >= AH)
        ) {
          return prev;
        }
        return { s, W, tall, showLyrics: tall >= AH, x0, y0 };
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [noLyrics]);

  // ── 换歌：引擎与读数重置，唱片重新从封套里滑出 ──
  useEffect(() => {
    const v = viewRef.current!;
    v.resetSong();
    engineRef.current?.reset();
    lyricShownRef.current = { main: "", next: "" };
    setLyric({ main: "", next: "" });
    if (!firstSongRef.current) v.outAt = performance.now() / 1000;
    firstSongRef.current = false;
  }, [props.songId]);

  // ── 旁路接入 ScriptProcessor 取真实 PCM ──
  useEffect(() => {
    if (!active || !audio) return;
    let disposed = false;
    let sourceNode: MediaElementAudioSourceNode | null = null;
    let sp: ScriptProcessorNode | null = null;
    let mute: GainNode | null = null;
    // 旁路建立成功或卸载后立即注销重试定时器：旧实现即使 sp 已创建，仍会每 800ms 空转唤醒一次。
    let retryTimer: number | null = null;
    const stopRetry = () => {
      if (retryTimer !== null) {
        window.clearInterval(retryTimer);
        retryTimer = null;
      }
    };

    const trySetup = () => {
      if (disposed || sp) return;
      const ctx = getAudioContext();
      if (!ctx) return;
      const ensure = ctx.state === "running" ? Promise.resolve(true) : ensureAudioContextActive();
      void ensure.then((ok) => {
        if (!ok || disposed || sp) return;
        const source = getMediaSource(audio);
        if (!source) return;
        try {
          const anyCtx = ctx as unknown as {
            createScriptProcessor?: (size: number, inCh: number, outCh: number) => ScriptProcessorNode;
            createJavaScriptNode?: (size: number, inCh: number, outCh: number) => ScriptProcessorNode;
          };
          const node = anyCtx.createScriptProcessor
            ? anyCtx.createScriptProcessor(1024, 2, 2)
            : anyCtx.createJavaScriptNode
              ? anyCtx.createJavaScriptNode(1024, 2, 2)
              : null;
          if (!node) return;
          node.channelCount = 2;
          node.channelCountMode = "explicit";
          node.channelInterpretation = "speakers";
          const g = ctx.createGain();
          g.gain.value = 0; // 静音旁路：只为驱动 ScriptProcessor 出帧，不重复出声
          const engine = new MusicAnalyzer(ctx.sampleRate);
          node.onaudioprocess = (ev: AudioProcessingEvent) => {
            const eng = engineRef.current;
            if (!eng) return;
            const inBuf = ev.inputBuffer;
            if (!inBuf || inBuf.numberOfChannels < 1) return;
            const l = inBuf.getChannelData(0);
            const r = inBuf.numberOfChannels > 1 ? inBuf.getChannelData(1) : l;
            eng.process(l, r, inBuf.length);
          };
          source.connect(node);
          node.connect(g);
          g.connect(ctx.destination);
          sourceNode = source;
          sp = node;
          mute = g;
          engineRef.current = engine;
          stopRetry();
          setSampleRate(ctx.sampleRate);
        } catch (e) {
          console.warn("[analysis] 接入分析用 ScriptProcessor 失败:", e);
        }
      });
    };

    trySetup();
    retryTimer = window.setInterval(trySetup, 800);
    return () => {
      disposed = true;
      stopRetry();
      if (sp) {
        sp.onaudioprocess = null;
        try {
          sourceNode?.disconnect(sp);
        } catch {
          /* ignore */
        }
        try {
          sp.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (mute) {
        try {
          mute.disconnect();
        } catch {
          /* ignore */
        }
      }
      engineRef.current = null;
    };
  }, [active, audio]);

  // ── 音量均衡状态订阅（整首响度由该模块测量并缓存） ──
  useEffect(() => {
    setNorm(getLoudnessNormalizeState());
    return subscribeLoudnessNormalize(setNorm);
  }, []);
  // 进入分析样式且当前曲目还没测出整首响度时，请求后台测一次（即使均衡关闭）
  useEffect(() => {
    if (!active) return;
    ensureTrackLoudness();
  }, [active, props.songId]);

  // ── 主循环：步进 + 绘制（每帧只改画布和文本节点，不重建 React 树） ──
  useEffect(() => {
    if (!active) return;
    let raf = 0;

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const p = propsRef.current;
      const audioEl = p.audio;
      if (!audioEl) return;
      const now = performance.now() / 1000;
      const v = viewRef.current!;
      const st = useMusicStore.getState();
      const playing = st.isPlaying;
      const engine = engineRef.current;

      // 时序
      let dt = v.stepped ? now - v.stepped : 1 / 60;
      if (!v.stepped || dt > 0.25) dt = 1 / 60;
      if (dt <= 0) dt = 1 / 60;
      v.stepped = now;

      // 暂停的灰化缓动 + 拍点衰减
      const pk = 1 - Math.exp(-dt * 8);
      v.paused += ((playing ? 0 : 1) - v.paused) * pk;
      v.beat = Math.max(0, v.beat - dt * 4);

      // 拖动进度检测（与上帧预期位置差 >0.45s 视为 seek）
      const pos = audioEl.currentTime || 0;
      if (playing) {
        if (v.wasPlaying && Math.abs(pos - (v.lastPos + dt)) > 0.45) engine?.onSeek();
        v.lastPos = pos;
      }
      v.wasPlaying = playing;

      // 唱片转速（起转 / 停转像转盘一样缓动）
      if (now !== v.recAt) {
        let dtr = now - v.recAt;
        if (!v.recAt || dtr > 0.25) dtr = 1 / 60;
        v.recAt = now;
        const to = playing ? 1 : 0;
        let k = 1 - Math.exp(-dtr * 6);
        if (to < v.spin) k = 1 - Math.exp(-dtr * 3.5);
        v.spin += (to - v.spin) * k;
        if (Math.abs(to - v.spin) < 0.002) v.spin = to;
        v.turn = (v.turn + ((dtr * 200 * v.spin) % 360)) % 360;
      }

      // ── 分析步进（anView.step） ──
      if (playing) {
        const an = sampleRef.current!;
        const ok = !!engine && engine.sample(an);
        if (ok) {
          v.live = true;
          v.liveAt = now;
        } else if (now - v.liveAt > 0.4) {
          v.live = false;
        }
        const up = 1 - Math.exp(-dt * 24);
        const down = 1 - Math.exp(-dt * 7);
        const ease = (x: number, to: number) => x + (to - x) * (to > x ? up : down);
        let sumL = 0;
        let sumR = 0;
        let diff = 0;
        let wsum = 0;
        let top = 0;
        let low = 0;
        let mid = 0;
        let high = 0;
        let topI = -1;
        for (let i = 0; i < AN_BANDS; i++) {
          const a = ok ? an.L[i] : 0;
          const b = ok ? an.R[i] : 0;
          v.l[i] = ease(v.l[i], a);
          v.r[i] = ease(v.r[i], b);
          v.pkL[i] = Math.max(v.l[i], v.pkL[i] - dt * 0.35);
          v.pkR[i] = Math.max(v.r[i], v.pkR[i] - dt * 0.35);
          sumL += v.l[i];
          sumR += v.r[i];
          diff += Math.abs(v.l[i] - v.r[i]);
          const mono = (v.l[i] + v.r[i]) / 2;
          if (mono > top) {
            top = mono;
            topI = i;
          }
          wsum += mono * i;
          if (i < 12) low += mono;
          else if (i < 36) mid += mono;
          else high += mono;
        }
        const lvOf = (rms: number) => (rms <= 0 ? 0 : clamp01((20 * Math.log10(rms) + 54) / 60));
        const tl = ok ? lvOf(an.rmsL) : 0;
        const tr = ok ? lvOf(an.rmsR) : 0;
        v.lvL = ease(v.lvL, tl);
        v.lvR = ease(v.lvR, tr);
        const hold = (lv: number, cur: number, at: number): [number, number] => {
          if (lv >= cur) return [lv, now];
          if (now - at > 0.9) return [Math.max(lv, cur - dt * 0.5), at];
          return [cur, at];
        };
        [v.holdL, v.holdLAt] = hold(v.lvL, v.holdL, v.holdLAt);
        [v.holdR, v.holdRAt] = hold(v.lvR, v.holdR, v.holdRAt);
        const ss = 1 - Math.exp(-dt * 6);
        const tot = sumL + sumR;
        let bal = 0;
        let wid = 0;
        let bright = 0;
        if (tot > 0.05) {
          bal = (sumR - sumL) / tot;
          wid = clamp01((diff / tot) * 2.5);
          bright = clamp01(wsum / (tot / 2) / 40);
        }
        v.bal += (bal - v.bal) * ss;
        v.wid += (wid - v.wid) * ss;
        v.bright += (bright - v.bright) * ss;
        v.low += (clamp01((low / 12) * 1.25) - v.low) * ss;
        v.mid += (clamp01((mid / 24) * 1.4) - v.mid) * ss;
        v.high += (clamp01((high / 28) * 1.7) - v.high) * ss;
        v.corr += ((ok ? an.corr : 0) - v.corr) * ss;
        v.peakBand = -1;
        if (top > 0.04) {
          v.peakBand = topI;
          v.peakHz = engine ? engine.bandHz(topI) : 0;
        }
        // 没有测出速度时：低频能量突然抬升就闪一拍
        if (ok && v.bpm === 0) {
          const rise = Math.max(0, an.low - v.lastLow);
          v.lastLow = an.low;
          v.flux += (rise - v.flux) * 0.05;
          if (rise > v.flux * 1.8 + 0.03 && now - v.beatAt > 0.22) {
            v.beat = 1;
            v.beatAt = now;
          }
        }
        // 5 次/秒读数
        if (now - v.readAt >= 0.2) {
          v.readAt = now;
          const lr = engine ? engine.loudness() : null;
          if (lr) {
            v.lufsM = lr.momentary;
            v.lufsS = lr.shortTerm;
            v.lufsOK = true;
          } else {
            v.lufsOK = false;
          }
          v.peak = engine ? engine.peak(0.3) : 0;
          v.peakSong = Math.max(v.peakSong, v.peak);
          if (v.peak >= AN_FULL && now - v.clipAt > 0.5) {
            v.clips++;
            v.clipAt = now;
          }
          const tl2 = normRef.current;
          v.songOK = tl2.known && tl2.lufs != null;
          if (v.songOK) {
            v.songLUFS = tl2.lufs as number;
            v.songGain = tl2.gainDb;
          }
          if (engine) {
            const ch = engine.chroma();
            if (ch.seconds >= 8) {
              const kn = keyName(Array.from(ch.chroma));
              v.key = kn.name;
              v.keySure = kn.sure;
            }
          }
          const vals = buildReadings(v, audioEl, pos);
          const loudNote = "瞬时 LUFS · 近 30 秒" + (v.songOK ? ` · 整首 ${v.songLUFS.toFixed(1)}` : "");
          const bpmSure = v.bpmConf > 0.5 ? "把握高" : v.bpmConf > 0.25 ? "把握中" : "把握低";
          const keySure = v.keySure > 0.12 ? "把握高" : v.keySure > 0.05 ? "把握中" : "把握低";
          const clipLight = v.peak >= AN_FULL && now - v.clipAt < 2;
          const bpmInt = v.bpm > 0 ? Math.round(v.bpm) : 0;
          setReadout((prev) => {
            if (
              prev.bpm === bpmInt &&
              prev.bpmSure === bpmSure &&
              prev.key === v.key &&
              prev.keySure === keySure &&
              prev.loudNote === loudNote &&
              prev.clipLight === clipLight &&
              prev.vals.every((x, i) => x === vals[i])
            ) {
              return prev;
            }
            return { bpm: bpmInt, bpmSure, key: v.key, keySure, vals, loudNote, clipLight };
          });
        }
        // 瞬时响度 30 次/秒：给左侧响度条逐帧跟随
        if (now - v.lufsAt >= 0.033) {
          v.lufsAt = now;
          const lr = engine ? engine.loudness() : null;
          if (lr) {
            v.loudNow = lr.momentary;
            v.loudNowOK = true;
            v.loudTarget = lufsShown(lr.momentary);
          } else {
            v.loudNowOK = false;
          }
        }
        // 响度条：快起慢落
        let kk = 1 - Math.exp(-dt * 45);
        if (v.loudShown > v.loudTarget) kk = 1 - Math.exp(-dt * 9);
        v.loudShown += (v.loudTarget - v.loudShown) * kk;
        if (v.loudShown > v.loudPeak) v.loudPeak = v.loudShown;
        else v.loudPeak = Math.max(v.loudPeak - dt * 0.12, v.loudShown);
        // 响度环 10 次/秒，30 秒
        if (now - v.loudAt >= 0.1) {
          v.loudAt = now;
          const rms = ok ? (an.rmsL + an.rmsR) / 2 : 0;
          let shown = (v.lvL + v.lvR) / 2;
          if (v.loudNowOK) shown = lufsShown(v.loudNow);
          v.loud[v.loudI] = shown;
          v.loudLin[v.loudI] = rms;
          v.loudI = (v.loudI + 1) % v.loud.length;
          v.loudN = Math.min(v.loudN + 1, v.loud.length);
          v.dr = dynamicRange(v.loudLin, v.loudI, v.loudN);
        }
        // 速度（投票结果）与拍点
        const bp = engine ? engine.bpm() : null;
        if (bp) {
          v.bpm = bp.bpm;
          v.bpmConf = bp.confidence;
        } else if (!v.live && now - v.liveAt > 20) {
          v.bpm = 0;
          v.bpmConf = 0;
        }
        const since = engine ? engine.sinceBeat() : null;
        if (since != null && v.bpm > 0) {
          v.beat = Math.max(v.beat, 1 - since * 4);
        }
      }

      // ── 歌词行 ──
      const lyr = p.lyrics;
      let main = "";
      let next = "";
      if (p.noLyrics) {
        main = "";
      } else if (lyr.length === 0) {
        if (!p.lyricsLoading) main = "纯音乐，请欣赏";
      } else {
        let idx = -1;
        for (let i = 0; i < lyr.length; i++) {
          if (lyr[i].time <= pos + 0.15) idx = i;
          else break;
        }
        if (idx >= 0) {
          main = lyr[idx].text;
          if (idx + 1 < lyr.length) next = lyr[idx + 1].text;
        } else {
          next = lyr[0].text;
        }
      }
      if (lyricShownRef.current.main !== main || lyricShownRef.current.next !== next) {
        lyricShownRef.current = { main, next };
        setLyric({ main, next });
      }

      // ── 绘制 ──
      const L = layoutRef.current;
      const { s, W, tall } = L;
      const { textW, rc, lw, lr } = cols(W);
      const fl = Math.min(0.85, 1.4 * s);
      const small = (size: number) => Math.max(size * fl, size * s) / s; // 小字保底：设计稿单位
      const rgb = parseRgb(p.accent);
      const ac = (a: number) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;

      // 唱片标签旋转 + 出套滑出
      if (recLabelRef.current) recLabelRef.current.style.transform = `rotate(${v.turn}deg)`;
      if (recWrapRef.current) {
        let tx = 0;
        if (v.outAt > 0) {
          const k = clamp01((now - v.outAt - OUT_WAIT) / OUT_DUR);
          if (k >= 1) v.outAt = 0;
          else tx = -(1 - easeOutCubic(k)) * TUCK;
        }
        recWrapRef.current.style.transform = tx !== 0 ? `translateX(${tx}px)` : "none";
      }

      // 进度条 / 时间
      const dur =
        Number.isFinite(audioEl.duration) && audioEl.duration > 0
          ? audioEl.duration
          : ((st.currentSong?.duration || 0) / 1000);
      const drag = dragRef.current;
      const pct = drag != null ? drag : dur > 0 ? clamp01(pos / dur) : 0;
      if (fillRef.current) fillRef.current.style.width = `${pct * 100}%`;
      if (knobRef.current) {
        knobRef.current.style.left = `${pct * 100}%`;
        knobRef.current.style.opacity = drag != null ? "1" : "0";
      }
      if (curTimeRef.current) curTimeRef.current.textContent = clock(drag != null ? drag * dur : pos);
      if (durTimeRef.current) durTimeRef.current.textContent = clock(dur);

      // 暂停遮罩
      if (overlayRef.current) {
        overlayRef.current.style.opacity = String(clamp01(v.paused));
        overlayRef.current.style.display = v.paused > 0.01 ? "flex" : "none";
      }

      // ── 分析卡片画布 ──
      const cv = chartRef.current;
      if (cv) {
        const ck = Math.min(2.5, Math.max(1, (window.devicePixelRatio || 1) * Math.max(1, s)));
        const pw = Math.round(W * ck);
        const ph = Math.round(CARD_H * ck);
        if (cv.width !== pw || cv.height !== ph) {
          cv.width = pw;
          cv.height = ph;
        }
        const ctx = cv.getContext("2d");
        if (ctx) {
          ctx.setTransform(ck, 0, 0, ck, 0, 0);
          ctx.clearRect(0, 0, W, CARD_H);
          const fontStack = `system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`;

          // 1) 立体声频谱：左向上、右向下，峰值条，最响频段标记
          const spX = LX;
          const spY = 62;
          const spW = lw;
          const spH = 112;
          const mid = spY + spH / 2;
          const slot = spW / AN_BANDS;
          const bw = Math.max(1, slot * 0.56);
          const cap = Math.max(1, 2);
          const maxH = spH / 2 - cap - 1;
          ctx.fillStyle = "rgba(255,255,255,0.2)";
          ctx.fillRect(spX, mid, spW, 1);
          const shape = (x: number) => Math.pow(clamp01(x), 1.3);
          for (let i = 0; i < AN_BANDS; i++) {
            const x = spX + i * slot + (slot - bw) / 2;
            const l = shape(v.l[i]);
            const rr = shape(v.r[i]);
            const hl = Math.max(1, l * maxH);
            const hr = Math.max(1, rr * maxH);
            ctx.fillStyle = `rgba(255,255,255,${0.3 + 0.6 * l})`;
            ctx.fillRect(x, mid - hl, bw, hl);
            ctx.fillStyle = `rgba(255,255,255,${0.2 + 0.5 * rr})`;
            ctx.fillRect(x, mid + 1, bw, hr);
            const pl = shape(v.pkL[i]) * maxH;
            if (pl > 2) {
              ctx.fillStyle = ac(1);
              ctx.fillRect(x, mid - pl - cap - 1, bw, cap);
            }
            const pr = shape(v.pkR[i]) * maxH;
            if (pr > 2) {
              ctx.fillStyle = ac(0.75);
              ctx.fillRect(x, mid + 2 + pr, bw, cap);
            }
          }
          if (v.peakBand >= 0) {
            ctx.fillStyle = ac(1);
            ctx.fillRect(spX + v.peakBand * slot, spY - 6, Math.max(2, slot), Math.max(2, 2));
          }
          for (const t of TICKS) {
            const x = spX + spW * anPitch(t.hz);
            ctx.fillStyle = "rgba(255,255,255,0.3)";
            ctx.fillRect(x, spY + spH + 2, 1, 4);
          }

          // 2) 频谱瀑布（最近 6 秒，最新一列在右）
          const gram = gramRef.current;
          if (!gram.a) {
            gram.a = document.createElement("canvas");
            gram.a.width = GRAM_W;
            gram.a.height = AN_BANDS;
            gram.b = document.createElement("canvas");
            gram.b.width = GRAM_W;
            gram.b.height = AN_BANDS;
          }
          if (now - v.gramAt >= 0.028 && ((v.live || v.lvL + v.lvR >= 0.01) && playing) && gram.b) {
            v.gramAt = now;
            const front = gram.front === 0 ? gram.a! : gram.b;
            const back = gram.front === 0 ? gram.b : gram.a;
            const bc = back.getContext("2d");
            if (bc) {
              bc.clearRect(0, 0, GRAM_W, AN_BANDS);
              bc.drawImage(front, -1, 0);
              for (let y = 0; y < AN_BANDS; y++) {
                const b = AN_BANDS - 1 - y;
                const lv = Math.pow(clamp01((v.l[b] + v.r[b]) / 2), 1.8);
                if (lv < 0.02) continue;
                const cr = Math.round(rgb[0] + (255 - rgb[0]) * lv);
                const cg = Math.round(rgb[1] + (255 - rgb[1]) * lv);
                const cb = Math.round(rgb[2] + (255 - rgb[2]) * lv);
                bc.fillStyle = `rgba(${cr},${cg},${cb},${Math.min(1, lv * 1.2)})`;
                bc.fillRect(GRAM_W - 1, y, 1, 1);
              }
              gram.front = gram.front === 0 ? 1 : 0;
            }
          }
          const gx = LX;
          const gy = 234;
          const gw = lw;
          const gh = 50;
          ctx.save();
          rrect(ctx, gx, gy, gw, gh, 8);
          ctx.clip();
          ctx.fillStyle = "rgba(255,255,255,0.04)";
          ctx.fillRect(gx, gy, gw, gh);
          const frontCanvas = gram.front === 0 ? gram.a : gram.b;
          if (frontCanvas) ctx.drawImage(frontCanvas, gx, gy, gw, gh);
          ctx.restore();
          ctx.font = `600 ${small(10)}px ${fontStack}`;
          ctx.textAlign = "right";
          ctx.textBaseline = "middle";
          for (const t of TICKS) {
            if (t.hz !== 100 && t.hz !== 1000 && t.hz !== 10000) continue;
            const y = gy + gh * (1 - anPitch(t.hz));
            ctx.fillStyle = "rgba(255,255,255,0.35)";
            ctx.fillRect(gx + gw - 4, y, 4, 1);
            ctx.fillStyle = "rgba(255,255,255,0.42)";
            ctx.fillText(t.name, gx + gw - 7, y - small(10) * 0.55);
          }

          // 3) 响度：左侧瞬时响度条 + 30 秒曲线 + 整首虚线
          const mgX = LX;
          const mgY = LOUD_Y;
          const mgW = 8;
          const mgH = LOUD_H;
          ctx.fillStyle = "rgba(255,255,255,0.07)";
          rrect(ctx, mgX, mgY, mgW, mgH, 3);
          ctx.fill();
          if (v.loudShown > 0) {
            const upH = mgH * v.loudShown;
            ctx.fillStyle = ac(0.9);
            rrect(ctx, mgX, mgY + mgH - upH, mgW, upH, 3);
            ctx.fill();
          }
          if (v.loudPeak > 0) {
            const py = mgY + mgH * (1 - v.loudPeak);
            ctx.fillStyle = ac(1);
            ctx.fillRect(mgX - 2, py, mgW + 4, Math.max(1, 2));
          }
          const lgX = LX + mgW + 8;
          const lgY = LOUD_Y;
          const lgW = lw - mgW - 8;
          const lgH = LOUD_H;
          ctx.fillStyle = "rgba(255,255,255,0.04)";
          rrect(ctx, lgX, lgY, lgW, lgH, 8);
          ctx.fill();
          const pad = lgH * 0.08;
          const yOf = (lv: number) => lgY + pad + (1 - lv) * (lgH - 2 * pad);
          ctx.font = `600 ${small(10)}px ${fontStack}`;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          for (const gl of [-10, -20]) {
            const y = yOf(lufsShown(gl));
            ctx.fillStyle = "rgba(255,255,255,0.07)";
            ctx.fillRect(lgX + 26, y, lgW - 26, 1);
            ctx.fillStyle = "rgba(255,255,255,0.42)";
            ctx.fillText(String(gl), lgX + 6, y - small(10) * 0.55);
          }
          if (v.loudN >= 2) {
            const n = v.loud.length;
            const stepX = lgW / (n - 1);
            const x0 = lgX + (n - v.loudN) * stepX;
            let sum = 0;
            ctx.save();
            rrect(ctx, lgX, lgY, lgW, lgH, 8);
            ctx.clip();
            ctx.beginPath();
            for (let i = 0; i < v.loudN; i++) {
              const lv = v.loud[(v.loudI - v.loudN + i + 2 * n) % n];
              sum += lv;
              const x = x0 + i * stepX;
              const y = yOf(lv);
              if (i === 0) {
                ctx.moveTo(x, lgY + lgH);
                ctx.lineTo(x, y);
              } else {
                ctx.lineTo(x, y);
              }
            }
            ctx.lineTo(x0 + (v.loudN - 1) * stepX, lgY + lgH);
            ctx.closePath();
            ctx.fillStyle = "rgba(255,255,255,0.12)";
            ctx.fill();
            // 折线
            ctx.beginPath();
            for (let i = 0; i < v.loudN; i++) {
              const lv = v.loud[(v.loudI - v.loudN + i + 2 * n) % n];
              const x = x0 + i * stepX;
              const y = yOf(lv);
              if (i === 0) ctx.moveTo(x, y);
              else ctx.lineTo(x, y);
            }
            ctx.strokeStyle = "rgba(255,255,255,0.85)";
            ctx.lineWidth = Math.max(1, 1.4);
            ctx.lineJoin = "round";
            ctx.stroke();
            ctx.restore();
            let mean = sum / v.loudN;
            if (v.songOK) mean = lufsShown(v.songLUFS);
            const ay = yOf(mean);
            ctx.fillStyle = ac(1);
            for (let dx = 0; dx < lgW; dx += 8) {
              ctx.fillRect(lgX + dx, ay, 4, 1);
            }
          }

          // 4) 电平 / 平衡 / 宽度
          const barX = rc + 65;
          const barW = W - 41 - rc - 65;
          const drawMeter = (y: number, idx: number) => {
            const barY = y;
            const barH = Math.max(2, 4);
            ctx.fillStyle = "rgba(255,255,255,0.14)";
            rrect(ctx, barX, barY, barW, barH, barH / 2);
            ctx.fill();
            let fill = -1;
            let at = -1;
            let hold = 0;
            if (idx === 0) {
              fill = v.lvL;
              hold = v.holdL;
            } else if (idx === 1) {
              fill = v.lvR;
              hold = v.holdR;
            } else if (idx === 2) {
              at = 0.5 + clamp(v.bal * 2.5, -1, 1) * 0.46;
            } else {
              fill = v.wid;
            }
            if (fill >= 0) {
              ctx.fillStyle = "rgba(255,255,255,0.85)";
              rrect(ctx, barX, barY, barW * clamp01(fill), barH, barH / 2);
              ctx.fill();
            }
            if (hold > 0.01) {
              ctx.fillStyle = ac(1);
              ctx.fillRect(barX + barW * clamp01(hold) * 0.99, barY - 3, Math.max(1, 2), barH + 6);
            }
            if (idx === 2) {
              const d = 10;
              ctx.fillStyle = ac(1);
              ctx.beginPath();
              ctx.arc(barX + barW * at, barY + barH / 2, d / 2, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = "rgba(255,255,255,0.35)";
              ctx.fillRect(barX + barW / 2, barY - 3, 1, barH + 6);
            }
          };
          for (let i = 0; i < 4; i++) drawMeter(METER_Y + METER_GAP * i, i);

          // 5) 拍点圆点
          ctx.fillStyle = ac(0.2 + 0.8 * v.beat);
          ctx.beginPath();
          ctx.arc(rc + 44 + 4, 36 + 4, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // ── 顶部迷你频谱（56 根） ──
      const mcv = miniRef.current;
      if (mcv) {
        const mk = Math.min(2.5, Math.max(1, (window.devicePixelRatio || 1) * Math.max(1, s)));
        const mw = Math.round(textW * mk);
        const mh = Math.round(40 * mk);
        if (mcv.width !== mw || mcv.height !== mh) {
          mcv.width = mw;
          mcv.height = mh;
        }
        const mctx = mcv.getContext("2d");
        if (mctx) {
          mctx.setTransform(mk, 0, 0, mk, 0, 0);
          mctx.clearRect(0, 0, textW, 40);
          const n = 56;
          const sw = textW / n;
          const dot = 2.4;
          for (let i = 0; i < n; i++) {
            const b = Math.floor((i * AN_BANDS) / n);
            const lv = clamp01(Math.pow((v.l[b] + v.r[b]) / 2, 2) * 1.6);
            const x = i * sw + (sw - dot) / 2;
            const h = Math.max(dot, 40 * lv);
            mctx.fillStyle = `rgba(255,255,255,${0.45 + 0.45 * lv})`;
            rrect(mctx, x, 40 - h, dot, h, dot / 2);
            mctx.fill();
          }
        }
      }
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  // ── 渲染辅助 ──
  const { s, W, showLyrics } = layout;
  const { textW, rc, lw, lr } = cols(W);
  const fl = Math.min(0.85, 1.4 * s);
  const fsS = (size: number) => Math.max(size * fl, size * s) / s;
  const icon = Math.min(Math.max((25 * fl) / s, 25), 150 / 3.6);
  const barX = TEXT_X + 150 + 58;
  const barW = TEXT_X + textW - 58 - barX;
  const accentCss = accent || "#ff5a4f";

  // 音源 chips（对应 anSourceChips；宽度不够由容器裁掉右侧）
  const chips: string[] = [];
  if (provider === "local" && localPath) {
    const m = localPath.match(/\.([a-z0-9]+)$/i);
    if (m) chips.push(m[1].toUpperCase());
  }
  if (qualityLabel) {
    chips.push(provider === "local" && qualityLabel === "本地" ? "本地文件" : qualityLabel);
  }
  if (sampleRate > 0) {
    chips.push(`${sampleRate % 1000 === 0 ? sampleRate / 1000 : (sampleRate / 1000).toFixed(1)} kHz`);
  }
  if (bitrate > 0) {
    chips.push(`${Math.round(bitrate / 1000)} kbps`);
  }
  if (norm.known && norm.lufs != null) {
    let t = `整首 ${norm.lufs.toFixed(1)} LUFS`;
    if (Math.abs(norm.gainDb) >= 0.05) {
      t += ` · 均衡 ${norm.gainDb >= 0 ? "+" : ""}${norm.gainDb.toFixed(1)} dB`;
    }
    chips.push(t);
  }

  // 进度条交互（拖动时只更新本地预览，松手才真正 seek）
  const scrubPct = (e: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    return clamp01((e.clientX - rect.left) / Math.max(1, rect.width));
  };

  const cardStyle: CSSProperties = {
    borderRadius: 34,
    backgroundColor: "rgba(255,255,255,0.085)",
    backgroundImage:
      "linear-gradient(180deg, rgba(255,255,255,0.07) 0%, rgba(255,255,255,0) 50%)",
    border: "1px solid rgba(255,255,255,0.14)",
    boxShadow: "0 18px 48px rgba(0,0,0,0.22)",
    backdropFilter: "blur(28px) saturate(130%)",
    WebkitBackdropFilter: "blur(28px) saturate(130%)",
  };
  const labelStyle: CSSProperties = {
    position: "absolute",
    fontSize: fsS(12.5),
    fontWeight: 700,
    letterSpacing: 1.5,
    color: "rgba(255,255,255,0.6)",
    lineHeight: 1.2,
    whiteSpace: "nowrap",
    pointerEvents: "none",
  };
  const noteStyle = (top: number): CSSProperties => ({
    position: "absolute",
    right: W - lr,
    top,
    fontSize: fsS(11.5),
    fontWeight: 600,
    color: "rgba(255,255,255,0.5)",
    letterSpacing: 1,
    lineHeight: 1.2,
    whiteSpace: "nowrap",
    fontVariantNumeric: "tabular-nums",
    pointerEvents: "none",
  });
  const hintStyle = (left: number, top: number, width: number, height: number): CSSProperties => ({
    position: "absolute",
    left,
    top,
    width,
    height,
    zIndex: 5,
  });

  return (
    <div
      ref={wrapRef}
      style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden", userSelect: "none" }}
    >
      <div
        style={{
          position: "absolute",
          left: layout.x0,
          top: layout.y0,
          width: W,
          height: layout.tall,
          transform: `scale(${s})`,
          transformOrigin: "top left",
          color: "#fff",
        }}
      >
        {/* ═══ 顶部歌曲卡片 ═══ */}
        <div
          style={{
            position: "absolute",
            left: 0,
            top: INFO_Y,
            width: W,
            height: INFO_H,
            ...cardStyle,
            overflow: "hidden",
          }}
        >
          {/* 封套 + 唱片 */}
          <div style={{ position: "absolute", left: SLEEVE_X, top: 0, width: REC_X + REC_D, height: COVER }}>
            <div
              ref={recWrapRef}
              style={{
                position: "absolute",
                left: REC_X,
                top: REC_Y,
                width: REC_D,
                height: REC_D,
                willChange: "transform",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: "50%",
                  background: "rgb(16,16,18)",
                  boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
                  overflow: "hidden",
                }}
              >
                {/* 纹路 */}
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    borderRadius: "50%",
                    background:
                      "repeating-radial-gradient(circle at 50% 50%, rgba(255,255,255,0.055) 0px, rgba(255,255,255,0.035) 1px, rgba(255,255,255,0) 1.4px, rgba(255,255,255,0) 12px)",
                  }}
                />
                {/* 光泽（不随唱片转） */}
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    borderRadius: "50%",
                    background:
                      "conic-gradient(from 30deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.08) 8%, rgba(255,255,255,0) 20%, rgba(255,255,255,0) 50%, rgba(255,255,255,0.06) 58%, rgba(255,255,255,0) 70%, rgba(255,255,255,0) 100%)",
                  }}
                />
                {/* 标签（封面裁圆，随唱片旋转） */}
                <div
                  ref={recLabelRef}
                  style={{
                    position: "absolute",
                    left: "50%",
                    top: "50%",
                    width: "36%",
                    height: "36%",
                    marginLeft: "-18%",
                    marginTop: "-18%",
                    borderRadius: "50%",
                    overflow: "hidden",
                    willChange: "transform",
                    background: "rgba(255,255,255,0.3)",
                  }}
                >
                  {coverUrl && (
                    <img
                      src={coverUrl}
                      alt=""
                      draggable={false}
                      style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                    />
                  )}
                </div>
                {/* 轴孔 */}
                <div
                  style={{
                    position: "absolute",
                    left: "50%",
                    top: "50%",
                    width: 12.32,
                    height: 12.32,
                    marginLeft: -6.16,
                    marginTop: -6.16,
                    borderRadius: "50%",
                    background: "rgb(12,12,14)",
                  }}
                />
              </div>
            </div>
            {/* 封面 */}
            <div
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: COVER,
                height: COVER,
                borderRadius: 22,
                overflow: "hidden",
                boxShadow: "0 16px 40px rgba(0,0,0,0.42)",
                background: "rgba(255,255,255,0.08)",
              }}
            >
              {coverUrl && (
                <img
                  src={coverUrl}
                  alt=""
                  draggable={false}
                  style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                />
              )}
            </div>
          </div>

          {/* 正在播放 / 歌曲信息 / 音源 chips */}
          <div style={{ position: "absolute", left: TEXT_X, top: INFO_Y + 46, width: textW }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, height: 24 }}>
              <div style={{ position: "relative", width: 12, height: 12, flexShrink: 0 }}>
                <div style={{ position: "absolute", left: 0, bottom: 0, width: 2.4, height: 12 * 0.55, background: accentCss }} />
                <div style={{ position: "absolute", left: 4.8, bottom: 0, width: 2.4, height: 12, background: accentCss }} />
                <div style={{ position: "absolute", left: 9.6, bottom: 0, width: 2.4, height: 12 * 0.75, background: accentCss }} />
              </div>
              <span
                style={{
                  fontSize: fsS(13),
                  fontWeight: 700,
                  letterSpacing: 2,
                  color: "rgba(255,255,255,0.6)",
                  whiteSpace: "nowrap",
                  lineHeight: 1.2,
                }}
              >
                正在播放
              </span>
              <button
                type="button"
                aria-pressed={norm.enabled}
                title="音量均衡：按每首歌的整首响度自动调整增益（对齐 -18 LUFS 再 +4 dB，且不超过峰值防削波），让每首歌听起来一样响"
                onClick={() => useMusicStore.getState().setLoudnessNormalize(!norm.enabled)}
                style={{
                  flexShrink: 0,
                  padding: "4px 8px",
                  borderRadius: 6,
                  border: "none",
                  cursor: "pointer",
                  background: norm.enabled ? accentCss : "rgba(255,255,255,0.1)",
                  color: norm.enabled ? "#fff" : "rgba(255,255,255,0.6)",
                  fontSize: fsS(12.5),
                  fontWeight: 600,
                  lineHeight: 1.2,
                  whiteSpace: "nowrap",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                音量均衡 · {norm.enabled ? "开" : "关"}
                {norm.enabled && norm.known && Math.abs(norm.gainDb) >= 0.05
                  ? ` ${norm.gainDb >= 0 ? "+" : ""}${norm.gainDb.toFixed(1)} dB`
                  : ""}
              </button>
              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: "flex",
                  justifyContent: "flex-end",
                  alignItems: "center",
                  gap: 6,
                  height: 24,
                  overflow: "hidden",
                }}
              >
                {chips.map((c, i) => (
                  <span
                    key={i}
                    style={{
                      flexShrink: 0,
                      padding: "4px 8px",
                      borderRadius: 6,
                      background: "rgba(255,255,255,0.1)",
                      fontSize: fsS(12.5),
                      fontWeight: 600,
                      color: "rgba(255,255,255,0.78)",
                      fontVariantNumeric: "tabular-nums",
                      whiteSpace: "nowrap",
                      lineHeight: 1.2,
                    }}
                  >
                    {c}
                  </span>
                ))}
              </div>
            </div>
            <div
              style={{
                fontSize: 40,
                fontWeight: 800,
                margin: "14px 0 4px",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                lineHeight: 1.2,
              }}
            >
              {songName}
            </div>
            <div
              style={{
                fontSize: 22,
                color: "rgba(255,255,255,0.85)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                lineHeight: 1.3,
              }}
            >
              {artistName}
            </div>
            {albumName && (
              <div
                style={{
                  fontSize: 16,
                  color: "rgba(255,255,255,0.5)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  lineHeight: 1.3,
                }}
              >
                {albumName}
              </div>
            )}
          </div>

          {/* 播放控制 */}
          <div
            style={{
              position: "absolute",
              left: TEXT_X - 8,
              top: 262 - icon,
              height: 2 * icon,
              display: "flex",
              alignItems: "center",
              gap: 2,
            }}
          >
            <button
              type="button"
              aria-label="上一首"
              title="上一首"
              onClick={() => useMusicStore.getState().prevTrack()}
              style={{
                width: 2 * icon * 0.95,
                height: 2 * icon,
                display: "grid",
                placeItems: "center",
                background: "transparent",
                border: "none",
                padding: 0,
                cursor: "pointer",
                color: "rgba(255,255,255,0.85)",
              }}
            >
              <svg width={icon * 0.85} height={icon * 0.85} viewBox="0 0 24 24" fill="currentColor">
                <rect x="4" y="5" width="3" height="14" rx="1.5" />
                <polygon points="16,6 8,12 16,18" stroke="currentColor" strokeWidth={2.5} strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              aria-label={isPlaying ? "暂停" : "播放"}
              title="播放/暂停"
              onClick={() => useMusicStore.getState().togglePlay()}
              style={{
                width: 2 * icon * 0.95,
                height: 2 * icon,
                display: "grid",
                placeItems: "center",
                background: "transparent",
                border: "none",
                padding: 0,
                cursor: "pointer",
                color: "#fff",
              }}
            >
              {isPlaying ? (
                <svg width={icon * 1.15} height={icon * 1.15} viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="4" width="4" height="16" rx="2" />
                  <rect x="14" y="4" width="4" height="16" rx="2" />
                </svg>
              ) : (
                <svg width={icon * 1.15} height={icon * 1.15} viewBox="0 0 24 24" fill="currentColor">
                  <path d="M 8 5 Q 7 4 6 5 L 6 19 Q 7 20 8 19 L 19 13 Q 20 12 19 11 Z" />
                </svg>
              )}
            </button>
            <button
              type="button"
              aria-label="下一首"
              title="下一首"
              onClick={() => useMusicStore.getState().nextTrack()}
              style={{
                width: 2 * icon * 0.95,
                height: 2 * icon,
                display: "grid",
                placeItems: "center",
                background: "transparent",
                border: "none",
                padding: 0,
                cursor: "pointer",
                color: "rgba(255,255,255,0.85)",
              }}
            >
              <svg width={icon * 0.85} height={icon * 0.85} viewBox="0 0 24 24" fill="currentColor">
                <polygon points="8,6 16,12 8,18" stroke="currentColor" strokeWidth={2.5} strokeLinejoin="round" />
                <rect x="17" y="5" width="3" height="14" rx="1.5" />
              </svg>
            </button>
          </div>

          {/* 时间 + 进度条 */}
          <div
            ref={curTimeRef}
            style={{
              position: "absolute",
              left: TEXT_X + 150,
              top: 262 - 9,
              width: 80,
              fontSize: Math.max(13 * fl, 13 * s) / s,
              fontWeight: 500,
              color: "rgba(255,255,255,0.6)",
              fontVariantNumeric: "tabular-nums",
              lineHeight: 1.2,
              whiteSpace: "nowrap",
            }}
          >
            0:00
          </div>
          <div
            ref={durTimeRef}
            style={{
              position: "absolute",
              left: TEXT_X + textW - 80,
              top: 262 - 9,
              width: 80,
              textAlign: "right",
              fontSize: Math.max(13 * fl, 13 * s) / s,
              fontWeight: 500,
              color: "rgba(255,255,255,0.6)",
              fontVariantNumeric: "tabular-nums",
              lineHeight: 1.2,
              whiteSpace: "nowrap",
            }}
          >
            0:00
          </div>
          <div
            onPointerDown={(e) => {
              // 取消 pointerdown 默认动作：抑制触摸派生的兼容鼠标事件与文本选择
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              dragRef.current = scrubPct(e);
            }}
            onPointerMove={(e) => {
              if (dragRef.current != null) dragRef.current = scrubPct(e);
            }}
            onPointerUp={(e) => {
              if (dragRef.current != null) {
                const pct2 = scrubPct(e);
                dragRef.current = null;
                const d =
                  Number.isFinite(audioElSafeDuration(props.audio))
                    ? (props.audio as HTMLAudioElement).duration
                    : ((useMusicStore.getState().currentSong?.duration || 0) / 1000);
                if (d > 0) useMusicStore.getState().seekTo(pct2 * d);
              }
            }}
            onPointerCancel={() => {
              dragRef.current = null;
            }}
            style={{
              position: "absolute",
              left: barX,
              top: 262 - 8,
              width: Math.max(40, barW),
              height: 16,
              cursor: "pointer",
              touchAction: "none",
            }}
          >
            <div
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: "50%",
                height: 3,
                marginTop: -1.5,
                borderRadius: 2,
                background: "rgba(255,255,255,0.2)",
              }}
            >
              <div ref={fillRef} style={{ height: "100%", width: "0%", borderRadius: 2, background: accentCss }} />
              <div
                ref={knobRef}
                style={{
                  position: "absolute",
                  top: "50%",
                  left: "0%",
                  width: 10,
                  height: 10,
                  marginLeft: -5,
                  marginTop: -5,
                  borderRadius: "50%",
                  background: accentCss,
                  opacity: 0,
                  boxShadow: "0 0 0 2px rgba(255,255,255,0.35)",
                }}
              />
            </div>
          </div>

          {/* 迷你频谱 */}
          <canvas
            ref={miniRef}
            style={{ position: "absolute", left: TEXT_X, top: 298, width: textW, height: 40 }}
          />
        </div>

        {/* ═══ 分析卡片 ═══ */}
        <div
          style={{
            position: "absolute",
            left: 0,
            top: CARD_Y,
            width: W,
            height: CARD_H,
            ...cardStyle,
            overflow: "hidden",
          }}
        >
          <canvas ref={chartRef} style={{ position: "absolute", left: 0, top: 0, width: W, height: CARD_H }} />

          {/* 左侧标签与右侧说明 */}
          <div style={{ ...labelStyle, left: LX, top: 32 }}>立体声频谱</div>
          <div style={noteStyle(34)}>左 ▲ · 右 ▼</div>
          <div style={{ ...labelStyle, left: LX, top: 210 }}>频谱瀑布</div>
          <div style={noteStyle(212)}>近 6 秒</div>
          <div style={{ ...labelStyle, left: LX, top: 300 }}>响度</div>
          <div style={noteStyle(302)}>{readout.loudNote}</div>

          {/* 频谱刻度 */}
          {TICKS.map((t) => (
            <div
              key={t.hz}
              style={{
                position: "absolute",
                left: LX + lw * anPitch(t.hz),
                top: 62 + 112 + 7,
                transform: "translateX(-50%)",
                fontSize: fsS(10),
                fontWeight: 600,
                color: "rgba(255,255,255,0.42)",
                fontVariantNumeric: "tabular-nums",
                lineHeight: 1,
                whiteSpace: "nowrap",
                pointerEvents: "none",
              }}
            >
              {t.name}
            </div>
          ))}

          {/* 速度 / 调性 */}
          <div style={{ ...labelStyle, left: rc, top: 32 }}>速度</div>
          <div style={{ ...labelStyle, left: rc + 165, top: 32 }}>调性</div>
          {readout.bpm > 0 ? (
            <>
              <div
                style={{
                  position: "absolute",
                  left: rc,
                  top: 52,
                  display: "flex",
                  alignItems: "baseline",
                  gap: 6,
                  lineHeight: 1,
                }}
              >
                <span style={{ fontSize: 40, fontWeight: 300, fontVariantNumeric: "tabular-nums", lineHeight: 1 }}>
                  {readout.bpm}
                </span>
                <span style={{ fontSize: fsS(11.5), fontWeight: 600, color: "rgba(255,255,255,0.5)", letterSpacing: 1 }}>
                  BPM
                </span>
              </div>
              <div
                style={{
                  position: "absolute",
                  right: W - (rc + 141),
                  top: 34,
                  fontSize: fsS(11.5),
                  fontWeight: 600,
                  color: "rgba(255,255,255,0.5)",
                  letterSpacing: 1,
                  lineHeight: 1.2,
                  pointerEvents: "none",
                }}
              >
                {readout.bpmSure}
              </div>
            </>
          ) : (
            <div
              style={{
                position: "absolute",
                left: rc,
                top: 66,
                fontSize: fsS(16),
                fontWeight: 500,
                color: "rgba(255,255,255,0.5)",
                lineHeight: 1.2,
              }}
            >
              测量中
            </div>
          )}
          {readout.key ? (
            <>
              <div style={{ position: "absolute", left: rc + 165, top: 56, fontSize: 30, fontWeight: 400, lineHeight: 1.2 }}>
                {readout.key}
              </div>
              <div
                style={{
                  position: "absolute",
                  right: 41,
                  top: 34,
                  fontSize: fsS(11.5),
                  fontWeight: 600,
                  color: "rgba(255,255,255,0.5)",
                  letterSpacing: 1,
                  lineHeight: 1.2,
                  pointerEvents: "none",
                }}
              >
                {readout.keySure}
              </div>
            </>
          ) : (
            <div
              style={{
                position: "absolute",
                left: rc + 165,
                top: 66,
                fontSize: fsS(16),
                fontWeight: 500,
                color: "rgba(255,255,255,0.5)",
                lineHeight: 1.2,
              }}
            >
              测量中
            </div>
          )}

          {/* 电平 / 平衡 / 宽度 标签 */}
          {METER_NAMES.map((name, i) => (
            <div key={name} style={{ ...labelStyle, left: rc, top: METER_Y + METER_GAP * i - 10 }}>
              {name}
            </div>
          ))}

          {/* 12 项读数 */}
          {READ_NAMES.map((name, i) => {
            const col = i % 4;
            const row = Math.floor(i / 4);
            return (
              <div
                key={name}
                style={{ position: "absolute", left: rc + READ_X[col], top: READ_Y + READ_GAP * row }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: 22,
                    fontWeight: 500,
                    fontVariantNumeric: "tabular-nums",
                    lineHeight: "22px",
                    height: 22,
                    whiteSpace: "nowrap",
                  }}
                >
                  <span>{readout.vals[i] ?? "--"}</span>
                  {i === 2 && readout.clipLight && (
                    <span
                      style={{
                        display: "inline-block",
                        width: 7,
                        height: 7,
                        borderRadius: "50%",
                        background: "#ff453a",
                        marginTop: 4,
                      }}
                    />
                  )}
                </div>
                <div
                  style={{
                    marginTop: 6,
                    fontSize: fsS(11.5),
                    fontWeight: 600,
                    color: "rgba(255,255,255,0.55)",
                    lineHeight: 1.2,
                    whiteSpace: "nowrap",
                  }}
                >
                  {name}
                </div>
              </div>
            );
          })}

          {/* 悬停说明（对应 anHints） */}
          <div title="立体声频谱：每根柱子是一段频率，向上是左声道、向下是右声道，横线是刚才的峰值，左边低音、右边高音" style={hintStyle(LX, 26, lw, 168)} />
          <div title="频谱瀑布：最近 6 秒的频谱从右往左流过，越亮越响，下面低音、上面高音" style={hintStyle(LX, 204, lw, 84)} />
          <div title="响度：最近 30 秒的瞬时响度（LUFS），左边一条是当下的响度，虚线是整首歌的响度" style={hintStyle(LX, 294, lw, 100)} />
          <div title="速度：每分钟多少拍，从各个频段的节奏里听出来，圆点随拍子闪" style={hintStyle(rc, 26, 150, 80)} />
          <div title="调性：从各个音出现得多少推测的调；转调、无调性或鼓为主的音乐会不准" style={hintStyle(rc + 165, 26, 150, 80)} />
          {METER_NAMES.map((name, i) => (
            <div
              key={`m-${name}`}
              title={METER_HINTS[i]}
              style={hintStyle(rc, METER_Y + METER_GAP * i - 14, W - 41 - rc, 24)}
            />
          ))}
          {READ_NAMES.map((name, i) => (
            <div
              key={`r-${name}`}
              title={READ_HINTS[i]}
              style={hintStyle(rc + READ_X[i % 4], READ_Y + READ_GAP * Math.floor(i / 4), 78, 46)}
            />
          ))}

          {/* 暂停遮罩 */}
          <div
            ref={overlayRef}
            style={{
              position: "absolute",
              inset: 0,
              borderRadius: 34,
              background: "rgba(18,18,22,0.42)",
              opacity: 0,
              display: "none",
              justifyContent: "center",
              alignItems: "flex-start",
              paddingTop: 14,
              pointerEvents: "none",
              zIndex: 6,
            }}
          >
            <div
              style={{
                padding: "4px 12px",
                borderRadius: 999,
                background: "rgba(255,255,255,0.14)",
                fontSize: fsS(12.5),
                fontWeight: 700,
                letterSpacing: 1,
                color: "rgba(255,255,255,0.9)",
                lineHeight: 1.4,
              }}
            >
              已暂停
            </div>
          </div>
        </div>

        {/* ═══ 当前歌词 ═══ */}
        {showLyrics && (
          <div
            style={{
              position: "absolute",
              left: 48,
              top: LYRIC_Y,
              width: W - 96,
              height: layout.tall - LYRIC_Y,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 8,
              textAlign: "center",
              pointerEvents: "none",
            }}
          >
            <div
              style={{
                fontSize: 36,
                fontWeight: 700,
                lineHeight: 1.3,
                maxWidth: "100%",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {lyric.main}
            </div>
            <div
              style={{
                fontSize: 22,
                fontWeight: 500,
                lineHeight: 1.3,
                color: "rgba(255,255,255,0.45)",
                maxWidth: "100%",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {lyric.next}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function audioElSafeDuration(a: HTMLAudioElement | null): number {
  if (!a) return NaN;
  const d = a.duration;
  return Number.isFinite(d) && d > 0 ? d : NaN;
}

/** 12 项读数（对应 anReadings） */
function buildReadings(v: ViewState, audio: HTMLAudioElement | null, pos: number): string[] {
  const out: string[] = new Array(12).fill("--");
  if (v.lufsOK) {
    out[0] = v.lufsS.toFixed(1);
    out[1] = v.lufsM.toFixed(1);
  }
  if (v.peak > 0) {
    out[2] = Math.min(0, 20 * Math.log10(v.peak)).toFixed(1);
  }
  if (v.live || v.peakSong > 0) {
    out[3] = String(v.clips);
  }
  const pct = (x: number) => String(Math.trunc(x * 100 + 0.5));
  out[4] = pct(v.low);
  out[5] = pct(v.mid);
  out[6] = pct(v.high);
  out[7] = pct(v.bright);
  if (v.dr > 0) out[8] = v.dr.toFixed(1);
  if (v.live) out[9] = v.corr.toFixed(2);
  if (v.peakBand >= 0 && v.peakHz > 0) {
    out[10] = v.peakHz >= 1000 ? `${(v.peakHz / 1000).toFixed(1)}k` : String(Math.round(v.peakHz));
  }
  const dur = audioElSafeDuration(audio);
  if (dur > 0) out[11] = `-${clock(Math.max(0, dur - pos))}`;
  return out;
}

function dynamicRange(ring: Float32Array, i: number, n: number): number {
  const k = Math.min(n, 100);
  let peak = 0;
  let sum = 0;
  for (let j = 1; j <= k; j++) {
    const x = ring[(((i - j) % ring.length) + ring.length) % ring.length];
    if (x > peak) peak = x;
    sum += x;
  }
  const mean = sum / Math.max(k, 1);
  if (k < 30 || mean < 0.003) return 0;
  return 20 * Math.log10(peak / mean);
}

const MusicAnalysisView = memo(MusicAnalysisViewInner);
export default MusicAnalysisView;
