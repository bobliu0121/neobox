import { Routes, Route, useLocation, Navigate } from "react-router-dom";
import { Box } from "@chakra-ui/react";
import { MainLayout } from "./components/ui/main-layout";
import HomePage from "./pages/HomePage";
// 除 HomePage 外的路由页面全部改为懒加载（定义集中在 routes/lazy-pages.ts）：
// 之前这 46 个页面被静态导入，导致启动时 WebView2 必须先解析完 MusicPage / SettingsPage
// 这类数千行的重型模块才能画出第一帧；改成按需 import 后，首屏只解析真正用到的代码。
import {
  HardwarePage,
  SearchPage,
  OptimizePage,
  MemoryLimitPage,
  MemoryCleanupPage,
  SettingsPage,
  DiskHealthPage,
  OverlayPanelPage,
  BuiltinToolsPage,
  ResolutionConverterPage,
  ShaderCachePage,
  PowerManagementPage,
  StorageCleanPage,
  StartupManagerPage,
  ContextMenuManagerPage,
  DownloadAcceleratorPage,
  SystemOptimizerPage,
  NetworkOptimizerPage,
  PeripheralOptimizePage,
  WindowsUpdatePage,
  DesktopLyricsPage,
  DynamicIslandWindowPage,
  VerticalOverlayPage,
  SensorMonitorPage,
  RuntimeRepairPage,
  AppManagerPage,
  VtxVirtualizationPage,
  HiddenFeaturesPage,
  AudioEqPage,
  AutoClickerPage,
  CpuSchedulerPage,
  SpeedTestPage,
  CustomPage,
  NvidiaRecordingPage,
  RecordingPage,
  VirtualCameraPage,
  TimeSyncPage,
  ScreenTestPage,
  WallpaperPage,
  WallpaperWindowPage,
  BsodLogPage,
  ImageConverterPage,
  AudioConverterPage,
  AudioReversePage,
  AudioSpeedPage,
  VideoConverterPage,
  MkaMuxerPage,
  NbmusicEditorPage,
  NbmusicCombinePage,
  NbmusicSplitPage,
  CorruptFilePage,
  BilibiliDownloadPage,
  MusicPage,
  NbmusicPlayerPage,
  preloadMusicPage,
} from "./routes/lazy-pages";
import {
  RouteErrorBoundary,
  RouteFallback,
  TransparentWindowFallback,
  WindowFallback,
} from "./routes/route-fallback";
import { Suspense, useState, useEffect, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useMusicStore } from "./stores/music-store";

import { UpdateModal } from "./components/UpdateModal";
import { SplashScreen } from "./components/SplashScreen";
import { StartupAdModal } from "./components/ads/startup-ad-popup";
import { useAds } from "./hooks/use-ads";
import { useAppStartup } from "./contexts/app-startup-context";

import { DynamicIslandHost } from "./components/ui/dynamic-island";
import { AccelIslandBridge } from "./components/ui/accel-island-bridge";
import { IslandRemoteBridge } from "./components/ui/island-remote-bridge";
import { store } from "./lib/store";
import {
  DYNAMIC_WALLPAPER_STORE_KEY,
  dynamicWallpaperKind,
  setDynamicWallpaper,
  type DynamicWallpaperInfo,
} from "./lib/dynamic-wallpaper";

/** 启动完成后展示一次开屏广告弹窗（ads 为空时不显示任何内容） */
function StartupAdHost() {
  const { splash } = useAds();
  return <StartupAdModal ads={splash} />;
}

/**
 * 仅主窗口需要执行的启动副作用。
 *
 * 放在独立组件里而不是 App 内部：App 对各个独立窗口有早返回，
 * 主窗口专用的 Hook 如果写在早返回之后会违反 Hooks 调用顺序。
 */
