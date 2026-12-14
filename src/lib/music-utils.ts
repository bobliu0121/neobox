/**
 * 音乐页的纯工具函数（无 React 依赖、无 store 依赖）。
 *
 * 从 `MusicPage.tsx` 抽出来的原因：这个页面接近 7900 行，颜色计算、LRC 解析、
 * 搜索历史这些与 UI 无关的逻辑混在里面很难单独验证。抽出来之后它们可以被单测覆盖，
 * 页面文件也只剩下组件与渲染逻辑。
 *
 * 约定：只放纯函数。任何需要 hook / store / Tauri invoke 的东西都不要搬进来。
 */

/** LRC 单行：时间为秒，translation 为同行翻译（或 MKA `\N` 双行的第二行） */
export interface LyricLine {
  time: number;
  text: string;
  translation?: string;
}

/** 滑条填充样式：左侧为已播放色，右侧为轨道色 */
export function sliderBgStyle(activeColor: string, pct: number, trackBg: string) {
  return {
    background: `linear-gradient(to right, ${activeColor} 0%, ${activeColor} ${pct}%, ${trackBg} ${pct}%, ${trackBg} 100%)`,
  };
}

/**
 * 把 `[mm:ss.xx]` 歌词解析为按时间排序的行数组。
 *
 * 支持：
 * - 一行多个时间标签（同一句重复出现）
 * - 单独的翻译轨（按时间戳对齐）
 * - MKA 内嵌字幕的 `\N` 双行（第一行正文、第二行翻译）
 */
export function parseLrc(lyric: string, translation?: string): LyricLine[] {
  if (!lyric) return [];
  const lines: LyricLine[] = [];
  const transMap = new Map<number, string>();

  // 解析翻译歌词
  if (translation) {
    const transLines = translation.split("\n");
    for (const line of transLines) {
      const match = line.match(/\[(\d+):(\d+(?:\.\d+)?)\]/);
      if (match) {
        const time = parseInt(match[1]) * 60 + parseFloat(match[2]);
        const text = line.replace(/\[\d+:\d+(?:\.\d+)?\]/, "").trim();
        if (text) transMap.set(time, text);
      }
    }
  }

  // 解析主歌词
  const mainLines = lyric.split("\n");
  for (const line of mainLines) {
    const matches = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (matches.length === 0) continue;
    // MKA 内嵌字幕 \N 双行：第一行作主文本，第二行作翻译
    const rawText = line
      .replace(/\[\d+:\d+(?:\.\d+)?\]/g, "")
      .trim()
      .replace(/\\N/g, "\n");
    if (!rawText) continue;
    const parts = rawText.split("\n");
    const mainText = parts[0]?.trim() || "";
    const embeddedTrans = parts[1]?.trim() || "";
    if (!mainText) continue;
    for (const m of matches) {
      const time = parseInt(m[1]) * 60 + parseFloat(m[2]);
      lines.push({ time, text: mainText, translation: transMap.get(time) || embeddedTrans || undefined });
    }
  }

  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** HSL(0-360, 0-1, 0-1) → `#rrggbb` */
export function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r: number, g: number, b: number;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h / 360 + 1 / 3);
    g = hue2rgb(p, q, h / 360);
    b = hue2rgb(p, q, h / 360 - 1 / 3);
  }
  return "#" + [r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
}

/** RGB → 保持色相/饱和度、整体平移亮度后的 `#rrggbb` */
export function shiftLightness(rgb: [number, number, number], dL: number): string {
  const r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  const l0 = (max + min) / 2;
  const s = d === 0 ? 0 : l0 > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
    h = ((h % 360) + 360) % 360;
  }
  const nl = Math.min(0.97, Math.max(0.03, l0 + dL));
  return hslToHex(h, s, nl);
}

/**
 * 沉浸背景固定色板：按封面色相就近取色，保证文字对比度可控（不用封面原色，避免浅色封面糊字）。
 * hue = -1 的灰色项不参与色相匹配，只作为低饱和封面的兜底色。
 */
