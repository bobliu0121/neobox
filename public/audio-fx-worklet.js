/**
 * NeoBox 音效 AudioWorklet —— 逐样本移植自 cloudy（Go）的 internal/player
 * effects.go / reverb.go / spatial.go。
 *
 * 处理顺序与 cloudy 的 shaper.sample 完全一致：
 *   预增益（给提升留余量）→ 10 段 peaking 均衡（Q=1.41）
 *   → 低音搁架（100 Hz，±9 dB）→ 高音搁架（6 kHz，±9 dB）
 *   → 声场宽度（side 最多 ×2，按人声轻微收窄）与人声增强（2800 Hz 峰值，仅中置）
 *   → 纵深（对侧延迟 12 ms 反相，k=0.45·Depth）
 *   → 空间（8D 绕头轨道 / 360° 虚拟扬声器）
 *   → 房间混响（Freeverb：8 comb + 4 allpass，左右错开 23 帧）
 *   → 响度压缩（阈值 -20 dBFS，补偿最多 8 dB，5 ms/250 ms，比例 1+3·Loudness）
 *   → soft knee 软限幅（0.9 起 tanh 圆滑，输出限制在 ±1）
 *
 * 主线程通过 port 发送：
 *   { type: "set", fx: EffectsState, glide: boolean }
 *   { type: "reset" }  // 跳转/切歌时清空滤波器与延迟线记忆（对应 Go 的 SetPosition）
 */
const EFFECT_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const N_BANDS = 10;
const F_BASS = 10;
const F_TREBLE = 11;
const N_FILTERS = 12;

const ROOMS = {
  bathroom: { size: 0.42, damp: 0.08, wet: 0.32 },
  church: { size: 0.95, damp: 0.25, wet: 0.38 },
  concert: { size: 0.86, damp: 0.35, wet: 0.34 },
  hall: { size: 0.78, damp: 0.45, wet: 0.28 },
  room: { size: 0.5, damp: 0.55, wet: 0.2 },
};

const COMB_TUNING = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASS_TUNING = [556, 441, 341, 225];
const STEREO_SPREAD = 23;

const GLIDE_TIME = 2.0;
const GLIDE_STEP = 512;

// ───────────────────────── biquad（Audio EQ Cookbook） ─────────────────────────

const FLAT = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, flat: true };

function bell(rate, f0, gain, q) {
  const A = Math.pow(10, gain / 40);
  const w = (2 * Math.PI * f0) / rate;
  const alpha = Math.sin(w) / (2 * q);
  const cos = Math.cos(w);
  const a0 = 1 + alpha / A;
  return {
    b0: (1 + alpha * A) / a0,
    b1: (-2 * cos) / a0,
    b2: (1 - alpha * A) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha / A) / a0,
    flat: false,
  };
}

function peaking(rate, f0, gain) {
  if (gain === 0 || f0 >= (rate / 2) * 0.9) return FLAT;
  return bell(rate, f0, gain, 1.41);
}

function shelfLow(rate, f0, gain) {
  const A = Math.pow(10, gain / 40);
  const w = (2 * Math.PI * f0) / rate;
  const cos = Math.cos(w);
  const sin = Math.sin(w);
  const alpha = (sin / 2) * Math.SQRT2;
  const sq = 2 * Math.sqrt(A) * alpha;
  const a0 = A + 1 + (A - 1) * cos + sq;
  return {
    b0: (A * (A + 1 - (A - 1) * cos + sq)) / a0,
    b1: (2 * A * (A - 1 - (A + 1) * cos)) / a0,
    b2: (A * (A + 1 - (A - 1) * cos - sq)) / a0,
    a1: (-2 * (A - 1 + (A + 1) * cos)) / a0,
    a2: (A + 1 + (A - 1) * cos - sq) / a0,
    flat: false,
  };
}

function lowShelf(rate, f0, gain) {
  if (gain === 0) return FLAT;
  return shelfLow(rate, f0, gain);
}

