import { useCallback, useMemo, useState } from "react";
import {
  Badge,
  Box,
  Button,
  Divider,
  HStack,
  Heading,
  IconButton,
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
  FileAudio,
  FolderOpen,
  Image as ImageIcon,
  Subtitles,
  Scissors,
  Unlink,
} from "lucide-react";
import { LiquidGlassCard } from "@/components/special/liquid-glass-card";
import { useAdaptiveTextColor } from "@/hooks/use-adaptive-text-color";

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

interface NbmusicProbe {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  audioTracks: { codec: string; channels: number }[];
  subtitleTracks: unknown[];
  hasCover: boolean;
  link: { provider: string; songId: string } | null;
}

interface ExtractOutcome {
  kind: string;
  title: string;
  outputDir: string;
  files: string[];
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

/** 取文件所在目录，拼一个默认输出目录（Windows 路径直接用字符串处理，避免额外依赖）。 */
const defaultOutputDir = (path: string) => {
  const dir = path.replace(/[\\/][^\\/]+$/, "");
  const stem = baseName(path).replace(/\.nbmusic$/i, "");
  return `${dir}\\拆解 - ${stem}`;
};

/**
 * 内置工具：拆解 `.nbmusic`。
 *
 * - 歌单容器：拆成一个个独立的子 `.nbmusic`；
 * - 普通工程：拆出音频（原编码）、字幕（LRC）、封面、元信息 JSON。
 */
export default function NbmusicSplitPage() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const toast = useToast();
  const adaptiveTitle = useAdaptiveTextColor();
  const headingColor = useColorModeValue("gray.800", "#ffffff");
  const subTextColor = useColorModeValue("gray.500", "#ffffff");
  const fieldBg = useColorModeValue("whiteAlpha.700", "whiteAlpha.100");

  const [filePath, setFilePath] = useState("");
  const [playlist, setPlaylist] = useState<PlaylistSummary | null>(null);
  const [probe, setProbe] = useState<NbmusicProbe | null>(null);
  const [outputDir, setOutputDir] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ExtractOutcome | null>(null);

  const inspect = useCallback(
    async (path: string) => {
      setLoading(true);
      setOutcome(null);
      try {
        const info = await invoke<PlaylistSummary | null>("nbmusic_playlist_summary", { path });
        setPlaylist(info);
        if (info) {
          setProbe(null);
          return;
        }
        const detail = await invoke<NbmusicProbe>("probe_nbmusic", { path });
        setProbe(detail);
      } catch (e) {
        setPlaylist(null);
        setProbe(null);
        toast({ title: "读取 .nbmusic 失败", description: String(e), status: "error", duration: 5000 });
      } finally {
        setLoading(false);
      }
    },
    [toast],
  );

