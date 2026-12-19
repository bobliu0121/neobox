/**
 * 音乐播放器「分析」样式 —— 实时音频分析引擎（纯 TypeScript）
 *
 * 移植自 cloudy（Go）：
 *   internal/player/analysis.go  —— 64 段立体声频谱、RMS、峰值、声道相关、低频能量、K 加权
 *   internal/player/pitch.go     —— 音高类（chroma）与调性（Albrecht–Shanahan 调性轮廓）
 *   internal/player/loudness.go  —— ITU-R BS.1770-4 / EBU R128 K 加权滤波与积分响度
 *   internal/player/bpm.go       —— 速度投票（tempoVote）
 *   internal/beat/{beat,live,track,fft}.go —— 40 段 onset 检测、自相关测周期、动态规划节拍跟随
 *
 * 输入是 Web Audio 的 ScriptProcessorNode 送来的真实 PCM（立体声、1024 帧一块，采样率由
 * AudioContext 决定）。与原实现一样只对「正在播放」的音频做实时测量；整首响度由
 * measureTrackLoudness 在后台解码整个音频文件后按 EBU R128 门限积分得到。
 */

// ═══════════════════════════════════════════════
// FFT（基 2 迭代，原位变换）
// ═══════════════════════════════════════════════
class FFT {
  readonly n: number;
  private readonly rev: Int32Array;
  private readonly cosT: Float64Array;
  private readonly sinT: Float64Array;
  readonly re: Float64Array;
  readonly im: Float64Array;

  constructor(n: number) {
    this.n = n;
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    const rev = new Int32Array(n);
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      while (j & bit) {
        j ^= bit;
        bit >>= 1;
      }
      j ^= bit;
      rev[i] = j;
    }
    this.rev = rev;
    const half = n >> 1;
    this.cosT = new Float64Array(half);
    this.sinT = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      const a = (-2 * Math.PI * k) / n;
      this.cosT[k] = Math.cos(a);
      this.sinT[k] = Math.sin(a);
    }
  }

  transform(): void {
    const n = this.n;
    const re = this.re;
    const im = this.im;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (i < j) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    const cosT = this.cosT;
    const sinT = this.sinT;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0, tw = 0; k < half; k++, tw += step) {
          const wr = cosT[tw];
          const wi = sinT[tw];
          const i0 = start + k;
          const i1 = i0 + half;
          const br = re[i1];
          const bi = im[i1];
          const tr = wr * br - wi * bi;
          const ti = wr * bi + wi * br;
          const ar = re[i0];
          const ai = im[i0];
          re[i0] = ar + tr;
          im[i0] = ai + ti;
          re[i1] = ar - tr;
          im[i1] = ai - ti;
        }
      }
    }
  }
}

// ═══════════════════════════════════════════════
// K 加权滤波器（BS.1770 头部高架 + RLB 高通）
// ═══════════════════════════════════════════════
export interface KWeightCoefs {
  pre: Float64Array; // b0 b1 b2 a1 a2
  rlb: Float64Array;
}