function shelfHigh(rate, f0, gain) {
  const A = Math.pow(10, gain / 40);
  const w = (2 * Math.PI * f0) / rate;
  const cos = Math.cos(w);
  const sin = Math.sin(w);
  const alpha = (sin / 2) * Math.SQRT2;
  const sq = 2 * Math.sqrt(A) * alpha;
  const a0 = A + 1 - (A - 1) * cos + sq;
  return {
    b0: (A * (A + 1 + (A - 1) * cos + sq)) / a0,
    b1: (-2 * A * (A - 1 + (A + 1) * cos)) / a0,
    b2: (A * (A + 1 + (A - 1) * cos - sq)) / a0,
    a1: (2 * (A - 1 - (A + 1) * cos)) / a0,
    a2: (A + 1 - (A - 1) * cos - sq) / a0,
    flat: false,
  };
}

function highShelf(rate, f0, gain) {
  if (gain === 0) return FLAT;
  return shelfHigh(rate, f0, gain);
}

// ───────────────────────── Freeverb 房间混响（reverb.go） ─────────────────────────

class Comb {
  constructor(n, feedback, damp) {
    this.buf = new Float64Array(n);
    this.at = 0;
    this.store = 0;
    this.feedback = feedback;
    this.damp = damp;
  }
  run(x) {
    const y = this.buf[this.at];
    this.store = y * (1 - this.damp) + this.store * this.damp;
    this.buf[this.at] = x + this.store * this.feedback;
    this.at++;
    if (this.at === this.buf.length) this.at = 0;
    return y;
  }
}

class Allpass {
  constructor(n) {
    this.buf = new Float64Array(n);
    this.at = 0;
  }
  run(x) {
    const b = this.buf[this.at];
    this.buf[this.at] = x + b * 0.5;
    this.at++;
    if (this.at === this.buf.length) this.at = 0;
    return b - x;
  }
}

class Reverb {
  constructor(room, rate) {
    const scale = rate / 44100;
    this.wet = room.wet;
    this.combs = [[], []];
    this.all = [[], []];
    for (let ch = 0; ch < 2; ch++) {
      const spread = ch * STEREO_SPREAD;
      for (const n of COMB_TUNING) {
        this.combs[ch].push(
          new Comb(Math.trunc((n + spread) * scale) + 1, room.size * 0.28 + 0.7, room.damp * 0.4)
        );
      }
      for (const n of ALLPASS_TUNING) {
        this.all[ch].push(new Allpass(Math.trunc((n + spread) * scale) + 1));
      }
    }
    this.out0 = 0;
    this.out1 = 0;
  }
  run(l, r) {
    const inp = (l + r) * 0.015;
    let sum = 0;
    for (let i = 0; i < 8; i++) sum += this.combs[0][i].run(inp);
    for (let i = 0; i < 4; i++) sum = this.all[0][i].run(sum);
    this.out0 = sum;
    sum = 0;
    for (let i = 0; i < 8; i++) sum += this.combs[1][i].run(inp);
    for (let i = 0; i < 4; i++) sum = this.all[1][i].run(sum);
    this.out1 = sum;
    const dry = 1 - this.wet * 0.4;
    this.lastL = l * dry + this.out0 * this.wet * 3;
    this.lastR = r * dry + this.out1 * this.wet * 3;
    return [this.lastL, this.lastR];
  }
}

// ───────────────────────── 空间定位（spatial.go） ─────────────────────────

const HEAD_RADIUS = 0.0875;
const SOUND_SPEED = 343.0;

function itd(az) {
  const a = Math.abs(Math.asin(Math.sin(az)));
  return (HEAD_RADIUS / SOUND_SPEED) * (a + Math.sin(a));
}

