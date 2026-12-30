import {
  Box,
  Flex,
  HStack,
  Text,
  Badge,
  VStack,
  Divider,
  useColorModeValue,
  Button,
  IconButton,
  Input,
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalCloseButton,
  ModalBody,
  ModalFooter,
  Progress,
  Image,
  useDisclosure,
  Slider,
  SliderTrack,
  SliderFilledTrack,
  SliderThumb,
  Spinner,
  Tooltip,
  SimpleGrid,
} from "@chakra-ui/react";
import { useDynamicIsland } from "@/components/ui/dynamic-island";

import {
  LuMonitor,
  LuInfo,
  LuShieldCheck,
  LuSettings,
  LuChevronDown,
  LuCheck,
  LuImage,
  LuUpload,
  LuX,
  LuDownload,
  LuRefreshCw,
  LuPalette,
  LuWifi,
  LuGlobe,
  LuKeyboard,
  LuPlus,
  LuBug,
  LuTrash2,
  LuRotateCcw,
  LuSlidersHorizontal,
  LuGithub,
  LuGitFork,
  LuGitBranch,
  LuMessageCircle,
  LuCloud,
  LuMonitorPlay,
} from "react-icons/lu";
import { useState, useRef, useEffect, useMemo, useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MAX_CUSTOM_BG_IMAGES, useBackground } from "@/contexts/background-context";
import { useThemeColor } from "@/contexts/theme-color-context";
import { useThemeMode } from "@/contexts/theme-mode-context";

import { useFont } from "@/contexts/font-context";
import { IS_STORE_BUILD } from "@/lib/build-flags";
import { PRESET_COLORS, hexToRgba } from "@/lib/color-utils";
import { CustomColorPicker } from "@/components/special/custom-color-picker";
import { fetchReleaseByTag, type ReleaseInfo } from "@/lib/update-checker";
import { LiquidGlassCard } from "@/components/special/liquid-glass-card";
import { useFileDrop } from "@/hooks/use-file-drop";
import { FileDropOverlay } from "@/components/ui/file-drop-overlay";
import { LiquidGlassButton } from "@/components/special/liquid-glass-button";
import { LiquidGlassMenuItem } from "@/components/special/liquid-glass-menu-item";
// 第三方组件许可全文（构建期以 ?raw 内联）
// NexBox（原始项目，GPL-3.0）、幻梦桌面 LivePaper（zm，Apache-2.0）与 Cloudy（AGPL-3.0）
import gplLicenseText from "@/assets/licenses/gpl-3.0.txt?raw";
import apacheLicenseText from "@/assets/licenses/apache-2.0.txt?raw";
import agplLicenseText from "@/assets/licenses/agpl-3.0.txt?raw";
// 仓库根目录 LICENSE：完整 NeoBox 协议（GPL-3.0 全文 + 第三方组件与许可说明）
import neoboxLicenseText from "../../LICENSE?raw";
import { ThemeSwitch } from "@/components/special/theme-switch";
import { CustomSelect } from "@/components/special/custom-select";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { useSearchParams } from "react-router-dom";
import { useUpdate } from "@/contexts/update-context";
import { HotkeyRecorder } from "@/components/hotkey-recorder";
import { MouseHotkeyRecorder } from "@/components/mouse-hotkey-recorder";
import { SPLASH_SOUND_KEY } from "@/components/SplashScreen";
import { useAppStartup } from "@/contexts/app-startup-context";
import {
  DndContext,
  closestCenter,
  PointerSensor, TouchSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  DragEndEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical } from "lucide-react";
import AdvancedPage from "@/pages/AdvancedPage";
import { store } from "@/lib/store";
import { getLanguagePreference, setLanguagePreference } from "@/lib/i18n";
import { DEFAULT_NAV_ORDER, HIDEABLE_NAV_PATHS, isFixedNavPath, normalizeNavOrder } from "@/config/nav-order";
import { renderMarkdownLite } from "@/lib/markdown-lite";

/** 限制导航栏拖拽只能沿竖直方向移动，禁止左右（向右）拖动 */
const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

const settingItems = [
  { id: "general", labelKey: "settings.general", icon: LuSettings },
  { id: "appearance", labelKey: "settings.appearance", icon: LuMonitor },
  { id: "advanced", labelKey: "settings.advanced.label", icon: LuSlidersHorizontal },
  { id: "hotkeys", labelKey: "settings.hotkeys", icon: LuKeyboard },
  { id: "network", labelKey: "settings.network", icon: LuWifi },
  { id: "about", labelKey: "settings.about", icon: LuInfo },
];

function SortableNavItem({
  id,
  label,
  visible,
  onToggle,
  dragHandleColor,
  labelColor,
  dragBg,
  toggleDisabled = false,
}: {
  id: string;
  label: string;
  visible: boolean;
  onToggle: () => void;
  dragHandleColor: string;
  labelColor: string;
  dragBg: string;
  toggleDisabled?: boolean;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.8 : 1,
    zIndex: isDragging ? 10 : 1,
    background: isDragging ? dragBg : undefined,
    borderRadius: isDragging ? "md" : undefined,
  };

  return (
    <Box ref={setNodeRef} style={style}>
      <Divider />
      <HStack justify="space-between" py={2} pl={1}>
        <HStack spacing={2} flex={1}>
          <Box
            cursor="grab"
            color={dragHandleColor}
            _hover={{ color: labelColor }}
            _active={{ cursor: "grabbing" }}
            {...attributes}
            {...listeners}
            display="flex"
            alignItems="center"
          >
            <GripVertical size={16} />
          </Box>
          <Text fontSize="sm" color={labelColor} fontWeight="medium">
            {label}
          </Text>
        </HStack>
        <ThemeSwitch
          size="md"
          isChecked={visible}
          onChange={onToggle}
          isDisabled={toggleDisabled}
        />
      </HStack>
    </Box>
  );
}