export function kWeightCoefs(rate: number): KWeightCoefs {
  const fs = rate;
  let f0 = 1681.974450955533;
  const gain = 3.999843853973347;
  let q = 0.7071752369554196;
  let k = Math.tan((Math.PI * f0) / fs);
  const vh = Math.pow(10, gain / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  let a0 = 1 + k / q + k * k;
  const pre = new Float64Array([
    (vh + (vb * k) / q + k * k) / a0,
    (2 * (k * k - vh)) / a0,
    (vh - (vb * k) / q + k * k) / a0,
    (2 * (k * k - 1)) / a0,
    (1 - k / q + k * k) / a0,
  ]);
  f0 = 38.13547087602444;
  q = 0.5003270373238773;
  k = Math.tan((Math.PI * f0) / fs);
  a0 = 1 + k / q + k * k;
  const rlb = new Float64Array([
    1,
    -2,
    1,
    (2 * (k * k - 1)) / a0,
    (1 - k / q + k * k) / a0,
  ]);
  return { pre, rlb };
}

function kStage(c: Float64Array, st: Float64Array, o: number, x: number): number {
  const y = c[0] * x + c[1] * st[o] + c[2] * st[o + 1] - c[3] * st[o + 2] - c[4] * st[o + 3];
  st[o + 1] = st[o];
  st[o] = x;
  st[o + 3] = st[o + 2];
  st[o + 2] = y;
  return y;
}

export function lufsOf(power: number): number {
  return -0.691 + 10 * Math.log10(power);
}

// ═══════════════════════════════════════════════
// 音高类与调性（pitch.go）
// ═══════════════════════════════════════════════
const KEY_SECONDS = 0.33;
const KEY_LOW = 50.0;
const KEY_HIGH = 4200.0;

const KEY_MAJOR = new Float64Array([
  0.238, 0.006, 0.111, 0.006, 0.137, 0.094, 0.016, 0.214, 0.009, 0.08, 0.008, 0.081,
]);
const KEY_MINOR = new Float64Array([
  0.22, 0.006, 0.104, 0.123, 0.019, 0.103, 0.012, 0.214, 0.062, 0.022, 0.061, 0.052,
]);

class PitchMeter {
  readonly rate: number;
  readonly n: number;
  private acc: Float32Array;
  private accLen = 0;
  private win: Float64Array;
  private fft: FFT;
  private mag: Float64Array;

  constructor(rate: number) {
    this.rate = rate;
    let n = 1;
    while (n < KEY_SECONDS * rate) n <<= 1;
    this.n = n;
    this.acc = new Float32Array(n);
    this.win = new Float64Array(n);
    for (let i = 0; i < n; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    this.fft = new FFT(n);
    this.mag = new Float64Array(n >> 1);
  }

  add(x: number): boolean {
    this.acc[this.accLen++] = x;
    return this.accLen === this.n;
  }

  cut(): void {
    this.accLen = 0;
  }

  /** 测量已收集的一窗样本；静音（无峰）返回 null */
  measure(): Float64Array | null {
    const n = this.n;
    const re = this.fft.re;
    const im = this.fft.im;
    for (let i = 0; i < n; i++) {
      re[i] = this.acc[i] * this.win[i];
      im[i] = 0;
    }
    this.accLen = 0;
    this.fft.transform();
    const hz = this.rate / n;
    const lo = Math.max(2, Math.floor(KEY_LOW / hz));
    const hi = Math.min((n >> 1) - 2, Math.floor(KEY_HIGH / hz) + 1);
    const mag = this.mag;
    const k0 = Math.max(0, lo - 1);
    const k1 = Math.min((n >> 1) - 1, hi + 1);
    for (let k = k0; k <= k1; k++) {
      mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    }
    const floor = (n / 4) * 1e-6;
    const cls = new Float64Array(12);
    for (let k = lo; k <= hi; k++) {
      const m = mag[k];
      if (m < floor || m < mag[k - 1] || m <= mag[k + 1]) continue;
      const p = Math.log(Math.max(mag[k - 1], 1e-12) / m);
      const q = Math.log(Math.max(mag[k + 1], 1e-12) / m);
      const f = (k + (0.5 * (p - q)) / (p + q)) * hz;
      if (f < KEY_LOW || f > KEY_HIGH) continue;
      const c = (((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12) | 0;
      cls[c] += m * m;
    }
    let top = 0;
    for (let c = 0; c < 12; c++) if (cls[c] > top) top = cls[c];
    if (top <= 0) return null;
    for (let c = 0; c < 12; c++) cls[c] = Math.sqrt(cls[c] / top);
    return cls;
  }
}

function correlate(a: Float64Array | number[], b: Float64Array): number | null {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < 12; i++) {
    ma += a[i] / 12;
    mb += b[i] / 12;
  }
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < 12; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  if (da === 0 || db === 0) return null;
  return num / Math.sqrt(da * db);
}

export interface KeyResult {
  tonic: number;
  major: boolean;
  best: number;
  next: number;
}

/** Krumhansl–Schmuckler 相关法：24 个调里相关最高的主音与调式 */
export function keyOfChroma(chroma: Float64Array | number[]): KeyResult {
  let tonic = -1;
  let best = -2;
  let next = -2;
  let major = false;
  const rot = new Float64Array(12);
  for (let t = 0; t < 12; t++) {
    for (let m = 0; m < 2; m++) {
      const prof = m === 0 ? KEY_MAJOR : KEY_MINOR;
      for (let i = 0; i < 12; i++) rot[(t + i) % 12] = prof[i];
      const r = correlate(chroma, rot);
      if (r == null) return { tonic: -1, major: false, best: 0, next: 0 };
      if (r > best) {
        next = best;
        best = r;
        tonic = t;
        major = m === 0;
      } else if (r > next) {
        next = r;
      }
    }
  }
  return { tonic, major, best, next };
}

const MAJOR_NAMES = ["C", "D♭", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
const MINOR_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "G♯", "A", "B♭", "B"];

/** 调性名称与把握度（best - next）；置信不足返回空名 */
export function keyName(chroma: Float64Array | number[]): { name: string; sure: number } {
  const r = keyOfChroma(chroma);
  if (r.tonic < 0 || r.best < 0.3) return { name: "", sure: 0 };
  const name = r.major ? `${MAJOR_NAMES[r.tonic]} 大调` : `${MINOR_NAMES[r.tonic]} 小调`;
  return { name, sure: r.best - r.next };
}

// ═══════════════════════════════════════════════
// 实时分析器（analysis.go）
// ═══════════════════════════════════════════════
export const AN_BANDS = 64;
export const AN_SLOTS = 512;
export const AN_FFT = 1024;
const AN_RATE_LO = 30;
const AN_RATE_HI = 16000;

export interface AnalysisSample {
  L: Float32Array;
  R: Float32Array;
  rmsL: number;
  rmsR: number;
  peak: number;
  corr: number;
  low: number;
}

export function makeAnalysisSample(): AnalysisSample {
  return {
    L: new Float32Array(AN_BANDS),
    R: new Float32Array(AN_BANDS),
    rmsL: 0,
    rmsR: 0,
    peak: 0,
    corr: 0,
    low: 0,
  };
}

const LOW_BANDS = Math.ceil((AN_BANDS * Math.log(150 / 30)) / Math.log(AN_RATE_HI / AN_RATE_LO));

class Analyzer {
  readonly rate: number;
  readonly edges: Int32Array;
  private fft = new FFT(AN_FFT);
  private win = new Float64Array(AN_FFT);
  private kPre: Float64Array;
  private kRLB: Float64Array;
  private kState = new Float64Array(16); // [ch][stage][4]
  private pitch: PitchMeter;
  readonly chroma = new Float64Array(12);
  chromaN = 0;
  private tmpL = new Float64Array(AN_BANDS);
  private tmpR = new Float64Array(AN_BANDS);

  readonly slotChunk = new Int32Array(AN_SLOTS).fill(-1);
  readonly slotL = new Uint8Array(AN_SLOTS * AN_BANDS);
  readonly slotR = new Uint8Array(AN_SLOTS * AN_BANDS);
  readonly slotRmsL = new Float32Array(AN_SLOTS);
  readonly slotRmsR = new Float32Array(AN_SLOTS);
  readonly slotPeak = new Float32Array(AN_SLOTS);
  readonly slotCorr = new Float32Array(AN_SLOTS);
  readonly slotLow = new Float32Array(AN_SLOTS);
  readonly slotKms = new Float32Array(AN_SLOTS);

  constructor(rate: number) {
    this.rate = rate;
    const edges = new Int32Array(AN_BANDS + 1);
    const lo = Math.log(AN_RATE_LO);
    const hi = Math.log(AN_RATE_HI);
    for (let i = 0; i <= AN_BANDS; i++) {
      const f = Math.exp(lo + ((hi - lo) * i) / AN_BANDS);
      edges[i] = Math.max(1, Math.min(AN_FFT / 2 - 1, Math.trunc((f * AN_FFT) / rate)));
    }
    for (let i = 1; i <= AN_BANDS; i++) edges[i] = Math.max(edges[i], edges[i - 1] + 1);
    this.edges = edges;
    for (let i = 0; i < AN_FFT; i++) {
      this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (AN_FFT - 1));
    }
    const kc = kWeightCoefs(rate);
    this.kPre = kc.pre;
    this.kRLB = kc.rlb;
    this.pitch = new PitchMeter(rate);
  }

  /** 频段 b 的中心频率（Hz） */
  bandHz(b: number): number {
    if (b < 0 || b >= AN_BANDS) return 0;
    return (((this.edges[b] + this.edges[b + 1]) / 2) * this.rate) / AN_FFT;
  }

  cutPitch(): void {
    this.pitch.cut();
  }

  /** 清空响度环（seek 后旧的「连续块」不再成立） */
  clearLoudness(): void {
    this.slotChunk.fill(-1);
  }

  private bandLevels(x: Float32Array, out: Float64Array): void {
    const re = this.fft.re;
    const im = this.fft.im;
    const win = this.win;
    for (let i = 0; i < AN_FFT; i++) {
      re[i] = x[i] * win[i];
      im[i] = 0;
    }
    this.fft.transform();
    const edges = this.edges;
    for (let b = 0; b < AN_BANDS; b++) {
      const from = edges[b];
      const to = edges[b + 1];
      let sum = 0;
      for (let k = from; k < to; k++) {
        const rr = re[k];
        const ii = im[k];
        sum += Math.sqrt(rr * rr + ii * ii);
      }
      const cnt = to - from;
      let mag = sum / cnt / (AN_FFT / 4);
      // 高频段能量偏小，按听感抬升
      mag *= 1 + b / 24;
      const db = 20 * Math.log10(mag + 1e-9);
      let v = (db + 62) / 70;
      if (v < 0) v = 0;
      else if (v > 1) v = 1;
      out[b] = v;
    }
  }

  analyze(chunk: number, l: Float32Array, r: Float32Array): void {
    let sl = 0;
    let sr = 0;
    let slr = 0;
    let peak = 0;
    for (let i = 0; i < AN_FFT; i++) {
      const a = l[i];
      const b = r[i];
      sl += a * a;
      sr += b * b;
      slr += a * b;
      const aa = a < 0 ? -a : a;
      const ab = b < 0 ? -b : b;
      if (aa > peak) peak = aa;
      if (ab > peak) peak = ab;
    }
    // 响度：每声道 K 加权后的平方和
    let kms = 0;
    const st = this.kState;
    for (let c = 0; c < 2; c++) {
      const x = c === 0 ? l : r;
      const base = c * 8;
      for (let i = 0; i < AN_FFT; i++) {
        const y = kStage(this.kRLB, st, base + 4, kStage(this.kPre, st, base, x[i]));
        kms += y * y;
      }
    }
    // 音高类
    const pm = this.pitch;
    for (let i = 0; i < AN_FFT; i++) {
      if (!pm.add((l[i] + r[i]) / 2)) continue;
      const cls = pm.measure();
      if (!cls) continue;
      for (let c = 0; c < 12; c++) this.chroma[c] += cls[c];
      this.chromaN++;
    }
    this.bandLevels(l, this.tmpL);
    this.bandLevels(r, this.tmpR);

    const slot = chunk % AN_SLOTS;
    const base = slot * AN_BANDS;
    let low = 0;
    for (let b = 0; b < AN_BANDS; b++) {
      const vl = this.tmpL[b];
      const vr = this.tmpR[b];
      this.slotL[base + b] = (vl * 255 + 0.5) | 0;
      this.slotR[base + b] = (vr * 255 + 0.5) | 0;
      if (b < LOW_BANDS) low += (vl + vr) / 2;
    }
    this.slotChunk[slot] = chunk;
    this.slotLow[slot] = low / LOW_BANDS;
    this.slotPeak[slot] = peak;
    this.slotRmsL[slot] = Math.sqrt(sl / AN_FFT);
    this.slotRmsR[slot] = Math.sqrt(sr / AN_FFT);
    const den = Math.sqrt(sl * sr);
    this.slotCorr[slot] = den > 1e-9 ? slr / den : 0;
    this.slotKms[slot] = kms / AN_FFT;
  }

  at(chunk: number, out: AnalysisSample): boolean {
    if (chunk < 0) return false;
    const slot = chunk % AN_SLOTS;
    if (this.slotChunk[slot] !== chunk) return false;
    const base = slot * AN_BANDS;
    for (let b = 0; b < AN_BANDS; b++) {
      out.L[b] = this.slotL[base + b] / 255;
      out.R[b] = this.slotR[base + b] / 255;
    }
    out.rmsL = this.slotRmsL[slot];
    out.rmsR = this.slotRmsR[slot];
    out.peak = this.slotPeak[slot];
    out.corr = this.slotCorr[slot];
    out.low = this.slotLow[slot];
    return true;
  }

  /** 最近 n 个块的 K 加权均方均值；缺块返回 null */
  loudness(last: number, n: number): number | null {
    let sum = 0;
    for (let c = last - n + 1; c <= last; c++) {
      if (c < 0) return null;
      const slot = c % AN_SLOTS;
      if (this.slotChunk[slot] !== c) return null;
      sum += this.slotKms[slot];
    }
    return sum / n;
  }

  peakOver(last: number, n: number): number {
    let p = 0;
    const from = Math.max(0, last - n + 1);
    for (let c = from; c <= last; c++) {
      const slot = c % AN_SLOTS;
      if (this.slotChunk[slot] === c && this.slotPeak[slot] > p) p = this.slotPeak[slot];
    }
    return p;
  }
}

// ═══════════════════════════════════════════════
// 节拍跟随（internal/beat）
// ═══════════════════════════════════════════════
const BEAT_BANDS = 40;
const BEAT_BAND_LOW = 30.0;
const BEAT_BAND_HIGH = 10000.0;
const BEAT_FLOOR = Math.pow(10, -90 / 20);
const BEAT_CENTRE = 130.0;
const BEAT_SPREAD = 0.9;
const BEAT_SUPPORT_AT = [2, 3, 4, 8];
const BEAT_SUPPORT_MOST = 8;
const BEAT_SUPPORT_WEIGHT = 0.6;
const BEAT_TIGHTNESS = 100.0;

class Detector {
  readonly rate: number;
  readonly hop: number;
  readonly size: number;
  readonly fps: number;
  private fft: FFT;
  private win: Float64Array;
  private ring: Float64Array;
  private n: number;
  private since = 0;
  private loBins = new Int32Array(BEAT_BANDS);
  private hiBins = new Int32Array(BEAT_BANDS);
  private bassCount = 0;
  private last = new Float64Array(BEAT_BANDS);
  private warm = 0;
  private edge: number;

  constructor(rate: number) {
    if (rate <= 0) rate = 44100;
    this.rate = rate;
    let hop = 1;
    while (hop * 100 < rate) hop <<= 1;
    this.hop = hop;
    this.size = 4 * hop;
    this.fps = rate / hop;
    this.edge = this.size / this.hop - 1;
    this.fft = new FFT(this.size);
    this.win = new Float64Array(this.size);
    for (let i = 0; i < this.size; i++) {
      this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.size);
    }
    this.ring = new Float64Array(this.size);
    const bin = (hz: number) => (hz * this.size) / rate;
    const top = Math.min(BEAT_BAND_HIGH, 0.45 * rate);
    let next = 0;
    for (let b = 0; b < BEAT_BANDS; b++) {
      const lo = Math.round(bin(BEAT_BAND_LOW * Math.pow(top / BEAT_BAND_LOW, b / BEAT_BANDS)));
      const hi = Math.round(bin(BEAT_BAND_LOW * Math.pow(top / BEAT_BAND_LOW, (b + 1) / BEAT_BANDS)));
      const b0 = Math.min(Math.max(lo, next), this.size >> 1);
      let b1 = Math.min(Math.max(hi, lo + 1), this.size >> 1);
      if (b1 <= b0) b1 = b0;
      this.loBins[b] = b0;
      this.hiBins[b] = b1;
      next = b1;
      if (BEAT_BAND_LOW * Math.pow(top / BEAT_BAND_LOW, (b + 1) / BEAT_BANDS) <= 150) {
        this.bassCount = b + 1;
      }
    }
    this.n = this.size >> 1;
  }

  write(l: Float32Array, r: Float32Array, len: number, onColumn: (rise: number) => void): void {
    const size = this.size;
    const ring = this.ring;
    for (let i = 0; i < len; i++) {
      ring[this.n % size] = (l[i] + r[i]) / 2;
      this.n++;
      this.since++;
      if (this.since === this.hop) {
        this.since = 0;
        onColumn(this.column());
      }
    }
  }

  private column(): number {
    const size = this.size;
    const re = this.fft.re;
    const im = this.fft.im;
    const ring = this.ring;
    const win = this.win;
    const n = this.n;
    for (let i = 0; i < size; i++) {
      re[i] = ring[(n + i) % size] * win[i];
      im[i] = 0;
    }
    this.fft.transform();
    const norm = 4 / size;
    let all = 0;
    let bass = 0;
    for (let b = 0; b < BEAT_BANDS; b++) {
      let sum = 0;
      const to = this.hiBins[b];
      for (let k = this.loBins[b]; k < to; k++) {
        const rr = re[k];
        const ii = im[k];
        sum += Math.sqrt(rr * rr + ii * ii);
      }
      let m = sum * norm;
      if (m < BEAT_FLOOR) m = BEAT_FLOOR;
      const db = 20 * Math.log10(m);
      const up = db - this.last[b];
      this.last[b] = db;
      if (up <= 0) continue;
      all += up;
      if (b < this.bassCount) bass += up;
    }
    this.warm++;
    if (this.warm <= this.edge) {
      all = 0;
      bass = 0;
    }
    void bass;
    return all;
  }
}

/** onset 强度：rise 高出邻域均值的部分，按 RMS 归一 */
function beatLevel(rise: Float32Array, win: number): Float32Array {
  const n = rise.length;
  const out = new Float32Array(n);
  if (n === 0) return out;
  if (win < 1) win = 1;
  const sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + rise[i];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - win);
    const hi = Math.min(n, i + win + 1);
    const mean = (sum[hi] - sum[lo]) / (hi - lo);
    const v = rise[i] - mean;
    out[i] = v > 0 ? v : 0;
  }
  let square = 0;
  for (let i = 0; i < n; i++) square += out[i] * out[i];
  const rms = Math.sqrt(square / n);
  if (rms > 0) {
    for (let i = 0; i < n; i++) out[i] = out[i] / rms;
  }
  return out;
}