class Shadow {
  constructor() {
    this.k = 1;
    this.y = 0;
  }
  set(rate, amount) {
    const corner = 20000 * Math.pow(1600 / 20000, amount);
    this.k = 1 - Math.exp((-2 * Math.PI * corner) / rate);
  }
  run(x) {
    this.y += this.k * (x - this.y);
    return this.y;
  }
}

class Line {
  constructor(n) {
    this.buf = new Float64Array(n);
    this.at = 0;
  }
  push(x) {
    this.buf[this.at] = x;
    this.at++;
    if (this.at === this.buf.length) this.at = 0;
  }
  back(d) {
    const n = this.buf.length;
    d = Math.min(Math.max(d, 1), n - 1);
    const i = Math.trunc(d);
    const f = d - i;
    const a = this.buf[(((this.at - i + n) % n) + n) % n];
    const b = this.buf[(((this.at - i - 1 + n) % n) + n) % n];
    return a + (b - a) * f;
  }
}

function orbitPeriod(speed) {
  return 16 - 12 * speed;
}

class Orbit {
  constructor(rate) {
    this.rate = rate;
    this.angle = 0;
    this.inp = new Line(Math.trunc(rate * 0.002) + 4);
    this.near = [new Shadow(), new Shadow()];
    this.far = [new Shadow(), new Shadow()];
    this.tuneIn = 0;
  }
  run(l, r, speed) {
    this.angle += (2 * Math.PI) / (orbitPeriod(speed) * this.rate);
    if (this.angle > 2 * Math.PI) this.angle -= 2 * Math.PI;
    const mid = (l + r) / 2;
    const side = (l - r) / 2;
    this.inp.push(mid);
    const s = Math.sin(this.angle);
    const behind = Math.max(0, -Math.cos(this.angle));
    const late = itd(this.angle) * this.rate;
    const toward = this.inp.back(1);
    const away = this.inp.back(1 + late);
    const gainNear = 1.0;
    const gainFar = 1 - 0.55 * Math.abs(s);
    const retune = this.tuneIn === 0;
    if (retune) this.tuneIn = 32;
    this.tuneIn--;
    const ear0 = [0, 0];
    for (let ch = 0; ch < 2; ch++) {
      const facing = (ch === 1) === s >= 0;
      if (retune) {
        this.near[ch].set(this.rate, 0.25 * behind);
        this.far[ch].set(this.rate, Math.abs(s) * 0.9 + 0.25 * behind);
      }
      if (facing) ear0[ch] = this.near[ch].run(toward) * gainNear;
      else ear0[ch] = this.far[ch].run(away) * gainFar;
    }
    return [ear0[0] + side * 0.35, ear0[1] - side * 0.35];
  }
}

const VIRTUAL_SPEAKER = Math.PI / 6;

class Virtualizer {
  constructor(rate) {
    this.rate = rate;
    const len = Math.trunc(rate * 0.03) + 4;
    this.l = new Line(len);
    this.r = new Line(len);
    this.s = new Line(len);
    this.crossL = new Shadow();
    this.crossR = new Shadow();
    this.rearL = new Shadow();
    this.rearR = new Shadow();
    this.cross = itd(VIRTUAL_SPEAKER) * rate;
    this.rear = 0.012 * rate;
    this.crossL.set(rate, 0.55);
    this.crossR.set(rate, 0.55);
    this.rearL.set(rate, 0.7);
    this.rearR.set(rate, 0.7);
    this.early = new Reverb({ size: 0.35, damp: 0.6, wet: 0.14 }, rate);
  }
  run(l, r) {
    const side = (l - r) / 2;
    this.l.push(l);
    this.r.push(r);
    this.s.push(side);
    let el = l + 0.62 * this.crossR.run(this.r.back(this.cross));
    let er = r + 0.62 * this.crossL.run(this.l.back(this.cross));
    const rs = this.s.back(this.rear);
    el += 0.3 * this.rearL.run(rs);
    er -= 0.3 * this.rearR.run(this.s.back(this.rear * 1.3));
    const out = this.early.run(el, er);
    el = out[0];
    er = out[1];
    return [el * 0.62, er * 0.62];
  }
}

