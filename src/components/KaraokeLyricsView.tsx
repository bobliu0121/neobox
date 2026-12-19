/**
 * 卡拉OK歌词列表视图
 *
 * 特性：
 * - 当前行使用 KaraokeLyricLine 渲染（带逐字进度）
 * - 非当前行简单显示，淡显效果
 * - 自动滚动到当前行
 * - 虚拟化渲染（仅渲染可见行 ± 前后若干行）提升性能
 * - 上下边缘遮罩渐变
 *
 * 性能策略（三层解耦）：
 * 1. ExpandedPlayer 不再因 timeupdate 而重渲染（进度条独立组件）
 * 2. 本组件以 audio 事件（timeupdate/seeked/play/pause）驱动 activeIndex，
 *    1s 定时器仅作兜底（页面不可见时停表），且仅在行变化时 setState
 * 3. KaraokeLyricLine 内部 RAF 直接读 audioRef，60fps 仅操作 DOM
 * 三层完全独立，播放期间 ExpandedPlayer 零 re-render
 */

import { useEffect, useRef, useState, memo } from "react";
import { Box, VStack, Spinner, Text } from "@chakra-ui/react";
import { Music as MusicIcon } from "lucide-react";
import type { KaraokeLine } from "@/types/music";
import { getDualRightText } from "@/lib/karaoke-lyrics";
import { KaraokeLyricLine } from "./KaraokeLyricLine";
import { useVisibleInterval } from "@/hooks/use-visible-interval";

/**
 * activeIndex 兜底检查间隔：主路径已改为 audio 事件驱动，这里只兜「事件丢失」，
 * 1s 足以保证歌词不长期卡住，同时把定时唤醒从 4 次/秒降到 1 次/秒
 */
const FALLBACK_CHECK_MS = 1000;

interface KaraokeLyricsViewProps {
  lines: KaraokeLine[];
  loading: boolean;
  fontSize: number;
  activeColor: string;
  highlightColor: string;
  textColor: string;
  subTextColor: string;
  scrollbarSx: Record<string, unknown>;
  audioRef?: HTMLAudioElement | null;
  isPlaying: boolean;
  /** 滚动容器最大高度，默认 65vh（透明彩胶等铺满容器的场景传 "100%"） */
  maxHeight?: string;
  /** 歌词行文字对齐，默认居中 */
  align?: "center" | "left";
  /** 当前行是否放大强调（scale 1.02），默认开启；透明彩胶等只要卡拉OK效果的场景传 false */
  lineScale?: boolean;
  /**
   * 点击歌词行回调（传入该行起始时间，秒）。
   * 传 undefined 时歌词为只读（沉浸视图等不需要跳转的场景）。
   */
  onSeekToLine?: (time: number) => void;
}

/**
 * 根据当前播放时间计算 activeIndex
 */
function calcActiveIndex(lines: KaraokeLine[], currentTime: number): number {
  if (lines.length === 0) return -1;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= currentTime) idx = i;
    else break;
  }
  return idx;
}