function GeneralSettings() {
  const { t, i18n } = useTranslation();
  const toast = useDynamicIsland("settings");
  const { config, getContrastTextColor } = useThemeColor();
  const { liquidGlassEnabled, liquidGlassBlur } = useBackground();
  // 模糊立即生效
  const effectiveBlur = liquidGlassEnabled ? liquidGlassBlur : 0;

  const [language, setLanguage] = useState(getLanguagePreference);
  const [todayPopularityEnabled, setTodayPopularityEnabled] = useState(true);
  const [announcementEnabled, setAnnouncementEnabled] = useState(true);
  const [randomQuoteEnabled, setRandomQuoteEnabled] = useState(true);
  const [homeHardwareModelEnabled, setHomeHardwareModelEnabled] = useState(true);
  const [searchBarEnabled, setSearchBarEnabled] = useState(true);
  const [feedbackEnabled, setFeedbackEnabled] = useState(true);
  const [randomImageEnabled, setRandomImageEnabled] = useState(true);
  const [homeUsername, setHomeUsername] = useState("");
  const [splashLogo, setSplashLogo] = useState<string | null>(null);
  // 启动动画是否播放声音（默认关闭，符合"默认不播放"要求）
  const [splashSoundEnabled, setSplashSoundEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SPLASH_SOUND_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [closeBehavior, setCloseBehavior] = useState<string>(() => {
    return localStorage.getItem("neobox_close_behavior") || "ask";
  });
  const [sidebarShowLabel, setSidebarShowLabel] = useState(() => localStorage.getItem("neobox_sidebar_show_label") !== "false");
  const [navVisibility, setNavVisibility] = useState<Record<string, boolean>>({});
  const [navPosition, setNavPosition] = useState<"left" | "top">("left");
  const NAV_ORDER_KEY = "neobox_nav_order";
  const defaultNavOrder = [...DEFAULT_NAV_ORDER];
  const [navOrder, setNavOrder] = useState<string[]>(defaultNavOrder);
  const navSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 8 } /* 触屏：长按 220ms 后拖动，避免与滚动冲突 */ }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const dragHandleColor = useColorModeValue("gray.400", "gray.500");
  const sortableDragBg = useColorModeValue("blue.50", "rgba(59,130,246,0.1)");
  const [autoStart, setAutoStart] = useState(false);
  const [autoStartLoading, setAutoStartLoading] = useState(true);
  const [minimizedStart, setMinimizedStart] = useState(false);
  const {
    autoUpdateEnabled,
    setAutoUpdateEnabled,
    updateSource,
    setUpdateSource,
    updateChannel,
    setUpdateChannel,
  } = useUpdate();
  const titleColor = useColorModeValue("gray.800", "#ffffff");
  const labelColor = useColorModeValue("gray.700", "#ffffff");
  const subLabelColor = useColorModeValue("gray.500", "#ffffff");
  const cardBorder = useColorModeValue("gray.200", "#333333");
  const inputBg = useColorModeValue("white", "#1a1a1a");
  const inputBorder = useColorModeValue("gray.200", "#333333");
  const splashLogoHoverBorder = useColorModeValue("blue.400", "blue.300");
  const segmentedControlBg = useColorModeValue(
    liquidGlassEnabled ? "rgba(255,255,255,0.24)" : "rgba(255,255,255,0.78)",
    liquidGlassEnabled ? "rgba(18,18,18,0.34)" : "rgba(18,18,18,0.58)"
  );
  const segmentedControlBorder = useColorModeValue(
    liquidGlassEnabled ? "rgba(255,255,255,0.34)" : "rgba(255,255,255,0.72)",
    liquidGlassEnabled ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.08)"
  );
  const segmentedControlHoverBg = useColorModeValue(
    liquidGlassEnabled ? "rgba(255,255,255,0.18)" : "rgba(255,255,255,0.96)",
    liquidGlassEnabled ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.08)"
  );
  const segmentedControlShadow = useColorModeValue(
    liquidGlassEnabled ? "0 16px 34px rgba(15, 23, 42, 0.14)" : "0 10px 30px rgba(15, 23, 42, 0.08)",
    liquidGlassEnabled ? "0 18px 38px rgba(0, 0, 0, 0.28)" : "0 12px 30px rgba(0, 0, 0, 0.24)"
  );
  const segmentedActiveBg = useColorModeValue(
    `linear-gradient(135deg, ${hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.26 : 0.2)} 0%, ${hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.42 : 0.34)} 100%)`,
    `linear-gradient(135deg, ${hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.38 : 0.32)} 0%, ${hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.24 : 0.18)} 100%)`
  );
  const segmentedActiveBorder = useColorModeValue(
    hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.34 : 0.28),
    hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.5 : 0.42)
  );
  const segmentedActiveShadow = useColorModeValue(
    `0 10px 24px ${hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.22 : 0.18)}`,
    `0 12px 28px ${hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.3 : 0.24)}`
  );
  const segmentedActiveOverlayGradient = useColorModeValue(
    liquidGlassEnabled
      ? "linear(to-b, rgba(255,255,255,0.5), rgba(255,255,255,0.12))"
      : "linear(to-b, rgba(255,255,255,0.42), rgba(255,255,255,0.08))",
    liquidGlassEnabled
      ? "linear(to-b, rgba(255,255,255,0.22), rgba(255,255,255,0.03))"
      : "linear(to-b, rgba(255,255,255,0.16), rgba(255,255,255,0.02))"
  );
  const segmentedContainerGlow = useColorModeValue(
    hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.14 : 0.08),
    hexToRgba(config.primaryColor, liquidGlassEnabled ? 0.18 : 0.1)
  );
  const segmentedGlassSheen = useColorModeValue(
    "linear-gradient(135deg, rgba(255,255,255,0.58) 0%, rgba(255,255,255,0.08) 52%, rgba(255,255,255,0.02) 100%)",
    "linear-gradient(135deg, rgba(255,255,255,0.12) 0%, rgba(255,255,255,0.04) 52%, rgba(255,255,255,0.01) 100%)"
  );
  const segmentedActiveText = getContrastTextColor();

  useEffect(() => {
    setLanguage(getLanguagePreference());

    (async () => {
      // 今日人气
      let v = await store.get<boolean>("neobox_today_popularity_enabled");
      if (v !== null && v !== undefined) {
        setTodayPopularityEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_today_popularity_enabled");
        if (ls !== null) setTodayPopularityEnabled(ls === "true");
      }

      // 公告
      v = await store.get<boolean>("neobox_announcement_enabled");
      if (v !== null && v !== undefined) {
        setAnnouncementEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_announcement_enabled");
        if (ls !== null) setAnnouncementEnabled(ls === "true");
      }

      // 随机引用
      v = await store.get<boolean>("neobox_random_quote_enabled");
      if (v !== null && v !== undefined) {
        setRandomQuoteEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_random_quote_enabled");
        if (ls !== null) setRandomQuoteEnabled(ls === "true");
      }

      // 搜索栏
      v = await store.get<boolean>("neobox_search_bar_enabled");
      if (v !== null && v !== undefined) {
        setSearchBarEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_search_bar_enabled");
        if (ls !== null) setSearchBarEnabled(ls === "true");
      }

      // 硬件模型
      v = await store.get<boolean>("neobox_home_hardware_model_enabled");
      if (v !== null && v !== undefined) {
        setHomeHardwareModelEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_home_hardware_model_enabled");
        if (ls !== null) setHomeHardwareModelEnabled(ls === "true");
      }

      // 反馈
      v = await store.get<boolean>("neobox_feedback_enabled");
      if (v !== null && v !== undefined) {
        setFeedbackEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_feedback_enabled");
        if (ls !== null) setFeedbackEnabled(ls === "true");
      }


      // 主页随机图片卡片显示（store 持久化，默认开启）
      v = await store.get<boolean>("neobox_random_image_enabled");
      if (v !== null && v !== undefined) {
        setRandomImageEnabled(v);
      } else {
        const ls = localStorage.getItem("neobox_random_image_enabled");
        if (ls !== null) setRandomImageEnabled(ls === "true");
      }


      // 标题用户名（空 = 使用系统用户名）
      const uname = await store.get<string>("neobox_home_username");
      if (uname !== null && uname !== undefined) {
        setHomeUsername(uname);
      } else {
        const ls = localStorage.getItem("neobox_home_username");
        if (ls !== null) setHomeUsername(ls);
      }

      // 侧边栏标签
      v = await store.get<boolean>("neobox_sidebar_show_label");
      if (v !== null && v !== undefined) {
        setSidebarShowLabel(v);
      } else {
        const ls = localStorage.getItem("neobox_sidebar_show_label");
        if (ls !== null) setSidebarShowLabel(ls === "true");
      }

      // 导航位置
      const nv = await store.get<string>("neobox_nav_position");
      if (nv === "top" || nv === "left") {
        setNavPosition(nv);
      } else {
        const ls = localStorage.getItem("neobox_nav_position");
        if (ls === "top") setNavPosition("top");
      }

      // 关闭行为
      const cb = await store.get<string>("neobox_close_behavior");
      if (cb) {
        setCloseBehavior(cb);
      } else {
        const ls = localStorage.getItem("neobox_close_behavior");
        if (ls) setCloseBehavior(ls);
      }

      // 启动 Logo
      const logo = await store.get<string>("neobox_splash_logo");
      if (logo) {
        setSplashLogo(logo);
      } else {
        const ls = localStorage.getItem("neobox_splash_logo");
        if (ls) setSplashLogo(ls);
      }

      // 导航可见性
      const visibilityMap: Record<string, boolean> = {};
      for (const p of HIDEABLE_NAV_PATHS) {
        const key = `neobox_nav_visible_${p.replace(/\//g, "").replace(/-/g, "_")}`;
        let vis = await store.get<boolean>(key);
        if (vis === null || vis === undefined) {
          vis = localStorage.getItem(key) !== "false";
        }
        visibilityMap[p] = vis;
      }
      setNavVisibility(visibilityMap);

      // 导航栏排序
      const orderStr = await store.get<string>("neobox_nav_order");
      if (orderStr) {
        try {
          const parsed = normalizeNavOrder(JSON.parse(orderStr));
          const normalized = JSON.stringify(parsed);
          if (normalized !== orderStr) {
            await store.set("neobox_nav_order", normalized);
            await store.save();
          }
          setNavOrder(parsed);
        } catch {}
      } else {
        const ls = localStorage.getItem(NAV_ORDER_KEY);
        if (ls) {
          try {
            const parsed = normalizeNavOrder(JSON.parse(ls));
            localStorage.setItem(NAV_ORDER_KEY, JSON.stringify(parsed));
            setNavOrder(parsed);
          } catch {}
        }
      }
    })();

    invoke<boolean>("check_neobox_auto_start")
      .then((enabled) => setAutoStart(enabled))
      .catch(() => {})
      .finally(() => setAutoStartLoading(false));

    // 读取"开机最小化启动"设置
    store
      .get<boolean>("neobox_minimized_start")
      .then((v) => {
        if (typeof v === "boolean") setMinimizedStart(v);
      })
      .catch(() => {});

    // 监听主页卡片显示变化，保持同步
    const handleRandomImageSync = (e: CustomEvent) => {
      setRandomImageEnabled(e.detail);
    };
    window.addEventListener("random-image-setting-changed", handleRandomImageSync as EventListener);


    return () => {
      window.removeEventListener("random-image-setting-changed", handleRandomImageSync as EventListener);
    };
  }, []);

  const handleLanguageChange = (newLang: string) => {
    setLanguage(newLang);
    void setLanguagePreference(newLang);
  };

  const handleTodayPopularityToggle = () => {
    const newValue = !todayPopularityEnabled;
    setTodayPopularityEnabled(newValue);
    store.set("neobox_today_popularity_enabled", newValue).then(() => store.save());
    window.dispatchEvent(new CustomEvent("today-popularity-setting-changed", { detail: newValue }));
  };

  const handleAnnouncementToggle = () => {
    const newValue = !announcementEnabled;
    setAnnouncementEnabled(newValue);
    store.set("neobox_announcement_enabled", newValue).then(() => store.save());
    localStorage.setItem("neobox_announcement_enabled", String(newValue));
    window.dispatchEvent(new CustomEvent("announcement-setting-changed", { detail: newValue }));
  };

  const handleRandomQuoteToggle = () => {
    const newValue = !randomQuoteEnabled;
    setRandomQuoteEnabled(newValue);
    store.set("neobox_random_quote_enabled", newValue).then(() => store.save());
    localStorage.setItem("neobox_random_quote_enabled", String(newValue));
    window.dispatchEvent(new CustomEvent("random-quote-setting-changed", { detail: newValue }));
  };

  const handleHomeHardwareModelToggle = () => {
    const newValue = !homeHardwareModelEnabled;
    setHomeHardwareModelEnabled(newValue);
    store.set("neobox_home_hardware_model_enabled", newValue).then(() => store.save());
    localStorage.setItem("neobox_home_hardware_model_enabled", String(newValue));
    window.dispatchEvent(new CustomEvent("home-hardware-model-setting-changed", { detail: newValue }));
  };


  const handleSearchBarToggle = () => {
    const newValue = !searchBarEnabled;
    setSearchBarEnabled(newValue);
    store.set("neobox_search_bar_enabled", newValue).then(() => store.save());
    localStorage.setItem("neobox_search_bar_enabled", String(newValue));
    window.dispatchEvent(new CustomEvent("search-bar-setting-changed", { detail: newValue }));
  };

  const handleFeedbackToggle = () => {
    const newValue = !feedbackEnabled;
    setFeedbackEnabled(newValue);
    store.set("neobox_feedback_enabled", newValue).then(() => store.save());
    localStorage.setItem("neobox_feedback_enabled", String(newValue));
    window.dispatchEvent(new CustomEvent("feedback-setting-changed", { detail: newValue }));
  };


  const handleRandomImageToggle = () => {
    const newValue = !randomImageEnabled;
    setRandomImageEnabled(newValue);
    store.set("neobox_random_image_enabled", newValue).then(() => store.save());
    localStorage.setItem("neobox_random_image_enabled", String(newValue));
    window.dispatchEvent(new CustomEvent("random-image-setting-changed", { detail: newValue }));
  };

  // 标题用户名：留空时使用系统用户名
  const handleHomeUsernameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newValue = e.target.value;
    setHomeUsername(newValue);
    store.set("neobox_home_username", newValue).then(() => store.save());
    localStorage.setItem("neobox_home_username", newValue);
    window.dispatchEvent(new CustomEvent("home-username-setting-changed", { detail: newValue }));
  };

  const handleHomeUsernameReset = () => {
    setHomeUsername("");
    store.delete("neobox_home_username").then(() => store.save());
    localStorage.removeItem("neobox_home_username");
    window.dispatchEvent(new CustomEvent("home-username-setting-changed", { detail: "" }));
  };

  const handleSplashLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = reader.result as string;
        setSplashLogo(result);
        localStorage.setItem("neobox_splash_logo", result);
        store.set("neobox_splash_logo", result).then(() => store.save());
      };
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  };

  const handleSplashLogoReset = () => {
    setSplashLogo(null);
    localStorage.removeItem("neobox_splash_logo");
    store.delete("neobox_splash_logo").then(() => store.save());
  };

  /**
   * 启动动画声音开关。
   *
   * 默认关闭（localStorage 无该键或非 "true" 时都视为静音）。
   * 启动画面在**下一次启动**时读取该值并作用于 <video>，
   * 因此这里不需要广播事件去影响当前正在播放的动画。
   */
  const handleSplashSoundToggle = () => {
    const newValue = !splashSoundEnabled;
    setSplashSoundEnabled(newValue);
    try {
      localStorage.setItem(SPLASH_SOUND_KEY, String(newValue));
    } catch {
      /* ignore */
    }
    store.set(SPLASH_SOUND_KEY, newValue).then(() => store.save());
    console.info(`[SplashSound] toggled -> ${newValue} (生效于下次启动)`);
  };

  const handleCloseBehaviorChange = (value: string) => {
    setCloseBehavior(value);
    localStorage.setItem("neobox_close_behavior", value);
    store.set("neobox_close_behavior", value).then(() => store.save());
    window.dispatchEvent(new CustomEvent("close-behavior-changed"));
  };

  const handleSidebarShowLabelChange = (value: string) => {
    const newValue = value === "true";
    setSidebarShowLabel(newValue);
    localStorage.setItem("neobox_sidebar_show_label", String(newValue));
    store.set("neobox_sidebar_show_label", newValue).then(() => store.save());
    window.dispatchEvent(new CustomEvent("sidebar-show-label-changed", { detail: newValue }));
  };

  const handleNavItemToggle = (path: string) => {
    if (isFixedNavPath(path)) return;
    const key = `neobox_nav_visible_${path.replace(/\//g, "").replace(/-/g, "_")}`;
    const newValue = !navVisibility[path];
    setNavVisibility(prev => ({ ...prev, [path]: newValue }));
    localStorage.setItem(key, String(newValue));
    store.set(key, newValue).then(() => store.save());
    window.dispatchEvent(new CustomEvent("nav-visibility-changed", { detail: { path, visible: newValue } }));
  };

  const handleNavDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = navOrder.indexOf(active.id as string);
    const newIndex = navOrder.indexOf(over.id as string);
    if (oldIndex === -1 || newIndex === -1) return;
    const newOrder = arrayMove(navOrder, oldIndex, newIndex);
    setNavOrder(newOrder);
    const str = JSON.stringify(newOrder);
    localStorage.setItem(NAV_ORDER_KEY, str);
    store.set("neobox_nav_order", str).then(() => store.save());
    window.dispatchEvent(new CustomEvent("nav-order-changed"));
  }, [navOrder]);

  const handleNavPositionChange = (value: string) => {
    const newValue = value as "left" | "top";
    setNavPosition(newValue);
    localStorage.setItem("neobox_nav_position", newValue);
    store.set("neobox_nav_position", newValue).then(() => store.save());
    window.dispatchEvent(new CustomEvent("nav-position-changed", { detail: newValue }));
  };

  const handleAutoStartToggle = () => {
    if (autoStartLoading) return;
    const newValue = !autoStart;
    setAutoStartLoading(true);

    // 关闭开机自启时，同步关闭"开机最小化启动"（最小化启动依赖自启）
    if (!newValue && minimizedStart) {
      setMinimizedStart(false);
      store
        .set("neobox_minimized_start", false)
        .then(() => store.save())
        .catch(() => {});
    }

    invoke("set_neobox_auto_start", { enable: newValue, minimizedStart: newValue ? minimizedStart : false })
      .then(() => {
        setAutoStart(newValue);
        toast({
          title: newValue ? t("settings.generalSettings.autoStartEnabled", "开机自启已开启") : t("settings.generalSettings.autoStartDisabled", "开机自启已关闭"),
          status: "success",
          duration: 2000,
          isClosable: true,
        });
      })
      .catch((err) => {
        // Tauri v2 错误可能是 string 或 object
        const errMsg = typeof err === "string"
          ? err
          : (err && typeof err === "object" && "message" in err)
            ? String((err as { message: unknown }).message)
            : String(err);
        toast({
          title: t("settings.generalSettings.autoStartError", "开机自启设置失败"),
          description: errMsg || t("settings.generalSettings.autoStartErrorHint", "请尝试以管理员身份运行后再试"),
          status: "error",
          duration: 6000,
          isClosable: true,
        });
      })
      .finally(() => {
        setAutoStartLoading(false);
      });
  };

  // 切换"开机最小化启动"：保存设置；若自启已开启，则重写 Run 键以应用/移除 --autostart
  const handleMinimizedStartToggle = () => {
    const newValue = !minimizedStart;
    setMinimizedStart(newValue);
    store
      .set("neobox_minimized_start", newValue)
      .then(() => store.save())
      .catch(() => {});

    if (autoStart) {
      invoke("set_neobox_auto_start", { enable: true, minimizedStart: newValue })
        .catch((err) => {
          const errMsg = typeof err === "string"
            ? err
            : (err && typeof err === "object" && "message" in err)
              ? String((err as { message: unknown }).message)
              : String(err);
          toast({
            title: t("settings.generalSettings.autoStartError", "开机自启设置失败"),
            description: errMsg,
            status: "error",
            duration: 4000,
            isClosable: true,
          });
        });
    }

    toast({
      title: newValue
        ? t("settings.generalSettings.minimizedStartEnabled", "开机最小化启动已开启")
        : t("settings.generalSettings.minimizedStartDisabled", "开机最小化启动已关闭"),
      status: "success",
      duration: 2000,
      isClosable: true,
    });
  };

  return (
    <Box>
      <Text fontSize="lg" fontWeight="bold" mb={6} color={titleColor}>
        {t("settings.generalSettings.title")}
      </Text>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.generalSettings.startup")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <HStack justify="space-between" py={2}>
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.generalSettings.autoStartLabel")}
              </Text>
            </Box>
            <ThemeSwitch
              size="md"
              isChecked={autoStart}
              onChange={handleAutoStartToggle}
              isDisabled={autoStartLoading}
            />
          </HStack>
          <HStack justify="space-between" py={2}>
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.generalSettings.minimizedStartLabel", "开机最小化启动")}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={1}>
                {t("settings.generalSettings.minimizedStartDesc", "开机时不显示主窗口，仅后台运行并保留托盘")}
              </Text>
            </Box>
            <ThemeSwitch
              size="md"
              isChecked={minimizedStart}
              onChange={handleMinimizedStartToggle}
              isDisabled={autoStartLoading || !autoStart}
            />
          </HStack>
          {/* 商店版不提供应用内更新开关（版本由微软商店更新） */}
          {!IS_STORE_BUILD && (
            <>
              <HStack justify="space-between" py={2}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.generalSettings.autoUpdate")}
                </Text>
                <ThemeSwitch
                  size="md"
                  isChecked={autoUpdateEnabled}
                  onChange={(e) => setAutoUpdateEnabled(e.target.checked)}
                />
              </HStack>
              <HStack justify="space-between" py={2} spacing={6} align="start">
                <Box flex={1} minW={0}>
                  <Text fontSize="sm" color={labelColor} fontWeight="medium">
                    {t("settings.generalSettings.updateSource")}
                  </Text>
                  <Text fontSize="xs" color={subLabelColor} mt={1}>
                    {t("settings.generalSettings.updateSourceDesc")}
                  </Text>
                </Box>
                <CustomSelect
                  value={updateSource}
                  onChange={(value) =>
                    void setUpdateSource(value === "github" ? "github" : "gitee")
                  }
                  options={[
                    {
                      value: "gitee",
                      label: t("settings.generalSettings.updateSourceGitee"),
                    },
                    {
                      value: "github",
                      label: t("settings.generalSettings.updateSourceGithub"),
                    },
                  ]}
                  width="240px"
                />
              </HStack>
              <HStack justify="space-between" py={2} spacing={6} align="start">
                <Box flex={1} minW={0}>
                  <Text fontSize="sm" color={labelColor} fontWeight="medium">
                    {t("settings.generalSettings.updateChannel")}
                  </Text>
                  <Text fontSize="xs" color={subLabelColor} mt={1}>
                    {t("settings.generalSettings.updateChannelDesc")}
                  </Text>
                </Box>
                <CustomSelect
                  value={updateChannel}
                  onChange={(value) =>
                    void setUpdateChannel(value === "prerelease" ? "prerelease" : "stable")
                  }
                  options={[
                    {
                      value: "stable",
                      label: t("settings.generalSettings.updateChannelStable"),
                    },
                    {
                      value: "prerelease",
                      label: t("settings.generalSettings.updateChannelPrerelease"),
                    },
                  ]}
                  width="240px"
                />
              </HStack>
            </>
          )}
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.generalSettings.language")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <HStack justify="space-between">
            <Text fontSize="sm" color={labelColor}>
              {t("settings.generalSettings.languageLabel")}
            </Text>
            <CustomSelect
              value={language}
              onChange={handleLanguageChange}
              options={[
                {
                  value: "system",
                  label: t("settings.generalSettings.languages.system"),
                },
                { value: "zh", label: "简体中文" },
                { value: "zh-TW", label: "繁體中文" },
                { value: "en", label: "English" },
              ]}
              width="180px"
            />
          </HStack>
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.generalSettings.homepage")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <SimpleGrid columns={{ base: 1, md: 2 }} spacing={4}>
            {/* 左上角：问候语与顶部信息卡片 */}
            <Box>
              <Text fontSize="xs" fontWeight="semibold" color={subLabelColor} mb={2} textTransform="uppercase" letterSpacing="0.05em">
                {t("settings.generalSettings.cornerTopLeft")}
              </Text>
              <VStack spacing={0} align="stretch">
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1} pr={3}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.homeUsernameLabel")}
                    </Text>
                  </Box>
                  <HStack spacing={2}>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={handleHomeUsernameReset}
                      leftIcon={<LuRotateCcw size={13} />}
                      color={subLabelColor}
                      _hover={{ color: "red.400" }}
                      isDisabled={!homeUsername}
                      flexShrink={0}
                    >
                      {t("settings.generalSettings.homeUsernameReset")}
                    </Button>
                    <Input
                      value={homeUsername}
                      onChange={handleHomeUsernameChange}
                      placeholder={t("settings.generalSettings.homeUsernamePlaceholder")}
                      size="sm"
                      pl={3}
                      pr={3}
                      h="34px"
                      width="160px"
                      flexShrink={0}
                      borderRadius="lg"
                      bg={inputBg}
                      border="1px solid"
                      borderColor={hexToRgba(config.primaryColor, 0.4)}
                      _hover={{ borderColor: hexToRgba(config.primaryColor, 0.7) }}
                      _focus={{
                        borderColor: config.primaryColor,
                        boxShadow: `0 0 0 3px ${hexToRgba(config.primaryColor, 0.22)}`,
                      }}
                      transition="all 0.2s"
                    />
                  </HStack>
                </HStack>
                <Divider />
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.todayPopularityLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={todayPopularityEnabled}
                    onChange={handleTodayPopularityToggle}
                  />
                </HStack>
                <Divider />
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.announcementLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={announcementEnabled}
                    onChange={handleAnnouncementToggle}
                  />
                </HStack>
                <Divider />
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.randomQuoteLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={randomQuoteEnabled}
                    onChange={handleRandomQuoteToggle}
                  />
                </HStack>
                <Divider />
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.searchBarLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={searchBarEnabled}
                    onChange={handleSearchBarToggle}
                  />
                </HStack>
              </VStack>
            </Box>
            {/* 左下角：底部左侧快捷卡片 */}
            <Box>
              <Text fontSize="xs" fontWeight="semibold" color={subLabelColor} mb={2} textTransform="uppercase" letterSpacing="0.05em">
                {t("settings.generalSettings.cornerBottomLeft")}
              </Text>
              <VStack spacing={0} align="stretch">
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.randomImageLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={randomImageEnabled}
                    onChange={handleRandomImageToggle}
                  />
                </HStack>
                <Divider />
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.homeHardwareModelLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={homeHardwareModelEnabled}
                    onChange={handleHomeHardwareModelToggle}
                  />
                </HStack>
              </VStack>
            </Box>
            {/* 右上角：右侧信息卡片 */}
            <Box>
              <Text fontSize="xs" fontWeight="semibold" color={subLabelColor} mb={2} textTransform="uppercase" letterSpacing="0.05em">
                {t("settings.generalSettings.cornerTopRight")}
              </Text>
              <VStack spacing={0} align="stretch">
                <HStack justify="space-between" py={2} minH="50px" align="center">
                  <Box flex={1}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {t("settings.generalSettings.feedbackLabel")}
                    </Text>
                  </Box>
                  <ThemeSwitch
                    size="md"
                    isChecked={feedbackEnabled}
                    onChange={handleFeedbackToggle}
                  />
                </HStack>
              </VStack>
            </Box>
            {/* 右下角：底部右侧快捷启动 */}
            <Box>
              <Text fontSize="xs" fontWeight="semibold" color={subLabelColor} mb={2} textTransform="uppercase" letterSpacing="0.05em">
                {t("settings.generalSettings.cornerBottomRight")}
              </Text>
              <VStack spacing={0} align="stretch">
              </VStack>
            </Box>
          </SimpleGrid>
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.generalSettings.splash")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <VStack spacing={0} align="stretch">
            <HStack justify="space-between" align="center" py={2}>
              <Box flex={1}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.generalSettings.splashLogoLabel")}
                </Text>
                <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                  {t("settings.generalSettings.splashLogoDesc")}
                </Text>
                {splashLogo && (
                  <Button
                    size="xs"
                    variant="ghost"
                    mt={1.5}
                    onClick={handleSplashLogoReset}
                    leftIcon={<LuX size={12} />}
                    color={subLabelColor}
                    _hover={{ color: "red.400" }}
                  >
                    {t("settings.generalSettings.splashLogoReset")}
                  </Button>
                )}
              </Box>
              <Box
                w="48px"
                h="48px"
                borderRadius="md"
                overflow="hidden"
                border="1px solid"
                borderColor={cardBorder}
                cursor="pointer"
                onClick={() => {
                  const input = document.getElementById("splash-logo-upload") as HTMLInputElement;
                  input?.click();
                }}
                _hover={{ borderColor: splashLogoHoverBorder }}
                transition="all 0.2s"
                flexShrink={0}
              >
                <img
                  src={splashLogo || "/logo/NeoBoxIcon.png"}
                  alt="Splash Logo"
                  style={{ width: "100%", height: "100%", objectFit: "contain" }}
                />
              </Box>
            </HStack>
            {/* 启动动画声音开关：紧接 LOGO 设置下方，默认关闭 */}
            <Divider />
            <HStack justify="space-between" align="center" py={2} minH="50px">
              <Box flex={1}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.generalSettings.splashSoundLabel")}
                </Text>
                <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                  {t("settings.generalSettings.splashSoundDesc")}
                </Text>
              </Box>
              <ThemeSwitch
                size="md"
                isChecked={splashSoundEnabled}
                onChange={handleSplashSoundToggle}
              />
            </HStack>
            <Divider />
          </VStack>
          <input
            id="splash-logo-upload"
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={handleSplashLogoUpload}
          />
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.generalSettings.closeBehavior")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <HStack justify="space-between" py={2}>
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.generalSettings.closeBehaviorLabel")}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("settings.generalSettings.closeBehaviorDesc")}
              </Text>
            </Box>
            <CustomSelect
              value={closeBehavior}
              onChange={handleCloseBehaviorChange}
              options={[
                { value: "close", label: t("settings.generalSettings.closeDirectly") },
                { value: "minimize", label: t("settings.generalSettings.minimizeToTray") },
              ]}
              width="140px"
            />
          </HStack>
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.navigation")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <VStack spacing={0} align="stretch">
            <HStack justify="space-between" py={2}>
              <Box flex={1}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.generalSettings.navPositionLabel")}
                  <Badge
                    ml={1.5}
                    fontSize="0.6rem"
                    variant="subtle"
                    px={1.5}
                    py={0.5}
                    borderRadius="full"
                    color={config.primaryColor}
                    bg={hexToRgba(config.primaryColor, 0.15)}
                  >
                    BETA
                  </Badge>
                </Text>
                <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                  {t("settings.generalSettings.navPositionDesc")}
                </Text>
              </Box>
              <CustomSelect
                value={navPosition}
                onChange={handleNavPositionChange}
                options={[
                  { value: "left", label: t("settings.generalSettings.navPositionLeft") },
                  { value: "top", label: t("settings.generalSettings.navPositionTop") },
                ]}
                width="100px"
              />
            </HStack>
            <Divider />
            <HStack justify="space-between" py={2}>
              <Box flex={1}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.generalSettings.sidebarShowLabel")}
                </Text>
                <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                  {t("settings.generalSettings.sidebarShowLabelDesc")}
                </Text>
              </Box>
              <CustomSelect
                value={String(sidebarShowLabel)}
                onChange={handleSidebarShowLabelChange}
                options={[
                  { value: "false", label: t("settings.generalSettings.sidebarShowLabelNoText") },
                  { value: "true", label: t("settings.generalSettings.sidebarShowLabelWithText") },
                ]}
                width="100px"
              />
            </HStack>
            <Divider />
            <DndContext sensors={navSensors} collisionDetection={closestCenter} onDragEnd={handleNavDragEnd} modifiers={[restrictToVerticalAxis]}>
              <SortableContext items={navOrder} strategy={verticalListSortingStrategy}>
                {navOrder.map((path) => {
                  const labelMap: Record<string, string> = {
                    "/": t("sidebar.home"),
                    "/builtin-tools": t("sidebar.builtinTools"),
                    "/wallpaper": t("sidebar.wallpaper"),
                    "/music": t("sidebar.music"),
                    "/search": t("sidebar.search"),
                    "/hardware": t("sidebar.hardware"),
                    "/optimization": t("sidebar.optimization"),
                    "/system-optimizer": t("sidebar.systemOptimizer"),
                    "/settings": t("sidebar.settings"),
                    "/custom": t("sidebar.custom"),
                  };
                  return (
                    <SortableNavItem
                      key={path}
                      id={path}
                      label={labelMap[path] || path}
                      visible={isFixedNavPath(path) || navVisibility[path] !== false}
                      toggleDisabled={isFixedNavPath(path)}
                      onToggle={() => handleNavItemToggle(path)}
                      dragHandleColor={dragHandleColor}
                      labelColor={labelColor}
                      dragBg={sortableDragBg}
                    />
                  );
                })}
              </SortableContext>
            </DndContext>
          </VStack>
        </LiquidGlassCard>
      </Box>

    </Box>
  );
}