// ───────────────────────── 音效参数 ─────────────────────────

function defaultFx() {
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
  };
}

function num(v, d = 0) {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}

function normalizeFx(raw) {
  const e = defaultFx();
  if (!raw || typeof raw !== "object") return e;
  e.on = !!raw.on;
  if (Array.isArray(raw.bands)) {
    for (let i = 0; i < N_BANDS; i++) e.bands[i] = num(raw.bands[i], 0);
  }
  e.bass = num(raw.bass, 0);
  e.width = num(raw.width, 0);
  e.treble = num(raw.treble, 0);
  e.depth = num(raw.depth, 0);
  e.vocal = num(raw.vocal, 0);
  e.loudness = num(raw.loudness, 0);
  e.orbit = num(raw.orbit, 0);
  e.room = typeof raw.room === "string" ? raw.room : "";
  e.spatial = typeof raw.spatial === "string" ? raw.spatial : "";
  return e;
}

function sameFx(a, b) {
  if (!a || !b) return false;
  if (a.on !== b.on || a.room !== b.room || a.spatial !== b.spatial) return false;
  if (
    a.bass !== b.bass ||
    a.width !== b.width ||
    a.treble !== b.treble ||
    a.depth !== b.depth ||
    a.vocal !== b.vocal ||
    a.loudness !== b.loudness ||
    a.orbit !== b.orbit
  )
    return false;
  for (let i = 0; i < N_BANDS; i++) {
    if (a.bands[i] !== b.bands[i]) return false;
  }
  return true;
}

// go 的 mix(a, b, k)
function mixFx(a, b, k) {
  const at = (x, y) => x + (y - x) * k;
  const m = {
    on: b.on,
    bands: new Array(N_BANDS),
    bass: at(a.bass, b.bass),
    width: at(a.width, b.width),
    treble: at(a.treble, b.treble),
    depth: at(a.depth, b.depth),
    room: b.room,
    vocal: at(a.vocal, b.vocal),
    loudness: at(a.loudness, b.loudness),
    spatial: b.spatial,
    orbit: at(a.orbit, b.orbit),
  };
  for (let i = 0; i < N_BANDS; i++) m.bands[i] = at(a.bands[i], b.bands[i]);
  return m;
}

// ───────────────────────── shaper（effects.go） ─────────────────────────

const BASS_GAIN = 9;
const TREBLE_GAIN = 9;
const DEPTH_DELAY = 0.012;
const VOCAL_GAIN = 6;
const COMPRESS_THRESHOLD = -20.0;
const COMPRESS_MAKEUP = 8.0;

function freshState() {
  return { x1: 0, x2: 0, y1: 0, y2: 0 };
}

class Shaper {
  constructor(rate) {
    this.rate = rate;
    this.applied = null;
    this.target = null;
    this.from = null;
    this.glideLeft = 0;
    this.tuned = false;
    this.filters = new Array(N_FILTERS).fill(FLAT);
    this.state = [];
    for (let i = 0; i < N_FILTERS; i++) this.state.push([freshState(), freshState()]);
    this.pre = 1;
    this.makeup = 1;
    this.vocal = FLAT;
    this.voice = freshState();
    this.env = 0;
    this.attack = 1 - Math.exp(-1 / (0.005 * rate));
    this.release = 1 - Math.exp(-1 / (0.25 * rate));
    this.room = null;
    this.roomId = "";
    this.delay = null;
    this.delayAt = 0;
    this.orbit = null;
    this.virtual = null;
  }

  reset() {
    for (let i = 0; i < N_FILTERS; i++) {
      this.state[i][0] = freshState();
      this.state[i][1] = freshState();
    }
    this.voice = freshState();
    this.env = 0;
    if (this.delay) {
      this.delay[0].fill(0);
      this.delay[1].fill(0);
      this.delayAt = 0;
    }
    if (this.room) this.room = new Reverb(ROOMS[this.roomId] || null, this.rate);
    this.orbit = null;
    this.virtual = null;
  }

