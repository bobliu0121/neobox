import { Box, Text, Flex, HStack, VStack } from "@chakra-ui/react";
import { useLocation } from "react-router-dom";
import { useAdaptiveTextColor } from "@/hooks/use-adaptive-text-color";
import { useTranslation } from "react-i18next";
import { TodayPopularity, useTodayPopularityEnabled } from "@/components/TodayPopularity";
import { AnnouncementCard, useAnnouncementEnabled } from "@/components/AnnouncementCard";
import { RandomQuote, useRandomQuoteEnabled } from "@/components/RandomQuote";
import { useState, useEffect, useRef, useCallback } from "react";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import HardwareModelCard from "@/components/HardwareModelCard";
import RandomImageCard, { useRandomImageEnabled } from "@/components/RandomImageCard";
import { FeedbackCard, useFeedbackEnabled } from "@/components/QqFeedbackCards";
import { AdminRestartCard } from "@/components/AdminRestartCard";
import { HomeAdCards } from "@/components/ads/home-ad-card";
import { useAds } from "@/hooks/use-ads";
import { store } from "@/lib/store";
import { getGreeting, rollEasterEgg, EASTER_EGG_TEXT } from "@/lib/greetings";
import { invoke } from "@tauri-apps/api/core";

/**
 * 将问候语末尾的颜文字/表情块拆出来，用于整体换行（nowrap），
 * 避免颜文字被折行拆成上下两行。找不到颜文字起始括号时原样返回。
 */
function splitEmojiBlock(text: string): { main: string; emoji: string } {
  const startChars = ["(", "（", "[", "【", "｟", "〘", "「", "『", "［"];
  let pos = -1;
  for (const c of startChars) {
    const idx = text.lastIndexOf(c);
    if (idx > pos) pos = idx;
  }
  if (pos <= 0) return { main: text, emoji: "" };
  return { main: text.slice(0, pos).trimEnd(), emoji: text.slice(pos) };
}

