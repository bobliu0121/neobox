import React, { useState, useCallback, useEffect, useRef } from "react";
import {
  Box,
  Text,
  Heading,
  VStack,
  HStack,
  IconButton,
  Button,
  Switch,
  SimpleGrid,
  Spinner,
  Image,
  Badge,
  useColorModeValue,
  useToast,
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  ModalCloseButton,
  Select,
  FormControl,
  FormLabel,
  Divider,
  Input,
  Tooltip,
} from "@chakra-ui/react";
import { useNavigate } from "react-router-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Images,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  Play,
  Pause,
  Trash2,
  Pencil,
  Film,
  FileCode2,
  Monitor,
  Clock,
  Wrench,
  RotateCcw,
  X,
  ShieldCheck,
  FolderCog,
  MonitorPlay,
  Sparkles,
  Volume2,
} from "lucide-react";
import { LiquidGlassCard } from "@/components/special/liquid-glass-card";
import { useThemeColor } from "@/contexts/theme-color-context";
import { useBackground } from "@/contexts/background-context";
import { store } from "@/lib/store";
import {
  diagnoseAv1,
  getBackupDir,
  getLastAttachError,
  getScreens,
  getTimedRules,
  getWallpaperSettings,
  getWallpaperVideoThumbnail,
  getUserPaused,
  openAv1ExtensionPage,
  openAv1ExtensionStore,
  openPathInExplorer,
  optimizeCancel,
  optimizeStart,
  scanWallpaperFolder,
  setFullscreenPause,
  setHtmlInteraction,
  setTimedRules,
  setUserPaused,
  setWallpaperOn,
  unsetWallpaperOn,
  WALLPAPER_EVENTS,
  wallpaperKindOf,
  TIMED_INTERVAL_OPTIONS,
  TIMED_MODE_HOUR,
  TIMED_MODE_INTERVAL,
  type Av1Diagnosis,
  type ScreenInfo,
  type ScreenRule,
  type TimedFile,
  type TimedItem,
  type TranscodeDone,
  type TranscodeProgress,
  type WallpaperSettings,
} from "@/lib/dynamic-wallpaper";
import WallpaperEditor from "./WallpaperEditor";

const WALLPAPER_HISTORY_KEY = "wallpaper_history";
const WALLPAPER_FOLDERS_KEY = "wallpaper_folders";
const TARGET_ALL = "__all__";
const PAGE_SIZE = 96;

interface HistoryItem {
  path: string;
  time: number;
}

interface CtxMenuState {
  x: number;
  y: number;
  path: string;
}

interface WallpaperFolder {
  path: string;
  recursive: boolean;
}

function dedupe(paths: string[]): string[] {
  return Array.from(new Set(paths));
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 懒加载容器：只在元素进入可视区域后才渲染子内容 */
function LazyMount({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} style={{ width: "100%", aspectRatio: "16 / 9", overflow: "hidden" }}>
      {visible ? children : null}
    </div>
  );
}

/** HTML 壁纸缩略图：懒加载 iframe，整页缩放 */
const HtmlThumb = React.memo(function HtmlThumb({ path }: { path: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.2);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      setScale(w / 1920);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div
      ref={containerRef}
      style={{ width: "100%", height: "100%", background: "#1a202c", overflow: "hidden", position: "relative" }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: "1920px",
          height: "1080px",
          transform: `scale(${scale})`,
          transformOrigin: "top left",
        }}
      >
        <iframe
          src={convertFileSrc(path)}
          style={{ width: "1920px", height: "1080px", border: "none", pointerEvents: "none" }}
          sandbox="allow-scripts allow-same-origin"
          loading="lazy"
        />
      </div>
    </div>
  );
});

/**
 * 视频壁纸封面：后端 Media Foundation 解码抓帧（480px JPEG，磁盘缓存）。
 * attempt > 0 时轮换采样点重新生成；生成失败时显示错误占位（可右键「重新生成封面」）。
 */