function KaraokeLyricsViewInner({
  lines,
  loading,
  fontSize,
  activeColor,
  highlightColor,
  textColor,
  subTextColor,
  scrollbarSx,
  audioRef,
  isPlaying,
  maxHeight = "65vh",
  align = "center",
  lineScale = true,
  onSeekToLine,
}: KaraokeLyricsViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  // 用 ref 保存最新的 lines，供定时器闭包读取
  const linesRef = useRef(lines);
  linesRef.current = lines;

  // 切歌标记：lines 变化后设为 true，等 audioRef.currentTime 明显变小（新歌曲开始）才恢复更新
  // 防止旧歌曲末尾的 currentTime 用新歌词算出高 activeIndex 导致滚到底部
  const waitingForNewSongRef = useRef(false);
  const lastCurrentTimeRef = useRef(0);
  // 等待起点时间戳：同一首歌换音轨时 currentTime 可能突然跳到更大值（不是旧歌尾巴），
  // 不能永久停更，超过该宽限窗后无条件恢复跟随播放
  const waitingSinceRef = useRef(0);

  // 新歌曲歌词加载时，重置滚动位置和 activeIndex
  useEffect(() => {
    setActiveIndex(-1);
    // 记住当前 currentTime，切歌后新歌曲的 currentTime 会从 0 附近开始
    if (audioRef) {
      lastCurrentTimeRef.current = audioRef.currentTime;
    }
    waitingForNewSongRef.current = true;
    waitingSinceRef.current = Date.now();
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: 0, behavior: "auto" });
    }
  }, [lines]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * activeIndex 推进：事件驱动 + 1s 兜底（与 ImmersiveLyricsView 保持一致）。
   *
   * checkActive 只读本地 audioRef.currentTime（无 IPC），原来 250ms 轮询只是
   * 「为了跟上播放进度」。改为监听 audio 事件（timeupdate 约 4 次/秒且仅播放时
   * 触发，暂停后彻底静默），再加 1s 兜底定时器覆盖丢事件的情况。
   */
  const checkActiveRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!audioRef) return;

    const checkActive = () => {
      const t = audioRef.currentTime;

      // 切歌后等待 currentTime 回落到较小值（新歌曲从 0 开始播放）
      // 用「当前时间比上次记录的小很多」来判断新歌曲已开始
      if (waitingForNewSongRef.current) {
        const last = lastCurrentTimeRef.current;
        // 同一首歌换音轨 / 拖动进度：时间可能直接跳到更大值，超宽限窗后强制恢复
        const expired = Date.now() - waitingSinceRef.current > 1200;
        if (Math.abs(t - last) < 0.5 || t < last - 1 || t > last + 5 || expired) {
          waitingForNewSongRef.current = false;
        } else {
          // 仍在旧歌曲位置（时间没明显变小），跳过
          return;
        }
      }

      const newIdx = calcActiveIndex(linesRef.current, t);
      setActiveIndex((prev) => (prev !== newIdx ? newIdx : prev));
    };

    checkActiveRef.current = checkActive;
    // 立即检查一次
    checkActive();

    const events = ["timeupdate", "seeked", "play", "pause"] as const;
    events.forEach((ev) => audioRef.addEventListener(ev, checkActive));
    return () => {
      events.forEach((ev) => audioRef.removeEventListener(ev, checkActive));
      checkActiveRef.current = () => {};
    };
  }, [audioRef]);

  // 兜底定时器：包装一层，保证永远调用到最新的 checkActive
  useVisibleInterval(() => checkActiveRef.current(), FALLBACK_CHECK_MS, Boolean(audioRef));

  // 自动滚动到当前行
  useEffect(() => {
    if (activeIndex < 0 || !scrollRef.current) return;
    const container = scrollRef.current;
    const activeEl = container.querySelector(
      `[data-lyric-idx="${activeIndex}"]`
    ) as HTMLElement | null;
    if (activeEl) {
      // 当前行定位在容器约 45% 处（偏下），让用户能看到更多即将到来的歌词
      container.scrollTo({
        top:
          activeEl.offsetTop -
          container.clientHeight * 0.5,
        behavior: "smooth",
      });
    }
  }, [activeIndex]);

  if (loading) {
    return (
      <VStack py={12}>
        <Spinner size="lg" sx={{ color: activeColor }} />
      </VStack>
    );
  }

  if (lines.length === 0) {
    return (
      <VStack py={12} spacing={3}>
        <MusicIcon size={32} color={subTextColor} />
        <Text color={subTextColor} fontSize="sm" textAlign="center">
          暂无歌词
        </Text>
      </VStack>
    );
  }

  return (
    <Box
      ref={scrollRef}
      flex={1}
      maxH={maxHeight}
      overflowY="auto"
      overflowX="hidden"
      sx={{
        ...scrollbarSx,
        overflowX: "hidden",
        maskImage:
          "linear-gradient(to bottom, transparent 0%, black 12%, black 88%, transparent 100%)",
        WebkitMaskImage:
          "linear-gradient(to bottom, transparent 0%, black 12%, black 88%, transparent 100%)",
      }}
      pr={2}
    >
      <Box
        minH="100%"
        display="flex"
        flexDirection="column"
        justifyContent="center"
      >
        <VStack spacing={3} align="stretch">
          {lines.map((line, idx) => {
            const isActive = idx === activeIndex;
            const clickable = Boolean(onSeekToLine);
            // 双声道：左声道 text、右声道 translation，两列并排；
            // 左右内容相同或只有一侧有字幕时，保持单行居中。
            const dualRight = getDualRightText(line) ?? "";
            const dualRightLine: KaraokeLine | null = dualRight
              ? {
                  ...line,
                  text: dualRight,
                  translation: undefined,
                  // 右侧若带逐字数据（.nbmusic 右声道逐字字幕）同样做逐字高亮
                  words: line.rightWords,
                  charCount: Math.max(1, dualRight.length),
                  hasKaraoke: Boolean(line.rightWords && line.rightWords.length > 0),
                }
              : null;
            return (
              <Box
                key={idx}
                data-lyric-idx={idx}
                py={1}
                flexShrink={0}
                // 点击跳转：点某行歌词即跳到该行时间点（与网易云客户端一致）
                onClick={clickable ? () => onSeekToLine?.(line.time) : undefined}
                cursor={clickable ? "pointer" : undefined}
                role={clickable ? "button" : undefined}
                title={clickable ? "跳转到此处" : undefined}
                _hover={clickable ? { opacity: isActive ? 1 : 0.78 } : undefined}
                sx={{
                  transition: "opacity 0.3s ease",
                  opacity: isActive ? 1 : 0.55,
                  ...(lineScale ? { transform: isActive ? "scale(1.02)" : "scale(1)" } : {}),
                }}
              >
                {line.dual ? (
                  <Box
                    display="grid"
                    gridTemplateColumns="1fr 1fr"
                    columnGap="6%"
                    alignItems="start"
                    w="100%"
                  >
                    {dualRightLine ? (
                      <>
                        <Box minW={0}>
                          <KaraokeLyricLine
                            line={line}
                            nextLine={lines[idx + 1]}
                            isActive={isActive}
                            isPlaying={isPlaying}
                            fontSize={fontSize}
                            activeColor={activeColor}
                            highlightColor={highlightColor}
                            textColor={textColor}
                            subTextColor={subTextColor}
                            audioRef={audioRef}
                            align="center"
                            showTranslation={false}
                          />
                        </Box>
                        <Box minW={0}>
                          <KaraokeLyricLine
                            line={dualRightLine}
                            isActive={isActive}
                            isPlaying={isPlaying}
                            fontSize={fontSize}
                            activeColor={activeColor}
                            highlightColor={highlightColor}
                            textColor={textColor}
                            subTextColor={subTextColor}
                            audioRef={audioRef}
                            align="center"
                            showTranslation={false}
                          />
                        </Box>
                      </>
                    ) : (
                      // 左右内容相同时跨两列居中，和双列布局共用同一宽度基准
                      <Box gridColumn="1 / -1" w="100%" minW={0} textAlign="center">
                        <KaraokeLyricLine
                          line={line}
                          nextLine={lines[idx + 1]}
                          isActive={isActive}
                          isPlaying={isPlaying}
                          fontSize={fontSize}
                          activeColor={activeColor}
                          highlightColor={highlightColor}
                          textColor={textColor}
                          subTextColor={subTextColor}
                          audioRef={audioRef}
                          align="center"
                          showTranslation={false}
                        />
                      </Box>
                    )}
                  </Box>
                ) : (
                  <KaraokeLyricLine
                    line={line}
                    nextLine={lines[idx + 1]}
                    isActive={isActive}
                    isPlaying={isPlaying}
                    fontSize={fontSize}
                    activeColor={activeColor}
                    highlightColor={highlightColor}
                    textColor={textColor}
                    subTextColor={subTextColor}
                    audioRef={audioRef}
                    align={align}
                  />
                )}
              </Box>
            );
          })}
        </VStack>
      </Box>
    </Box>
  );
}

export const KaraokeLyricsView = memo(KaraokeLyricsViewInner);