function beatSpread(f: Float32Array): Float32Array {
  const n = f.length;
  const out = new Float32Array(n);
  const w = [0.2, 0.6, 1, 0.6, 0.2];
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let weight = 0;
    for (let k = -2; k <= 2; k++) {
      const j = i + k;
      if (j < 0 || j >= n) continue;
      sum += w[k + 2] * f[j];
      weight += w[k + 2];
    }
    out[i] = sum / weight;
  }
  return out;
}

interface PeriodResult {
  per: number;
  clarity: number;
  ok: boolean;
}

/** 自相关测拍长，带向 130 BPM 的倾斜与倍拍支持 */
function beatPeriod(f: Float32Array, fps: number, minBPM: number, maxBPM: number): PeriodResult {
  const lo = Math.max(Math.floor((60 * fps) / maxBPM), 2);
  const hi = Math.ceil((60 * fps) / minBPM);
  if (hi <= lo || f.length < 4 * hi) return { per: 0, clarity: 0, ok: false };
  const soft = beatSpread(f);
  const far = Math.min(BEAT_SUPPORT_MOST * hi + BEAT_SUPPORT_MOST, Math.floor((soft.length * 3) / 4));
  const maxLag = Math.max(far, hi);
  const alike = new Float64Array(maxLag + 2);
  for (let lag = lo; lag <= maxLag; lag++) {
    let sum = 0;
    const lim = soft.length - lag;
    for (let i = 0; i < lim; i++) sum += soft[i] * soft[i + lag];
    alike[lag] = sum / lim;
  }
  const near = (c: number, w: number): number => {
    let m = 0;
    const a = Math.max(c - w, lo);
    const b = Math.min(c + w, far);
    for (let d = a; d <= b; d++) if (alike[d] > m) m = alike[d];
    return m;
  };
  const score = new Float64Array(hi + 2);
  let best = 0;
  let at = 0;
  for (let lag = lo; lag <= hi; lag++) {
    let support = 0;
    for (const m of BEAT_SUPPORT_AT) support += near(m * lag, m >> 1);
    const lean = Math.exp(-0.5 * Math.pow(Math.log2((60 * fps) / lag / BEAT_CENTRE) / BEAT_SPREAD, 2));
    score[lag] = (alike[lag] + BEAT_SUPPORT_WEIGHT * support) * lean;
    if (score[lag] > best) {
      best = score[lag];
      at = lag;
    }
  }
  if (at === 0) return { per: 0, clarity: 0, ok: false };
  let mean = 0;
  for (let lag = lo; lag <= hi; lag++) mean += alike[lag];
  mean /= hi - lo + 1;
  let clarity = 0;
  if (alike[at] > 0 && mean < alike[at]) clarity = 1 - mean / alike[at];
  let per = at;
  if (at > lo && at < hi) {
    const a = score[at - 1];
    const b = score[at];
    const c = score[at + 1];
    const bend = a - 2 * b + c;
    if (bend < 0) {
      let d = (0.5 * (a - c)) / bend;
      if (d < -0.5) d = -0.5;
      else if (d > 0.5) d = 0.5;
      per += d;
    }
  }
  return { per, clarity, ok: true };
}

