/**
 * 卡拉OK歌词解析与进度算法
 * 参考 Mineradio 开源项目的 YRC 逐字歌词实现
 */

import type { Lyrics, LyricWord, KaraokeLine } from "@/types/music";

// ═══════════════════════════════════════════════
// YRC 逐字歌词解析
// ═══════════════════════════════════════════════

/**
 * 解析 YRC 逐字歌词格式
 * 格式: [lineStartMs,lineDurMs](wordStartMs,wordDurMs,0)word(wordStartMs,wordDurMs,0)word...
 */
export function parseYrc(yrcText: string): KaraokeLine[] {
  if (!yrcText || !yrcText.trim()) return [];

  const lines: KaraokeLine[] = [];

  for (const rawLine of yrcText.split(/\r?\n/)) {
    // 匹配行头: [startMs,durMs]
    const lineMatch = rawLine.match(/^\[(\d+),(\d+)\](.*)$/);
    if (!lineMatch) continue;

    const lineStartMs = parseInt(lineMatch[1], 10) || 0;
    const lineDurMs = parseInt(lineMatch[2], 10) || 0;
    const body = lineMatch[3] || "";

    // 匹配每个词: (startMs,durMs,0)text
    // 词文本允许包含普通括号（只把形如 (数字,数字,数字) 的元组当作下一个词的开始），
    // 避免歌词正文含英文括号时被 [^()]* 截断。
    const wordRegex = /\((\d+),(\d+),\d+\)((?:(?!\(\d+,\d+,\d+\)).)*)/g;
    const words: LyricWord[] = [];
    let fullText = "";
    let wm: RegExpExecArray | null;

    // 先收集所有词的原始数据，整行统一判断时间戳格式（绝对 vs 相对行头偏移）。
    // 网易云 YRC：词时间戳是绝对毫秒；部分平台（酷狗 KRC 等）是相对行头的偏移。
    // 用第一个有效词的 rawStart 判定：若它落在 [lineStartMs-500, lineStartMs+lineDurMs+2000]
    // 区间内则视为绝对时间，否则视为相对偏移。
    const rawWords: { txt: string; rawStart: number; rawDur: number }[] = [];
    while ((wm = wordRegex.exec(body)) !== null) {
      const txt = (wm[3] || "").replace(/\s+/g, " ");
      if (!txt) continue;
      rawWords.push({
        txt,
        rawStart: parseInt(wm[1], 10) || 0,
        rawDur: parseInt(wm[2], 10) || 0,
      });
    }

    let usesAbsoluteTime = false;
    if (rawWords.length > 0) {
      const firstStart = rawWords[0].rawStart;
      const lower = lineStartMs - 500;
      const upper = lineStartMs + Math.max(lineDurMs, 0) + 2000;
      usesAbsoluteTime = firstStart >= lower && firstStart <= upper;
    }

    for (const rw of rawWords) {
      const absStartMs = usesAbsoluteTime ? rw.rawStart : lineStartMs + rw.rawStart;

      const c0 = fullText.length;
      fullText += rw.txt;

      words.push({
        text: rw.txt,
        t: absStartMs / 1000,
        d: Math.max(0.06, rw.rawDur / 1000),
        c0,
        c1: fullText.length,
      });
    }

    // 如果没有匹配到词，尝试提取纯文本
    if (!fullText) {
      fullText = body.replace(/\(\d+,\d+,\d+\)/g, "").replace(/\s+/g, " ");
    }

    // 清理文本
    const leading = (fullText.match(/^\s+/) || [""])[0].length;
    fullText = fullText.replace(/\s+/g, " ").trim();
    if (!fullText) continue;

    // 修正词的字符偏移
    if (words.length) {
      words.forEach((w) => {
        w.c0 = Math.max(0, Math.min(fullText.length, w.c0 - leading));
        w.c1 = Math.max(w.c0, Math.min(fullText.length, w.c1 - leading));
      });
      // 过滤掉无效的词
      const validWords = words.filter((w) => w.c1 > w.c0);
      if (validWords.length === 0) continue;
      lines.push({
        time: lineStartMs / 1000,
        duration: lineDurMs / 1000,
        text: fullText,
        words: validWords,
        charCount: Math.max(1, fullText.length),
        hasKaraoke: true,
      });
    } else {
      lines.push({
        time: lineStartMs / 1000,
        duration: lineDurMs / 1000,
        text: fullText,
        charCount: Math.max(1, fullText.length),
        hasKaraoke: false,
      });
    }
  }

  return finalizeLineDurations(lines);
}

// ═══════════════════════════════════════════════
// LRC 逐行歌词解析（增强版，兼容旧格式）
// ═══════════════════════════════════════════════

/**
 * 解析 LRC 格式歌词，附带翻译
 */