function ThemeColorSettings() {
  const { t } = useTranslation();
  const {
    config,
    setPrimaryColor,
    resetToDefault,
  } = useThemeColor();
  
  const labelColor = useColorModeValue("gray.700", "#ffffff");
  const subLabelColor = useColorModeValue("gray.500", "#ffffff");
  const cardBorder = useColorModeValue("gray.200", "#333333");
  const presetBorderColor = useColorModeValue("gray.200", "#444444");
  const presetActiveBorderColor = useColorModeValue("gray.400", "#666666");
  
  const handlePresetClick = (color: string) => {
    setPrimaryColor(color);
  };
  
  return (
    <Box mb={6}>
      <Text
        fontSize="xs"
        fontWeight="semibold"
        color={subLabelColor}
        mb={3}
        textTransform="uppercase"
        letterSpacing="0.05em"
      >
        {t("settings.appearanceSettings.themeColor")}
      </Text>
      <LiquidGlassCard px={4} py={3} boxShadow="sm">
        <VStack spacing={4} align="stretch">
          <Box>
            <HStack mb={2}>
              <LuPalette size={14} />
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.appearanceSettings.presets")}
              </Text>
            </HStack>
            <HStack spacing={2} flexWrap="wrap">
              {PRESET_COLORS.map((preset) => (
                <Tooltip key={preset.value} label={t(preset.labelKey)}>
                  <Box
                    w="32px"
                    h="32px"
                    borderRadius="lg"
                    bg={preset.value}
                    cursor="pointer"
                    border="2px solid"
                    borderColor={config.primaryColor === preset.value ? presetActiveBorderColor : presetBorderColor}
                    boxShadow={config.primaryColor === preset.value ? "0 0 0 2px rgba(255,255,255,0.2)" : "none"}
                    onClick={() => handlePresetClick(preset.value)}
                    transition="all 0.2s"
                    _hover={{ transform: "scale(1.1)" }}
                  />
                </Tooltip>
              ))}
            </HStack>
          </Box>
          
          <Divider borderColor={cardBorder} />
          
          <Box>
            <Text fontSize="xs" color={subLabelColor} mb={2}>
              {t("settings.appearanceSettings.customColor")}
            </Text>
            <CustomColorPicker color={config.primaryColor} onChange={setPrimaryColor} />
          </Box>
          
          <HStack justify="flex-end">
            <Button
              size="xs"
              variant="ghost"
              onClick={resetToDefault}
            >
              {t("settings.appearanceSettings.resetToDefault")}
            </Button>
          </HStack>
        </VStack>
      </LiquidGlassCard>
    </Box>
  );
}