const LIVE_LOOK_EVERY = 0.5;
const LIVE_STRONG = 3.0;
const LIVE_REACH = 0.12;
const LIVE_PULL = 0.25;
const LIVE_NUDGE = 0.03;
const LIVE_LOUD_PART = 0.25;
const LIVE_LOUD_FOR = 3.0;
const LIVE_SURE = 0.4;
const LIVE_PHASE_BEATS = 4;
const LIVE_RELATED = 8;

/** 实时节拍跟随（live.go）：边写边跟，返回落在本次写入内的拍点时间（秒，相对开始写入处） */
class LiveFollower {
  readonly d: Detector;
  readonly minBPM: number;
  readonly maxBPM: number;
  readonly hear: number;
  private hist: Float32Array | null = null;
  private col = 0;
  private recent = new Float32Array(64);
  private per = 0;
  private want = 0;
  private clarity = 0;
  private next = 0;
  private count = 0;
  private before = 0;
  private peak = 0;
  private quiet = 0;
  private clock = 0;
  private again = 0;
  private loud = 0;
  private shift = 0;
  private aim = 0;
  private bestAt = 0;
  private best = 0;

  constructor(rate: number, hearSec: number, minBPM: number, maxBPM: number) {
    this.d = new Detector(rate);
    this.hear = hearSec;
    this.minBPM = minBPM;
    this.maxBPM = maxBPM;
  }