export function parseLrcEnhanced(lyric: string, translation?: string): KaraokeLine[] {
  if (!lyric) return [];

  // .nbmusic 双声道工程会在 LRC 顶部写入标记，表明 text / translation
  // 分别是左右声道字幕，而不是普通歌词 + 翻译。
  const dual = /^\s*NBMUSIC_DUAL=1\s*$/m.test(lyric);
  const lines: KaraokeLine[] = [];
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
    // MKA 内嵌字幕用字面量 \N 表示同一句里的双行字幕（原文\N翻译），
    // 还原成换行后拆成主文本 + 翻译：第一行作 text，第二行作 translation（无独立翻译时）。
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
      lines.push({
        time,
        duration: 0,
        text: mainText,
        translation: transMap.get(time) || embeddedTrans || undefined,
        dual: dual || undefined,
        charCount: Math.max(1, mainText.length),
        hasKaraoke: false,
      });
    }
  }

  return finalizeLineDurations(lines);
}

/**
 * 双声道行：返回需要显示在右侧的字幕文本。
 *
 * 左右两侧内容相同（忽略多余空白）时不拆分，返回 null，让调用方按单行居中渲染；
 * 只有一侧有内容时同样返回 null，避免留下半边空列。
 */
export function getDualRightText(
  line: Pick<KaraokeLine, "dual" | "text" | "translation">,
): string | null {
  if (!line.dual) return null;
  const right = (line.translation ?? "").trim();
  if (!right) return null;
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  return normalize(right) === normalize(line.text ?? "") ? null : right;
}

// ═══════════════════════════════════════════════
// 辅助函数
// ═══════════════════════════════════════════════

/**
 * 排序、填充持续时间、确保 charCount 有效
 */
function finalizeLineDurations(lines: KaraokeLine[]): KaraokeLine[] {
  lines.sort((a, b) => a.time - b.time);

  for (let i = 0; i < lines.length; i++) {
    const next = lines[i + 1];
    const inferred = next && next.time > lines[i].time ? next.time - lines[i].time : 4.8;
    if (!isFinite(lines[i].duration) || lines[i].duration <= 0) {
      lines[i].duration = inferred;
    }
    lines[i].duration = Math.max(0.45, Math.min(12, lines[i].duration));
    lines[i].charCount = Math.max(1, lines[i].charCount || String(lines[i].text || "").length);
  }

  return lines;
}

// ═══════════════════════════════════════════════
// 行进度计算（核心算法）
// ═══════════════════════════════════════════════

/**
 * 计算当前歌词行的填充进度 (0~1)
 * 参考 Mineradio 的 getLyricLineProgress
 *
 * - 有逐字数据时：遍历每个词，精确计算已唱到的字符位置
 * - 无逐字数据时：行级线性插值 + smoothstep 缓动
 */
export function getLineProgress(
  line: KaraokeLine | undefined,
  nextLine: KaraokeLine | undefined,
  currentTime: number
): number {
  if (!line) return 0;

  // 微小偏移，让进度略超前于实际音频（视觉补偿）
  const now = currentTime + (line.words && line.words.length ? 0.03 : 0.02);

  // 有逐字数据：精确计算已唱字符位置
  if (line.words && line.words.length && line.charCount > 0) {
    let lastP = 0;
    for (const w of line.words) {
      const ws = w.t;
      const we = w.t + Math.max(0.08, w.d || 0.24);
      if (now < ws) return lastP;
      const local = now >= we ? 1 : (now - ws) / Math.max(0.08, we - ws);
      const clamped = Math.max(0, Math.min(1, local));
      const p = (w.c0 + (w.c1 - w.c0) * clamped) / line.charCount;
      lastP = Math.max(lastP, p);
      if (now < we) return lastP;
    }
    return 1;
  }

  // 无逐字数据：行级线性插值 + smoothstep 缓动
  const nextT =
    nextLine && nextLine.time > line.time
      ? nextLine.time
      : line.time + (line.duration || 4.8);
  const span = Math.max(0.75, nextT - line.time);
  const prog = Math.max(0, Math.min(1, (now - line.time) / span));
  return prog * prog * (3 - 2 * prog); // smoothstep
}

// ═══════════════════════════════════════════════
// 超长歌词水平滚动算法
// ═══════════════════════════════════════════════

/**
 * 超长歌词水平滚动偏移量计算
 * 参考 Mineradio 的 updateLyricScroll
 *
 * 策略：
 * - 前 startGate% 静止（让用户看到行首）
 * - 中段缓动滚动到最远处
 * - 末尾保持在最远位置
 */
export function calculateScrollOffset(progress: number, limit: number): number {
  if (limit <= 0) return 0;

  const p = Math.max(0, Math.min(1, progress));
  const startGate = 0.08; // 前8%静止
  const endGate = 0.78;   // 78%时到达最远

  if (p < startGate) return 0;
  if (p >= endGate) return -limit;

  // 缓动函数：smoothstep
  const t = (p - startGate) / (endGate - startGate);
  const eased = t * t * (3 - 2 * t);
  return -limit * eased;
}

