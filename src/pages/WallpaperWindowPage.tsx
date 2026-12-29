import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  getWallpaperMedia,
  setWallpaperInteractive,
  WALLPAPER_EVENTS,
  type HtmlInteraction,
  type MediaInfo,
} from "@/lib/dynamic-wallpaper";

/**
 * 桌面壁纸窗口页面（每块屏幕一个独立窗口，label = wallpaper-*）。
 *
 * 渲染方式由后端发来的 MediaInfo.kind 决定：
 * - image：<img>（静态图片与 GIF 均为原图，object-fit: cover）
 * - video：<video autoPlay loop playsInline>，全屏暂停 / 用户暂停时停在当前帧
 * - html ：<iframe>（后端每屏一个 127.0.0.1 本地静态服务，鼠标 / 键盘 / 音频可配置）
 *
 * 窗口本身透明置底、由后端挂到桌面壁纸层（WorkerW），不写系统静态壁纸。
 */
export default function WallpaperWindowPage() {
  const label = getCurrentWindow().label;
  const [media, setMedia] = useState<MediaInfo | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [fullscreenPaused, setFullscreenPaused] = useState(false);
  const [userPaused, setUserPaused] = useState(false);
  const [interaction, setInteraction] = useState<HtmlInteraction>({
    mouse: true,
    keyboard: false,
    audio: true,
  });
  const videoRef = useRef<HTMLVideoElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // 壁纸窗口必须整页透明：index.css 里 :root 的背景色会铺满整块画布，
  // 不覆盖的话置底窗口会变成一块不透明黑底。
  useLayoutEffect(() => {
    document.documentElement.classList.add("wallpaper-window");
    return () => document.documentElement.classList.remove("wallpaper-window");
  }, []);

  const applyMedia = useCallback((next: MediaInfo | null) => {
    setLoaded(false);
    if (next) {
      setFullscreenPaused(!!next.fullscreenPaused);
      setUserPaused(!!next.userPaused);
      setInteraction({ mouse: next.mouse, keyboard: next.keyboard, audio: next.audio });
    }
    setMedia(next);
  }, []);

  // 挂载：拉取当前媒体 + 订阅后端事件
  useEffect(() => {
    let disposed = false;
    let unlisteners: Array<() => void> = [];

    (async () => {
      // 页面创建时后端可能刚登记内存态，取不到则稍后重试两次
      for (let i = 0; i < 3 && !disposed; i++) {
        try {
          const current = await getWallpaperMedia(label);
          if (disposed) return;
          if (current) {
            applyMedia(current);
            break;
          }
        } catch (e) {
          console.error("[WallpaperWindow] 读取壁纸媒体失败:", e);
        }
        if (i < 2) await new Promise((r) => setTimeout(r, 250));
      }

      const bind = async <T,>(event: string, handler: (payload: T) => void) => {
        try {
          const stop = await listen<T>(event, (e) => handler(e.payload));
          if (disposed) stop();
          else unlisteners.push(stop);
        } catch (e) {
          console.error(`[WallpaperWindow] 监听 ${event} 失败:`, e);
        }
      };

      await bind<MediaInfo>(WALLPAPER_EVENTS.media, (info) => applyMedia(info));
      await bind<null>(WALLPAPER_EVENTS.clear, () => applyMedia(null));
      await bind<boolean>(WALLPAPER_EVENTS.fullscreen, (paused) => setFullscreenPaused(!!paused));
      await bind<boolean>(WALLPAPER_EVENTS.userPaused, (paused) => setUserPaused(!!paused));
      await bind<HtmlInteraction>(WALLPAPER_EVENTS.interaction, (it) => {
        if (!it) return;
        setInteraction({ mouse: it.mouse, keyboard: it.keyboard, audio: it.audio });
        setMedia((prev) =>
          prev ? { ...prev, mouse: it.mouse, keyboard: it.keyboard, audio: it.audio } : prev,
        );
      });
    })();

    return () => {
      disposed = true;
      unlisteners.forEach((stop) => stop());
      unlisteners = [];
    };
  }, [label, applyMedia]);

  const paused = fullscreenPaused || userPaused;

  // 视频：全屏 / 用户暂停时暂停播放（停在当前帧），恢复时继续
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !media || media.kind !== "video") return;
    video.muted = !interaction.audio;
    if (paused) {
      video.pause();
    } else {
      video.play().catch(() => {
        // 自动播放受限时静默失败，muted 已由后端 autoplay 策略兜底
      });
    }
  }, [paused, media?.kind, media?.path, interaction.audio, loaded]);

  // 极少数情况下暂停事件早于视频元素就绪：挂载后再补一次
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !media || media.kind !== "video") return;
    if (paused && !video.paused) video.pause();
  }, [loaded, paused, media]);

  // HTML：把交互 / 音频设置应用到 iframe 内容与后端窗口样式
  const applyIframeSettings = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument || iframe.contentWindow?.document;
      if (!doc) return;
      const muted = !interaction.audio;
      doc.querySelectorAll("audio, video").forEach((el) => {
        (el as HTMLMediaElement).muted = muted;
      });
    } catch {
      // 跨域 iframe 静默失败
    }
  }, [interaction.audio]);

  useEffect(() => {
    if (!media || media.kind !== "html") return;
    applyIframeSettings();
  }, [media?.kind, media?.url, interaction.audio, loaded, applyIframeSettings]);

  // HTML 交互兜底：后端 set_html_interaction 会广播事件并直接改窗口样式，
  // 这里在窗口 / 媒体就绪后再调一次，覆盖「壁纸窗口先就绪、设置后到达」的时序
  useEffect(() => {
    if (!media || media.kind !== "html") return;
    setWallpaperInteractive(label, interaction.mouse, interaction.keyboard).catch((e) => {
      console.error("[WallpaperWindow] 应用交互设置失败:", e);
    });
  }, [label, media?.kind, media?.path, interaction.mouse, interaction.keyboard]);

  if (!media) return null;

  const isHtml = media.kind === "html";
  const src = isHtml && media.url ? media.url : convertFileSrc(media.path);
  const fullscreen: React.CSSProperties = {
    position: "fixed",
    inset: 0,
    width: "100vw",
    height: "100vh",
    display: "block",
    border: "none",
    background: "transparent",
    userSelect: "none",
    WebkitUserSelect: "none",
  };

  if (isHtml) {
    return (
      <iframe
        ref={iframeRef}
        key={src}
        src={src}
        title=""
        allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
        onLoad={() => {
          applyIframeSettings();
          setLoaded(true);
        }}
        onError={() => setLoaded(true)}
        style={{
          ...fullscreen,
          pointerEvents: interaction.mouse ? "auto" : "none",
          colorScheme: "normal",
        }}
      />
    );
  }

  if (media.kind === "video") {
    return (
      <video
        ref={videoRef}
        key={src}
        src={src}
        autoPlay
        loop
        playsInline
        muted={!interaction.audio}
        onCanPlay={() => setLoaded(true)}
        onError={() => {
          console.error("[WallpaperWindow] 视频加载失败:", media.path);
          setLoaded(true);
        }}
        style={{ ...fullscreen, objectFit: "cover", pointerEvents: "none" }}
      />
    );
  }

  // 静态图片 / GIF：直接使用原图
  return (
    <img
      key={src}
      src={src}
      alt=""
      draggable={false}
      onLoad={() => setLoaded(true)}
      onError={() => {
        console.error("[WallpaperWindow] 图片加载失败:", media.path);
        setLoaded(true);
      }}
      style={{ ...fullscreen, objectFit: "cover", pointerEvents: "none" }}
    />
  );
}