  write(l: Float32Array, r: Float32Array, len: number): number[] | null {
    if (!this.hist) {
      const histLen = Math.trunc(this.hear * this.d.fps) + 1;
      this.hist = new Float32Array(histLen);
    }
    let beats: number[] | null = null;
    const fps = this.d.fps;
    this.d.write(l, r, len, (rise: number) => {
      const b = this.column(rise, fps);
      if (b >= 0) {
        if (!beats) beats = [];
        beats.push(b);
      }
    });
    return beats;
  }

  /** 处理一列 onset 强度，若该列落拍则返回拍点时间（秒），否则 -1 */
  private column(rise: number, fps: number): number {
    const hist = this.hist!;
    const histLen = hist.length;
    hist[this.col % histLen] = rise;
    this.recent[this.col % 64] = rise;
    this.col++;
    const every = Math.max(Math.trunc(LIVE_LOOK_EVERY * fps), 1);
    if (this.col % every === 0 && this.col >= Math.floor(histLen / 2)) {
      this.look(fps);
    }
    let mean = 0;
    for (let i = 0; i < 64; i++) mean += this.recent[i];
    mean /= 64;
    let sq = 0;
    for (let i = 0; i < 64; i++) {
      const d = this.recent[i] - mean;
      sq += d * d;
    }
    const sd = Math.sqrt(sq / 64);
    let o = 0;
    if (sd > 1e-6) o = (rise - mean) / sd;
    this.loud = Math.max(this.loud * Math.pow(2, -1 / (LIVE_LOUD_FOR * fps)), rise);
    if (rise < LIVE_LOUD_PART * this.loud) o = 0;
    // 前一列是 onset 的峰：高过两侧
    const at = this.col - 2;
    if (this.peak > LIVE_STRONG && this.peak >= this.before && this.peak >= o) {
      this.quiet = 0;
      this.onset(at, this.peak);
    } else {
      this.quiet++;
    }
    this.before = this.peak;
    this.peak = o;
    if (this.aim > 0 && this.col - 1 > this.aim + LIVE_REACH * this.per) {
      this.pullTo(fps);
    }
    if (this.per <= 0 || this.col - 1 < this.next) {
      this.tick();
      return -1;
    }
    const beatAt = this.next;
    this.next += this.per;
    this.count++;
    this.tick();
    return Math.max(beatAt, 0) / fps;
  }

  private tick(): void {
    if (this.per <= 0) return;
    const since = (this.col - (this.next - this.per)) / this.per;
    const clamped = Math.min(Math.max(since, 0), 1);
    this.clock = Math.max(this.clock, this.count + clamped);
  }

  private onset(at: number, o: number): void {
    if (this.per <= 0) return;
    let beat: number;
    const last = this.next - this.per;
    if (Math.abs(at - this.next) <= LIVE_REACH * this.per) beat = this.next;
    else if (Math.abs(at - last) <= LIVE_REACH * this.per) beat = last;
    else return;
    if (Math.abs(beat - this.aim) > LIVE_REACH * this.per) {
      this.pullTo(this.d.fps);
      this.aim = beat;
    }
    if (o > this.best) {
      this.best = o;
      this.bestAt = at;
    }
  }

  private pullTo(fps: number): void {
    if (this.best > 0 && this.per > 0) {
      const off = this.bestAt - this.aim;
      this.next += LIVE_PULL * off;
      this.per += LIVE_NUDGE * off;
      const minPer = (60 * fps) / this.maxBPM;
      const maxPer = (60 * fps) / this.minBPM;
      this.per = Math.min(Math.max(this.per, minPer), maxPer);
    }
    this.aim = 0;
    this.best = 0;
    this.bestAt = 0;
  }