  tune(e) {
    this.applied = e;
    this.tuned = true;
    const rate = this.rate;
    let most = 0;
    for (let i = 0; i < N_BANDS; i++) {
      const f = EFFECT_BANDS[i];
      this.filters[i] = peaking(rate, f, e.bands[i]);
      if (f < (rate / 2) * 0.9) most = Math.max(most, e.bands[i]);
    }
    const gb = e.bass * BASS_GAIN;
    this.filters[F_BASS] = lowShelf(rate, 100, gb);
    most = Math.max(most, gb + Math.max(e.bands[0], e.bands[1], 0));
    const gt = e.treble * TREBLE_GAIN;
    this.filters[F_TREBLE] = highShelf(rate, 6000, gt);
    most = Math.max(most, gt + Math.max(e.bands[8], e.bands[9], 0));
    this.vocal = peaking(rate, 2800, e.vocal * VOCAL_GAIN);
    most = Math.max(most, e.vocal * VOCAL_GAIN * 0.5);
    this.pre = Math.pow(10, (-most * 0.8) / 20);
    this.makeup = Math.pow(10, (e.loudness * COMPRESS_MAKEUP) / 20);
    if (e.room !== this.roomId) {
      this.roomId = e.room;
      this.room = null;
      const r = ROOMS[e.room];
      if (r) this.room = new Reverb(r, rate);
    }
    const n = Math.trunc(DEPTH_DELAY * rate);
    if (e.depth > 0 && (!this.delay || this.delay[0].length !== n)) {
      this.delay = [new Float64Array(n), new Float64Array(n)];
      this.delayAt = 0;
    }
    if (e.spatial === "8d") {
      if (!this.orbit) this.orbit = new Orbit(rate);
    } else if (e.spatial === "360") {
      if (!this.virtual) this.virtual = new Virtualizer(rate);
    }
  }

  follow(e, wantGlide) {
    if (this.tuned && sameFx(e, this.target)) return;
    const glide = wantGlide && this.tuned && this.applied && this.applied.on && e.on;
    this.from = this.applied;
    this.target = e;
    if (glide) {
      this.glideLeft = Math.trunc(GLIDE_TIME * this.rate);
      return;
    }
    this.glideLeft = 0;
    this.tune(e);
  }