// ═══════════════════════════════════════════════
// 统一入口：从 Lyrics 构建卡拉OK歌词行
// ═══════════════════════════════════════════════

/**
 * 解析「署名行 JSON 文档」歌词：
 * 网易云的歌词接口有时会把 `{"t":0,"c":[{"tx":"作词: "},{"tx":"某某"}]}`
 * 这种逐行 JSON 与普通 LRC 混在同一条字符串里返回；若一首歌只返回了 JSON 行，
 * 纯 LRC 解析器会一行都取不到，保存 .nbmusic 时就变成「有歌词却没有字幕」。
 * 这里把 JSON 行单独还原成歌词行（t 为毫秒）。
 */
export function parseLyricDocLines(text: string): KaraokeLine[] {
  if (!text || !text.trim()) return [];
  const lines: KaraokeLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const doc = JSON.parse(line) as { t?: number; c?: Array<{ tx?: string }> };
      const ms = typeof doc.t === "number" ? doc.t : -1;
      if (!(ms >= 0) || !Array.isArray(doc.c)) continue;
      const content = doc.c.map((item) => item.tx ?? "").join("").trim();
      if (!content) continue;
      lines.push({
        time: ms / 1000,
        duration: 0,
        text: content,
        charCount: [...content].length,
        hasKaraoke: false,
      });
    } catch {
      // 不是合法 JSON：交给 LRC 分支处理，这里忽略
    }
  }
  return lines;
}

/**
 * 从 Lyrics 数据构建卡拉OK歌词行
 * 优先使用 YRC 逐字歌词，降级为 LRC 逐行歌词
 */
export function buildKaraokeLines(lyrics: Lyrics | null | undefined): KaraokeLine[] {
  if (!lyrics) return [];

  // 优先使用 YRC 逐字歌词
  if (lyrics.yrc) {
    const yrcLines = parseYrc(lyrics.yrc);
    if (yrcLines.length > 0) {
      if (lyrics.yrcRight) {
        // .nbmusic 双声道逐字：左侧 yrc 为主行，右侧 yrcRight 为右声道字幕（translation + rightWords）。
        // 两侧行起始时间来自同一个 Cue，按时间就近配对；配不上的行退化为单列显示。
        const rightLines = parseYrc(lyrics.yrcRight);
        if (rightLines.length > 0) {
          const used = new Set<number>();
          for (const line of yrcLines) {
            let bestIdx = -1;
            let bestDiff = Infinity;
            for (let i = 0; i < rightLines.length; i++) {
              if (used.has(i)) continue;
              const diff = Math.abs(rightLines[i].time - line.time);
              if (diff < bestDiff) {
                bestDiff = diff;
                bestIdx = i;
              }
            }
            if (bestIdx >= 0 && bestDiff <= 0.05) {
              used.add(bestIdx);
              const right = rightLines[bestIdx];
              line.dual = true;
              line.translation = right.text;
              line.rightWords = right.words;
              if (right.time < line.time) line.time = right.time;
              if (right.words && right.words.length > 0) {
                const lastWord = right.words[right.words.length - 1];
                const rightEnd = lastWord.t + lastWord.d;
                if (rightEnd > line.time + line.duration) line.duration = rightEnd - line.time;
              }
            }
          }
        }
      } else if (lyrics.translation) {
        // 尝试合并翻译
        const transMap = new Map<number, string>();
        for (const line of lyrics.translation.split("\n")) {
          const match = line.match(/\[(\d+):(\d+(?:\.\d+)?)\]/);
          if (match) {
            const time = parseInt(match[1]) * 60 + parseFloat(match[2]);
            const text = line.replace(/\[\d+:\d+(?:\.\d+)?\]/, "").trim();
            if (text) transMap.set(time, text);
          }
        }
        // 为 YRC 行匹配翻译（按时间近似匹配）
        yrcLines.forEach((line) => {
          // 精确匹配
          if (transMap.has(line.time)) {
            line.translation = transMap.get(line.time);
            return;
          }
          // 模糊匹配：找最接近的时间
          let bestMatch: string | undefined;
          let bestDiff = Infinity;
          for (const [t, txt] of transMap) {
            const diff = Math.abs(t - line.time);
            if (diff < bestDiff && diff < 0.5) {
              bestDiff = diff;
              bestMatch = txt;
            }
          }
          if (bestMatch) line.translation = bestMatch;
        });
      }
      return yrcLines;
    }
  }

  // 降级为 LRC 逐行歌词
  if (lyrics.lyric) {
    const lrcLines = parseLrcEnhanced(lyrics.lyric, lyrics.translation);
    if (lrcLines.length > 0) return lrcLines;
    // LRC 解析不出行时，再试「署名行 JSON 文档」格式（见 parseLyricDocLines）
    const docLines = parseLyricDocLines(lyrics.lyric);
    if (docLines.length > 0) return docLines;
  }

  return [];
}