export const VIVID_PALETTE: { name: string; hue: number; hex: string; rgb: [number, number, number] }[] = [
  { name: "青", hue: 194, hex: "#126d83", rgb: [18, 109, 131] },
  { name: "深蓝", hue: 232, hex: "#303679", rgb: [48, 54, 121] },
  { name: "深橙", hue: 18, hex: "#804127", rgb: [128, 65, 39] },
  { name: "紫粉", hue: 313, hex: "#7e356e", rgb: [126, 53, 110] },
  { name: "黄色", hue: 44, hex: "#7e681f", rgb: [126, 104, 31] },
  { name: "红色", hue: 354, hex: "#7d2c33", rgb: [125, 44, 51] },
  { name: "绿色", hue: 84, hex: "#5e8023", rgb: [94, 128, 35] },
  { name: "灰色", hue: -1, hex: "#333333", rgb: [51, 51, 51] },
];

/**
 * 封面主色 → 沉浸背景色：
 * 提取封面色相，在固定色板中选最近色；封面几乎无色（饱和度过低）时用灰色。
 * 额外返回 deep/light（仅微调亮度），用于"左深右浅但差别不大"的柔和渐变背景。
 */
export function makeVividColor(cr: number, cg: number, cb: number): {
  hex: string;
  deep: string;
  light: string;
  rgb: [number, number, number];
  isLight: boolean;
} {
  const r = cr / 255, g = cg / 255, b = cb / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (d !== 0) {
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) * 60; break;
      case g: h = ((b - r) / d + 2) * 60; break;
      default: h = ((r - g) / d + 4) * 60;
    }
  }
  h = ((h % 360) + 360) % 360;

  // 饱和度极低 → 灰色
  if (s < 0.08) {
    return {
      hex: "#333333",
      deep: shiftLightness([51, 51, 51], -0.07),
      light: shiftLightness([51, 51, 51], 0.07),
      rgb: [51, 51, 51],
      isLight: false,
    };
  }
  // 色相环找最近固定色（灰色 hue=-1 不参与匹配）
  let best = VIVID_PALETTE[0];
  let bestDist = 361;
  for (const c of VIVID_PALETTE) {
    if (c.hue < 0) continue;
    const dist = Math.min(Math.abs(h - c.hue), 360 - Math.abs(h - c.hue));
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return {
    hex: best.hex,
    deep: shiftLightness(best.rgb, -0.07),
    light: shiftLightness(best.rgb, 0.07),
    rgb: best.rgb,
    isLight: false,
  };
}

/**
 * 判断歌曲的 VIP/付费标记。
 *
 * 各平台 `fee` 语义不同，混为一谈会把免费低音质/付费专辑误标成 VIP：
 * - 网易云：1=VIP、4=付费专辑、8=免费低音质（不标）
 * - QQ 音乐：pay_play 同时覆盖绿钻与数字专辑，无法进一步区分，统一标「付费」
 */
export function resolveVipKind(song: { provider?: string; fee?: number }): "vip" | "paid" | null {
  const fee = song.fee ?? 0;
  if (fee <= 0) return null;
  if (song.provider === "netease") {
    if (fee === 1) return "vip";
    if (fee === 4) return "paid";
    if (fee === 8) return null;
    return "vip";
  }
  if (song.provider === "qqmusic") {
    // QQ 音乐的 pay_play 同时覆盖绿钻与数字专辑，无法进一步区分，统一标「付费」
    return "paid";
  }
  return "vip";
}

const SEARCH_HISTORY_KEY = "music_search_history";
const SEARCH_HISTORY_MAX = 10;

/** 读取搜索历史（localStorage 不可用或数据损坏时返回空数组） */
export function loadSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr)
      ? arr.filter((x) => typeof x === "string").slice(0, SEARCH_HISTORY_MAX)
      : [];
  } catch {
    return [];
  }
}

/** 写入搜索历史（失败静默：隐私模式 / 配额满都不应影响搜索） */
export function saveSearchHistory(list: string[]) {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, SEARCH_HISTORY_MAX)));
  } catch {
    /* 忽略存储异常 */
  }
}

/** 把关键词提到历史最前并去重，超过上限截断 */
export function addSearchHistory(keyword: string, list: string[]): string[] {
  const v = keyword.trim();
  if (!v) return list;
  return [v, ...list.filter((k) => k !== v)].slice(0, SEARCH_HISTORY_MAX);
}