const VideoThumb = React.memo(function VideoThumb({
  path,
  attempt,
}: {
  path: string;
  attempt: number;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    setFailed(null);
    (async () => {
      try {
        const thumb = await getWallpaperVideoThumbnail(path, {
          attempt,
          retry: attempt > 0,
        });
        if (!cancelled) setSrc(convertFileSrc(thumb));
      } catch (e) {
        if (!cancelled) setFailed(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, attempt]);

  if (src) {
    return (
      <img
        src={src}
        alt=""
        style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        loading="lazy"
        decoding="async"
      />
    );
  }
  return (
    <Tooltip label={failed ?? undefined} isDisabled={!failed} hasArrow placement="top">
      <div
        style={{
          width: "100%",
          height: "100%",
          background: "#111",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: failed ? "#f56565" : "#888",
        }}
      >
        {failed ? <Film size={22} /> : <Spinner size="sm" color="gray.400" />}
      </div>
    </Tooltip>
  );
});

/** 壁纸缩略图：图片 / GIF 直接使用原图（convertFileSrc），视频走 MF 抓帧，HTML 用 iframe */
const WallpaperThumb = React.memo(function WallpaperThumb({
  path,
  videoAttempt,
}: {
  path: string;
  videoAttempt: number;
}) {
  const kind = wallpaperKindOf(path);
  if (kind === "html") {
    return (
      <LazyMount>
        <HtmlThumb path={path} />
      </LazyMount>
    );
  }
  if (kind === "video") {
    return (
      <div style={{ width: "100%", aspectRatio: "16 / 9", overflow: "hidden" }}>
        <VideoThumb path={path} attempt={videoAttempt} />
      </div>
    );
  }
  return (
    <img
      src={convertFileSrc(path)}
      alt=""
      loading="lazy"
      decoding="async"
      style={{ width: "100%", aspectRatio: "16 / 9", objectFit: "cover", display: "block" }}
    />
  );
});

/* ------------------------------------------------------------------ */
/* 视频优化 / 一键修复弹窗                                             */
/* ------------------------------------------------------------------ */

const RESOLUTION_OPTIONS: Array<{ key: string; label: string; w: number; h: number }> = [
  { key: "orig", label: "原始", w: 0, h: 0 },
  { key: "4k", label: "4K (3840×2160)", w: 3840, h: 2160 },
  { key: "2k", label: "2K (2560×1440)", w: 2560, h: 1440 },
  { key: "1080p", label: "1080p (1920×1080)", w: 1920, h: 1080 },
  { key: "720p", label: "720p (1280×720)", w: 1280, h: 720 },
];

const FPS_OPTIONS: Array<{ key: string; label: string; num: number; den: number }> = [
  { key: "orig", label: "原始", num: 0, den: 0 },
  { key: "60", label: "60 fps", num: 60, den: 1 },
  { key: "30", label: "30 fps", num: 30, den: 1 },
  { key: "24", label: "24 fps", num: 24, den: 1 },
];

function OptimizeModal({
  path,
  oneClickRepair,
  onClose,
  onDone,
}: {
  path: string;
  oneClickRepair: boolean;
  onClose: () => void;
  onDone: (path: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [resKey, setResKey] = useState("orig");
  const [fpsKey, setFpsKey] = useState("orig");
  const [running, setRunning] = useState(false);
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [av1, setAv1] = useState<Av1Diagnosis | null>(null);

  useEffect(() => {
    let unlistenP: (() => void) | undefined;
    let unlistenD: (() => void) | undefined;
    (async () => {
      unlistenP = await listen<TranscodeProgress>(WALLPAPER_EVENTS.transcodeProgress, (e) => {
        if (e.payload?.path === path) setPercent(e.payload.percent);
      });
      unlistenD = await listen<TranscodeDone>(WALLPAPER_EVENTS.transcodeDone, (e) => {
        const d = e.payload;
        if (!d || d.path !== path) return;
        setRunning(false);
        if (d.cancelled) {
          toast({ title: t("wallpaper.optimizeCancelled"), status: "info", duration: 2000 });
          setPercent(0);
          return;
        }
        if (d.ok) {
          toast({ title: t("wallpaper.optimizeDone"), status: "success", duration: 3000 });
          onDone(path);
          onClose();
        } else {
          const msg = d.error || t("wallpaper.optimizeFailed");
          setError(msg);
          toast({ title: msg, status: "error", duration: 5000 });
        }
      });
    })();
    return () => {
      unlistenP?.();
      unlistenD?.();
    };
  }, [path, t, toast, onClose, onDone]);

  const res = RESOLUTION_OPTIONS.find((r) => r.key === resKey) ?? RESOLUTION_OPTIONS[0];
  const fps = FPS_OPTIONS.find((f) => f.key === fpsKey) ?? FPS_OPTIONS[0];
  // 估算解码负载：相对 4K60 的像素吞吐量比例（仅作直观参考，不是精确性能预测）
  const effW = res.w || 3840;
  const effH = res.h || 2160;
  const effFps = fps.num || 60;
  const estLoad = Math.min(100, Math.round(((effW * effH * effFps) / (3840 * 2160 * 60)) * 100));

  const start = useCallback(async () => {
    setError(null);
    setAv1(null);
    setPercent(0);
    setRunning(true);
    try {
      await optimizeStart({
        path,
        targetWidth: oneClickRepair ? 0 : res.w,
        targetHeight: oneClickRepair ? 0 : res.h,
        fpsNum: oneClickRepair ? 0 : fps.num,
        fpsDen: oneClickRepair ? 0 : fps.den,
      });
    } catch (e) {
      setRunning(false);
      const msg = String(e);
      setError(msg);
      toast({ title: msg, status: "error", duration: 4000 });
    }
  }, [path, oneClickRepair, res, fps, toast]);

  const checkAv1 = useCallback(async () => {
    try {
      const d = await diagnoseAv1(path);
      setAv1(d);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 3000 });
    }
  }, [path, toast]);

  return (
    <Modal isOpen onClose={() => { if (!running) onClose(); }} size="lg" isCentered>
      <ModalOverlay />
      <ModalContent>
        <ModalHeader>{oneClickRepair ? t("wallpaper.menuRepair") : t("wallpaper.optimizeTitle")}</ModalHeader>
        <ModalCloseButton isDisabled={running} />
        <ModalBody>
          <Text fontSize="sm" color="gray.400" mb={3} wordBreak="break-all">
            {baseName(path)}
          </Text>
          <Text fontSize="xs" color="gray.500" mb={4}>
            {t("wallpaper.optimizeHint")}
          </Text>
          {!oneClickRepair && (
            <VStack spacing={3} align="stretch">
              <FormControl>
                <FormLabel fontSize="sm">{t("wallpaper.optimizeResolution")}</FormLabel>
                <Select size="sm" value={resKey} onChange={(e) => setResKey(e.target.value)} isDisabled={running}>
                  {RESOLUTION_OPTIONS.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </FormControl>
              <FormControl>
                <FormLabel fontSize="sm">{t("wallpaper.optimizeFps")}</FormLabel>
                <Select size="sm" value={fpsKey} onChange={(e) => setFpsKey(e.target.value)} isDisabled={running}>
                  {FPS_OPTIONS.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </FormControl>
              <Text fontSize="xs" color="gray.500">
                {t("wallpaper.optimizeEstimate")}: ~{estLoad}%
              </Text>
            </VStack>
          )}
          {running && (
            <VStack mt={4} spacing={2}>
              <Text fontSize="sm">{t("wallpaper.optimizeWorking")} {percent}%</Text>
              <Box w="100%" h="8px" bg="whiteAlpha.300" borderRadius="full" overflow="hidden">
                <Box h="100%" w={`${percent}%`} bg="blue.400" transition="width 0.2s" />
              </Box>
            </VStack>
          )}
          {error && (
            <VStack mt={4} align="stretch" spacing={2}>
              <Text fontSize="sm" color="red.400" wordBreak="break-all">
                {error}
              </Text>
              <Button size="xs" leftIcon={<ShieldCheck size={14} />} variant="outline" onClick={checkAv1}>
                {t("wallpaper.menuAv1")}
              </Button>
              {av1?.needsExtension && (
                <Box p={3} borderRadius="md" bg="orange.900" color="orange.100" fontSize="xs">
                  <Text mb={2}>{t("wallpaper.av1Missing")}</Text>
                  <HStack>
                    <Button size="xs" colorScheme="orange" onClick={() => openAv1ExtensionStore().catch(() => {})}>
                      {t("wallpaper.av1OpenStore")}
                    </Button>
                    <Button size="xs" variant="outline" onClick={() => openAv1ExtensionPage().catch(() => {})}>
                      {t("wallpaper.av1OpenPage")}
                    </Button>
                  </HStack>
                </Box>
              )}
            </VStack>
          )}
        </ModalBody>
        <ModalFooter>
          {running ? (
            <Button size="sm" colorScheme="red" variant="outline" onClick={() => optimizeCancel().catch(() => {})}>
              {t("wallpaper.optimizeCancel")}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" mr={2} onClick={onClose}>
                {t("wallpaper.editorCancel")}
              </Button>
              <Button
                size="sm"
                colorScheme="blue"
                leftIcon={oneClickRepair ? <Wrench size={14} /> : <Sparkles size={14} />}
                onClick={start}
              >
                {t("wallpaper.optimizeStart")}
              </Button>
            </>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* 定时切换规则弹窗                                                     */
/* ------------------------------------------------------------------ */

function newRule(): ScreenRule {
  return { enabled: false, mode: TIMED_MODE_INTERVAL, intervalMin: 30, items: [] };
}

function TimedModal({
  open,
  screens,
  mediaPaths,
  initialAdd,
  onClose,
  onSaved,
}: {
  open: boolean;
  screens: ScreenInfo[];
  mediaPaths: string[];
  initialAdd: string | null;
  onClose: () => void;
  onSaved: (rules: TimedFile) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [draft, setDraft] = useState<TimedFile>({ version: 1, screens: {} });
  const [activeLabel, setActiveLabel] = useState<string>("");
  const [pickPath, setPickPath] = useState<string>("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const loaded = await getTimedRules();
        if (cancelled) return;
        const next: TimedFile = {
          version: loaded.version ?? 1,
          screens: { ...(loaded.screens ?? {}) },
        };
        for (const s of screens) {
          if (!next.screens[s.label]) next.screens[s.label] = newRule();
        }
        if (initialAdd) {
          const target = screens[0]?.label;
          if (target) {
            const rule = next.screens[target] ?? newRule();
            if (!rule.items.some((i) => i.path === initialAdd)) {
              const usedHours = new Set(rule.items.map((i) => i.hour).filter((h) => h !== undefined));
              let nextHour = 0;
              while (usedHours.has(nextHour) && nextHour < 24) nextHour += 1;
              const item: TimedItem = { path: initialAdd };
              if (nextHour < 24) item.hour = nextHour;
              next.screens[target] = { ...rule, items: [...rule.items, item] };
            }
            setActiveLabel(target);
          }
        }
        setDraft(next);
        setActiveLabel((prev) => prev || screens[0]?.label || "");
        setPickPath("");
      } catch (e) {
        toast({ title: String(e), status: "error", duration: 4000 });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, screens, initialAdd, toast]);

  const rule: ScreenRule = draft.screens[activeLabel] ?? newRule();

  const updateRule = useCallback(
    (fn: (r: ScreenRule) => ScreenRule) => {
      setDraft((prev) => ({
        ...prev,
        screens: { ...prev.screens, [activeLabel]: fn(prev.screens[activeLabel] ?? newRule()) },
      }));
    },
    [activeLabel],
  );

  const addItem = useCallback(
    (path: string) => {
      if (!path || !activeLabel) return;
      updateRule((r) => {
        if (r.items.some((i) => i.path === path)) return r;
        const usedHours = new Set(r.items.map((i) => i.hour).filter((h) => h !== undefined));
        let nextHour = 0;
        while (usedHours.has(nextHour) && nextHour < 24) nextHour += 1;
        const item: TimedItem = { path };
        if (nextHour < 24) item.hour = nextHour;
        return { ...r, items: [...r.items, item] };
      });
    },
    [activeLabel, updateRule],
  );

  const save = useCallback(async () => {
    setSaving(true);
    try {
      const cleaned: TimedFile = { version: 1, screens: {} };
      for (const [label, r] of Object.entries(draft.screens)) {
        cleaned.screens[label] = {
          enabled: r.enabled,
          mode: r.mode,
          intervalMin: r.intervalMin,
          items: r.items.map((i) =>
            r.mode === TIMED_MODE_HOUR && i.hour !== undefined ? { path: i.path, hour: i.hour } : { path: i.path, hour: i.hour },
          ),
        };
      }
      await setTimedRules(cleaned);
      toast({ title: t("wallpaper.timedSaved"), status: "success", duration: 2500 });
      onSaved(cleaned);
      onClose();
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 5000 });
    } finally {
      setSaving(false);
    }
  }, [draft, t, toast, onSaved, onClose]);

  if (!open) return null;

  return (
    <Modal isOpen onClose={onClose} size="xl" isCentered scrollBehavior="inside">
      <ModalOverlay />
      <ModalContent>
        <ModalHeader>{t("wallpaper.timedTitle")}</ModalHeader>
        <ModalCloseButton />
        <ModalBody>
          <VStack align="stretch" spacing={4}>
            <FormControl>
              <FormLabel fontSize="sm">{t("wallpaper.screens")}</FormLabel>
              <Select size="sm" value={activeLabel} onChange={(e) => setActiveLabel(e.target.value)}>
                {screens.map((s) => (
                  <option key={s.label} value={s.label}>
                    {s.name} ({s.width}×{s.height})
                  </option>
                ))}
              </Select>
            </FormControl>

            <HStack justify="space-between">
              <Text fontSize="sm">{t("wallpaper.timedEnable")}</Text>
              <Switch isChecked={rule.enabled} onChange={(e) => updateRule((r) => ({ ...r, enabled: e.target.checked }))} />
            </HStack>

            <HStack spacing={4}>
              <Box flex="1">
                <Text fontSize="xs" color="gray.500" mb={1}>
                  {t("wallpaper.timedMode")}
                </Text>
                <Select
                  size="sm"
                  value={rule.mode}
                  onChange={(e) =>
                    updateRule((r) => ({ ...r, mode: Number(e.target.value), intervalMin: r.intervalMin || 30 }))
                  }
                >
                  <option value={TIMED_MODE_HOUR}>{t("wallpaper.timedModeHour")}</option>
                  <option value={TIMED_MODE_INTERVAL}>{t("wallpaper.timedModeInterval")}</option>
                </Select>
              </Box>
              {rule.mode === TIMED_MODE_INTERVAL && (
                <Box flex="1">
                  <Text fontSize="xs" color="gray.500" mb={1}>
                    {t("wallpaper.timedInterval")}
                  </Text>
                  <Select
                    size="sm"
                    value={rule.intervalMin || 30}
                    onChange={(e) => updateRule((r) => ({ ...r, intervalMin: Number(e.target.value) }))}
                  >
                    {TIMED_INTERVAL_OPTIONS.map((m) => (
                      <option key={m} value={m}>
                        {m} {t("wallpaper.timedMinutes")}
                      </option>
                    ))}
                  </Select>
                </Box>
              )}
            </HStack>

            <Divider />

            <Text fontSize="sm" fontWeight="semibold">
              {t("wallpaper.timedItems")} ({rule.items.length})
            </Text>
            {rule.items.length === 0 && (
              <Text fontSize="xs" color="gray.500">
                {t("wallpaper.timedEmpty")}
              </Text>
            )}
            <VStack align="stretch" spacing={2} maxH="260px" overflowY="auto">
              {rule.items.map((item, idx) => (
                <HStack key={item.path + idx} spacing={2} p={2} borderRadius="md" bg="whiteAlpha.100">
                  <Text fontSize="xs" flex="1" isTruncated title={item.path}>
                    {baseName(item.path)}
                  </Text>
                  {rule.mode === TIMED_MODE_HOUR && (
                    <Input
                      size="xs"
                      width="70px"
                      type="number"
                      min={0}
                      max={23}
                      value={item.hour ?? 0}
                      onChange={(e) => {
                        const v = Math.max(0, Math.min(23, Number(e.target.value) || 0));
                        updateRule((r) => ({
                          ...r,
                          items: r.items.map((it, i) => (i === idx ? { ...it, hour: v } : it)),
                        }));
                      }}
                    />
                  )}
                  <IconButton
                    size="xs"
                    aria-label="remove"
                    variant="ghost"
                    color="red.300"
                    icon={<Trash2 size={14} />}
                    onClick={() => updateRule((r) => ({ ...r, items: r.items.filter((_, i) => i !== idx) }))}
                  />
                </HStack>
              ))}
            </VStack>

            <HStack>
              <Select size="sm" flex="1" value={pickPath} onChange={(e) => setPickPath(e.target.value)}>
                <option value="">{t("wallpaper.timedAddItem")}</option>
                {mediaPaths.map((p) => (
                  <option key={p} value={p}>
                    {baseName(p)}
                  </option>
                ))}
              </Select>
              <Button
                size="sm"
                colorScheme="blue"
                isDisabled={!pickPath || !activeLabel}
                onClick={() => {
                  addItem(pickPath);
                  setPickPath("");
                }}
              >
                {t("wallpaper.timedAdd")}
              </Button>
            </HStack>
          </VStack>
        </ModalBody>
        <ModalFooter>
          <Button size="sm" variant="ghost" mr={2} onClick={onClose}>
            {t("wallpaper.editorCancel")}
          </Button>
          <Button size="sm" colorScheme="blue" isLoading={saving} onClick={save}>
            {t("wallpaper.timedSave")}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* 主页面                                                              */
/* ------------------------------------------------------------------ */

export default function WallpaperPage() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const toast = useToast();
  const { config: themeConfig } = useThemeColor();
  const { liquidGlassEnabled, liquidGlassBlur } = useBackground();
  const themeColorHex = themeConfig.primaryColor;
  const headingColor = useColorModeValue("gray.800", "#ffffff");
  const subTextColor = useColorModeValue("gray.500", "#ffffff");
  const menuBg = useColorModeValue("white", "gray.800");
  const menuBorder = useColorModeValue("gray.200", "gray.600");
  const glassMenuBg = useColorModeValue("rgba(255,255,255,0.25)", "rgba(0,0,0,0.25)");
  const glassMenuBorder = useColorModeValue("rgba(255,255,255,0.2)", "rgba(255,255,255,0.1)");

  const [folders, setFolders] = useState<WallpaperFolder[]>([]);
  const [foldersReady, setFoldersReady] = useState(false);
  const [wallpapers, setWallpapers] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [settingPath, setSettingPath] = useState<string | null>(null);

  // 多屏 / 暂停 / 设置
  const [screens, setScreens] = useState<ScreenInfo[]>([]);
  const [targetLabel, setTargetLabel] = useState<string>(TARGET_ALL);
  const [userPaused, setUserPausedState] = useState(false);
  const [fullscreenPause, setFullscreenPauseState] = useState(true);
  const [htmlMouse, setHtmlMouse] = useState(true);
  const [htmlKeyboard, setHtmlKeyboard] = useState(false);
  const [htmlAudio, setHtmlAudio] = useState(true);
  const [attachError, setAttachError] = useState<string | null>(null);

  // 定时切换
  const [timedOpen, setTimedOpen] = useState(false);
  const [timedInitialAdd, setTimedInitialAdd] = useState<string | null>(null);
  const [timedRules, setTimedRules] = useState<TimedFile | null>(null);

  // 视频优化 / AV1
  const [optimizePath, setOptimizePath] = useState<string | null>(null);
  const [repairMode, setRepairMode] = useState(false);
  const [av1Result, setAv1Result] = useState<{ path: string; diag: Av1Diagnosis } | null>(null);

  // 视频封面重新生成次数（path -> attempt）
  const [thumbAttempts, setThumbAttempts] = useState<Record<string, number>>({});

  const scanSeqRef = useRef(0);

  const refreshScreens = useCallback(async () => {
    try {
      const s = await getScreens();
      if (Array.isArray(s)) setScreens(s);
    } catch (e) {
      console.error("[Wallpaper] 读取屏幕列表失败:", e);
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const s: WallpaperSettings = await getWallpaperSettings();
      if (s) {
        setFullscreenPauseState(!!s.fullscreenPause);
        if (s.htmlInteraction) {
          setHtmlMouse(!!s.htmlInteraction.mouse);
          setHtmlKeyboard(!!s.htmlInteraction.keyboard);
          setHtmlAudio(!!s.htmlInteraction.audio);
        }
      }
    } catch (e) {
      console.error("[Wallpaper] 读取壁纸设置失败:", e);
    }
  }, []);

  const refreshTimed = useCallback(async () => {
    try {
      const r = await getTimedRules();
      setTimedRules(r);
    } catch (e) {
      console.error("[Wallpaper] 读取定时规则失败:", e);
    }
  }, []);

  // 初始加载：屏幕 / 设置 / 暂停态 / 挂载错误 / 定时规则 + 事件订阅
  useEffect(() => {
    void refreshScreens();
    void refreshSettings();
    void refreshTimed();
    getUserPaused().then(setUserPausedState).catch(() => {});
    getLastAttachError().then((e) => { if (e) setAttachError(e); }).catch(() => {});

    const unlisteners: Array<() => void> = [];
    let disposed = false;
    const bind = async <T,>(event: string, handler: (payload: T) => void) => {
      try {
        const stop = await listen<T>(event, (e) => handler(e.payload));
        if (disposed) stop();
        else unlisteners.push(stop);
      } catch (e) {
        console.error(`[Wallpaper] 监听 ${event} 失败:`, e);
      }
    };
    (async () => {
      await bind<void>(WALLPAPER_EVENTS.screensChanged, () => { void refreshScreens(); });
      await bind<string>(WALLPAPER_EVENTS.attachError, (msg) => {
        if (msg) {
          setAttachError(String(msg));
          toast({ title: String(msg), status: "error", duration: 5000 });
        }
      });
      await bind<boolean>(WALLPAPER_EVENTS.userPaused, (paused) => setUserPausedState(!!paused));
      await bind<{ label: string; reason: string }>(WALLPAPER_EVENTS.timedNotice, (n) => {
        if (!n) return;
        toast({ title: `${n.label}: ${n.reason}`, status: "info", duration: 3500 });
        void refreshScreens();
      });
    })();

    return () => {
      disposed = true;
      unlisteners.forEach((stop) => stop());
    };
  }, [refreshScreens, refreshSettings, refreshTimed, toast]);

  // 读取持久化（文件夹、历史）
  useEffect(() => {
    (async () => {
      try {
        const savedFolders = await store.get<WallpaperFolder[]>(WALLPAPER_FOLDERS_KEY);
        if (Array.isArray(savedFolders) && savedFolders.length > 0) {
          setFolders(savedFolders);
          setFoldersReady(true);
        } else {
          const raw = localStorage.getItem("wp_folders");
          if (raw) {
            const old = JSON.parse(raw);
            if (Array.isArray(old) && old.length > 0) {
              setFolders(old);
              await store.set(WALLPAPER_FOLDERS_KEY, old);
              await store.save();
            }
          }
          setFoldersReady(true);
        }
      } catch {
        setFoldersReady(true);
      }
      try {
        const hist = await store.get<HistoryItem[]>(WALLPAPER_HISTORY_KEY);
        if (Array.isArray(hist)) setHistory(hist);
      } catch {}
    })();
  }, []);

  // 文件夹变化：持久化 + 重新扫描
  useEffect(() => {
    if (!foldersReady) return;
    localStorage.setItem("wp_folders", JSON.stringify(folders));
    (async () => {
      try {
        await store.set(WALLPAPER_FOLDERS_KEY, folders);
        await store.save();
      } catch {}
    })();
    if (folders.length === 0) {
      setWallpapers([]);
      return;
    }
    const seq = ++scanSeqRef.current;
    (async () => {
      setLoading(true);
      try {
        let merged: string[] = [];
        for (const f of folders) {
          let files: string[] = [];
          try {
            files = await scanWallpaperFolder(f.path, f.recursive);
          } catch {
            continue;
          }
          if (seq !== scanSeqRef.current) return;
          merged = [...merged, ...files];
        }
        setWallpapers(dedupe(merged));
        setVisibleCount(PAGE_SIZE);
      } finally {
        if (seq === scanSeqRef.current) setLoading(false);
      }
    })();
  }, [folders, foldersReady]);

  const pushHistory = useCallback((path: string) => {
    setHistory((prev) => {
      const next = [{ path, time: Date.now() }, ...prev.filter((h) => h.path !== path)].slice(0, 12);
      store.set(WALLPAPER_HISTORY_KEY, next).then(() => store.save());
      return next;
    });
  }, []);

  /** 应用壁纸到目标屏幕（TARGET_ALL = 全部屏幕） */
  const applyWallpaper = useCallback(
    async (path: string, label?: string | null) => {
      setSettingPath(path);
      try {
        const target = label !== undefined ? label : targetLabel === TARGET_ALL ? null : targetLabel;
        const outcome = await setWallpaperOn(path, target);
        pushHistory(path);
        if (outcome?.skippedTimed?.length) {
          toast({
            title: `${t("wallpaper.applied")}（${t("wallpaper.timedSkipped")}: ${outcome.skippedTimed.join(", ")}）`,
            status: "info",
            duration: 3000,
          });
        } else {
          toast({ title: t("wallpaper.applied"), status: "success", duration: 2000 });
        }
        setAttachError(null);
        void refreshScreens();
      } catch (e) {
        toast({ title: String(e), status: "error", duration: 4000 });
      } finally {
        setSettingPath(null);
      }
    },
    [targetLabel, pushHistory, t, toast, refreshScreens],
  );

  /** 恢复静态壁纸（卸下窗口层壁纸，不写系统 SPI） */
  const restoreStatic = useCallback(
    async (label?: string | null) => {
      try {
        const target = label !== undefined ? label : targetLabel === TARGET_ALL ? null : targetLabel;
        const outcome = await unsetWallpaperOn(target);
        if (outcome?.skippedTimed?.length) {
          toast({
            title: `${t("wallpaper.restoredStatic")}（${t("wallpaper.timedSkipped")}: ${outcome.skippedTimed.join(", ")}）`,
            status: "info",
            duration: 3000,
          });
        } else {
          toast({ title: t("wallpaper.restoredStatic"), status: "info", duration: 2000 });
        }
        void refreshScreens();
      } catch (e) {
        toast({ title: String(e), status: "error", duration: 4000 });
      }
    },
    [targetLabel, t, toast, refreshScreens],
  );

  const toggleUserPaused = useCallback(async () => {
    const next = !userPaused;
    try {
      await setUserPaused(next);
      setUserPausedState(next);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 3000 });
    }
  }, [userPaused, toast]);

  const toggleFullscreenPause = useCallback(
    async (enabled: boolean) => {
      setFullscreenPauseState(enabled);
      try {
        await setFullscreenPause(enabled);
      } catch (e) {
        setFullscreenPauseState(!enabled);
        toast({ title: String(e), status: "error", duration: 3000 });
      }
    },
    [toast],
  );

  const applyHtmlInteraction = useCallback(
    (next: { mouse?: boolean; keyboard?: boolean; audio?: boolean }) => {
      const payload = {
        mouse: next.mouse ?? htmlMouse,
        keyboard: next.keyboard ?? htmlKeyboard,
        audio: next.audio ?? htmlAudio,
      };
      setHtmlMouse(payload.mouse);
      setHtmlKeyboard(payload.keyboard);
      setHtmlAudio(payload.audio);
      setHtmlInteraction(payload).catch((e) => {
        console.error("[Wallpaper] 保存 HTML 交互设置失败:", e);
      });
    },
    [htmlMouse, htmlKeyboard, htmlAudio],
  );

  const importFolderPath = useCallback(
    async (selected: string, recursive: boolean) => {
      if (folders.some((f) => f.path === selected)) {
        toast({ title: t("wallpaper.folderExists"), status: "info", duration: 2000 });
        return;
      }
      setFolders((prev) => [...prev, { path: selected, recursive }]);
    },
    [t, toast, folders],
  );

  const handleImportFolder = useCallback(
    async (recursive: boolean) => {
      try {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const selected = await open({
          directory: true,
          multiple: false,
          title: recursive ? t("wallpaper.selectFolderRecursive") : t("wallpaper.selectFolderTitle"),
        });
        if (typeof selected !== "string") return;
        await importFolderPath(selected, recursive);
      } catch (e) {
        toast({ title: String(e), status: "error", duration: 3000 });
      }
    },
    [t, toast, importFolderPath],
  );

  const removeWallpaper = useCallback(
    (path: string) => {
      setWallpapers((prev) => prev.filter((p) => p !== path));
      setCtxMenu(null);
      toast({ title: t("wallpaper.removedFromList"), status: "info", duration: 2000 });
    },
    [t, toast],
  );

  const handleEditorSaved = useCallback((newPath?: string) => {
    if (newPath) {
      setWallpapers((prev) => (prev.includes(newPath) ? prev : [...prev, newPath]));
    }
  }, []);

  const openBackupDir = useCallback(async () => {
    try {
      const dir = await getBackupDir();
      await openPathInExplorer(dir);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 3000 });
    }
  }, [toast]);

  const runAv1Diagnose = useCallback(
    async (path: string) => {
      try {
        const diag = await diagnoseAv1(path);
        setAv1Result({ path, diag });
      } catch (e) {
        toast({ title: String(e), status: "error", duration: 3000 });
      }
    },
    [toast],
  );

  const ctxKind = ctxMenu ? wallpaperKindOf(ctxMenu.path) : null;
  const timedScreenCount = timedRules ? Object.values(timedRules.screens).filter((r) => r.enabled).length : 0;
  const visible = wallpapers.slice(0, visibleCount);

  return (
    <Box minH="100vh" p={6} onClick={() => setCtxMenu(null)} onContextMenu={() => setCtxMenu(null)}>
      <HStack mb={5} spacing={3}>
        <IconButton aria-label="back" icon={<ArrowLeft />} size="sm" variant="ghost" onClick={() => navigate("/")} />
        <Heading as="h1" size="lg" color={headingColor}>
          {t("wallpaper.title")}
        </Heading>
        <Box flex="1" />
        <Button size="sm" leftIcon={<FolderCog size={14} />} variant="outline" onClick={openBackupDir}>
          {t("wallpaper.backupDir")}
        </Button>
      </HStack>

      <VStack spacing={5} align="stretch">
        {attachError && (
          <LiquidGlassCard px={4} py={3}>
            <HStack spacing={2} color="red.400">
              <Text fontSize="sm" flex="1" wordBreak="break-all">
                {attachError}
              </Text>
              <IconButton
                aria-label="dismiss"
                size="xs"
                variant="ghost"
                icon={<X size={14} />}
                onClick={() => setAttachError(null)}
              />
            </HStack>
          </LiquidGlassCard>
        )}

        {/* 操作区：导入文件夹 + 暂停 / 全屏暂停 / 恢复静态 */}
        <LiquidGlassCard px={4} py={4}>
          <VStack align="stretch" spacing={3}>
            <HStack flexWrap="wrap" spacing={3}>
              <Button
                leftIcon={<FolderOpen />}
                colorScheme="blue"
                size="sm"
                onClick={() => handleImportFolder(false)}
                isLoading={loading}
              >
                {t("wallpaper.importFolder")}
              </Button>
              <Button
                leftIcon={<FolderPlus />}
                colorScheme="blue"
                variant="outline"
                size="sm"
                onClick={() => handleImportFolder(true)}
              >
                {t("wallpaper.importFolderRecursive")}
              </Button>
              <Button
                size="sm"
                leftIcon={userPaused ? <Play size={14} /> : <Pause size={14} />}
                colorScheme={userPaused ? "green" : "orange"}
                variant="outline"
                onClick={toggleUserPaused}
              >
                {userPaused ? t("wallpaper.resumeWallpaper") : t("wallpaper.pauseWallpaper")}
              </Button>
              <HStack spacing={2}>
                <Text fontSize="xs" color={subTextColor}>
                  {t("wallpaper.fullscreenPause")}
                </Text>
                <Switch
                  size="sm"
                  colorScheme="blue"
                  isChecked={fullscreenPause}
                  onChange={(e) => void toggleFullscreenPause(e.target.checked)}
                />
              </HStack>
              <Button
                size="sm"
                leftIcon={<MonitorPlay size={14} />}
                variant="outline"
                onClick={() => void restoreStatic(TARGET_ALL)}
              >
                {t("wallpaper.restoreStatic")}
              </Button>
            </HStack>
            {folders.length > 0 && (
              <HStack flexWrap="wrap" spacing={2}>
                {folders.map((f) => (
                  <Badge key={f.path} colorScheme="blue" variant="subtle" display="flex" alignItems="center" px={2} py={1} maxW="420px">
                    <Text fontSize="xs" isTruncated title={f.path}>
                      {f.path}
                    </Text>
                    <Badge ml={2} fontSize="2xs" colorScheme={f.recursive ? "purple" : "gray"}>
                      {f.recursive ? t("wallpaper.recursiveBadge") : t("wallpaper.singleBadge")}
                    </Badge>
                    <IconButton
                      aria-label="remove-folder"
                      size="xs"
                      variant="ghost"
                      ml={1}
                      icon={<X size={12} />}
                      onClick={() => setFolders((prev) => prev.filter((x) => x.path !== f.path))}
                    />
                  </Badge>
                ))}
              </HStack>
            )}
          </VStack>
        </LiquidGlassCard>

        {/* 屏幕状态 + 应用目标 */}
        <LiquidGlassCard px={4} py={4}>
          <VStack align="stretch" spacing={3}>
            <HStack flexWrap="wrap" spacing={3}>
              <HStack spacing={2}>
                <Monitor size={18} color={themeColorHex} />
                <Text fontSize="md" fontWeight="semibold" color={headingColor}>
                  {t("wallpaper.screens")}
                </Text>
              </HStack>
              <Box flex="1" />
              <Text fontSize="xs" color={subTextColor}>
                {t("wallpaper.applyTarget")}
              </Text>
              <Select size="xs" width="220px" value={targetLabel} onChange={(e) => setTargetLabel(e.target.value)}>
                <option value={TARGET_ALL}>{t("wallpaper.allScreens")}</option>
                {screens.map((s) => (
                  <option key={s.label} value={s.label}>
                    {s.name} ({s.width}×{s.height})
                  </option>
                ))}
              </Select>
            </HStack>
            <SimpleGrid columns={{ base: 1, md: 2, lg: 3 }} spacing={3}>
              {screens.map((s) => (
                <Box key={s.label} p={3} borderRadius="lg" border="1px solid" borderColor="whiteAlpha.300">
                  <HStack justify="space-between" mb={1}>
                    <Text fontSize="sm" fontWeight="semibold" color={headingColor} isTruncated title={s.name}>
                      {s.name}
                    </Text>
                    <Badge fontSize="2xs" colorScheme="gray">
                      {s.width}×{s.height}
                    </Badge>
                  </HStack>
                  <Text fontSize="xs" color={subTextColor} isTruncated title={s.wallpaperPath ?? ""}>
                    {s.wallpaperPath ? baseName(s.wallpaperPath) : t("wallpaper.none")}
                  </Text>
                  <HStack mt={2} spacing={2}>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setTargetLabel(s.label);
                      }}
                    >
                      {t("wallpaper.selectThisScreen")}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      colorScheme="red"
                      isDisabled={!s.wallpaperPath}
                      onClick={() => void restoreStatic(s.label)}
                    >
                      {t("wallpaper.restoreStatic")}
                    </Button>
                  </HStack>
                </Box>
              ))}
            </SimpleGrid>
          </VStack>
        </LiquidGlassCard>

        {/* 定时切换 + HTML 交互 */}
        <LiquidGlassCard px={4} py={4}>
          <VStack align="stretch" spacing={3}>
            <HStack flexWrap="wrap" spacing={3}>
              <Clock size={18} color={themeColorHex} />
              <Text fontSize="md" fontWeight="semibold" color={headingColor}>
                {t("wallpaper.timedTitle")}
              </Text>
              <Text fontSize="xs" color={subTextColor}>
                {timedScreenCount > 0 ? `(${timedScreenCount})` : ""}
              </Text>
              <Box flex="1" />
              <Button
                size="sm"
                leftIcon={<Clock size={14} />}
                colorScheme="purple"
                variant="outline"
                onClick={() => {
                  setTimedInitialAdd(null);
                  setTimedOpen(true);
                }}
              >
                {t("wallpaper.timedOpen")}
              </Button>
            </HStack>
            <Divider />
            <HStack flexWrap="wrap" spacing={5}>
              <HStack spacing={2}>
                <Volume2 size={16} color={themeColorHex} />
                <Text fontSize="sm" fontWeight="semibold" color={headingColor}>
                  {t("wallpaper.htmlInteraction")}
                </Text>
              </HStack>
              <HStack spacing={2}>
                <Text fontSize="xs" color={subTextColor}>
                  {t("wallpaper.htmlMouse")}
                </Text>
                <Switch
                  size="sm"
                  colorScheme="blue"
                  isChecked={htmlMouse}
                  onChange={(e) => applyHtmlInteraction({ mouse: e.target.checked })}
                />
              </HStack>
              <HStack spacing={2}>
                <Text fontSize="xs" color={subTextColor}>
                  {t("wallpaper.htmlKeyboard")}
                </Text>
                <Switch
                  size="sm"
                  colorScheme="blue"
                  isChecked={htmlKeyboard}
                  onChange={(e) => applyHtmlInteraction({ keyboard: e.target.checked })}
                />
              </HStack>
              <HStack spacing={2}>
                <Text fontSize="xs" color={subTextColor}>
                  {t("wallpaper.htmlAudio")}
                </Text>
                <Switch
                  size="sm"
                  colorScheme="blue"
                  isChecked={htmlAudio}
                  onChange={(e) => applyHtmlInteraction({ audio: e.target.checked })}
                />
              </HStack>
            </HStack>
          </VStack>
        </LiquidGlassCard>

        {/* 壁纸网格 */}
        {wallpapers.length > 0 && (
          <LiquidGlassCard px={4} py={4}>
            <HStack mb={3}>
              <Images size={18} color={themeColorHex} />
              <Text fontSize="md" fontWeight="semibold" color={headingColor}>
                {t("wallpaper.list")}
              </Text>
              <Text fontSize="xs" color={subTextColor}>
                ({wallpapers.length})
              </Text>
            </HStack>
            <SimpleGrid columns={{ base: 3, md: 4, lg: 6 }} spacing={3}>
              {visible.map((path) => (
                <Box
                  key={path}
                  position="relative"
                  borderRadius="lg"
                  overflow="hidden"
                  border="2px solid"
                  css={{ contentVisibility: "auto", containIntrinsicSize: "160px" }}
                  borderColor={settingPath === path ? themeColorHex : "transparent"}
                  cursor="pointer"
                  onClick={() => void applyWallpaper(path)}
                  onContextMenu={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    setCtxMenu({ x: e.clientX, y: e.clientY, path });
                  }}
                  _hover={{ borderColor: themeColorHex }}
                >
                  <WallpaperThumb path={path} videoAttempt={thumbAttempts[path] ?? 0} />
                  {screens.some((s) => s.wallpaperPath === path) && (
                    <Box position="absolute" top={1} left={1}>
                      <Badge colorScheme="green" variant="solid" fontSize="2xs">
                        {t("wallpaper.dynamicActive")}
                      </Badge>
                    </Box>
                  )}
                  {settingPath === path && (
                    <Box position="absolute" inset={0} display="flex" alignItems="center" justifyContent="center" bg="blackAlpha.500">
                      <Spinner size="sm" color="white" />
                    </Box>
                  )}
                </Box>
              ))}
            </SimpleGrid>
            {wallpapers.length > visibleCount && (
              <Button mt={4} size="sm" variant="outline" onClick={() => setVisibleCount((v) => v + PAGE_SIZE)}>
                {t("wallpaper.showMore")} ({wallpapers.length - visibleCount})
              </Button>
            )}
            <Button
              mt={4}
              ml={wallpapers.length > visibleCount ? 2 : 0}
              size="sm"
              leftIcon={<RefreshCw />}
              variant="outline"
              onClick={() => setFolders((prev) => [...prev])}
            >
              {t("wallpaper.refresh")}
            </Button>
          </LiquidGlassCard>
        )}

        {/* 历史记录 */}
        {history.length > 0 && (
          <LiquidGlassCard px={4} py={4}>
            <HStack mb={3}>
              <Play size={16} color={themeColorHex} />
              <Text fontSize="md" fontWeight="semibold" color={headingColor}>
                {t("wallpaper.history")}
              </Text>
            </HStack>
            <SimpleGrid columns={{ base: 4, md: 6, lg: 8 }} spacing={3}>
              {history.map((h) => (
                <Box
                  key={h.path + h.time}
                  position="relative"
                  borderRadius="md"
                  overflow="hidden"
                  border="2px solid"
                  borderColor="transparent"
                  cursor="pointer"
                  onClick={() => void applyWallpaper(h.path)}
                  onContextMenu={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    setCtxMenu({ x: e.clientX, y: e.clientY, path: h.path });
                  }}
                  _hover={{ borderColor: themeColorHex }}
                >
                  <WallpaperThumb path={h.path} videoAttempt={thumbAttempts[h.path] ?? 0} />
                </Box>
              ))}
            </SimpleGrid>
          </LiquidGlassCard>
        )}

        {wallpapers.length === 0 && (
          <LiquidGlassCard px={6} py={8} textAlign="center">
            <Text color={subTextColor} fontSize="sm">
              {t("wallpaper.emptyHint")}
            </Text>
          </LiquidGlassCard>
        )}
      </VStack>

      {/* 右键菜单 */}
      {ctxMenu && (
        <VStack
          position="fixed"
          top={ctxMenu.y}
          left={ctxMenu.x}
          zIndex={1401}
          bg={liquidGlassEnabled ? glassMenuBg : menuBg}
          sx={
            liquidGlassEnabled
              ? {
                  backdropFilter: `blur(${liquidGlassBlur}px) saturate(1.3)`,
                  WebkitBackdropFilter: `blur(${liquidGlassBlur}px) saturate(1.3)`,
                }
              : undefined
          }
          borderRadius="md"
          boxShadow="lg"
          p={1}
          spacing={0}
          align="stretch"
          minW="220px"
          border="1px solid"
          borderColor={liquidGlassEnabled ? glassMenuBorder : menuBorder}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <Button
            size="sm"
            variant="ghost"
            justifyContent="flex-start"
            leftIcon={<MonitorPlay size={14} />}
            onClick={() => {
              void applyWallpaper(ctxMenu.path);
              setCtxMenu(null);
            }}
          >
            {t("wallpaper.menuApply")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            justifyContent="flex-start"
            leftIcon={<Clock size={14} />}
            onClick={() => {
              setTimedInitialAdd(ctxMenu.path);
              setTimedOpen(true);
              setCtxMenu(null);
            }}
          >
            {t("wallpaper.menuTimed")}
          </Button>
          {ctxKind === "video" && (
            <>
              <Button
                size="sm"
                variant="ghost"
                justifyContent="flex-start"
                leftIcon={<Sparkles size={14} />}
                onClick={() => {
                  setRepairMode(false);
                  setOptimizePath(ctxMenu.path);
                  setCtxMenu(null);
                }}
              >
                {t("wallpaper.menuOptimize")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                justifyContent="flex-start"
                leftIcon={<Wrench size={14} />}
                onClick={() => {
                  setRepairMode(true);
                  setOptimizePath(ctxMenu.path);
                  setCtxMenu(null);
                }}
              >
                {t("wallpaper.menuRepair")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                justifyContent="flex-start"
                leftIcon={<RotateCcw size={14} />}
                onClick={() => {
                  setThumbAttempts((prev) => ({ ...prev, [ctxMenu.path]: (prev[ctxMenu.path] ?? 0) + 1 }));
                  setCtxMenu(null);
                }}
              >
                {t("wallpaper.menuRegenThumb")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                justifyContent="flex-start"
                leftIcon={<ShieldCheck size={14} />}
                onClick={() => {
                  const p = ctxMenu.path;
                  setCtxMenu(null);
                  void runAv1Diagnose(p);
                }}
              >
                {t("wallpaper.menuAv1")}
              </Button>
            </>
          )}
          {ctxKind === "image" && (
            <Button
              size="sm"
              variant="ghost"
              justifyContent="flex-start"
              leftIcon={<Pencil size={14} />}
              onClick={() => {
                setEditingPath(ctxMenu.path);
                setCtxMenu(null);
              }}
            >
              {t("wallpaper.menuEdit")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            justifyContent="flex-start"
            color="red.300"
            leftIcon={<Trash2 size={14} />}
            onClick={() => removeWallpaper(ctxMenu.path)}
          >
            {t("wallpaper.menuRemove")}
          </Button>
        </VStack>
      )}

      {/* 图片编辑器（仅图片） */}
      {editingPath && (
        <WallpaperEditor path={editingPath} onClose={() => setEditingPath(null)} onSaved={handleEditorSaved} />
      )}

      {/* 视频优化 / 一键修复 */}
      {optimizePath && (
        <OptimizeModal
          path={optimizePath}
          oneClickRepair={repairMode}
          onClose={() => setOptimizePath(null)}
          onDone={(p) => {
            // 转码替换后旧封面缓存已失效：下一次渲染自动重新生成
            setThumbAttempts((prev) => ({ ...prev, [p]: (prev[p] ?? 0) + 1 }));
          }}
        />
      )}

      {/* 定时切换规则 */}
      <TimedModal
        open={timedOpen}
        screens={screens}
        mediaPaths={wallpapers}
        initialAdd={timedInitialAdd}
        onClose={() => setTimedOpen(false)}
        onSaved={(rules) => setTimedRules(rules)}
      />

      {/* AV1 诊断结果 */}
      {av1Result && (
        <Modal isOpen onClose={() => setAv1Result(null)} size="md" isCentered>
          <ModalOverlay />
          <ModalContent>
            <ModalHeader>{t("wallpaper.av1Title")}</ModalHeader>
            <ModalCloseButton />
            <ModalBody>
              <VStack align="stretch" spacing={3}>
                <Text fontSize="sm" color="gray.400" wordBreak="break-all">
                  {baseName(av1Result.path)}
                </Text>
                <Text fontSize="sm">
                  {av1Result.diag.isAv1 ? t("wallpaper.av1IsAv1") : t("wallpaper.av1NotAv1")}
                </Text>
                {av1Result.diag.isAv1 && (
                  <Text fontSize="sm" color={av1Result.diag.decoderAvailable ? "green.400" : "orange.400"}>
                    {av1Result.diag.decoderAvailable ? t("wallpaper.av1Available") : t("wallpaper.av1Missing")}
                  </Text>
                )}
                {av1Result.diag.needsExtension && (
                  <HStack>
                    <Button size="sm" colorScheme="orange" onClick={() => openAv1ExtensionStore().catch(() => {})}>
                      {t("wallpaper.av1OpenStore")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => openAv1ExtensionPage().catch(() => {})}>
                      {t("wallpaper.av1OpenPage")}
                    </Button>
                  </HStack>
                )}
              </VStack>
            </ModalBody>
            <ModalFooter>
              <Button size="sm" variant="ghost" mr={2} onClick={() => void runAv1Diagnose(av1Result.path)}>
                {t("wallpaper.av1Recheck")}
              </Button>
              <Button size="sm" colorScheme="blue" onClick={() => setAv1Result(null)}>
                {t("wallpaper.close")}
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
      )}
    </Box>
  );
}