  const handlePickFile = useCallback(async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: false,
        title: "选择要拆解的 .nbmusic",
        filters: [{ name: "NBMusic", extensions: ["nbmusic"] }],
      });
      if (typeof selected !== "string") return;
      setFilePath(selected);
      setOutputDir(defaultOutputDir(selected));
      await inspect(selected);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 4000 });
    }
  }, [inspect, toast]);

  const handlePickOutput = useCallback(async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({ directory: true, multiple: false, title: "选择输出文件夹" });
      if (typeof selected === "string") setOutputDir(selected);
    } catch (e) {
      toast({ title: String(e), status: "error", duration: 4000 });
    }
  }, [toast]);

  const run = useCallback(
    async (command: "split_nbmusic_playlist" | "extract_nbmusic_parts") => {
      if (!filePath) return;
      if (!outputDir.trim()) {
        toast({ title: "请先选择输出文件夹", status: "warning", duration: 2500 });
        return;
      }
      setBusy(true);
      setOutcome(null);
      try {
        const result = await invoke<ExtractOutcome>(command, { path: filePath, outputDir });
        setOutcome(result);
        toast({
          title: "拆解完成",
          description: `共 ${result.files.length} 个文件 · ${result.outputDir}`,
          status: "success",
          duration: 5000,
        });
      } catch (e) {
        toast({ title: "拆解失败", description: String(e), status: "error", duration: 6000 });
      } finally {
        setBusy(false);
      }
    },
    [filePath, outputDir, toast],
  );

  const reveal = useCallback(async (target: string) => {
    try {
      await invoke("reveal_large_file", { path: target });
    } catch (e) {
      toast({ title: "无法打开文件夹", description: String(e), status: "warning", duration: 4000 });
    }
  }, [toast]);

  const kindText = useMemo(() => {
    if (loading) return "读取中…";
    if (playlist) return `歌单容器 · ${playlist.songCount} 首`;
    if (probe) return `单个工程 · ${formatDuration(probe.durationMs)}`;
    return "尚未选择文件";
  }, [loading, playlist, probe]);

  return (
    <Box pt={8} pb={8}>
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
              <Scissors size={24} />
              <Text>{t("nbmusicSplit.title")}</Text>
            </HStack>
          </Heading>
          <Badge colorScheme="orange" fontSize="2xs">
            BETA
          </Badge>
        </HStack>
        <HStack spacing={2}>
          <Button size="sm" variant="outline" leftIcon={<FolderOpen size={15} />} onClick={handlePickFile} isLoading={loading}>
            选择 .nbmusic
          </Button>
          {outcome && (
            <Button size="sm" variant="ghost" onClick={() => void reveal(outcome.outputDir)}>
              打开输出文件夹
            </Button>
          )}
        </HStack>
      </HStack>

      <LiquidGlassCard p={4} mb={4}>
        <VStack align="stretch" spacing={3}>
          <HStack justify="space-between" flexWrap="wrap" gap={2}>
            <Text fontSize="sm" fontWeight="bold">源文件</Text>
            <Badge fontSize="2xs">{kindText}</Badge>
          </HStack>
          <Text fontSize="xs" opacity={0.7} wordBreak="break-all">
            {filePath || "还没有选择文件。歌单容器会被拆成子 .nbmusic，单个工程会拆出音频 / 字幕 / 封面。"}
          </Text>
          {playlist && (
            <Text fontSize="xs" opacity={0.75}>
              {playlist.title} · 共 {playlist.songCount} 首 · {formatDuration(playlist.durationMs)} · {formatSize(playlist.size)}
            </Text>
          )}
          {probe && (
            <HStack spacing={4} flexWrap="wrap" fontSize="xs" opacity={0.75}>
              <Text>{probe.title}{probe.artist ? ` · ${probe.artist}` : ""}</Text>
              <Text>音轨 {probe.audioTracks.length}</Text>
              <Text>字幕 {probe.subtitleTracks.length}</Text>
              <Text>封面 {probe.hasCover ? "有" : "无"}</Text>
              {probe.link && <Text>{probe.link.provider} 链接</Text>}
            </HStack>
          )}
          <Divider />
          <HStack spacing={2} flexWrap="wrap">
            <Text fontSize="sm" fontWeight="bold" flexShrink={0}>输出到</Text>
            <Box
              flex="1 1 240px"
              minW="200px"
              px={3}
              py={1.5}
              fontSize="xs"
              borderRadius="md"
              bg={fieldBg}
              wordBreak="break-all"
            >
              {outputDir || "（未选择）"}
            </Box>
            <Button size="xs" variant="outline" onClick={handlePickOutput}>选择文件夹</Button>
          </HStack>
        </VStack>
      </LiquidGlassCard>

      <LiquidGlassCard p={4}>
        <VStack align="stretch" spacing={3}>
          <Text fontSize="sm" fontWeight="bold">拆解方式</Text>
          <HStack spacing={2} flexWrap="wrap">
            <Button
              size="sm"
              colorScheme="orange"
              leftIcon={<Unlink size={15} />}
              isDisabled={!playlist}
              isLoading={busy}
              onClick={() => void run("split_nbmusic_playlist")}
            >
              拆成子 .nbmusic
            </Button>
            <Button
              size="sm"
              colorScheme="teal"
              leftIcon={<FileAudio size={15} />}
              isDisabled={!probe}
              isLoading={busy}
              onClick={() => void run("extract_nbmusic_parts")}
            >
              拆出音频 / 字幕 / 封面
            </Button>
          </HStack>
          <Text fontSize="xs" opacity={0.6}>
            歌单容器拆出来的是独立可播放的子 `.nbmusic`；单个工程拆出来的是原始编码音频（aac / mp3 / flac / wav）、
            LRC 字幕、封面图片和一份元信息 JSON，方便拿去别的工具继续用。
          </Text>

          {busy && (
            <HStack spacing={2}>
              <Spinner size="xs" />
              <Text fontSize="xs" opacity={0.7}>正在写出文件…</Text>
            </HStack>
          )}

          {outcome && (
            <VStack align="stretch" spacing={2}>
              <HStack spacing={2}>
                <FileAudio size={14} />
                <Text fontSize="sm" fontWeight="bold">已写出 {outcome.files.length} 个文件</Text>
              </HStack>
              <List spacing={1} maxH="320px" overflowY="auto" fontSize="xs">
                {outcome.files.map((file) => (
                  <ListItem key={file} wordBreak="break-all" opacity={0.8}>
                    {baseName(file)}
                  </ListItem>
                ))}
              </List>
            </VStack>
          )}

          {!outcome && (playlist || probe) && (
            <HStack spacing={3} fontSize="xs" opacity={0.55} flexWrap="wrap">
              <HStack spacing={1}><Subtitles size={13} /><Text>字幕会转成标准 LRC</Text></HStack>
              <HStack spacing={1}><ImageIcon size={13} /><Text>封面按原图导出</Text></HStack>
            </HStack>
          )}
        </VStack>
      </LiquidGlassCard>
    </Box>
  );
}