function AppearanceSettings() {
  // 提升到组件顶层：useColorModeValue 内部是 useContext，
  // 内联在条件/列表渲染里会让 Hook 数量随数据变化 → React 崩溃。
  const swatchHoverBg = useColorModeValue("gray.200", "#222222");
  // 提升到组件顶层：useColorModeValue 内部是 useContext，
  // 在条件分支/map 回调里调用会让 Hook 数量随渲染变化 → React 崩溃。
  const cmvfa9bd6 = useColorModeValue("rgba(0,0,0,0.08)", "rgba(255,255,255,0.08)");
  const cmv6ce314 = useColorModeValue("gray.200", "gray.700");
  const { t } = useTranslation();
  const { getActiveColor } = useThemeColor();
  const { font, setFont, fontOptions, importCustomFont, removeCustomFont, importing } = useFont();
  const {
    backgroundMode,
    customBgImages,
    activeBgIndex,
    dynamicBgVideo,
    setBackgroundMode,
    addCustomBgImage,
    removeCustomBgImage,
    setActiveBgIndex,
    setDynamicBgVideo,
    liquidGlassEnabled,
    setLiquidGlassEnabled,
    liquidGlassBlur,
    setLiquidGlassBlur,
    liquidGlassMode,
    setLiquidGlassMode,
    islandLiquidGlassEnabled,
    setIslandLiquidGlassEnabled,
    islandGlassMode,
    setIslandGlassMode,
    backgroundBlur,
    setBackgroundBlur,
    activePresetIndex,
    presetBackgrounds,
    setActivePresetIndex,
    carouselEnabled,
    setCarouselEnabled,
    jellyBounceEnabled,
    setJellyBounceEnabled,
    mrColorMode,
    mrCustomColor,
    setMrColorMode,
    setMrCustomColor,
  } = useBackground();
  const videoPreviewSrc = useMemo(() => dynamicBgVideo ? convertFileSrc(dynamicBgVideo) : null, [dynamicBgVideo]);
  const titleColor = useColorModeValue("gray.800", "#ffffff");
  const cardBorder = useColorModeValue("gray.200", "#333333");
  const labelColor = useColorModeValue("gray.700", "#ffffff");
  const subLabelColor = useColorModeValue("gray.500", "#ffffff");
  const emptySlotBg = useColorModeValue("gray.100", "#1a1a1a");
  const emptySlotBorder = useColorModeValue("gray.200", "#333333");
  const activeSlotBorder = useColorModeValue("blue.400", "blue.300");
  const modeButtonActiveBg = useColorModeValue("blue.500", "blue.400");
  const modeButtonActiveColor = useColorModeValue("gray.800", "white");
  const modeButtonInactiveBg = useColorModeValue("gray.100", "#1a1a1a");
  const modeButtonInactiveBorder = useColorModeValue("gray.200", "#333333");
  const glassSectionBorder = useColorModeValue("rgba(0,0,0,0.08)", "rgba(255,255,255,0.08)");
  const toast = useDynamicIsland("settings");

  const themeOptions = [
    { value: "system", label: "跟随系统" },
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
  ];

  const { themeMode, setThemeMode } = useThemeMode();

  const handleThemeChange = (value: string) => {
    setThemeMode(value as "system" | "light" | "dark");
  };

  /** 上传前压缩：避免多张 4K 图片以 data URL 形式撑爆设置存储 */
  const compressBackgroundImage = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
      reader.onload = () => {
        const image = new window.Image();
        image.onerror = () => reject(new Error("解析图片失败"));
        image.onload = () => {
          const maxSide = 1920;
          const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
          const width = Math.max(1, Math.round(image.width * scale));
          const height = Math.max(1, Math.round(image.height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext("2d");
          if (!context) {
            reject(new Error("无法创建画布"));
            return;
          }
          context.drawImage(image, 0, 0, width, height);
          resolve(canvas.toDataURL("image/jpeg", 0.86));
        };
        image.src = reader.result as string;
      };
      reader.readAsDataURL(file);
    });

  /** 已是 data URL 的图片（拖入路径读取）走同一套压缩逻辑 */
  const compressBackgroundDataUrl = (src: string) =>
    new Promise<string>((resolve, reject) => {
      const image = new window.Image();
      image.onerror = () => reject(new Error("解析图片失败"));
      image.onload = () => {
        const maxSide = 1920;
        const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
        const width = Math.max(1, Math.round(image.width * scale));
        const height = Math.max(1, Math.round(image.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) {
          reject(new Error("无法创建画布"));
          return;
        }
        context.drawImage(image, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", 0.86));
      };
      image.src = src;
    });

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const result = await compressBackgroundImage(file);
        const success = addCustomBgImage(result);
        if (!success) {
          toast({
            title: t("settings.appearanceSettings.maxImagesReached") || "已达到背景图片数量上限",
            status: "warning",
            duration: 2000,
            isClosable: true,
          });
        }
      } catch (error) {
        toast({
          title: String(error) || "图片处理失败",
          status: "error",
          duration: 2500,
          isClosable: true,
        });
      }
    }
    e.target.value = "";
  };

  // 拖入图片作为自定义背景（与上传共用压缩/上限逻辑）
  const handleBackgroundDrop = useCallback(async (paths: string[]) => {
    // 优先处理字体文件
    const fonts = paths.filter((path) => /\.(ttf|otf|woff|woff2)$/i.test(path));
    if (fonts.length > 0) {
      for (const path of fonts) {
        try {
          const bytes = await invoke<number[]>("read_binary_file", { path });
          const uint8 = new Uint8Array(bytes);
          let binary = "";
          for (let i = 0; i < uint8.length; i++) binary += String.fromCharCode(uint8[i]);
          const base64 = btoa(binary);
          const fileName = path.split(/[\\/]/).pop() || "font";
          const format = fileName.endsWith(".woff2") ? "woff2" : fileName.endsWith(".woff") ? "woff" : fileName.endsWith(".otf") ? "opentype" : "truetype";
          const value = fileName.replace(/\.(ttf|otf|woff|woff2)$/i, "").replace(/\s+/g, "-");
          const { registerFontFace } = await import("@/lib/fonts");
          await registerFontFace(value, base64, format);
          toast({ title: `已导入字体：${fileName}`, status: "success", duration: 2000 });
        } catch (error) {
          console.error("拖入字体失败:", error);
        }
      }
      return;
    }
    const images = paths.filter((path) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(path));
    if (images.length === 0) {
      toast({ title: "请拖入图片文件", status: "warning", duration: 2500 });
      return;
    }
    let added = 0;
    for (const path of images) {
      try {
        const raw = await invoke<string>("read_image_as_data_url", { path });
        const compressed = await compressBackgroundDataUrl(raw);
        if (addCustomBgImage(compressed)) added += 1;
      } catch (error) {
        console.error("拖入背景处理失败:", error);
      }
    }
    if (added > 0) {
      toast({ title: "已添加背景图片", description: `新增 ${added} 张`, status: "success", duration: 2000 });
    } else {
      toast({ title: "背景图片已达上限或格式不支持", status: "warning", duration: 2500 });
    }
  }, [addCustomBgImage, toast]);
  const { isDragging: bgDragging, dropProps: bgDropProps } = useFileDrop(handleBackgroundDrop);

  const handleVideoUpload = async () => {
    try {
      const filePath = await invoke<string | null>("pick_video_file");
      if (filePath) {
        const ext = filePath.split(".").pop()?.toLowerCase();
        const supportedFormats = ["mp4", "webm"];
        if (ext && !supportedFormats.includes(ext)) {
          toast({
            title: t("settings.appearanceSettings.unsupportedVideoFormat"),
            status: "warning",
            duration: 3000,
            isClosable: true,
          });
          return;
        }
        setDynamicBgVideo(filePath);
      }
    } catch (error) {
      console.error("选择视频文件失败:", error);
    }
  };

  const handleAddClick = () => {
    if (customBgImages.length >= MAX_CUSTOM_BG_IMAGES) {
      toast({
        title: t("settings.appearanceSettings.maxImagesReached") || "已达到背景图片数量上限",
        status: "warning",
        duration: 2000,
        isClosable: true,
      });
      return;
    }
    const input = document.getElementById("bg-upload-new") as HTMLInputElement;
    input?.click();
  };

  const handleVideoAddClick = () => {
    handleVideoUpload();
  };

  return (
    <Box {...bgDropProps}>
      <FileDropOverlay visible={bgDragging} hint="松开即可添加为自定义背景" />
      <Text fontSize="lg" fontWeight="bold" mb={6} color={titleColor}>
        {t("settings.appearanceSettings.title")}
      </Text>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.appearanceSettings.theme")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <HStack justify="space-between">
            <Text fontSize="sm" color={labelColor}>
              {t("settings.appearanceSettings.themeStyle")}
            </Text>
            <CustomSelect
              value={themeMode}
              onChange={handleThemeChange}
              options={themeOptions}
              width="140px"
            />
          </HStack>
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.appearanceSettings.font")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <VStack spacing={0} align="stretch">
            <HStack justify="space-between">
              <Box flex={1}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.appearanceSettings.fontLabel")}
                </Text>
                <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                  {t("settings.appearanceSettings.fontDesc")}
                </Text>
              </Box>
              <CustomSelect
                value={font}
                onChange={(val) => setFont(val)}
                options={fontOptions.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                }))}
                width="180px"
              />
            </HStack>
            <Divider />
            <HStack justify="space-between" py={2}>
              <Box flex={1}>
                <Text fontSize="sm" color={labelColor} fontWeight="medium">
                  {t("settings.appearanceSettings.importCustomFontLabel")}
                </Text>
                <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                  {t("settings.appearanceSettings.importCustomFontDesc")}
                </Text>
              </Box>
              <HStack spacing={2}>
                {importing && <Text fontSize="xs" color={subLabelColor}>{t("settings.appearanceSettings.importingFont")}</Text>}
                <LiquidGlassButton
                  size="xs"
                  variant="outline"
                  borderRadius="md"
                  leftIcon={<LuUpload size={12} />}
                  isLoading={importing}
                  onClick={() => {
                    const input = document.getElementById("custom-font-upload") as HTMLInputElement;
                    input?.click();
                  }}
                >
                  {t("settings.appearanceSettings.importFontButton")}
                </LiquidGlassButton>
              </HStack>
            </HStack>
            {fontOptions.filter(f => f.isCustom).length > 0 && (
              <>
                <Divider />
                {fontOptions.filter(f => f.isCustom).map((cf) => (
                  <HStack key={cf.value} justify="space-between" py={2}>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {cf.label}
                    </Text>
                    <HStack spacing={2}>
                      <Tooltip label={t("settings.appearanceSettings.removeFont")}>
                        <Box
                          w="24px"
                          h="24px"
                          borderRadius="md"
                          display="flex"
                          alignItems="center"
                          justifyContent="center"
                          cursor="pointer"
                          transition="all 0.2s"
                          _hover={{ bg: "rgba(255,0,0,0.1)" }}
                          onClick={() => removeCustomFont(cf.value)}
                        >
                          <LuX size={14} color="red" />
                        </Box>
                      </Tooltip>
                    </HStack>
                  </HStack>
                ))}
              </>
            )}
          </VStack>
        </LiquidGlassCard>
        <input
          id="custom-font-upload"
          type="file"
          accept=".ttf,.otf,.woff,.woff2"
          style={{ display: "none" }}
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) {
              try {
                await importCustomFont(file);
              } catch (err) {
                if (err instanceof Error && err.message === "DUPLICATE_FONT") {
                  toast({
                    title: t("settings.appearanceSettings.duplicateFont"),
                    status: "warning",
                    duration: 2000,
                    isClosable: true,
                  });
                } else {
                  toast({
                    title: t("settings.appearanceSettings.importFontFailed"),
                    status: "error",
                    duration: 2000,
                    isClosable: true,
                  });
                }
              }
            }
            e.target.value = "";
          }}
        />
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.appearanceSettings.liquidGlass")}
          <Badge
            ml={2}
            fontSize="0.6rem"
            colorScheme="purple"
            variant="subtle"
            px={2}
            py={0.5}
            borderRadius="full"
          >
            BETA
          </Badge>
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <HStack justify="space-between">
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.appearanceSettings.liquidGlassLabel")}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("settings.appearanceSettings.liquidGlassDesc")}
              </Text>
            </Box>
            <ThemeSwitch
              size="md"
              isChecked={liquidGlassEnabled}
              onChange={() => setLiquidGlassEnabled(!liquidGlassEnabled)}
            />
          </HStack>
          {liquidGlassEnabled && (
            <Box mt={4} pt={3} borderTop="1px solid" borderColor={cmvfa9bd6}>
              <HStack justify="space-between" mb={2}>
                <Text fontSize="sm" color={labelColor}>
                  {t("settings.appearanceSettings.liquidGlassModeLabel")}
                </Text>
                <CustomSelect
                  value={liquidGlassMode}
                  onChange={(val) => setLiquidGlassMode(val as "normal" | "real")}
                  width="160px"
                  options={[
                    // 取值仍保留 "normal"（已持久化，不改），显示名按需求叫「毛玻璃」
                    { value: "normal", label: t("settings.appearanceSettings.liquidGlassModeFrosted") },
                    { value: "real", label: t("settings.appearanceSettings.liquidGlassModeReal") },
                  ]}
                />
              </HStack>
              <Text fontSize="xs" color={subLabelColor} mt={1}>
                {liquidGlassMode === "real"
                  ? t("settings.appearanceSettings.liquidGlassModeRealDesc")
                  : t("settings.appearanceSettings.liquidGlassModeFrostedDesc")}
              </Text>
            </Box>
          )}
          {liquidGlassEnabled && liquidGlassMode === "normal" && (
            <Box mt={4} pt={3} borderTop="1px solid" borderColor={cmvfa9bd6}>
              <HStack justify="space-between" mb={2}>
                <Text fontSize="sm" color={labelColor}>
                  {t("settings.appearanceSettings.liquidGlassBlurLabel")}
                </Text>
                <Text fontSize="sm" color={getActiveColor()} fontWeight="bold">{liquidGlassBlur}</Text>
              </HStack>
              <Slider
                value={liquidGlassBlur}
                min={1}
                max={100}
                step={1}
                onChange={(val) => setLiquidGlassBlur(val)}
              >
                <SliderTrack bg={cmv6ce314}>
                  <SliderFilledTrack bg={getActiveColor()} />
                </SliderTrack>
                <SliderThumb />
              </Slider>
            </Box>
          )}
          {liquidGlassEnabled && (
            <Box mt={4} pt={3} borderTop="1px solid" borderColor={glassSectionBorder}>
              <HStack justify="space-between">
                <Box flex={1}>
                  <Text fontSize="sm" color={labelColor} fontWeight="medium">
                    {t("settings.appearanceSettings.islandLiquidGlassLabel")}
                  </Text>
                  <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                    {t("settings.appearanceSettings.islandLiquidGlassDesc")}
                  </Text>
                </Box>
                <ThemeSwitch
                  size="md"
                  isChecked={islandLiquidGlassEnabled}
                  onChange={() => setIslandLiquidGlassEnabled(!islandLiquidGlassEnabled)}
                />
              </HStack>
              {islandLiquidGlassEnabled && (
                <>
                  <HStack justify="space-between" mt={3}>
                    <Text fontSize="sm" color={labelColor}>
                      {t("settings.appearanceSettings.islandGlassModeLabel")}
                    </Text>
                    <CustomSelect
                      value={islandGlassMode}
                      onChange={(val) => setIslandGlassMode(val as "real" | "frosted")}
                      width="160px"
                      options={[
                        { value: "frosted", label: t("settings.appearanceSettings.islandGlassModeFrosted") },
                        { value: "real", label: t("settings.appearanceSettings.islandGlassModeReal") },
                      ]}
                    />
                  </HStack>
                  <Text fontSize="xs" color={subLabelColor} mt={1}>
                    {islandGlassMode === "real"
                      ? t("settings.appearanceSettings.islandGlassModeRealDesc")
                      : t("settings.appearanceSettings.islandGlassModeFrostedDesc")}
                  </Text>
                </>
              )}
            </Box>
          )}
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.appearanceSettings.jellyBounce")}
          <Badge
            ml={2}
            fontSize="0.6rem"
            colorScheme="pink"
            variant="subtle"
            px={2}
            py={0.5}
            borderRadius="full"
          >
            BETA
          </Badge>
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <HStack justify="space-between">
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.appearanceSettings.jellyBounceLabel")}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("settings.appearanceSettings.jellyBounceDesc")}
              </Text>
            </Box>
            <ThemeSwitch
              size="md"
              isChecked={jellyBounceEnabled}
              onChange={() => setJellyBounceEnabled(!jellyBounceEnabled)}
            />
          </HStack>
        </LiquidGlassCard>
      </Box>

      <ThemeColorSettings />

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.appearanceSettings.customBackground")}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm">
          <VStack spacing={4} align="stretch">
            <HStack justify="space-between">
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.appearanceSettings.customBackgroundLabel")}
              </Text>
              <ThemeSwitch
                size="md"
                isChecked={backgroundMode !== "none"}
                onChange={() => {
                  if (backgroundMode === "none") {
                    setBackgroundMode("image");
                  } else {
                    setBackgroundMode("none");
                  }
                }}
              />
            </HStack>

            {backgroundMode !== "none" && (
              <>
                <Divider borderColor={cardBorder} />

                <HStack spacing={2}>
                  <LiquidGlassCard
                    flex={1}
                    px={3}
                    py={2}
                    cursor="pointer"
                    onClick={() => setBackgroundMode("preset")}
                    border="1px solid"
                    borderColor={backgroundMode === "preset" ? getActiveColor() : "transparent"}
                    bg={backgroundMode === "preset" ? `${getActiveColor()}15` : "transparent"}
                  >
                    <Text
                      fontSize="sm"
                      color={backgroundMode === "preset" ? modeButtonActiveColor : labelColor}
                      textAlign="center"
                      fontWeight="medium"
                    >
                      {t("settings.appearanceSettings.presetBackground")}
                    </Text>
                  </LiquidGlassCard>
                  <LiquidGlassCard
                    flex={1}
                    px={3}
                    py={2}
                    cursor="pointer"
                    onClick={() => setBackgroundMode("image")}
                    border="1px solid"
                    borderColor={backgroundMode === "image" ? getActiveColor() : "transparent"}
                    bg={backgroundMode === "image" ? `${getActiveColor()}15` : "transparent"}
                  >
                    <Text
                      fontSize="sm"
                      color={backgroundMode === "image" ? modeButtonActiveColor : labelColor}
                      textAlign="center"
                      fontWeight="medium"
                    >
                      {t("settings.appearanceSettings.imageBackground")}
                    </Text>
                  </LiquidGlassCard>
                  <LiquidGlassCard
                    flex={1}
                    px={3}
                    py={2}
                    cursor="pointer"
                    onClick={() => setBackgroundMode("dynamic")}
                    border="1px solid"
                    borderColor={backgroundMode === "dynamic" ? getActiveColor() : "transparent"}
                    bg={backgroundMode === "dynamic" ? `${getActiveColor()}15` : "transparent"}
                  >
                    <Text
                      fontSize="sm"
                      color={backgroundMode === "dynamic" ? modeButtonActiveColor : labelColor}
                      textAlign="center"
                      fontWeight="medium"
                    >
                      {t("settings.appearanceSettings.dynamicBackground")}
                    </Text>
                  </LiquidGlassCard>
                  <LiquidGlassCard
                    flex={1}
                    px={3}
                    py={2}
                    cursor="pointer"
                    onClick={() => setBackgroundMode("mr")}
                    border="1px solid"
                    borderColor={backgroundMode === "mr" ? getActiveColor() : "transparent"}
                    bg={backgroundMode === "mr" ? `${getActiveColor()}15` : "transparent"}
                  >
                    <Text
                      fontSize="sm"
                      color={backgroundMode === "mr" ? modeButtonActiveColor : labelColor}
                      textAlign="center"
                      fontWeight="medium"
                    >
                      {t("settings.appearanceSettings.mrBackground")}
                    </Text>
                  </LiquidGlassCard>
                </HStack>

                {backgroundMode === "preset" && (
                  <>
                    <HStack justify="space-between" w="full">
                      <Box>
                        <Text fontSize="sm" color={labelColor} fontWeight="medium">
                          {t("settings.appearanceSettings.carouselLabel")}
                        </Text>
                        <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                          {t("settings.appearanceSettings.carouselDesc")}
                        </Text>
                      </Box>
                      <ThemeSwitch
                        size="md"
                        isChecked={carouselEnabled}
                        onChange={() => setCarouselEnabled(!carouselEnabled)}
                      />
                    </HStack>
                    <HStack spacing={2} justify="flex-end" flexWrap="wrap">
                      {presetBackgrounds.map((preset, index) => (
                        <Box
                          key={preset.id}
                          position="relative"
                          w="130px"
                          h="73px"
                          borderRadius="lg"
                          overflow="hidden"
                          border="2px solid"
                          borderColor={index === activePresetIndex ? activeSlotBorder : emptySlotBorder}
                          cursor="pointer"
                          onClick={() => setActivePresetIndex(index)}
                          transition="all 0.2s"
                          _hover={{ borderColor: activeSlotBorder, transform: "scale(1.02)" }}
                        >
                          <img
                            src={preset.path}
                            alt={preset.name}
                            style={{
                              width: "100%",
                              height: "100%",
                              objectFit: "cover",
                            }}
                          />
                          {index === activePresetIndex && (
                            <Box
                              position="absolute"
                              bottom={1}
                              left="50%"
                              transform="translateX(-50%)"
                              bg="blue.500"
                              borderRadius="full"
                              px={1.5}
                              py={0.5}
                            >
                              <LuCheck size={10} color="white" />
                            </Box>
                          )}
                        </Box>
                      ))}
                    </HStack>
                  </>
                )}

                {backgroundMode === "image" && (
                  <HStack spacing={2} justify="flex-end" flexWrap="wrap">
                    {Array.from(
                      {
                        length: Math.max(
                          3,
                          Math.min(MAX_CUSTOM_BG_IMAGES, customBgImages.length + 1)
                        ),
                      },
                      (_, index) => (

                      <Box
                        key={index}
                        position="relative"
                        w="160px"
                        h="90px"
                        borderRadius="lg"
                        overflow="hidden"
                        border="2px solid"
                        borderColor={
                          customBgImages[index]
                            ? index === activeBgIndex
                              ? activeSlotBorder
                              : cardBorder
                            : emptySlotBorder
                        }
                        cursor={customBgImages[index] ? "pointer" : "default"}
                        onClick={() => {
                          if (customBgImages[index]) {
                            setActiveBgIndex(index);
                          }
                        }}
                        transition="all 0.2s"
                        _hover={
                          customBgImages[index]
                            ? { borderColor: activeSlotBorder, transform: "scale(1.02)" }
                            : {}
                        }
                      >
                        {customBgImages[index] ? (
                          <>
                            <img
                              src={customBgImages[index]}
                              alt={`Background ${index + 1}`}
                              style={{
                                width: "100%",
                                height: "100%",
                                objectFit: "cover",
                              }}
                            />
                            <Box
                              position="absolute"
                              top={1}
                              right={1}
                              onClick={(e) => {
                                e.stopPropagation();
                                removeCustomBgImage(index);
                              }}
                              bg="blackAlpha.600"
                              borderRadius="full"
                              p={0.5}
                              cursor="pointer"
                              _hover={{ bg: "blackAlpha.800" }}
                              transition="all 0.2s"
                            >
                              <LuX size={12} color="white" />
                            </Box>
                            {index === activeBgIndex && (
                              <Box
                                position="absolute"
                                bottom={1}
                                left="50%"
                                transform="translateX(-50%)"
                                bg="blue.500"
                                borderRadius="full"
                                px={1.5}
                                py={0.5}
                              >
                                <LuCheck size={10} color="white" />
                              </Box>
                            )}
                          </>
                        ) : (
                          <Flex
                            w="100%"
                            h="100%"
                            bg={emptySlotBg}
                            align="center"
                            justify="center"
                            cursor="pointer"
                            onClick={handleAddClick}
                            _hover={{ bg: swatchHoverBg }}
                            transition="all 0.2s"
                          >
                            <LuUpload size={18} color={subLabelColor} />
                          </Flex>
                        )}
                      </Box>
                    ))}
                    <input
                      id="bg-upload-new"
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={handleImageUpload}
                    />
                  </HStack>
                )}

                {backgroundMode === "dynamic" && (
                  <HStack spacing={2} justify="flex-end">
                    <Box
                      position="relative"
                      w="160px"
                      h="90px"
                      borderRadius="lg"
                      overflow="hidden"
                      border="2px solid"
                      borderColor={dynamicBgVideo ? activeSlotBorder : emptySlotBorder}
                    >
                      {dynamicBgVideo ? (
                        <>
                          <video
                            src={videoPreviewSrc!}
                            style={{
                              width: "100%",
                              height: "100%",
                              objectFit: "cover",
                            }}
                            muted
                            loop
                            autoPlay
                          />
                          <Box
                            position="absolute"
                            top={1}
                            right={1}
                            onClick={() => setDynamicBgVideo(null)}
                            bg="blackAlpha.600"
                            borderRadius="full"
                            p={0.5}
                            cursor="pointer"
                            _hover={{ bg: "blackAlpha.800" }}
                            transition="all 0.2s"
                          >
                            <LuX size={12} color="white" />
                          </Box>
                        </>
                      ) : (
                        <Flex
                          w="100%"
                          h="100%"
                          bg={emptySlotBg}
                          align="center"
                          justify="center"
                          cursor="pointer"
                          onClick={handleVideoAddClick}
                          _hover={{ bg: swatchHoverBg }}
                          transition="all 0.2s"
                          flexDirection="column"
                          gap={1}
                        >
                          <LuUpload size={20} color={subLabelColor} />
                          <Text fontSize="xs" color={subLabelColor}>
                            {t("settings.appearanceSettings.uploadVideo")}
                          </Text>
                        </Flex>
                      )}
                    </Box>
                  </HStack>
                )}

                {backgroundMode === "mr" && (
                  <VStack spacing={3} align="stretch">
                    <LiquidGlassCard px={4} py={3}>
                      <HStack spacing={3}>
                        <Box
                          w="160px"
                          h="90px"
                          borderRadius="lg"
                          overflow="hidden"
                          flexShrink={0}
                          position="relative"
                        >
                          <img
                            src="/logo/MR.webp"
                            alt="MR"
                            style={{
                              width: "100%",
                              height: "100%",
                              objectFit: "cover",
                              display: "block",
                            }}
                          />
                        </Box>
                        <Box flex={1}>
                          <Text fontSize="sm" color={labelColor} fontWeight="medium">
                            {t("settings.appearanceSettings.mrBackground")}
                          </Text>
                          <Text fontSize="xs" color={subLabelColor} mt={1}>
                            {t("settings.appearanceSettings.mrBackgroundDesc")}
                          </Text>
                        </Box>
                      </HStack>
                    </LiquidGlassCard>

                    <LiquidGlassCard px={4} py={3}>
                      <VStack spacing={3} align="stretch">
                        <HStack spacing={3}>
                          <Box
                            as="button"
                            flex={1}
                            px={3}
                            py={2}
                            borderRadius="lg"
                            border="2px solid"
                            borderColor={mrColorMode === "theme" ? getActiveColor() : cardBorder}
                            bg={mrColorMode === "theme" ? `${getActiveColor()}15` : "transparent"}
                            onClick={() => setMrColorMode("theme")}
                            textAlign="center"
                            cursor="pointer"
                            transition="all 0.2s"
                            _hover={{ borderColor: getActiveColor() }}
                          >
                            <Text fontSize="sm" fontWeight="medium" color={labelColor}>
                              {t("settings.appearanceSettings.mrColorTheme")}
                            </Text>
                            <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                              {t("settings.appearanceSettings.mrColorThemeDesc")}
                            </Text>
                          </Box>
                          <Box
                            as="button"
                            flex={1}
                            px={3}
                            py={2}
                            borderRadius="lg"
                            border="2px solid"
                            borderColor={mrColorMode === "custom" ? getActiveColor() : cardBorder}
                            bg={mrColorMode === "custom" ? `${getActiveColor()}15` : "transparent"}
                            onClick={() => setMrColorMode("custom")}
                            textAlign="center"
                            cursor="pointer"
                            transition="all 0.2s"
                            _hover={{ borderColor: getActiveColor() }}
                          >
                            <Text fontSize="sm" fontWeight="medium" color={labelColor}>
                              {t("settings.appearanceSettings.mrColorCustom")}
                            </Text>
                            <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                              {t("settings.appearanceSettings.mrColorCustomDesc")}
                            </Text>
                          </Box>
                        </HStack>
                        {mrColorMode === "custom" && (
                          <HStack justify="flex-end">
                            <CustomColorPicker color={mrCustomColor} onChange={setMrCustomColor} />
                          </HStack>
                        )}
                      </VStack>
                    </LiquidGlassCard>
                  </VStack>
                )}
              </>
            )}

            <Divider borderColor={cardBorder} />
            <HStack justify="space-between">
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("settings.appearanceSettings.backgroundBlurLabel")}
              </Text>
              <Text fontSize="sm" color={getActiveColor()} fontWeight="bold">{backgroundBlur}px</Text>
            </HStack>
            <Slider
              value={backgroundBlur}
              min={0}
              max={30}
              step={1}
              onChange={(val) => setBackgroundBlur(val)}
            >
              <SliderTrack bg={cmv6ce314}>
                <SliderFilledTrack bg={getActiveColor()} />
              </SliderTrack>
              <SliderThumb />
            </Slider>
            <Text fontSize="xs" color={subLabelColor}>
              {t("settings.appearanceSettings.backgroundBlurHint")}
            </Text>
          </VStack>
        </LiquidGlassCard>
      </Box>
    </Box>
  );
}