export default function HomePage() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  // 主页常驻挂载（离开 "/" 只 display:none）：路由不在主页时停掉动态背景亮度采样。
  const adaptiveTextColor = useAdaptiveTextColor(pathname === "/");
  const [greetingText, setGreetingText] = useState("");
  const usernameRef = useRef("");
  const [homeHardwareModelEnabled, setHomeHardwareModelEnabled] = useState(true);
  const [homeCardsReady, setHomeCardsReady] = useState(false);

  const computeGreeting = useCallback(() => {
    if (rollEasterEgg()) return EASTER_EGG_TEXT;
    return getGreeting(new Date(), usernameRef.current).text;
  }, []);

  // 两个本地主页开关全部加载完成后才渲染卡片区域，避免默认值导致的闪烁
  const homeCardsReadyRef = useRef(0);
  const markHomeCardLoaded = () => {
    homeCardsReadyRef.current += 1;
    if (homeCardsReadyRef.current >= 1) setHomeCardsReady(true);
  };

  // 获取用户名：优先使用自定义标题用户名，留空时回退到系统用户名
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const custom = await store.get<string>("neobox_home_username");
        if (custom && custom.trim()) {
          usernameRef.current = custom.trim();
        } else {
          const ls = localStorage.getItem("neobox_home_username");
          if (ls && ls.trim()) {
            usernameRef.current = ls.trim();
          } else {
            usernameRef.current = await invoke<string>("get_system_username");
          }
        }
      } catch {
        usernameRef.current = "";
      }
      if (cancelled) return;
      setGreetingText(computeGreeting());
    })();

    const handleUsernameChange = () => {
      (async () => {
        try {
          const custom = await store.get<string>("neobox_home_username");
          if (custom && custom.trim()) {
            usernameRef.current = custom.trim();
          } else {
            const ls = localStorage.getItem("neobox_home_username");
            usernameRef.current = ls && ls.trim() ? ls.trim() : await invoke<string>("get_system_username");
          }
        } catch {
          usernameRef.current = "";
        }
        if (cancelled) return;
        setGreetingText(computeGreeting());
      })();
    };

    window.addEventListener("home-username-setting-changed", handleUsernameChange);
    return () => {
      cancelled = true;
      window.removeEventListener("home-username-setting-changed", handleUsernameChange);
    };
  }, [computeGreeting]);

  // 每分钟刷新一次，跨时段自动切换问候。
  // 主页常驻挂载（路由切换只 display:none）：路由不在主页或窗口不可见时停表，
  // 回到主页/恢复可见立即刷新一次，避免隐藏期间每分钟空转 setState。
  useVisibleInterval(() => setGreetingText(computeGreeting()), 60000, pathname === "/");

  const {
    enabled: todayPopularityEnabled,
    ready: todayPopularityReady,
  } = useTodayPopularityEnabled();
  const { enabled: feedbackEnabled, ready: feedbackReady } = useFeedbackEnabled();
  const { enabled: announcementEnabled, ready: announcementReady } = useAnnouncementEnabled();
  const { enabled: randomQuoteEnabled, ready: randomQuoteReady } = useRandomQuoteEnabled();
  const { enabled: randomImageEnabled, ready: randomImageReady } = useRandomImageEnabled();
  const { home: homeAds } = useAds();
  useEffect(() => {
    (async () => {
      const saved = await store.get<boolean>("neobox_home_hardware_model_enabled");
      if (saved !== null && saved !== undefined) {
        setHomeHardwareModelEnabled(saved);
      } else {
        const ls = localStorage.getItem("neobox_home_hardware_model_enabled");
        if (ls !== null) setHomeHardwareModelEnabled(ls === "true");
      }
      markHomeCardLoaded();
    })();

    const handler = (e: CustomEvent) => {
      setHomeHardwareModelEnabled(e.detail);
    };

    window.addEventListener("home-hardware-model-setting-changed", handler as EventListener);
    return () => window.removeEventListener("home-hardware-model-setting-changed", handler as EventListener);
  }, []);

  const greeting = greetingText || t("home.title");
  const { main: greetingMain, emoji: greetingEmoji } = splitEmojiBlock(greeting);

  return (
    <Box pt={8} pr={4} pb={4} pl={4} h="calc(100vh - 120px)" position="relative" overflowX="hidden">
      <Flex gap={6} h="100%" align="flex-start">
        <Box flex={1}>
          <Text fontSize="3xl" fontWeight="bold" color={adaptiveTextColor.text} textShadow={adaptiveTextColor.shadow} lineHeight="1.4">
            {greetingEmoji ? (
              <>
                {greetingMain}
                <span style={{ whiteSpace: "nowrap" }}>{greetingEmoji}</span>
              </>
            ) : (
              greeting
            )}
          </Text>
          {(todayPopularityReady && todayPopularityEnabled) ||
          (announcementReady && announcementEnabled) ||
          (randomQuoteReady && randomQuoteEnabled) ? (
            <HStack mt={3} spacing={3}>
              {todayPopularityReady && todayPopularityEnabled && <TodayPopularity />}
              {announcementReady && announcementEnabled && <AnnouncementCard />}
              {randomQuoteReady && randomQuoteEnabled && <RandomQuote />}
            </HStack>
          ) : null}
        </Box>
        {/* 右侧图标区常驻：提权卡片自己判断是否渲染，
            不能把它挂在 feedbackEnabled 条件下，否则关掉反馈卡片时提权入口也一起消失。 */}
        <Box pt={6}>
          <VStack spacing={2} align="stretch">
            <HStack spacing={2} justify="flex-end">
              {feedbackReady && feedbackEnabled && <FeedbackCard />}
              <AdminRestartCard />
            </HStack>
            {homeAds.length > 0 && <HomeAdCards ads={homeAds} />}
          </VStack>
        </Box>
      </Flex>

      {homeCardsReady &&
        (randomImageEnabled ||
          homeHardwareModelEnabled) && (
        <Box position="absolute" bottom={4} left={4} w="360px">
          <VStack spacing={2} align="stretch">
            {randomImageReady && randomImageEnabled && <RandomImageCard />}
            {homeHardwareModelEnabled && <HardwareModelCard />}
          </VStack>
        </Box>
      )}
    </Box>
  );
}