  sample(l, r) {
    const e = this.applied;
    l *= this.pre;
    r *= this.pre;
    // 10 段均衡 + 低音 + 高音
    for (let k = 0; k < N_FILTERS; k++) {
      const f = this.filters[k];
      if (f.flat) continue;
      // 左声道
      let st = this.state[k][0];
      let y = f.b0 * l + f.b1 * st.x1 + f.b2 * st.x2 - f.a1 * st.y1 - f.a2 * st.y2;
      st.x2 = st.x1;
      st.x1 = l;
      st.y2 = st.y1;
      st.y1 = y;
      l = y;
      // 右声道
      st = this.state[k][1];
      y = f.b0 * r + f.b1 * st.x1 + f.b2 * st.x2 - f.a1 * st.y1 - f.a2 * st.y2;
      st.x2 = st.x1;
      st.x1 = r;
      st.y2 = st.y1;
      st.y1 = y;
      r = y;
    }
    // 声场宽度与人声（M/S）
    const side = (1 + e.width) * (1 - 0.3 * e.vocal);
    if (side !== 1 || e.vocal > 0) {
      const mid = (l + r) / 2;
      let sd = ((l - r) / 2) * side;
      let m = mid;
      if (e.vocal > 0 && !this.vocal.flat) {
        const f = this.vocal;
        const st = this.voice;
        const y = f.b0 * m + f.b1 * st.x1 + f.b2 * st.x2 - f.a1 * st.y1 - f.a2 * st.y2;
        st.x2 = st.x1;
        st.x1 = m;
        st.y2 = st.y1;
        st.y1 = y;
        m = y;
      }
      l = m + sd;
      r = m - sd;
    }
    // 纵深：对侧声道延迟 12 ms 反相
    if (e.depth > 0 && this.delay && this.delay[0].length > 0) {
      const k = 0.45 * e.depth;
      const dl = this.delay[0][this.delayAt];
      const dr = this.delay[1][this.delayAt];
      this.delay[0][this.delayAt] = l;
      this.delay[1][this.delayAt] = r;
      this.delayAt++;
      if (this.delayAt === this.delay[0].length) this.delayAt = 0;
      const nl = l - k * dr;
      const nr = r - k * dl;
      l = nl;
      r = nr;
    }
    // 空间定位
    if (e.spatial === "8d" && this.orbit) {
      const out = this.orbit.run(l, r, e.orbit);
      l = out[0];
      r = out[1];
    } else if (e.spatial === "360" && this.virtual) {
      const out = this.virtual.run(l, r);
      l = out[0];
      r = out[1];
    }
    // 房间混响
    if (this.room) {
      const out = this.room.run(l, r);
      l = out[0];
      r = out[1];
    }
    // 响度均衡（压缩器）
    if (e.loudness > 0) {
      const level = Math.max(Math.abs(l), Math.abs(r));
      if (level > this.env) this.env += this.attack * (level - this.env);
      else this.env += this.release * (level - this.env);
      let g = this.makeup;
      const db = 20 * Math.log10(this.env + 1e-9);
      if (db > COMPRESS_THRESHOLD) {
        const ratio = 1 + 3 * e.loudness;
        g *= Math.pow(10, ((db - COMPRESS_THRESHOLD) * (1 / ratio - 1)) / 20);
      }
      l *= g;
      r *= g;
    }
    return [soften(l), soften(r)];
  }
}

function soften(x) {
  const knee = 0.9;
  if (x > knee) return knee + (1 - knee) * Math.tanh((x - knee) / (1 - knee));
  if (x < -knee) return -knee - (1 - knee) * Math.tanh((-x - knee) / (1 - knee));
  return x;
}

// ───────────────────────── AudioWorkletProcessor ─────────────────────────

class NeoBoxFxProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.shaper = new Shaper(sampleRate);
    this.fx = null;
    this.wantGlide = false;
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (!d || typeof d !== "object") return;
      if (d.type === "set") {
        this.fx = normalizeFx(d.fx);
        this.wantGlide = !!d.glide;
      } else if (d.type === "reset") {
        this.shaper.reset();
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;
    const inL = input && input.length > 0 ? input[0] : null;
    const inR = input && input.length > 1 ? input[1] : inL;

    const fx = this.fx;
    if (!fx || !fx.on) {
      this.shaper.tuned = false;
      for (let i = 0; i < frames; i++) {
        const l = inL ? inL[i] : 0;
        outL[i] = l;
        if (outR) outR[i] = inR ? inR[i] : l;
      }
      return true;
    }

    const s = this.shaper;
    s.follow(fx, this.wantGlide);
    const glideTotal = GLIDE_TIME * s.rate;
    for (let i = 0; i < frames; i++) {
      if (s.glideLeft > 0) {
        if (s.glideLeft % GLIDE_STEP === 0) {
          const k = 1 - s.glideLeft / glideTotal;
          s.tune(mixFx(s.from, s.target, k));
        }
        s.glideLeft--;
        if (s.glideLeft === 0) s.tune(s.target);
      }
      let l = inL ? inL[i] : 0;
      let r = inR ? inR[i] : l;
      const out = s.sample(l, r);
      outL[i] = out[0];
      if (outR) outR[i] = out[1];
    }
    return true;
  }
}

registerProcessor("neobox-fx", NeoBoxFxProcessor);