function NetworkSettings() {
  const { t } = useTranslation();
  const titleColor = useColorModeValue("gray.800", "#ffffff");
  const labelColor = useColorModeValue("gray.700", "#ffffff");
  const subLabelColor = useColorModeValue("gray.500", "#ffffff");
  const inputBg = useColorModeValue("white", "#1a1a1a");
  const inputBorder = useColorModeValue("gray.200", "#333333");
  // 服务器图标底色：必须在组件顶层取。useColorModeValue 内部是 useContext，
  // 写进 `allServers.map()` 里会让 Hook 数量随服务器条数变化，
  // 只要用户添加过自定义 DNS 服务器，渲染即抛 "Rendered more hooks..." 整页崩溃。
  const serverIconBg = useColorModeValue("gray.50", "#1a1a1a");

  const presetServers = [
    { id: "baidu", url: "https://www.baidu.com/img/flexible/logo/pc/result.png" },
    { id: "gitcode", url: "https://gitcode.com/favicon.ico" },
    { id: "github", url: "https://github.githubassets.com/favicons/favicon-dark.svg" },
    { id: "qq", url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%2312B7F5'/%3E%3Ctext x='16' y='22' text-anchor='middle' fill='white' font-size='14' font-weight='bold' font-family='Arial,sans-serif'%3EQQ%3C/text%3E%3C/svg%3E" },
    { id: "aliyun", url: "https://img.alicdn.com/tfs/TB1_ZXuNcfpK1RjSZFOXXa6nFXa-32-32.ico" },
    { id: "wangyi", url: "https://www.163.com/favicon.ico" },
    { id: "bilibili", url: "https://www.bilibili.com/favicon.ico" },
    { id: "douyin", url: "https://www.douyin.com/favicon.ico" },
    { id: "jd", url: "https://www.jd.com/favicon.ico" },
    { id: "zhihu", url: "https://www.zhihu.com/favicon.ico" },
  ];

  const CUSTOM_SERVERS_KEY = "neobox_network_custom_servers";
  const [customServers, setCustomServers] = useState<{ id: string; hostname: string; url: string }[]>(() => {
    try {
      const saved = localStorage.getItem(CUSTOM_SERVERS_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  const [newServerInput, setNewServerInput] = useState("");

  const allServers: { id: string; url: string; hostname?: string }[] = useMemo(
    () => [...presetServers, ...customServers],
    [customServers],
  );

  const [latencies, setLatencies] = useState<Record<string, number | null>>({});
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [testingAll, setTestingAll] = useState(false);
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({});

  const testLatency = async (serverId: string, serverUrl: string) => {
    setTesting((prev) => ({ ...prev, [serverId]: true }));
    const startTime = performance.now();
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      await fetch(serverUrl, {
        mode: "no-cors",
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      const endTime = performance.now();
      const latency = Math.round(endTime - startTime);
      setLatencies((prev) => ({ ...prev, [serverId]: latency }));
    } catch {
      const endTime = performance.now();
      const elapsed = Math.round(endTime - startTime);
      if (elapsed >= 5000) {
        setLatencies((prev) => ({ ...prev, [serverId]: -1 }));
      } else {
        setLatencies((prev) => ({ ...prev, [serverId]: -2 }));
      }
    } finally {
      setTesting((prev) => ({ ...prev, [serverId]: false }));
    }
  };

  const testAll = async () => {
    setTestingAll(true);
    const promises = allServers.map((server) =>
      testLatency(server.id, server.url)
    );
    await Promise.all(promises);
    setTestingAll(false);
  };

  const getLatencyColor = (latency: number | null | undefined): string => {
    if (latency === undefined || latency === null) return subLabelColor;
    if (latency < 0) return "#e53e3e";
    if (latency < 100) return "#38a169";
    if (latency < 300) return "#d69e2e";
    return "#e53e3e";
  };

  const getLatencyText = (latency: number | null | undefined): string => {
    if (latency === undefined || latency === null) return "--";
    if (latency === -1) return t("settings.networkSettings.timeout");
    if (latency === -2) return t("settings.networkSettings.unreachable");
    return `${latency} ms`;
  };

  const addCustomServer = () => {
    const hostname = newServerInput.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!hostname) return;
    const newServer = {
      id: `custom-${Date.now()}`,
      hostname,
      url: `https://${hostname}/favicon.ico`,
    };
    const updated = [...customServers, newServer];
    setCustomServers(updated);
    localStorage.setItem(CUSTOM_SERVERS_KEY, JSON.stringify(updated));
    setNewServerInput("");
  };

  const removeCustomServer = (id: string) => {
    const updated = customServers.filter((s) => s.id !== id);
    setCustomServers(updated);
    localStorage.setItem(CUSTOM_SERVERS_KEY, JSON.stringify(updated));
    setLatencies((prev) => { const n = { ...prev }; delete n[id]; return n; });
  };

  const handleInputKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") addCustomServer();
  };

  return (
    <Box>
      <HStack mb={6} justify="space-between" align="center">
        <Box>
          <Text fontSize="lg" fontWeight="bold" color={titleColor}>
            {t("settings.networkSettings.title")}
          </Text>
          <Text fontSize="sm" color={subLabelColor} mt={1}>
            {t("settings.networkSettings.description")}
          </Text>
        </Box>
        <LiquidGlassButton
          size="sm"
          variant="solid"
          borderRadius="lg"
          onClick={testAll}
          isDisabled={testingAll}
          leftIcon={testingAll ? <LuRefreshCw className="animate-spin" size={14} /> : <LuGlobe size={14} />}
        >
          {testingAll ? t("settings.networkSettings.testingAll") : t("settings.networkSettings.testAll")}
        </LiquidGlassButton>
      </HStack>

      {/* 自定义服务器添加 */}
      <Box mb={5}>
        <HStack spacing={2}>
          <Input
            value={newServerInput}
            onChange={(e) => setNewServerInput(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t("settings.networkSettings.customServerPlaceholder")}
            size="sm"
            bg={inputBg}
            border="1px solid"
            borderColor={inputBorder}
            borderRadius="md"
            fontSize="sm"
            flex={1}
          />
          <LiquidGlassButton
            size="sm"
            variant="solid"
            borderRadius="md"
            onClick={addCustomServer}
            isDisabled={!newServerInput.trim()}
            leftIcon={<LuPlus size={14} />}
          >
            {t("settings.networkSettings.addServer")}
          </LiquidGlassButton>
        </HStack>
      </Box>

      <Box>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("settings.networkSettings.latency")}
        </Text>
        <VStack spacing={3} align="stretch">
          {allServers.map((server) => {
            const latency = latencies[server.id];
            const isTesting = testing[server.id];
            const latencyColor = getLatencyColor(latency);
            const isCustom = server.id.startsWith("custom-");

            return (
              <LiquidGlassCard key={server.id} px={4} py={3} boxShadow="sm">
                <HStack justify="space-between" align="center">
                  <HStack spacing={3}>
                    <Box
                      w="32px"
                      h="32px"
                      borderRadius="md"
                      overflow="hidden"
                      flexShrink={0}
                      bg={serverIconBg}
                      display="flex"
                      alignItems="center"
                      justifyContent="center"
                      position="relative"
                    >
                      {isCustom ? (
                        <Text fontSize="sm" fontWeight="bold" color={subLabelColor}>
                          {(server.hostname || "?").charAt(0).toUpperCase()}
                        </Text>
                      ) : !imgErrors[server.id] ? (
                        <img
                          src={server.url}
                          alt=""
                          style={{ width: "20px", height: "20px", objectFit: "contain" }}
                          onError={() => {
                            setImgErrors((prev) => ({ ...prev, [server.id]: true }));
                          }}
                        />
                      ) : (
                        <Text fontSize="sm" fontWeight="bold" color={subLabelColor}>
                          {t(`settings.networkSettings.servers.${server.id}`, "").charAt(0) || "?"}
                        </Text>
                      )}
                    </Box>
                    <Text fontSize="sm" color={labelColor} fontWeight="medium">
                      {isCustom ? (server.hostname || "") : t(`settings.networkSettings.servers.${server.id}`)}
                    </Text>
                    {isCustom && (
                      <IconButton
                        aria-label={t("settings.networkSettings.remove")}
                        icon={<LuTrash2 size={13} />}
                        size="xs"
                        variant="ghost"
                        color={subLabelColor}
                        _hover={{ color: "#e53e3e" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeCustomServer(server.id);
                        }}
                      />
                    )}
                  </HStack>
                  <HStack spacing={3}>
                    <Text
                      fontSize="sm"
                      fontWeight="bold"
                      color={latencyColor}
                      minW="60px"
                      textAlign="right"
                    >
                      {getLatencyText(latency)}
                    </Text>
                    <LiquidGlassButton
                      size="xs"
                      variant="outline"
                      borderRadius="md"
                      onClick={() => testLatency(server.id, server.url)}
                      isDisabled={isTesting || testingAll}
                    >
                      {isTesting ? t("settings.networkSettings.testing") : t("settings.networkSettings.testButton")}
                    </LiquidGlassButton>
                  </HStack>
                </HStack>
              </LiquidGlassCard>
            );
          })}
        </VStack>
      </Box>
    </Box>
  );
 }

function AboutSettings() {
  // 提升到组件顶层：useColorModeValue 内部是 useContext，
  // 在条件分支/map 回调里调用会让 Hook 数量随渲染变化 → React 崩溃。
  const cmv048128 = useColorModeValue("#1a202c", "#ffffff");
  const cmv9b3ca8 = useColorModeValue("gray.400", "#6b7280");
  const { t } = useTranslation();
  const toast = useDynamicIsland("settings");
  const { getActiveColor } = useThemeColor();
  const titleColor = useColorModeValue("gray.800", "#ffffff");
  const labelColor = useColorModeValue("gray.700", "#ffffff");
  const subLabelColor = useColorModeValue("gray.500", "#ffffff");
  const arrowColor = useColorModeValue("gray.400", "#6b7280");
  const changelogScrollColor = getActiveColor();
  // 卡片图标底色（浅色/深色适配）
  const iconBg = useColorModeValue("#f1f2f4", "#262626");

  // ── 管理员权限状态 ──
  // NeoBox 默认以普通权限运行：管理员进程受 UIPI 限制，会导致输入法
  // 无法在窗口内切换中英文。需要 MFT 整盘搜索 / SMART / 驱动服务时，
  // 由用户在这里主动提权重启。
  const [isElevated, setIsElevated] = useState(false);
  const [elevationBusy, setElevationBusy] = useState(false);
  useEffect(() => {
    invoke<boolean>("is_running_elevated")
      .then((v) => setIsElevated(!!v))
      .catch(() => setIsElevated(false));
  }, []);

  const handleRestartAsAdmin = useCallback(async () => {
    setElevationBusy(true);
    try {
      await invoke("restart_as_admin");
      // 后端会在提权实例启动后退出当前进程，这里不需要额外处理
    } catch (e) {
      setElevationBusy(false);
      toast({
        title: String(e),
        status: "error",
        duration: 4000,
        isClosable: true,
      });
    }
  }, [toast]);

  // 作者与仓库信息（Bobliu 维护分支）
  const AUTHOR_NAME = "Bobliu";
  const AUTHOR_GITHUB = "https://github.com/bobliu0121";
  const REPO_URL = "https://github.com/bobliu0121/neobox";
  const GITEE_REPO_URL = "https://gitee.com/bobliu0121/neobox";
  const FEEDBACK_URL = "https://github.com/bobliu0121/neobox/issues";
  const AUTHOR_QQ = "3954720009";
  // 原作者与原始仓库
  const ORIGIN_AUTHOR_NAME = "MuLiuSaMa";
  const ORIGIN_REPO_URL = "https://github.com/MuLiuSaMa/NexBox";
  // 音乐模块功能移植/改编自 cloudy（AGPL-3.0）
  const CLOUDY_REPO_URL = "https://github.com/nya-owo/cloudy";
  const acknowledgements = [
    {
      key: "nexbox",
      title: "NexBox",
      subtitle: "MuLiuSaMa · github.com/MuLiuSaMa/NexBox · GPL-3.0",
      desc: t("settings.aboutSettings.ackNexboxDesc"),
      url: ORIGIN_REPO_URL,
      icon: <LuGitFork size={20} />,
    },
    {
      key: "cloudy",
      title: "cloudy",
      subtitle: "nya-owo · github.com/nya-owo/cloudy · AGPL-3.0",
      desc: t("settings.aboutSettings.ackCloudyDesc"),
      url: CLOUDY_REPO_URL,
      icon: <LuCloud size={20} />,
    },
    {
      key: "zm",
      title: "幻梦桌面 LivePaper (zm)",
      subtitle: "defeatedperson · github.com/defeatedperson/zm · Apache-2.0",
      desc: t("settings.aboutSettings.ackZmDesc"),
      url: "https://github.com/defeatedperson/zm",
      icon: <LuMonitorPlay size={20} />,
    },
  ];
  // 「查看协议」弹窗：展示第三方 / 原始项目许可全文与说明
  // full: NeoBox 完整协议（GPL-3.0 + 第三方说明）/ nexbox: GPL-3.0（原始项目）/
  // zm: Apache-2.0 / cloudy: AGPL-3.0
  const [licenseModal, setLicenseModal] = useState<"full" | "nexbox" | "zm" | "cloudy" | null>(null);
  const licenseModalInfo =
    licenseModal === "full"
      ? {
          title: t("settings.aboutSettings.licenseTitleNeoboxFull"),
          desc: t("settings.aboutSettings.neoboxLicenseDesc"),
          text: neoboxLicenseText,
        }
      : licenseModal === "nexbox"
      ? {
          title: t("settings.aboutSettings.licenseTitleNexbox"),
          desc: t("settings.aboutSettings.ackNexboxDesc"),
          text: gplLicenseText,
        }
      : licenseModal === "cloudy"
      ? {
          title: t("settings.aboutSettings.licenseTitleCloudy"),
          desc: t("settings.aboutSettings.ackCloudyDesc"),
          text: agplLicenseText,
        }
      : licenseModal === "zm"
      ? {
          title: t("settings.aboutSettings.licenseTitle"),
          desc: t("settings.aboutSettings.ackZmDesc"),
          text: apacheLicenseText,
        }
      : null;

  // ⚠️ 版本号必须运行时从 Tauri 读取，不能硬编码。
  // 这里曾写死 "1.2.1"，导致「关于」页永远显示 1.2.1，
  // 与 package.json / tauri.conf.json / Cargo.toml 的实际版本脱节
  // （发版时改了配置文件却忘了改这一行，用户就会看到错误的版本）。
  // getVersion() 读的是 tauri.conf.json 的 version，即打包进 exe 的真实版本。
  const [currentVersion, setCurrentVersion] = useState("");

  // 从 Tauri 读真实版本（源为 tauri.conf.json 的 version，即打包进 exe 的版本）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const v = await getVersion();
        if (!cancelled && v) setCurrentVersion(v);
      } catch (e) {
        // 拿不到就回退到包版本，至少不会显示空白
        console.error("读取应用版本失败:", e);
        if (!cancelled) setCurrentVersion("1.5.1");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const [currentRelease, setCurrentRelease] = useState<ReleaseInfo | null>(null);
  const [isLoadingChangelog, setIsLoadingChangelog] = useState(true);

  const {
    hasUpdate,
    isChecking,
    isDownloading,
    downloadProgress,
    isDownloadComplete,
    handleCheckUpdate,
    openModal,
    updateSource,
  } = useUpdate();

  useEffect(() => {
    // 版本号现在是异步从 Tauri 读取的：未拿到之前不要发起请求，
    // 否则会去拉 "v"（空版本）导致 changelog 取错或失败。
    if (!currentVersion) return;
    let cancelled = false;
    const fetchCurrentRelease = async () => {
      try {
        setIsLoadingChangelog(true);
        const release = await fetchReleaseByTag(`v${currentVersion}`, updateSource);
        if (cancelled) return;
        if (release) {
          setCurrentRelease(release);
        } else {
          // 尝试不带 v 前缀
          const releaseWithoutV = await fetchReleaseByTag(currentVersion, updateSource);
          if (!cancelled) setCurrentRelease(releaseWithoutV);
        }
      } catch (error) {
        console.error("Failed to fetch current release:", error);
      } finally {
        if (!cancelled) setIsLoadingChangelog(false);
      }
    };

    void fetchCurrentRelease();
    return () => {
      cancelled = true;
    };
  }, [currentVersion, updateSource]);

  const handleOpenLink = async (url: string) => {
    console.log("[AboutSettings] handleOpenLink:", url);
    // 第一层：Rust 端 ShellExecuteW 系统浏览器打开（最可靠）
    try {
      await invoke("open_system_browser", { url });
      console.log("[AboutSettings] open_system_browser ok");
      return;
    } catch (error) {
      console.error("[AboutSettings] open_system_browser failed:", error);
    }
    // 第二层：plugin-opener 打开
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
      console.log("[AboutSettings] openUrl ok");
      return;
    } catch (error) {
      console.error("[AboutSettings] openUrl failed:", error);
    }
    // 第三层：window.open 兜底
    try {
      window.open(url, "_blank");
    } catch (fallbackError) {
      console.error("[AboutSettings] window.open failed:", fallbackError);
    }
  };

  // 关于页顶部品牌图彩蛋：连点 5 次跳转到指定视频，每次点击在灵动岛显示进度
  const eggClicksRef = useRef(0);
  const handleBrandEggClick = useCallback(() => {
    const next = eggClicksRef.current + 1;
    if (next >= 5) {
      eggClicksRef.current = 0;
      toast({
        title: "彩蛋已触发",
        description: "正在打开神秘链接…",
        status: "success",
        iconKey: "sparkles",
        duration: 3000,
      });
      void handleOpenLink("https://www.bilibili.com/video/BV1GJ411x7h7/");
      return;
    }
    eggClicksRef.current = next;
    toast({
      title: `彩蛋 ${next}/5`,
      description: "正在触发彩蛋，继续点击顶部品牌图",
      status: "info",
      iconKey: "sparkles",
      duration: 1400,
    });
  }, [toast]);

  // 版本卡片点击：有更新时打开更新弹窗，无更新时重新检查；下载中/待安装交给卡片底部按钮
  const handleVersionClick = () => {
    if (isDownloading || isDownloadComplete) return;
    if (hasUpdate) openModal();
    else handleCheckUpdate();
  };

  const aboutLinks = [
    {
      key: "authorGithub",
      title: t("settings.aboutSettings.authorGithub"),
      subtitle: "github.com/bobliu0121",
      url: AUTHOR_GITHUB,
      icon: <LuGithub size={20} />,
    },
    {
      key: "repo",
      title: t("settings.aboutSettings.repo"),
      subtitle: "bobliu0121/neobox",
      url: REPO_URL,
      icon: <LuGitFork size={20} />,
    },
    {
      key: "giteeRepo",
      title: t("settings.aboutSettings.giteeRepo"),
      subtitle: "gitee.com/bobliu0121/neobox",
      url: GITEE_REPO_URL,
      icon: <LuGitBranch size={20} />,
    },
    {
      key: "qq",
      title: t("settings.aboutSettings.authorQQ"),
      subtitle: AUTHOR_QQ,
      url: `https://wpa.qq.com/msgrd?v=3&uin=${AUTHOR_QQ}&site=qq&menu=yes`,
      icon: <LuMessageCircle size={20} />,
    },
  ];

  return (
    <Box>
      <Text fontSize="lg" fontWeight="bold" mb={6} color={titleColor}>
        {t("settings.aboutSettings.title")}
      </Text>

      {/* 品牌展示：关于页顶部的图标 + 字标（连点 5 次触发彩蛋） */}
      <LiquidGlassCard
        p={4}
        boxShadow="sm"
        mb={4}
        cursor="pointer"
        userSelect="none"
        title="NeoBox"
        onClick={handleBrandEggClick}
      >
        <HStack spacing={5} justify="center" align="center" flexWrap="wrap">
          <Image
            src="/about/about1.webp"
            alt="NeoBox"
            boxSize={{ base: "84px", md: "104px" }}
            objectFit="contain"
            draggable={false}
          />
          <Image
            src="/about/about2.webp"
            alt="NeoBox"
            h={{ base: "42px", md: "58px" }}
            maxW="340px"
            objectFit="contain"
            draggable={false}
          />
        </HStack>
      </LiquidGlassCard>

      {/* 作者信息：维护者 + 原作者 并排 */}
      <HStack spacing={4} align="stretch" mb={4} flexWrap="wrap">
        {/* 维护者 */}
        <LiquidGlassCard p={5} flex="1" minW="240px" flexBasis="320px">
          <HStack spacing={4} align="center">
            <Image
              src="/author/bobliu.webp"
              alt={AUTHOR_NAME}
              boxSize="76px"
              borderRadius="full"
              objectFit="cover"
              border="2px solid"
              borderColor={getActiveColor()}
              flexShrink={0}
            />
            <VStack spacing={1} align="start" flex={1}>
              <Text fontSize="xl" fontWeight="bold" color={titleColor}>
                {AUTHOR_NAME}
              </Text>
              <Text fontSize="sm" color={subLabelColor}>
                {t("settings.aboutSettings.authorRole")}
              </Text>
              <Text fontSize="xs" color={subLabelColor}>
                NeoBox v{currentVersion}
              </Text>
            </VStack>
          </HStack>
        </LiquidGlassCard>

        {/* 原作者：点击跳转原始仓库 */}
        <LiquidGlassCard
          p={5}
          flex="1"
          minW="240px"
          flexBasis="320px"
          cursor="pointer"
          transition="border-color 0.2s"
          _hover={{ borderColor: getActiveColor() }}
          onClick={() => handleOpenLink(ORIGIN_REPO_URL)}
        >
          <HStack spacing={4} align="center">
            <Image
              src="/author/origin.png"
              alt={ORIGIN_AUTHOR_NAME}
              boxSize="76px"
              borderRadius="full"
              objectFit="cover"
              border="2px solid"
              borderColor={getActiveColor()}
              flexShrink={0}
            />
            <VStack spacing={1} align="start" flex={1}>
              <Text fontSize="xl" fontWeight="bold" color={titleColor}>
                {ORIGIN_AUTHOR_NAME}
              </Text>
              <Text fontSize="sm" color={subLabelColor}>
                {t("settings.aboutSettings.originAuthorRole")}
              </Text>
              <Text fontSize="xs" color={subLabelColor} noOfLines={1}>
                github.com/MuLiuSaMa/NexBox
              </Text>
            </VStack>
          </HStack>
        </LiquidGlassCard>
      </HStack>

      {/* 第一行：版本号（含更新状态） + 问题反馈 */}
      <HStack spacing={4} align="stretch" flexWrap="wrap" mb={4}>

        {/* 版本号：主标题为版本号，副标题展示更新状态（商店版由微软商店推送更新，不提供检查更新/下载安装） */}
        <LiquidGlassCard
          className="no-bounce"
          role="group"
          p={5}
          flex="1"
          minW="200px"
          cursor={IS_STORE_BUILD || isDownloading || isDownloadComplete ? "default" : "pointer"}
          onClick={IS_STORE_BUILD ? undefined : handleVersionClick}
          tabIndex={0}
          transition="border-color 0.2s"
          _hover={IS_STORE_BUILD ? undefined : { borderColor: getActiveColor() }}
          _focusVisible={{
            boxShadow: `0 0 0 2px ${getActiveColor()}`,
            outline: "none",
          }}
        >
          <HStack spacing={4}>
            <Box
              w="42px"
              h="42px"
              borderRadius="lg"
              bg={iconBg}
              display="flex"
              alignItems="center"
              justifyContent="center"
              flexShrink={0}
            >
              {IS_STORE_BUILD ? (
                <LuInfo size={22} color={cmv048128} />
              ) : isChecking ? (
                <LuRefreshCw className="animate-spin" size={22} color={cmv048128} />
              ) : hasUpdate ? (
                <LuDownload size={22} color={cmv048128} />
              ) : (
                <LuCheck size={22} color={cmv048128} />
              )}
            </Box>
            <VStack spacing={1} align="start" flex={1}>
              <Text fontSize="md" fontWeight="bold" color={labelColor} noOfLines={1}>
                v{currentVersion}
              </Text>
              <Text fontSize="sm" color={subLabelColor} noOfLines={1}>
                {IS_STORE_BUILD
                  ? t("settings.aboutSettings.storeVersion")
                  : isChecking
                    ? `${t("settings.aboutSettings.check")}...`
                    : hasUpdate
                      ? t("settings.aboutSettings.newVersion")
                      : t("settings.aboutSettings.noUpdate")}
              </Text>
            </VStack>
            {!IS_STORE_BUILD && (
              <Box color={cmv9b3ca8} _groupHover={{ color: getActiveColor() }}>
                <Text fontSize="xl" lineHeight="1">›</Text>
              </Box>
            )}
          </HStack>
          {!IS_STORE_BUILD &&
          ((isDownloading && !isDownloadComplete) || isDownloadComplete) ? (
            <Box mt={3}>
              {isDownloading && !isDownloadComplete ? (
                <LiquidGlassButton
                  size="xs"
                  variant="solid"
                  borderRadius="lg"
                  colorScheme="teal"
                  fontVariantNumeric="tabular-nums"
                  w="full"
                  onClick={(e) => {
                    e.stopPropagation();
                    openModal();
                  }}
                  leftIcon={<LuDownload size={12} />}
                >
                  {t("settings.aboutSettings.downloadingWithProgress", {
                    progress: Math.round(downloadProgress),
                  })}
                </LiquidGlassButton>
              ) : (
                <LiquidGlassButton
                  size="xs"
                  variant="solid"
                  borderRadius="lg"
                  colorScheme="green"
                  w="full"
                  onClick={(e) => {
                    e.stopPropagation();
                    openModal();
                  }}
                  leftIcon={<LuRefreshCw size={12} />}
                >
                  {t("settings.aboutSettings.pendingInstall")}
                </LiquidGlassButton>
              )}
            </Box>
          ) : null}
        </LiquidGlassCard>

        {/* 问题反馈 */}
        <LiquidGlassCard
          className="no-bounce"
          role="group"
          p={5}
          flex="1"
          minW="200px"
          cursor="pointer"
          onClick={() => handleOpenLink(FEEDBACK_URL)}
          tabIndex={0}
          transition="border-color 0.2s"
          _hover={{ borderColor: getActiveColor() }}
          _focusVisible={{
            boxShadow: `0 0 0 2px ${getActiveColor()}`,
            outline: "none",
          }}
        >
          <HStack spacing={4}>
            <Box
              w="42px"
              h="42px"
              borderRadius="lg"
              bg={iconBg}
              display="flex"
              alignItems="center"
              justifyContent="center"
              flexShrink={0}
            >
              <LuBug size={20} color={cmv048128} />
            </Box>
            <VStack spacing={1} align="start" flex={1}>
              <Text fontSize="md" fontWeight="bold" color={labelColor} noOfLines={1}>
                {t("settings.aboutSettings.feedbackTitle")}
              </Text>
              <Text fontSize="sm" color={subLabelColor} noOfLines={1}>
                github.com/bobliu0121/neobox/issues
              </Text>
            </VStack>
            <Box color={cmv9b3ca8} _groupHover={{ color: getActiveColor() }}>
              <Text fontSize="xl" lineHeight="1">›</Text>
            </Box>
          </HStack>
        </LiquidGlassCard>

        {/* ── 管理员权限 ──
            默认以普通权限运行：管理员进程受 UIPI 限制，会让输入法无法在本窗口
            内切换中英文。需要 MFT 整盘搜索 / SMART / 驱动服务时才主动提权。 */}
        <LiquidGlassCard p={4}>
          <HStack spacing={4}>
            <Box
              w="42px"
              h="42px"
              borderRadius="lg"
              bg={iconBg}
              display="flex"
              alignItems="center"
              justifyContent="center"
              flexShrink={0}
            >
              <LuShieldCheck size={20} color={cmv048128} />
            </Box>
            <VStack spacing={1} align="start" flex={1}>
              <Text fontSize="md" fontWeight="bold" color={labelColor} noOfLines={1}>
                {t("settings.aboutSettings.adminTitle")}
              </Text>
              <Text fontSize="sm" color={subLabelColor}>
                {isElevated
                  ? t("settings.aboutSettings.adminRunningAsAdmin")
                  : t("settings.aboutSettings.adminRunningNormal")}
              </Text>
            </VStack>
            {!isElevated && (
              <Button
                size="sm"
                variant="outline"
                borderColor={arrowColor}
                color={labelColor}
                isLoading={elevationBusy}
                loadingText={t("settings.aboutSettings.adminRestarting")}
                onClick={() => void handleRestartAsAdmin()}
                flexShrink={0}
              >
                {t("settings.aboutSettings.adminRestart")}
              </Button>
            )}
          </HStack>
        </LiquidGlassCard>
      </HStack>

      {/* 第二行：作者 GitHub / 开源仓库 / Gitee 仓库 / 作者 QQ */}
      <SimpleGrid columns={{ base: 1, md: 2, "2xl": 4 }} spacing={4} mb={4}>
        {aboutLinks.map((link) => (
          <LiquidGlassCard
            key={link.key}
            className="no-bounce"
            role="group"
            p={5}
            cursor="pointer"
            onClick={() => handleOpenLink(link.url)}
            tabIndex={0}
            transition="border-color 0.2s"
            _hover={{ borderColor: getActiveColor() }}
            _focusVisible={{
              boxShadow: `0 0 0 2px ${getActiveColor()}`,
              outline: "none",
            }}
          >
            <HStack spacing={4}>
              <Box
                w="42px"
                h="42px"
                borderRadius="lg"
                bg={iconBg}
                color={labelColor}
                display="flex"
                alignItems="center"
                justifyContent="center"
                flexShrink={0}
              >
                {link.icon}
              </Box>
              <VStack spacing={1} align="start" flex={1} minW={0}>
                <Text fontSize="md" fontWeight="bold" color={labelColor} noOfLines={1}>
                  {link.title}
                </Text>
                <Text fontSize="sm" color={subLabelColor} noOfLines={1}>
                  {link.subtitle}
                </Text>
              </VStack>
              <Box color={arrowColor} _groupHover={{ color: getActiveColor() }}>
                <Text fontSize="xl" lineHeight="1">›</Text>
              </Box>
            </HStack>
          </LiquidGlassCard>
        ))}
      </SimpleGrid>


      {/* 鸣谢：NexBox 原始项目 + cloudy（音乐增强功能参考） */}
      <Box mb={4}>
        <HStack mb={3} justify="space-between" align="center">
          <Text fontSize="md" fontWeight="bold" color={titleColor}>
            {t("settings.aboutSettings.acknowledgementsTitle")}
          </Text>
          <Button
            size="xs"
            variant="outline"
            leftIcon={<LuShieldCheck size={14} />}
            onClick={() => setLicenseModal("full")}
          >
            {t("settings.aboutSettings.viewNeoboxLicense")}
          </Button>
        </HStack>
        <SimpleGrid columns={{ base: 1, md: 2 }} spacing={4}>
          {acknowledgements.map((item) => (
            <LiquidGlassCard
              key={item.key}
              className="no-bounce"
              role="group"
              p={5}
              cursor="pointer"
              onClick={() => handleOpenLink(item.url)}
              tabIndex={0}
              transition="border-color 0.2s"
              _hover={{ borderColor: getActiveColor() }}
              _focusVisible={{
                boxShadow: `0 0 0 2px ${getActiveColor()}`,
                outline: "none",
              }}
            >
              <HStack spacing={4} align="flex-start">
                <Box
                  w="42px"
                  h="42px"
                  borderRadius="lg"
                  bg={iconBg}
                  color={labelColor}
                  display="flex"
                  alignItems="center"
                  justifyContent="center"
                  flexShrink={0}
                >
                  {item.icon}
                </Box>
                <VStack spacing={1} align="start" flex={1} minW={0}>
                  <Text fontSize="md" fontWeight="bold" color={labelColor} noOfLines={1}>
                    {item.title}
                  </Text>
                  <Text fontSize="xs" color={subLabelColor} noOfLines={1}>
                    {item.subtitle}
                  </Text>
                  <Text fontSize="xs" color={subLabelColor} mt={1} lineHeight={1.6} whiteSpace="normal">
                    {item.desc}
                  </Text>
                  {(item.key === "nexbox" || item.key === "zm" || item.key === "cloudy") && (
                    <Button
                      size="xs"
                      mt={2}
                      variant="outline"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLicenseModal(item.key as "nexbox" | "zm" | "cloudy");
                      }}
                    >
                      {t("settings.aboutSettings.ackZmLicense")}
                    </Button>
                  )}
                </VStack>
                <Box color={arrowColor} _groupHover={{ color: getActiveColor() }} flexShrink={0}>
                  <Text fontSize="xl" lineHeight="1">›</Text>
                </Box>
              </HStack>
            </LiquidGlassCard>
          ))}
        </SimpleGrid>
        {/* 第三方组件（zm / cloudy）许可协议全文弹窗 */}
        <Modal
          isOpen={!!licenseModalInfo}
          onClose={() => setLicenseModal(null)}
          size="3xl"
          isCentered
          scrollBehavior="inside"
        >
          <ModalOverlay />
          <ModalContent>
            <ModalHeader fontSize="md">{licenseModalInfo?.title}</ModalHeader>
            <ModalCloseButton />
            <ModalBody>
              <Text fontSize="sm" color={subLabelColor} mb={3} lineHeight={1.7}>
                {licenseModalInfo?.desc}
              </Text>
              <Box
                as="pre"
                fontSize="xs"
                lineHeight={1.5}
                whiteSpace="pre-wrap"
                fontFamily="mono"
                p={3}
                borderRadius="md"
                bg="blackAlpha.300"
                maxH="55vh"
                overflowY="auto"
              >
                {licenseModalInfo?.text}
              </Box>
            </ModalBody>
            <ModalFooter>
              <Button size="sm" onClick={() => setLicenseModal(null)}>
                {t("settings.aboutSettings.licenseClose")}
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
      </Box>

      <LiquidGlassCard p={6} boxShadow="sm" mb={6}>
        <Text fontSize="lg" fontWeight="bold" mb={4} color={titleColor}>
          {t("settings.aboutSettings.changelogTitle")}
        </Text>
        {isLoadingChangelog ? (
          <Box p={4} textAlign="center">
            <Text color={subLabelColor}>{t("settings.aboutSettings.loadingChangelog")}</Text>
          </Box>
        ) : currentRelease && currentRelease.body ? (
          <Box
            maxH="300px"
            overflowY="auto"
            sx={{
              scrollbarGutter: "stable",
              "&::-webkit-scrollbar": { width: "4px" },
              "&::-webkit-scrollbar-track": { background: "transparent" },
              "&::-webkit-scrollbar-thumb": {
                background: `${changelogScrollColor}88`,
                borderRadius: "2px",
              },
              "&::-webkit-scrollbar-thumb:hover": { background: changelogScrollColor },
            }}
          >
            {renderMarkdownLite(currentRelease.body, labelColor, subLabelColor)}
          </Box>
        ) : (
          <Box p={4} textAlign="center">
            <Text color={subLabelColor}>{t("settings.aboutSettings.noChangelog")}</Text>
          </Box>
        )}
      </LiquidGlassCard>

    </Box>
  );
}

function HotkeySettings() {
  const { t } = useTranslation();
  const { overlayHotkey, saveOverlayHotkey, overlayHotkeyEnabled, saveOverlayHotkeyEnabled, autoclickerHotkey, saveAutoclickerHotkey, autoclickerHotkeyEnabled, saveAutoclickerHotkeyEnabled, musicPrevHotkey, saveMusicPrevHotkey, musicPrevHotkeyEnabled, saveMusicPrevHotkeyEnabled, musicNextHotkey, saveMusicNextHotkey, musicNextHotkeyEnabled, saveMusicNextHotkeyEnabled, musicPlayPauseHotkey, saveMusicPlayPauseHotkey, musicPlayPauseHotkeyEnabled, saveMusicPlayPauseHotkeyEnabled, hotkeysEnabled, saveHotkeysEnabled } = useAppStartup();
  const toast = useDynamicIsland("settings");
  const titleColor = useColorModeValue("gray.800", "#ffffff");
  const labelColor = useColorModeValue("gray.700", "#ffffff");
  const subLabelColor = useColorModeValue("gray.500", "#ffffff");
  const { getHoverColor, getBorderColor } = useThemeColor();
  // 悬停主题色：背景为主题色半透明，边框为主题色
  const hotkeyHoverBg = getHoverColor();
  const hotkeyHoverBorder = getBorderColor();
  // 所有热键卡片共用的悬停样式
  // 注意：LiquidGlassCard 内部已有 transition，这里只传 _hover，避免覆盖 backdrop-filter 过渡
  const hotkeyCardHover = {
    _hover: {
      bg: hotkeyHoverBg,
      borderColor: hotkeyHoverBorder,
    },
  };

  return (
    <Box>
      <Text fontSize="lg" fontWeight="bold" mb={6} color={titleColor}>
        {t("hotkeySettings.title") || "热键设置"}
      </Text>

      {/* 全部热键总开关 */}
      <Box mb={6}>
        <LiquidGlassCard px={4} py={3} boxShadow="sm" {...hotkeyCardHover}>
          <HStack justify="space-between">
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("hotkeySettings.masterToggle") || "全部热键总开关"}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("hotkeySettings.masterToggleDesc") || "关闭后所有全局热键将不生效"}
              </Text>
            </Box>
            <ThemeSwitch
              isChecked={hotkeysEnabled}
              onChange={(e) => saveHotkeysEnabled(e.target.checked)}
              size="lg"
            />
          </HStack>
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("hotkeySettings.overlay") || "悬浮框"}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm" {...hotkeyCardHover}>
          <HStack justify="space-between">
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("hotkeySettings.overlayToggle") || "切换悬浮框"}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("hotkeySettings.overlayToggleDesc") || "使用快捷键显示或隐藏悬浮框"}
              </Text>
            </Box>
            <HStack spacing={3} alignItems="center">
              <ThemeSwitch
                isChecked={overlayHotkeyEnabled}
                onChange={(e) => saveOverlayHotkeyEnabled(e.target.checked)}
                size="md"
              />
              <HotkeyRecorder
                value={overlayHotkey}
                onChange={async (val) => {
                  const err = await saveOverlayHotkey(val);
                  toast({
                    title: err
                      ? err
                      : (t("hotkeySettings.saved") || "快捷键已保存"),
                    status: err ? "error" : "success",
                    duration: 2000,
                    isClosable: true,
                  });
                }}
              />
            </HStack>
          </HStack>
        </LiquidGlassCard>
      </Box>


      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("hotkeySettings.autoclicker") || "连点器"}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm" {...hotkeyCardHover}>
          <HStack justify="space-between">
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("hotkeySettings.autoclickerToggle") || "连点器热键开关"}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("hotkeySettings.autoclickerToggleDesc") || "使用快捷键开始或停止连点（支持中键、侧键）"}
              </Text>
            </Box>
            <HStack spacing={3} alignItems="center">
              <ThemeSwitch
                isChecked={autoclickerHotkeyEnabled}
                onChange={(e) => saveAutoclickerHotkeyEnabled(e.target.checked)}
                size="md"
              />
              <MouseHotkeyRecorder
                value={autoclickerHotkey}
                onChange={async (val) => {
                  const err = await saveAutoclickerHotkey(val);
                  toast({
                    title: err
                      ? err
                      : (t("hotkeySettings.saved") || "快捷键已保存"),
                    status: err ? "error" : "success",
                    duration: 2000,
                    isClosable: true,
                  });
                }}
              />
            </HStack>
          </HStack>
        </LiquidGlassCard>
      </Box>

      <Box mb={6}>
        <Text
          fontSize="xs"
          fontWeight="semibold"
          color={subLabelColor}
          mb={3}
          textTransform="uppercase"
          letterSpacing="0.05em"
        >
          {t("hotkeySettings.music") || "音乐"}
        </Text>
        <LiquidGlassCard px={4} py={3} boxShadow="sm" {...hotkeyCardHover}>
          <HStack justify="space-between" mb={4}>
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("hotkeySettings.musicPrev") || "上一曲"}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("hotkeySettings.musicPrevDesc") || "使用快捷键切换到上一曲"}
              </Text>
            </Box>
            <HStack spacing={3} alignItems="center">
              <ThemeSwitch
                isChecked={musicPrevHotkeyEnabled}
                onChange={(e) => saveMusicPrevHotkeyEnabled(e.target.checked)}
                size="md"
              />
              <HotkeyRecorder
                value={musicPrevHotkey}
                onChange={async (val) => {
                  const err = await saveMusicPrevHotkey(val);
                  toast({
                    title: err
                      ? (t("hotkeySettings.saveFailed") || "快捷键保存失败")
                      : (t("hotkeySettings.saved") || "快捷键已保存"),
                    status: err ? "error" : "success",
                    duration: 2000,
                    isClosable: true,
                  });
                }}
              />
            </HStack>
          </HStack>
          <HStack justify="space-between" mb={4}>
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("hotkeySettings.musicNext") || "下一曲"}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("hotkeySettings.musicNextDesc") || "使用快捷键切换到下一曲"}
              </Text>
            </Box>
            <HStack spacing={3} alignItems="center">
              <ThemeSwitch
                isChecked={musicNextHotkeyEnabled}
                onChange={(e) => saveMusicNextHotkeyEnabled(e.target.checked)}
                size="md"
              />
              <HotkeyRecorder
                value={musicNextHotkey}
                onChange={async (val) => {
                  const err = await saveMusicNextHotkey(val);
                  toast({
                    title: err
                      ? (t("hotkeySettings.saveFailed") || "快捷键保存失败")
                      : (t("hotkeySettings.saved") || "快捷键已保存"),
                    status: err ? "error" : "success",
                    duration: 2000,
                    isClosable: true,
                  });
                }}
              />
            </HStack>
          </HStack>
          <HStack justify="space-between">
            <Box flex={1}>
              <Text fontSize="sm" color={labelColor} fontWeight="medium">
                {t("hotkeySettings.musicPlayPause") || "播放 / 暂停"}
              </Text>
              <Text fontSize="xs" color={subLabelColor} mt={0.5}>
                {t("hotkeySettings.musicPlayPauseDesc") || "使用快捷键播放或暂停音乐"}
              </Text>
            </Box>
            <HStack spacing={3} alignItems="center">
              <ThemeSwitch
                isChecked={musicPlayPauseHotkeyEnabled}
                onChange={(e) => saveMusicPlayPauseHotkeyEnabled(e.target.checked)}
                size="md"
              />
              <HotkeyRecorder
                value={musicPlayPauseHotkey}
                onChange={async (val) => {
                  const err = await saveMusicPlayPauseHotkey(val);
                  toast({
                    title: err
                      ? (t("hotkeySettings.saveFailed") || "快捷键保存失败")
                      : (t("hotkeySettings.saved") || "快捷键已保存"),
                    status: err ? "error" : "success",
                    duration: 2000,
                    isClosable: true,
                  });
                }}
              />
            </HStack>
          </HStack>
        </LiquidGlassCard>
      </Box>

    </Box>
  );
}