  private look(fps: number): void {
    const hist = this.hist!;
    const histLen = hist.length;
    const n = Math.min(this.col, histLen);
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = hist[(this.col - n + i) % histLen];
    const strength = beatLevel(f, Math.trunc(fps / 2));
    const pr = beatPeriod(strength, fps, this.minBPM, this.maxBPM);
    const per = pr.per;
    const clarity = pr.clarity;
    if (!pr.ok || clarity < 0.1) {
      this.clarity = clarity;
      return;
    }
    if (this.want > 0 && nearRatioBeat(per, this.want)) this.again++;
    else {
      this.want = per;
      this.again = 1;
    }
    const p = this.per;
    if (p <= 0) {
      if (clarity >= LIVE_SURE || this.again >= 2) this.take(per, clarity, strength);
      return;
    }
    if (Math.abs(per - p) < 0.06 * p) {
      this.per += 0.3 * (per - p);
      this.clarity = clarity;
    } else if (
      nearRatioBeat(per, 2 * p) ||
      nearRatioBeat(per, p / 2) ||
      nearRatioBeat(per, 1.5 * p) ||
      nearRatioBeat(per, p / 1.5) ||
      nearRatioBeat(per, 0.75 * p) ||
      nearRatioBeat(per, p / 0.75)
    ) {
      this.clarity = clarity;
      if (this.again >= LIVE_RELATED) {
        this.take(per, clarity, strength);
        return;
      }
    } else if (this.again >= 2) {
      this.take(per, clarity, strength);
      return;
    }
    this.place(strength);
  }

  private take(per: number, clarity: number, strength: Float32Array): void {
    this.per = per;
    this.clarity = clarity;
    this.next = this.col - 1 + beatPhase(strength, per);
    this.want = 0;
    this.again = 0;
    this.shift = 0;
    this.aim = 0;
    this.best = 0;
  }

  private place(strength: Float32Array): void {
    if (this.per <= 0 || this.quiet > 2 * this.per) {
      this.shift = 0;
      return;
    }
    const at = this.col - 1 + beatPhase(strength, this.per);
    let off = (at - this.next) % this.per;
    if (off > this.per / 2) off -= this.per;
    else if (off < -this.per / 2) off += this.per;
    if (Math.abs(off) <= LIVE_REACH * this.per) {
      this.shift = 0;
      return;
    }
    if (this.shift === 0 || Math.abs(off - this.shift) > LIVE_REACH * this.per) {
      this.shift = off;
      return;
    }
    this.next += off;
    this.aim = 0;
    this.best = 0;
    if (this.next <= this.col - 1) this.next += this.per;
    this.shift = 0;
  }

  bpm(): number {
    if (this.per <= 0) return 0;
    return (60 * this.d.fps) / this.per;
  }

  confidence(): number {
    return this.clarity;
  }
}

function nearRatioBeat(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.04 * b;
}

function beatPhase(strength: Float32Array, per: number): number {
  const n = strength.length;
  const stop = n - 1 - LIVE_PHASE_BEATS * per;
  let best = -1;
  let at = 0;
  const steps = Math.ceil(per);
  for (let s = 0; s < steps; s++) {
    let sum = 0;
    for (let k = n - 1 - s; k >= Math.max(stop, 0); k -= per) {
      let idx = Math.round(k);
      if (idx < 0) idx = 0;
      else if (idx >= n) idx = n - 1;
      sum += strength[idx];
    }
    if (sum > best) {
      best = sum;
      at = s;
    }
  }
  let ahead = per - at;
  while (ahead <= 0) ahead += per;
  return ahead;
}

// ═══════════════════════════════════════════════
// 速度投票（bpm.go 的 tempoVote）
// ═══════════════════════════════════════════════
const VOTE_EVERY = 0.25;
const VOTE_CAP = Math.trunc(12.0 / VOTE_EVERY);
const VOTE_SURE = 0.3;
const VOTE_NEAR = 0.025;
const FAST_NEED = 10;
const FAST_FOR = 2.5;
const FAST_SURE = 0.4;
const SLOW_NEED = 36;
const SLOW_FOR = 9.0;
const SLOW_SURE = 0.45;
const OTHER_NEED = 24;
const OTHER_FOR = 6.0;
const OTHER_SURE = 0.5;
const SAME_NEED = 8;
const SAME_FOR = 2.0;
const SLOW_QUIET = 6.0;

interface VoteSample {
  at: number;
  bpm: number;
  conf: number;
}

function nearVoteRatio(r: number, q: number): boolean {
  return Math.abs(r - q) <= VOTE_NEAR * q;
}

