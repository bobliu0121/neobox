import { useCallback, useEffect, useState } from "react";
import {
  Badge,
  Box,
  Button,
  Divider,
  FormControl,
  FormHelperText,
  FormLabel,
  HStack,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  Spinner,
  Text,
  VStack,
  useColorModeValue,
  useToast,
} from "@chakra-ui/react";
import { useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  ListMusic,
  Music2,
  Plus,
  Save,
  Trash2,
} from "lucide-react";
import { LiquidGlassCard } from "@/components/special/liquid-glass-card";
import { useAdaptiveTextColor } from "@/hooks/use-adaptive-text-color";
import { useThemeColor } from "@/contexts/theme-color-context";
import { useFileDrop } from "@/hooks/use-file-drop";
import { FileDropOverlay } from "@/components/ui/file-drop-overlay";

interface PlaylistEntry {
  index: number;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
}

interface PlaylistSummary {
  path: string;
  title: string;
  songCount: number;
  durationMs: number;
  size: number;
  entries: PlaylistEntry[];
}

interface PendingEntry {
  path: string;
  name: string;
  title: string;
  artist: string;
  durationMs: number;
}

interface CombineResult {
  outputPath: string;
  songCount: number;
  durationMs: number;
  size: number;
}

const formatDuration = (ms: number) => {
  if (!ms || ms <= 0) return "--:--";
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const formatSize = (bytes: number) => {
  if (!bytes) return "0 B";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * 内置工具：NBMusic 歌单（把多个 `.nbmusic` 组合成一个歌单容器）。
 *
 * 与旧的「一次选完所有文件」不同，这里可以：
 * - 先建一个只有一两首的歌单，之后随时回来继续追加；
 * - 已存在的歌单打开后直接追加，不必重新导入里面的歌曲；
 * - 勾选移除已有条目。
 */
export default function NbmusicCombinePage() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const toast = useToast();
  const { config: themeConfig } = useThemeColor();
  const adaptiveTitle = useAdaptiveTextColor();
  const headingColor = useColorModeValue("gray.800", "#ffffff");
  const subTextColor = useColorModeValue("gray.500", "#ffffff");
  const fieldBg = useColorModeValue("whiteAlpha.700", "whiteAlpha.100");
  const rowBg = useColorModeValue("whiteAlpha.600", "whiteAlpha.100");

  const [playlistPath, setPlaylistPath] = useState("");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState<PlaylistSummary | null>(null);
  const [pending, setPending] = useState<PendingEntry[]>([]);
  const [removeIndexes, setRemoveIndexes] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadSummary = useCallback(
    async (path: string) => {
      if (!path) {
        setSummary(null);
        return;
      }
      setLoading(true);
      try {
        const info = await invoke<PlaylistSummary | null>("nbmusic_playlist_summary", { path });
        setSummary(info);
        if (info?.title) setTitle(info.title);
      } catch (e) {
        setSummary(null);
        toast({ title: "读取歌单失败", description: String(e), status: "error", duration: 4000 });
      } finally {
        setLoading(false);
      }
    },
    [toast],
  );

  const handlePickPlaylist = useCallback(async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        title: "选择 .nbmusic 歌单（或新建一个）",
        filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
      });
      if (typeof selected !== "string") return;
      setPlaylistPath(selected);
      setPending([]);
      setRemoveIndexes([]);
      await loadSummary(selected);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 4000 });
    }
  }, [loadSummary, toast]);

  const handleNewPlaylist = useCallback(async () => {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const target = await save({
        title: "新建 .nbmusic 歌单",
        defaultPath: "未命名歌单.nbmusic",
        filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
      });
      if (typeof target !== "string") return;
      setPlaylistPath(target);
      setSummary(null);
      setPending([]);
      setRemoveIndexes([]);
      setTitle("");
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 4000 });
    }
  }, [toast]);

  const addPaths = useCallback((paths: string[]) => {
    const files = paths.filter((path) => /\.nbmusic$/i.test(path));
    if (!files.length) {
      toast({ title: "请选择 .nbmusic 文件", status: "warning", duration: 2500 });
      return;
    }
    setPending((current) => {
      const known = new Set(current.map((item) => item.path.toLowerCase()));
      const target = playlistPath.toLowerCase();
      const next = [...current];
      for (const path of files) {
        const key = path.toLowerCase();
        if (key === target || known.has(key)) continue;
        known.add(key);
        next.push({
          path,
          name: baseName(path),
          title: baseName(path).replace(/\.nbmusic$/i, ""),
          artist: "",
          durationMs: 0,
        });
      }
      return next;
    });
  }, [playlistPath, toast]);

  const handleAddFiles = useCallback(async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: true,
        title: "选择要加入歌单的 .nbmusic（可多次添加）",
        filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
      });
      if (!selected) return;
      const paths = (Array.isArray(selected) ? selected : [selected]).filter(
        (path): path is string => typeof path === "string",
      );
      addPaths(paths);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 4000 });
    }
  }, [addPaths, toast]);

  const handleDrop = useCallback(
    (paths: string[]) => {
      // 拖入单个歌单文件 = 打开它继续追加；拖入多个 = 作为待添加条目
      if (paths.length === 1 && /\.nbmusic$/i.test(paths[0])) {
        if (!playlistPath) {
          setPlaylistPath(paths[0]);
          void loadSummary(paths[0]);
          return;
        }
      }
      addPaths(paths);
    },
    [addPaths, loadSummary, playlistPath],
  );

  const { isDragging, dropProps } = useFileDrop(handleDrop);

  const movePending = useCallback((index: number, offset: number) => {
    setPending((current) => {
      const next = [...current];
      const target = index + offset;
      if (target < 0 || target >= next.length) return current;
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }, []);

  const toggleRemove = useCallback((index: number) => {
    setRemoveIndexes((current) =>
      current.includes(index) ? current.filter((item) => item !== index) : [...current, index],
    );
  }, []);

  const handleWrite = useCallback(async () => {
    if (!pending.length && !removeIndexes.length) {
      toast({ title: "没有需要写入的内容", description: "先添加几个 .nbmusic，或勾选要移除的条目", status: "warning", duration: 3000 });
      return;
    }
    if (!playlistPath && removeIndexes.length > 0) {
      toast({ title: "移除条目需要先打开已有歌单", status: "warning", duration: 3000 });
      return;
    }

    // 允许「先导入子 nbmusic，保存时再选落点」：没选歌单文件就先问保存位置，
    // 文件还不存在就当作新建歌单一次性组装。
    let targetPath = playlistPath;
    if (!targetPath) {
      try {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const picked = await save({
          title: "保存 .nbmusic 歌单",
          defaultPath: `${(title.trim() || "未命名歌单").replace(/[\\/:*?"<>|]/g, "_")}.nbmusic`,
          filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
        });
        if (typeof picked !== "string") return;
        targetPath = picked;
        setPlaylistPath(picked);
      } catch (e) {
        toast({ title: "无法打开保存对话框", description: String(e), status: "error", duration: 4000 });
        return;
      }
    }

    const isExisting = !!summary && summary.path.toLowerCase() === targetPath.toLowerCase();
    if (!isExisting && removeIndexes.length > 0) {
      toast({ title: "新歌单没有可移除的条目", status: "warning", duration: 3000 });
      return;
    }

    setSaving(true);
    try {
      const result = isExisting
        ? await invoke<CombineResult>("append_nbmusic_playlist", {
            playlistPath: targetPath,
            paths: pending.map((item) => item.path),
            title: title.trim() || null,
            removeIndexes,
          })
        : await invoke<CombineResult>("assemble_nbmusic_playlist", {
            paths: pending.map((item) => item.path),
            output: targetPath,
            title: title.trim() || null,
          });
      toast({
        title: "歌单已保存",
        description: `共 ${result.songCount} 首 · ${formatSize(result.size)} · ${result.outputPath}`,
        status: "success",
        duration: 4000,
      });
      setPending([]);
      setRemoveIndexes([]);
      await loadSummary(result.outputPath);
    } catch (e) {
      toast({ title: "写入歌单失败", description: String(e), status: "error", duration: 5000 });
    } finally {
      setSaving(false);
    }
  }, [loadSummary, pending, playlistPath, removeIndexes, summary, title, toast]);

  // 打开页面时若带了 ?path=，直接载入
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const preset = params.get("path");
    if (preset) {
      setPlaylistPath(preset);
      void loadSummary(preset);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const existingCount = summary?.songCount ?? 0;
  const finalCount = existingCount - removeIndexes.length + pending.length;

  return (
    <Box pt={8} pb={8} {...dropProps}>
      <FileDropOverlay visible={isDragging} hint="松开即可加入歌单（.nbmusic，可拖多个）" />

      <HStack justify="space-between" mb={5} flexWrap="wrap" gap={2}>
        <HStack>
          <IconButton
            aria-label={t("builtinTools.back")}
            icon={<ArrowLeft size={20} />}
            variant="ghost"
            onClick={() => navigate("/builtin-tools")}
            color={headingColor}
          />
          <Heading size="lg" color={adaptiveTitle.text} textShadow={adaptiveTitle.shadow}>
            <HStack spacing={2}>
              <ListMusic size={24} />
              <Text>{t("nbmusicCombine.title")}</Text>
            </HStack>
          </Heading>
          <Badge colorScheme="teal" fontSize="2xs">
            v1.0
          </Badge>
        </HStack>
        <HStack spacing={2} flexWrap="wrap">
          <Button size="sm" variant="outline" leftIcon={<FolderOpen size={15} />} onClick={handlePickPlaylist} isLoading={loading}>
            {t("nbmusicCombine.open")}
          </Button>
          <Button size="sm" variant="ghost" leftIcon={<Plus size={15} />} onClick={handleNewPlaylist}>
            {t("nbmusicCombine.new")}
          </Button>
          <Button
            size="sm"
            colorScheme="teal"
            leftIcon={<Save size={15} />}
            onClick={handleWrite}
            isLoading={saving}
            loadingText="写入中…"
          >
            {t("nbmusicCombine.write")}
          </Button>
        </HStack>
      </HStack>

      <LiquidGlassCard p={4} mb={4}>
        <VStack align="stretch" spacing={3}>
          <HStack justify="space-between" flexWrap="wrap" gap={2}>
            <Text fontSize="sm" fontWeight="bold">{t("nbmusicCombine.target")}</Text>
            <HStack spacing={2}>
              <Badge colorScheme={existingCount > 0 ? "teal" : "gray"} fontSize="2xs">
                已包含 {existingCount} 首
              </Badge>
              <Badge fontSize="2xs">待添加 {pending.length} 首</Badge>
              {removeIndexes.length > 0 && (
                <Badge colorScheme="red" fontSize="2xs">待移除 {removeIndexes.length} 首</Badge>
              )}
              <Badge colorScheme="blue" fontSize="2xs">保存后共 {Math.max(0, finalCount)} 首</Badge>
            </HStack>
          </HStack>
          <Input
            size="sm"
            value={playlistPath}
            onChange={(e) => setPlaylistPath(e.target.value)}
            onBlur={() => void loadSummary(playlistPath)}
            placeholder="歌单文件路径（.nbmusic，可留空：先加歌，保存时再选）"
            bg={fieldBg}
          />
          <FormControl>
            <FormLabel fontSize="xs">{t("nbmusicCombine.playlistTitle")}</FormLabel>
            <Input
              size="sm"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="歌单标题（留空则用文件名）"
              bg={fieldBg}
            />
            <FormHelperText fontSize="2xs">
              可以先点「添加 .nbmusic」把子文件都导入进来，最后再点「写入歌单」选择保存位置；
              也可以分多次追加到已有歌单里。
            </FormHelperText>
          </FormControl>
        </VStack>
      </LiquidGlassCard>

      <HStack align="start" spacing={4} flexWrap={{ base: "wrap", xl: "nowrap" }}>
        {/* 已有条目 */}
        <LiquidGlassCard p={4} flex="1 1 0" minW={{ base: "100%", xl: "0" }}>
          <VStack align="stretch" spacing={3}>
            <HStack justify="space-between">
              <HStack spacing={2}>
                <Music2 size={16} />
                <Text fontSize="sm" fontWeight="bold">歌单内已有</Text>
              </HStack>
              {loading && <Spinner size="xs" />}
            </HStack>
            <Divider />
            {!summary || summary.songCount === 0 ? (
              <Text fontSize="xs" opacity={0.6}>
                还没有条目。选择已存在的歌单会在这里列出，新歌单则从右侧「待添加」开始。
              </Text>
            ) : (
              <List spacing={1}>
                {summary.entries.map((entry) => {
                  const marked = removeIndexes.includes(entry.index);
                  return (
                    <ListItem key={`${entry.index}-${entry.title}`}>
                      <HStack
                        px={2}
                        py={1.5}
                        borderRadius="md"
                        bg={rowBg}
                        opacity={marked ? 0.45 : 1}
                        _hover={{ bg: "rgba(0,0,0,0.06)" }}
                        spacing={2}
                      >
                        <Text fontSize="2xs" w="24px" opacity={0.6}>{entry.index + 1}</Text>
                        <Box flex="1" minW={0}>
                          <Text fontSize="sm" noOfLines={1} textDecoration={marked ? "line-through" : undefined}>
                            {entry.title}
                          </Text>
                          <Text fontSize="2xs" opacity={0.6} noOfLines={1}>
                            {[entry.artist, entry.album].filter(Boolean).join(" · ") || "—"}
                          </Text>
                        </Box>
                        <Text fontSize="2xs" opacity={0.6}>{formatDuration(entry.durationMs)}</Text>
                        <IconButton
                          aria-label={marked ? "取消移除" : "移除"}
                          icon={<Trash2 size={13} />}
                          size="xs"
                          variant="ghost"
                          colorScheme={marked ? "gray" : "red"}
                          onClick={() => toggleRemove(entry.index)}
                        />
                      </HStack>
                    </ListItem>
                  );
                })}
              </List>
            )}
            <Text fontSize="2xs" opacity={0.55}>
              勾选垃圾桶标记为移除，点「写入歌单」后才会真正从文件里删掉。
            </Text>
          </VStack>
        </LiquidGlassCard>

        {/* 待添加 */}
        <LiquidGlassCard p={4} flex="1 1 0" minW={{ base: "100%", xl: "0" }}>
          <VStack align="stretch" spacing={3}>
            <HStack justify="space-between">
              <HStack spacing={2}>
                <Plus size={16} />
                <Text fontSize="sm" fontWeight="bold">待添加</Text>
              </HStack>
              <Button size="xs" variant="outline" leftIcon={<Plus size={13} />} onClick={handleAddFiles}>
                添加 .nbmusic
              </Button>
            </HStack>
            <Divider />
            {pending.length === 0 ? (
              <Text fontSize="xs" opacity={0.6}>
                点「添加 .nbmusic」或直接把文件拖进窗口，可以一次选多个，也可以分很多次慢慢加。
              </Text>
            ) : (
              <List spacing={1}>
                {pending.map((entry, index) => (
                  <ListItem key={entry.path}>
                    <HStack px={2} py={1.5} borderRadius="md" bg={rowBg} spacing={2}>
                      <Text fontSize="2xs" w="24px" opacity={0.6}>{index + 1}</Text>
                      <Box flex="1" minW={0}>
                        <Text fontSize="sm" noOfLines={1}>{entry.title}</Text>
                        <Text fontSize="2xs" opacity={0.55} noOfLines={1} wordBreak="break-all" className="selectable-text">{entry.path}</Text>
                      </Box>
                      <IconButton aria-label="上移" icon={<ChevronUp size={13} />} size="xs" variant="ghost" onClick={() => movePending(index, -1)} isDisabled={index === 0} />
                      <IconButton aria-label="下移" icon={<ChevronDown size={13} />} size="xs" variant="ghost" onClick={() => movePending(index, 1)} isDisabled={index === pending.length - 1} />
                      <IconButton
                        aria-label="移除"
                        icon={<Trash2 size={13} />}
                        size="xs"
                        variant="ghost"
                        colorScheme="red"
                        onClick={() => setPending((current) => current.filter((_, i) => i !== index))}
                      />
                    </HStack>
                  </ListItem>
                ))}
              </List>
            )}
            <Text fontSize="2xs" opacity={0.55}>
              顺序即播放顺序；写入后歌单会带上列表循环，直接用播放器打开即可。
            </Text>
          </VStack>
        </LiquidGlassCard>
      </HStack>

      {themeConfig?.primaryColor && (
        <Text fontSize="2xs" opacity={0.35} mt={4} textAlign="center">
          条目会以原始 `.nbmusic` 原样嵌入歌单容器，不重新编码音频。
        </Text>
      )}
    </Box>
  );
}