export default function SettingsPage() {
  const [activeItem, setActiveItem] = useState("general");
  const [searchParams] = useSearchParams();
  const { t } = useTranslation();
  const { config } = useThemeColor();
  const { jellyBounceEnabled } = useBackground();
  const isFirstRender = useRef(true);

  // 支持通过 URL ?section=xxx 定位子菜单（如托盘"检查更新"导航到 /settings?section=about）
  useEffect(() => {
    const section = searchParams.get("section");
    if (section && settingItems.some((item) => item.id === section)) {
      setActiveItem(section);
    }
  }, [searchParams]);

  // 子菜单切换时触发果冻弹跳动画（跳过首次挂载，避免与路由切换动画重复）
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    if (!jellyBounceEnabled) return;
    document.body.classList.remove("jelly-bounce-active");
    void document.body.offsetWidth; // 强制 reflow
    document.body.classList.add("jelly-bounce-active");
    const timer = setTimeout(() => {
      document.body.classList.remove("jelly-bounce-active");
    }, 700);
    return () => {
      clearTimeout(timer);
      document.body.classList.remove("jelly-bounce-active");
    };
  }, [activeItem, jellyBounceEnabled]);

  return (
    <Flex gap={6} pt={8}>
      <Box w="180px" flexShrink={0} position="sticky" top={8} alignSelf="flex-start">
        <VStack spacing={0.5} align="stretch">
          {settingItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeItem === item.id;

            return (
              <LiquidGlassMenuItem
                key={item.id}
                isActive={isActive}
                onClick={() => setActiveItem(item.id)}
                icon={item.icon}
              >
                {t(item.labelKey)}
              </LiquidGlassMenuItem>
            );
          })}
        </VStack>
      </Box>

      <Box flex={1}>
        {/* 直接渲染子菜单，不做 motion 动画：opacity/transform 动画会让 backdrop-filter 失效，
            导致液态玻璃卡片在切换时先透明、动画结束后瞬间出现模糊 */}
        <div key={activeItem} style={{ position: 'relative', zIndex: 1 }}>
          {activeItem === "general" && <GeneralSettings />}
          {activeItem === "appearance" && <AppearanceSettings />}
          {activeItem === "advanced" && <AdvancedPage />}
          {activeItem === "hotkeys" && <HotkeySettings />}
          {activeItem === "network" && <NetworkSettings />}
          {activeItem === "about" && <AboutSettings />}
        </div>
      </Box>
    </Flex>
  );
}