function medianFloats(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = vals.slice().sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

function voteHeld(cls: VoteSample[], need: number, span: number, sure: number): boolean {
  if (cls.length < need) return false;
  if (medianFloats(cls.map((s) => s.conf)) < sure) return false;
  return cls[cls.length - 1].at - cls[0].at >= span;
}

function voteLastAt(cls: VoteSample[]): number {
  if (cls.length === 0) return -Infinity;
  return cls[cls.length - 1].at;
}

function voteMedian(cls: VoteSample[]): number {
  return medianFloats(cls.map((s) => s.bpm));
}

class TempoVote {
  shown = 0;
  sampledAt = 0;
  private samples: VoteSample[] = [];

  step(at: number, bpm: number, conf: number): void {
    if (bpm <= 0) return;
    this.samples.push({ at, bpm, conf });
    if (this.samples.length > VOTE_CAP) this.samples = this.samples.slice(this.samples.length - VOTE_CAP);
    if (conf < VOTE_SURE) return;
    if (this.shown === 0) {
      this.shown = bpm;
      return;
    }
    const same: VoteSample[] = [];
    const fast: VoteSample[] = [];
    const dbl: VoteSample[] = [];
    const slow: VoteSample[] = [];
    const other: VoteSample[] = [];
    for (const s of this.samples) {
      if (s.conf < VOTE_SURE) continue;
      const r = s.bpm / this.shown;
      if (nearVoteRatio(r, 1)) same.push(s);
      else if (nearVoteRatio(r, 1.5)) fast.push(s);
      else if (nearVoteRatio(r, 2)) dbl.push(s);
      else if (nearVoteRatio(r, 0.5) || nearVoteRatio(r, 2 / 3) || nearVoteRatio(r, 0.75) || nearVoteRatio(r, 0.8)) slow.push(s);
      else other.push(s);
    }
    const quiet = at - voteLastAt(same) > SLOW_QUIET;
    if (voteHeld(fast, FAST_NEED, FAST_FOR, FAST_SURE)) this.shown = voteMedian(fast);
    else if (voteHeld(other, OTHER_NEED, OTHER_FOR, OTHER_SURE)) this.shown = voteMedian(other);
    else if (voteHeld(dbl, SLOW_NEED, SLOW_FOR, SLOW_SURE) && quiet) this.shown = voteMedian(dbl);
    else if (voteHeld(slow, SLOW_NEED, SLOW_FOR, SLOW_SURE) && quiet) this.shown = voteMedian(slow);
    else if (voteHeld(same, SAME_NEED, SAME_FOR, VOTE_SURE)) this.shown = voteMedian(same);
  }
}

// ═══════════════════════════════════════════════
// 节拍/速度跟随（bpm.go 的 spectrum.follow + beatRing）
// ═══════════════════════════════════════════════
const HEAR_ALL = 8.0;
const TEMPO_SLOWEST = 60.0;
const TEMPO_FASTEST = 250.0;

class LiveBeat {
  readonly rate: number;
  private live: LiveFollower | null = null;
  private liveFrom = 0;
  private liveNext = 0;
  private vote = new TempoVote();
  private beatAt = new Float64Array(16);
  private beatN = 0;

  constructor(rate: number) {
    this.rate = rate;
  }

  follow(l: Float32Array, r: Float32Array, at: number, len: number): void {
    if (this.live && at !== this.liveNext) this.dropLive();
    if (!this.live) {
      this.live = new LiveFollower(this.rate, HEAR_ALL, TEMPO_SLOWEST, TEMPO_FASTEST);
      this.liveFrom = at;
      this.vote.sampledAt = at / this.rate - VOTE_EVERY;
    }
    this.liveNext = at + len;
    const beats = this.live.write(l, r, len);
    if (beats) {
      for (const b of beats) {
        this.beatAt[this.beatN % 16] = this.liveFrom + Math.round(b * this.rate);
        this.beatN++;
      }
    }
    const now = at / this.rate;
    if (now - this.vote.sampledAt >= VOTE_EVERY) {
      this.vote.sampledAt = now;
      this.vote.step(now, this.live.bpm(), this.live.confidence());
    }
  }

  forget(): void {
    this.dropLive();
  }

  private dropLive(): void {
    this.live = null;
    this.vote = new TempoVote();
    this.beatN = 0;
  }

  bpm(): number {
    return this.vote.shown;
  }

  confidence(): number {
    return this.live ? this.live.confidence() : 0;
  }

  /** 最近一个拍点距当前帧的秒数；没有则返回 null */
  sinceBeat(frame: number): number | null {
    let best = 0;
    let ok = false;
    const from = Math.max(0, this.beatN - 16);
    for (let i = from; i < this.beatN; i++) {
      const b = this.beatAt[i % 16];
      if (b <= frame && (!ok || b > best)) {
        best = b;
        ok = true;
      }
    }
    if (!ok) return null;
    return (frame - best) / this.rate;
  }
}

// ═══════════════════════════════════════════════
// 统一入口：MusicAnalyzer
// ═══════════════════════════════════════════════
export interface LoudnessPair {
  momentary: number;
  shortTerm: number;
}

export interface ChromaInfo {
  chroma: Float32Array;
  seconds: number;
}

export class MusicAnalyzer {
  readonly rate: number;
  private an: Analyzer;
  private live: LiveBeat;
  private framePos = 0;
  private chunk = -1;
  private pendingL = new Float32Array(AN_FFT);
  private pendingR = new Float32Array(AN_FFT);
  private pending = 0;

  constructor(rate: number) {
    this.rate = rate;
    this.an = new Analyzer(rate);
    this.live = new LiveBeat(rate);
  }

  /** 新歌：全部重新开始 */
  reset(): void {
    this.an = new Analyzer(this.rate);
    this.live = new LiveBeat(this.rate);
    this.framePos = 0;
    this.chunk = -1;
    this.pending = 0;
  }

  /** 拖动进度条：拍点、音高窗、响度环按 Go 的做法作废 */
  onSeek(): void {
    this.an.cutPitch();
    this.an.clearLoudness();
    this.live.forget();
  }

  /** 送入任意长度的立体声 PCM（通常是 ScriptProcessor 的 1024 帧） */
  process(l: Float32Array, r: Float32Array, len: number): void {
    let off = 0;
    while (off < len) {
      const take = Math.min(AN_FFT - this.pending, len - off);
      for (let i = 0; i < take; i++) {
        this.pendingL[this.pending + i] = l[off + i];
        this.pendingR[this.pending + i] = r[off + i];
      }
      this.pending += take;
      off += take;
      if (this.pending === AN_FFT) {
        this.handleChunk();
        this.pending = 0;
      }
    }
  }

  private handleChunk(): void {
    const at = this.framePos;
    this.chunk = at >> 10;
    this.an.analyze(this.chunk, this.pendingL, this.pendingR);
    this.live.follow(this.pendingL, this.pendingR, at, AN_FFT);
    this.framePos += AN_FFT;
  }

  sample(out: AnalysisSample): boolean {
    return this.an.at(this.chunk, out);
  }

  bandHz(b: number): number {
    return this.an.bandHz(b);
  }

  /** 瞬时（400ms）与短期（3s）响度（LUFS）；未测满返回 null */
  loudness(): LoudnessPair | null {
    const per = this.rate / AN_FFT;
    const nM = Math.max(1, Math.round(0.4 * per));
    const nS = Math.min(AN_SLOTS - 1, Math.round(3 * per));
    const m = this.an.loudness(this.chunk, nM);
    if (m == null) return null;
    const s = this.an.loudness(this.chunk, nS);
    if (s == null) return null;
    const lufs = (ms: number) => (ms <= 1e-12 ? -70 : Math.max(-70, lufsOf(ms)));
    return { momentary: lufs(m), shortTerm: lufs(s) };
  }

  /** 最近 seconds 秒内的最大峰值（0~1） */
  peak(seconds: number): number {
    const n = Math.max(1, Math.trunc((seconds * this.rate) / AN_FFT));
    return this.an.peakOver(this.chunk, n);
  }

  chroma(): ChromaInfo {
    const out = new Float32Array(12);
    const n = this.an.chromaN;
    if (n === 0) return { chroma: out, seconds: 0 };
    for (let c = 0; c < 12; c++) out[c] = this.an.chroma[c] / n;
    return { chroma: out, seconds: (n * this.pitchSize()) / this.rate };
  }

  private pitchSize(): number {
    let n = 1;
    while (n < KEY_SECONDS * this.rate) n <<= 1;
    return n;
  }

  bpm(): { bpm: number; confidence: number } | null {
    const b = this.live.bpm();
    if (!(b > 0)) return null;
    return { bpm: b, confidence: this.live.confidence() };
  }

  sinceBeat(): number | null {
    return this.live.sinceBeat(this.framePos);
  }
}

// ═══════════════════════════════════════════════
// 整首响度（EBU R128 积分响度）：后台解码整个音频后测量
// ═══════════════════════════════════════════════
export interface TrackLoudness {
  /** 整首积分响度（LUFS） */
  lufs: number;
  /** 与 -18 LUFS 对齐（再 +4 dB 预增益、受峰值限制）后的均衡增益 dB */
  gainDb: number;
  /** 整首峰值（0~1） */
  peak: number;
}

export const TRACK_LOUD_REF = -18.0;
export const TRACK_PREAMP = 4.0;
/** 未知响度（尚未测量、无缓存）时假定的增益 dB：与 cloudy 的 unknownGain 一致 */
export const TRACK_UNKNOWN_GAIN = -8.0;

/**
 * 把一首歌的整首响度换算成均衡增益（线性倍数）：对齐到 -18 LUFS（ReplayGain 2），
 * 再 +4 dB 预增益抬到接近其他播放器的响度，且不超过 1/峰值 以免削波。
 * 对应 cloudy 的 loudGain()。lufs 为 null 时按未知响度（-8 dB → 约 -4 dB）处理。
 */
export function loudGainFor(lufs: number | null, peak: number): number {
  const gainDb = (lufs == null ? TRACK_UNKNOWN_GAIN : TRACK_LOUD_REF - lufs) + TRACK_PREAMP;
  let g = Math.pow(10, gainDb / 20);
  if (peak > 0) g = Math.min(g, 1 / peak);
  return g;
}

/** 均衡增益（dB）→ 线性倍数 */
export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/** 线性倍数 → dB */
export function gainToDb(g: number): number {
  return g > 0 ? 20 * Math.log10(g) : -120;
}

/**
 * 拉取并解码整首音频，按 ITU-R BS.1770-4 / EBU R128 计算积分响度与峰值。
 * 任何失败（跨域、解码不支持、被中止）都返回 null，调用方按「未测出」处理。
 */
export async function measureTrackLoudness(
  url: string,
  sampleRate: number,
  signal?: AbortSignal
): Promise<TrackLoudness | null> {
  try {
    if (!url) return null;
    const resp = await fetch(url, { signal });
    if (!resp.ok) return null;
    const data = await resp.arrayBuffer();
    if (signal?.aborted) return null;
    const OfflineCtor: typeof OfflineAudioContext | undefined =
      window.OfflineAudioContext ??
      (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (!OfflineCtor) return null;
    const octx = new OfflineCtor(2, 1, sampleRate > 0 ? sampleRate : 48000);
    const buf = await octx.decodeAudioData(data);
    if (signal?.aborted) return null;
    return loudnessOfBuffer(buf, signal);
  } catch {
    return null;
  }
}

/** 对已解码的 AudioBuffer 做 BS.1770 积分响度（loudMeter 的移植） */
async function loudnessOfBuffer(buf: AudioBuffer, signal?: AbortSignal): Promise<TrackLoudness | null> {
  const rate = buf.sampleRate;
  const chCount = Math.min(2, buf.numberOfChannels);
  if (chCount < 1 || buf.length === 0) return null;
  const ch0 = buf.getChannelData(0);
  const ch1 = chCount > 1 ? buf.getChannelData(1) : null;
  const total = buf.length;
  const kc = kWeightCoefs(rate);
  const preSt0 = new Float64Array(4);
  const rlbSt0 = new Float64Array(4);
  const preSt1 = new Float64Array(4);
  const rlbSt1 = new Float64Array(4);
  let step = Math.max(1, Math.floor(rate / 10));
  const steps: number[] = [];
  let n = 0;
  let sum = 0;
  let peak = 0;
  let done = 0;
  const SLICE = Math.max(4800, Math.floor(rate / 2));
  while (done < total) {
    const end = Math.min(total, done + SLICE);
    for (let i = done; i < end; i++) {
      let x = ch0[i];
      let a = x < 0 ? -x : x;
      if (a > peak) peak = a;
      let y = kStage(kc.rlb, rlbSt0, 0, kStage(kc.pre, preSt0, 0, x));
      sum += y * y;
      if (ch1) {
        x = ch1[i];
        a = x < 0 ? -x : x;
        if (a > peak) peak = a;
        y = kStage(kc.rlb, rlbSt1, 0, kStage(kc.pre, preSt1, 0, x));
        sum += y * y;
      }
      n++;
      if (n === step) {
        steps.push(sum / step);
        n = 0;
        sum = 0;
        const m = steps.length % 10;
        step = Math.max(1, Math.floor(((m + 1) * rate) / 10) - Math.floor((m * rate) / 10));
      }
    }
    done = end;
    if (signal?.aborted) return null;
    // 让出主线程：解码/滤波分片进行，避免切歌时卡顿
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (n > step / 2) steps.push(sum / n);
  const blocks: number[] = [];
  for (let i = 0; i + 4 <= steps.length; i++) {
    blocks.push((steps[i] + steps[i + 1] + steps[i + 2] + steps[i + 3]) / 4);
  }
  let acc = 0;
  let cnt = 0;
  for (const b of blocks) {
    if (b > 0 && lufsOf(b) > -70) {
      acc += b;
      cnt++;
    }
  }
  if (cnt === 0) return null;
  const relative = lufsOf(acc / cnt) - 10;
  acc = 0;
  cnt = 0;
  for (const b of blocks) {
    if (b > 0 && lufsOf(b) > -70 && lufsOf(b) > relative) {
      acc += b;
      cnt++;
    }
  }
  if (cnt === 0) return null;
  const lufs = lufsOf(acc / cnt);
  const g = loudGainFor(lufs, peak);
  const gainDb = 20 * Math.log10(g);
  return { lufs, gainDb, peak };
}