function MainWindowEffects({ musicOnly = false }: { musicOnly?: boolean }) {
  const navigate = useNavigate();
  const lastOpenAudioRef = useRef<{ path: string; at: number } | null>(null);

  // 把 .mka / .nbmusic 拖到 exe，或双击文件关联启动后：
  // 导入本地歌库、立即播放并打开音乐模块
  const openAudioFile = useCallback(async (path: string) => {
    const key = path.toLowerCase();
    const last = lastOpenAudioRef.current;
    if (last && last.path === key && Date.now() - last.at < 1500) return;
    lastOpenAudioRef.current = { path: key, at: Date.now() };
    // 纯播放器页（双击 .nbmusic）用「有没有 currentSong」决定显示加载圈还是播放器，
    // 而冷启动解封装要 1~3 秒，这期间整个窗口只有一个转圈，看着就像卡住。
    // 先用文件名撑一个占位歌曲，让播放器立刻画出来，导入完成后再被真实信息替换。
    let placeholderId: string | null = null;
    if (!useMusicStore.getState().currentSong) {
      const fileName = path.split(/[\\/]/).pop() || path;
      const stem = fileName.replace(/\.[^.\\/]+$/, "");
      placeholderId = `pending:${key}`;
      useMusicStore.setState({
        currentSong: {
          provider: "local",
          id: placeholderId,
          name: stem || "正在载入…",
          artist: "",
          artists: [],
          album: "",
          cover: "",
          duration: 0,
          fee: 0,
          playable: true,
          language: 0,
          _localPath: path,
        },
        currentTime: 0,
        duration: 0,
        isPlaying: false,
      });
    }
    try {
      const store = useMusicStore.getState();
      // 直接用导入结果里的 Song 对象，不再回查 localSongs：
      // 冷启动时 loadLocalSongs 的读盘 Promise 可能与导入并行，回查会因为列表被
      // 短暂覆盖而找不到歌，导致占位歌曲被清掉、界面一直停在加载圈。
      const imported = await store.importLocalSongs([path]);
      const pick = (list: typeof imported.songs) =>
        list.find((item) => (item._localPath || "").toLowerCase() === key);
      let song = pick(imported.songs || []);
      if (!song) {
        // 仍然兜底查一次内存列表，并短暂重试，容忍读盘晚落地
        for (let i = 0; i < 6 && !song; i += 1) {
          song = pick(useMusicStore.getState().localSongs);
          if (!song) await new Promise((resolve) => setTimeout(resolve, 120));
        }
      }
      if (!song) {
        console.warn("[OpenAudio] imported but song not found:", path);
        // 导入失败（例如链接工程）时别把占位歌曲留在界面上
        if (placeholderId && useMusicStore.getState().currentSong?.id === placeholderId) {
          useMusicStore.setState({ currentSong: null });
        }
        return;
      }
      // 先进入音乐页并等待音频元素挂载，否则 playSong 会因 audioRef 为空直接返回。
      // 纯播放器页和 MusicPage 都是懒加载，冷启动时给 10 秒预算，避免 chunk 还没挂载
      // 就被 2 秒超时打断，表现为一直停在加载圈。
      void preloadMusicPage().catch(() => {});
      navigate("/music", { state: { expandPlayer: true } });
      for (let i = 0; i < 200 && !useMusicStore.getState().audioRef; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await useMusicStore.getState().playSong(song, [song]);
    } catch (e) {
      console.error("[OpenAudio] open failed:", e);
      lastOpenAudioRef.current = null;
      if (placeholderId && useMusicStore.getState().currentSong?.id === placeholderId) {
        useMusicStore.setState({ currentSong: null });
      }
    }
  }, [navigate]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const off = await listen<string>("open-audio-file", (event) => {
          if (typeof event.payload === "string") void openAudioFile(event.payload);
        });
        // StrictMode 双挂载/快速卸载时 listen 可能在 cleanup 之后才 resolve：
        // 此时立刻注销，避免遗留重复监听器（同一文件触发两次导入）。
        if (disposed) {
          off();
          return;
        }
        unlisten = off;
        // 处理启动时命令行参数（拖到 exe / 双击文件关联打开）
        const pending = await invoke<string | null>("take_pending_open_audio");
        if (!disposed && pending) await openAudioFile(pending);
      } catch (e) {
        console.error("[OpenAudio] listener setup failed:", e);
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openAudioFile]);

  // 开机自启(--autostart)模式：后端已离屏预热加载本窗口，前端初始化完成后隐藏到托盘，
  // 复用 minimize_to_tray 正确更新后端可见性并触发 EcoQoS。
  useEffect(() => {
    if (musicOnly) return;
    let disposed = false;
    (async () => {
      try {
        const autostart = await invoke<boolean>("is_autostart_mode");
        // StrictMode 双挂载 / 快速卸载时 invoke 可能在 cleanup 之后才返回：
        // 已被清理的实例不应再触发隐藏到托盘。
        if (!disposed && autostart) await invoke("minimize_to_tray");
      } catch (e) {
        console.error("autostart hide check failed:", e);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [musicOnly]);

  // 恢复上次使用的动态壁纸（GIF / HTML）。延迟到启动流程稳定后再创建置底窗口，
  // 避免与开屏动画/主窗口首帧抢 WebView2 资源。音乐专属模式不恢复。
  useEffect(() => {
    if (musicOnly) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const saved = await store.get<DynamicWallpaperInfo>(DYNAMIC_WALLPAPER_STORE_KEY);
        if (cancelled || !saved?.path || !dynamicWallpaperKind(saved.path)) return;
        await setDynamicWallpaper(saved.path);
      } catch (e) {
        console.error("恢复动态壁纸失败:", e);
      }
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [musicOnly]);

  return null;
}

function App({ musicOnly = false }: { musicOnly?: boolean }) {
  const { isStartupComplete } = useAppStartup();
  const location = useLocation();
  // 启动动画是否已经完全淡出：与「启动任务完成」分开，
  // 以便在启动很快时仍然播放完整段视频动画（见 SplashScreen 的说明）
  const [splashFinished, setSplashFinished] = useState(false);

  // 独立窗口页同样懒加载：主窗口的启动流程不解析它们，每个窗口只付自己那份 chunk 的代价。
  // fallback 按窗口底色区分——透明窗口不能画 Spinner（见 route-fallback.tsx 的说明）。
  // 桌面灵动岛独立窗口：只负责渲染，状态真源在主窗口（见 IslandRemoteBridge）
  if (location.pathname === "/dynamic-island") {
    return (
      <Suspense fallback={<TransparentWindowFallback />}>
        <DynamicIslandWindowPage />
      </Suspense>
    );
  }

  // Desktop lyrics window: render standalone, no main layout
  if (location.pathname === "/desktop-lyrics") {
    return (
      <Suspense fallback={<TransparentWindowFallback />}>
        <DesktopLyricsPage />
      </Suspense>
    );
  }

  // 解锁按钮已内嵌到桌面歌词窗口,不再使用独立窗口

  // Vertical overlay window: standalone, no main layout
  if (location.pathname === "/vertical-overlay") {
    return (
      <Suspense fallback={<TransparentWindowFallback />}>
        <VerticalOverlayPage />
      </Suspense>
    );
  }

  // Sensor monitor window: standalone, no main layout
  if (location.pathname === "/sensor-monitor") {
    return (
      <Suspense fallback={<WindowFallback />}>
        <SensorMonitorPage />
      </Suspense>
    );
  }

  // Dynamic wallpaper window: standalone, transparent, no main layout
  if (location.pathname === "/wallpaper-window") {
    return (
      <Suspense fallback={<TransparentWindowFallback />}>
        <WallpaperWindowPage />
      </Suspense>
    );
  }

  // 音乐专属启动模式：双击 .nbmusic / .mka 打开时只渲染音乐页，
  // 不挂载启动动画、开屏广告、主页、灵动岛桥接及其他模块。
  if (musicOnly) {
    return (
      <>
        <MainWindowEffects musicOnly />
        <MainLayout musicOnly>
          <RouteErrorBoundary key="music-only" area="音乐播放器">
            <Suspense fallback={<RouteFallback />}>
              <NbmusicPlayerPage />
            </Suspense>
          </RouteErrorBoundary>
        </MainLayout>
      </>
    );
  }

  return (
    <>
      <>
        <MainWindowEffects />
        {/* 启动动画自己决定何时消失：必须「启动完成 && 视频播完」两者都满足。
            因此这里不在 isStartupComplete 时直接卸载，而是等它淡出结束回调 onFinish。
            否则启动很快时（<6s）视频会被瞬间切断，看不到完整动画。 */}
        {!splashFinished && (
          <SplashScreen startupReady={isStartupComplete} onFinish={() => setSplashFinished(true)} />
        )}
        {isStartupComplete && <StartupAdHost />}
        <MainLayout>
          {/* 主页常驻挂载：路由切换只隐藏、不卸载，避免每次回到主页重新加载硬件信息与快捷启动 */}
          <Box display={location.pathname === "/" ? "block" : "none"}>
            <HomePage />
          </Box>
          {location.pathname !== "/" && (
            // Suspense 只包住内容区，不包 MainLayout：取页面 chunk 期间标题栏与侧边栏仍然在位，
            // 用户看到的是「框架 + 内容区转圈」，而不是整窗退回白屏。
            // 占位高度固定（route-fallback.tsx），chunk 到达后不会出现内容塌陷再撑开的跳动。
            // ErrorBoundary 在 Suspense 外层：某个页面 chunk 取失败时只坏内容区，
            // 侧边栏仍能切走（没有边界会卸载整棵树，变成整窗白屏且无法自救）。
            // key={pathname} 让每次切页都重建边界实例：否则错误态会「粘」在
            // 同一条边界上 —— 条件值仍为 true 时 React 复用同一实例，
            // state.error 不清，切到别的页面也无法自救。
            <RouteErrorBoundary key={location.pathname} area="该页面">
              <Suspense fallback={<RouteFallback />}>
                <Routes location={location}>
                  <Route
                    path="/search"
                    element={
                      <SearchPage />
                    }
                  />
                  <Route
                    path="/hardware"
                    element={
                      <HardwarePage />
                    }
                  />
                  <Route
                    path="/builtin-tools"
                    element={
                      <BuiltinToolsPage />
                    }
                  />
                  <Route
                    path="/wallpaper"
                    element={
                      <WallpaperPage />
                    }
                  />
                  <Route
                    path="/optimization"
                    element={
                      <OptimizePage />
                    }
                  />
                  <Route
                    path="/optimize"
                    element={
                      <OptimizePage />
                    }
                  />
                  <Route
                    path="/optimize/memory-cleanup"
                    element={
                      <MemoryCleanupPage />
                    }
                  />
                  <Route
                    path="/optimize/memory-limit"
                    element={
                      <MemoryLimitPage />
                    }
                  />
                  <Route
                    path="/settings"
                    element={
                      <SettingsPage />
                    }
                  />
                  <Route
                    path="/autoclicker"
                    element={
                      <AutoClickerPage />
                    }
                  />
                  <Route
                    path="/disk-health"
                    element={
                      <DiskHealthPage />
                    }
                  />
                  <Route
                    path="/overlay-panel"
                    element={
                      <OverlayPanelPage />
                    }
                  />
                  <Route
                    path="/resolution-converter"
                    element={
                      <ResolutionConverterPage />
                    }
                  />
                  <Route
                    path="/optimize/shader-cache"
                    element={
                      <ShaderCachePage />
                    }
                  />
                  <Route
                    path="/optimize/power-management"
                    element={
                      <PowerManagementPage />
                    }
                  />
                  <Route
                    path="/optimize/storage-clean"
                    element={
                      <StorageCleanPage />
                    }
                  />
                  <Route
                    path="/optimize/startup-manager"
                    element={
                      <StartupManagerPage />
                    }
                  />
                  <Route
                    path="/system-optimizer"
                    element={
                      <SystemOptimizerPage />
                    }
                  />
                  {/* 旧路径（原优化页子页）重定向到独立导航页 */}
                  <Route
                    path="/optimize/system-optimizer"
                    element={
                      <Navigate to="/system-optimizer" replace />
                    }
                  />
                  <Route
                    path="/optimize/network-optimizer"
                    element={
                      <NetworkOptimizerPage />
                    }
                  />
                  <Route
                    path="/optimize/peripheral-optimize"
                    element={
                      <PeripheralOptimizePage />
                    }
                  />
                  <Route
                    path="/optimize/windows-update"
                    element={
                      <WindowsUpdatePage />
                    }
                  />
                  <Route
                    path="/optimize/cpu-scheduler"
                    element={
                      <CpuSchedulerPage />
                    }
                  />
                  <Route
                    path="/audio-eq"
                    element={
                      <AudioEqPage />
                    }
                  />
                  <Route
                    path="/music"
                    element={
                      <MusicPage />
                    }
                  />
                  <Route
                    path="/custom"
                    element={
                      <CustomPage />
                    }
                  />
                  <Route
                    path="/speedtest"
                    element={
                      <SpeedTestPage />
                    }
                  />
                  <Route
                    path="/runtime-repair"
                    element={
                      <RuntimeRepairPage />
                    }
                  />
                  <Route
                    path="/app-manager"
                    element={
                      <AppManagerPage />
                    }
                  />
                  <Route
                    path="/vtx-virtualization"
                    element={
                      <VtxVirtualizationPage />
                    }
                  />
                  <Route
                    path="/hidden-features"
                    element={
                      <HiddenFeaturesPage />
                    }
                  />
                  <Route
                    path="/context-menu"
                    element={
                      <ContextMenuManagerPage />
                    }
                  />
                  <Route
                    path="/download-accelerator"
                    element={
                      <DownloadAcceleratorPage />
                    }
                  />
                  <Route
                    path="/nvidia-recording"
                    element={
                      <NvidiaRecordingPage />
                    }
                  />
                  <Route
                    path="/recording"
                    element={
                      <RecordingPage />
                    }
                  />
                  <Route
                    path="/virtual-camera"
                    element={
                      <VirtualCameraPage />
                    }
                  />
                  <Route
                    path="/time-sync"
                    element={
                      <TimeSyncPage />
                    }
                  />
                  <Route
                    path="/screen-test"
                    element={
                      <ScreenTestPage />
                    }
                  />
                  <Route
                    path="/bsod-log"
                    element={
                      <BsodLogPage />
                    }
                  />
                  <Route
                    path="/image-converter"
                    element={
                      <ImageConverterPage />
                    }
                  />
                  <Route
                    path="/audio-converter"
                    element={
                      <AudioConverterPage />
                    }
                  />
                  <Route
                    path="/audio-reverse"
                    element={
                      <AudioReversePage />
                    }
                  />
                  <Route
                    path="/audio-speed"
                    element={
                      <AudioSpeedPage />
                    }
                  />
                  <Route
                    path="/video-converter"
                    element={
                      <VideoConverterPage />
                    }
                  />
                  <Route
                    path="/mka-muxer"
                    element={
                      <MkaMuxerPage />
                    }
                  />
                  <Route
                    path="/nbmusic-editor"
                    element={
                      <NbmusicEditorPage />
                    }
                  />
                  <Route
                    path="/nbmusic-combine"
                    element={
                      <NbmusicCombinePage />
                    }
                  />
                  <Route
                    path="/nbmusic-split"
                    element={
                      <NbmusicSplitPage />
                    }
                  />
                  <Route
                    path="/corrupt-file"
                    element={
                      <CorruptFilePage />
                    }
                  />
                  <Route
                    path="/bilibili-download"
                    element={
                      <BilibiliDownloadPage />
                    }
                  />
                </Routes>
              </Suspense>
            </RouteErrorBoundary>
          )}
        </MainLayout>

        <UpdateModal />
        <DynamicIslandHost />
        <AccelIslandBridge />
        <IslandRemoteBridge />
      </>
    </>
  );
}

export default App;
