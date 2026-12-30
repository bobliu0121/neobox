"use client";

import { Box, Flex, HStack, IconButton, Image, useColorModeValue } from "@chakra-ui/react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { LuMinus, LuSquare, LuCopy, LuX } from "react-icons/lu";
import { useCallback, useState, useEffect, useRef } from "react";
import { GlobalSearch } from "./global-search";
import { CloseConfirmDialog } from "../CloseConfirmDialog";
import { store } from "@/lib/store";
import { useTouchDragWindow } from "@/hooks/use-touch-drag-window";
import {
  hitTestTopResizeEdge,
  TOP_RESIZE_DIRECTION,
} from "@/hooks/use-touch-edge-resize";

export function TitleBar({ musicOnly = false }: { musicOnly?: boolean }) {
  const iconColor = useColorModeValue("gray.600", "gray.400");
  const hoverColor = useColorModeValue("gray.800", "gray.200");
  const closeHoverColor = useColorModeValue("red.600", "red.400");
  const minimizeHoverBg = useColorModeValue("gray.100", "gray.700");
  const closeHoverBg = useColorModeValue("red.50", "red.900");
  const bgColor = useColorModeValue("whiteAlpha.800", "blackAlpha.800");
  // 品牌图标：深色/浅色模式共用同一张新图标（PNG 自带透明底，
  // 在两种背景上都成立，无需像旧版那样区分 NeoBoxW/NeoBoxB 两套换图）
  const logoSrc = "/logo/NeoBoxIcon.png";

  const [showCloseDialog, setShowCloseDialog] = useState(false);
  const [searchBarVisible, setSearchBarVisible] = useState(true);
  const [navPosition, setNavPosition] = useState<"left" | "top">("left");
  const [isMaximized, setIsMaximized] = useState(false);
  // 音乐沉浸页面级全屏状态：全屏时淡出搜索框，左上角显示"缩小"按钮
  const [pageFs, setPageFs] = useState(false);

  useEffect(() => {
    const handler = (e: Event) => {
      setPageFs(!!(e as CustomEvent<boolean>).detail);
    };
    window.addEventListener("immersive-page-fullscreen", handler as EventListener);
    return () => {
      window.removeEventListener("immersive-page-fullscreen", handler as EventListener);
    };
  }, []);

  useEffect(() => {
    (async () => {
      // neobox_search_bar_enabled
      const sv = await store.get<boolean>("neobox_search_bar_enabled");
      if (sv !== null && sv !== undefined) {
        setSearchBarVisible(sv);
      } else {
        const ls = localStorage.getItem("neobox_search_bar_enabled");
        setSearchBarVisible(ls === null ? true : ls === "true");
      }
      // neobox_nav_position
      const nv = await store.get<string>("neobox_nav_position");
      if (nv === "top" || nv === "left") {
        setNavPosition(nv);
      } else {
        const ls = localStorage.getItem("neobox_nav_position");
        setNavPosition(ls === "top" ? "top" : "left");
      }
    })();
  }, []);

  useEffect(() => {
    const handler = (e: CustomEvent) => {
      setNavPosition(e.detail === "top" ? "top" : "left");
    };
    window.addEventListener("nav-position-changed", handler as EventListener);
    return () => {
      window.removeEventListener("nav-position-changed", handler as EventListener);
    };
  }, []);

  useEffect(() => {
    const handler = (e: CustomEvent) => {
      setSearchBarVisible(!!e.detail);
    };
    window.addEventListener("search-bar-setting-changed", handler as EventListener);
    return () => {
      window.removeEventListener("search-bar-setting-changed", handler as EventListener);
    };
  }, []);

  const getCloseBehavior = useCallback((): string => {
    return "ask"; // 默认值，实际值在 useEffect 中异步加载
  }, []);

  // 存储 close_behavior 的引用，供 handleClose 使用
  const closeBehaviorRef = useRef<string>("ask");
  useEffect(() => {
    (async () => {
      let cb = await store.get<string>("neobox_close_behavior");
      if (!cb) {
        cb = localStorage.getItem("neobox_close_behavior") || "ask";
      }
      closeBehaviorRef.current = cb;
    })();
  }, []);

  const { handlePointerDown: handleTouchDragStart, busy, touchDragStyle } = useTouchDragWindow();
  const stopTracking = useRef<(() => void) | null>(null);
  useEffect(() => () => stopTracking.current?.(), []);

  // 鼠标也从 pointerdown 进入，触摸结束后补发的 mousedown 无法再启动第二个拖动循环。
  function handlePointerDown(e: React.PointerEvent) {
    if (e.button !== 0 || (e.target as Element).closest('button, input, [role="search"]')) return;
    const mouse = e.pointerType === "mouse";
    const edge = isMaximized
      ? null
      : hitTestTopResizeEdge(e.clientX, e.clientY, window.innerWidth, !mouse);
    if (!mouse) {
      stopTracking.current?.();
      if (!isMaximized) handleTouchDragStart(e, edge);
      return;
    }
    if (busy()) return;
    stopTracking.current?.();
    if (edge) {
      e.preventDefault();
      void getCurrentWindow().startResizeDragging(TOP_RESIZE_DIRECTION[edge]).catch(() => {});
      return;
    }

    // 先等待 4px 位移以保留双击。离开窗口后丢失抬键事件时，不能凭下一次悬停触发拖动。
    const { pointerId, screenX, screenY } = e;
    const stop = () => {
      window.removeEventListener("pointermove", move, { capture: true });
      window.removeEventListener("pointerup", up, { capture: true });
      window.removeEventListener("pointercancel", up, { capture: true });
      window.removeEventListener("blur", stop);
      stopTracking.current = null;
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerType === "mouse" && ev.pointerId === pointerId) stop();
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerType !== "mouse" || ev.pointerId !== pointerId) return;
      if (!(ev.buttons & 1)) return stop();
      if (Math.max(Math.abs(ev.screenX - screenX), Math.abs(ev.screenY - screenY)) < 4) return;
      stop();
      void getCurrentWindow().startDragging().catch(() => {});
    };
    stopTracking.current = stop;
    window.addEventListener("pointermove", move, { capture: true });
    window.addEventListener("pointerup", up, { capture: true });
    window.addEventListener("pointercancel", up, { capture: true });
    window.addEventListener("blur", stop);
  }

  const handleMinimize = async () => {
    try {
      const appWindow = getCurrentWindow();
      await appWindow.minimize();
    } catch (error) {
      console.error("Failed to minimize window:", error);
    }
  };

  // 同步窗口最大化状态（拖拽到屏幕边缘触发最大化时也能同步图标）
  useEffect(() => {
    const appWindow = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        setIsMaximized(await appWindow.isMaximized());
        const off = await appWindow.onResized(async () => {
          if (disposed) return;
          setIsMaximized(await appWindow.isMaximized());
        });
        // 注册可能在卸载/StrictMode cleanup 之后才 resolve：此时立刻注销，避免残留监听器。
        if (disposed) off();
        else unlisten = off;
      } catch (error) {
        console.error("Failed to init maximize state:", error);
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleMaximize = async () => {
    try {
      const appWindow = getCurrentWindow();
      const maximized = await appWindow.isMaximized();
      if (maximized) {
        await appWindow.unmaximize();
      } else {
        await appWindow.maximize();
      }
      setIsMaximized(await appWindow.isMaximized());
    } catch (error) {
      console.error("Failed to toggle maximize:", error);
    }
  };

  const handleClose = async () => {
    // 音乐专属模式没有托盘，关闭窗口必须直接退出，避免隐藏后无法再唤起。
    if (musicOnly) {
      await performClose();
      return;
    }
    const behavior = closeBehaviorRef.current;
    switch (behavior) {
      case "close":
        await performClose();
        break;
      case "minimize":
        await performMinimizeToTray();
        break;
      case "ask":
      default:
        setShowCloseDialog(true);
        break;
    }
  };

  const performMinimizeToTray = async (savePreference: boolean = false) => {
    if (savePreference) {
      localStorage.setItem("neobox_close_behavior", "minimize");
      await store.set("neobox_close_behavior", "minimize");
      await store.save();
      closeBehaviorRef.current = "minimize";
    }
    try {
      await invoke("minimize_to_tray");
    } catch (error) {
      console.error("Failed to minimize to tray:", error);
    }
    setShowCloseDialog(false);
  };

  const performClose = async (savePreference: boolean = false) => {
    if (savePreference) {
      localStorage.setItem("neobox_close_behavior", "close");
      await store.set("neobox_close_behavior", "close");
      await store.save();
      closeBehaviorRef.current = "close";
    }
    try {
      await invoke("exit_app");
    } catch (error) {
      console.error("Failed to exit app:", error);
    }
    setShowCloseDialog(false);
  };

  return (
    <>
      <Box
        position="fixed"
        top={0}
        left={0}
        right={0}
        h="48px"
        zIndex={999}
        onPointerDown={handlePointerDown}
        // touchAction: none 必须加，否则 WebView2 会把手指拖动当成滚动/缩放，
        // pointermove 直接被浏览器消费，窗口依然不动。
        style={{ touchAction: touchDragStyle.touchAction }}
        // Windows 惯例：双击标题栏在「最大化 / 还原」之间切换。
        // 只绑在空白区域（按钮与搜索区已 stopPropagation），不会与控件冲突。
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest("button") || target.closest("input") || target.closest('[role="search"]')) {
            return;
          }
          void handleMaximize();
        }}
        // 拖动标题栏时不要选中文字
        userSelect="none"
      >
        <Flex justify="space-between" align="center" h="full" pl={4} pr={4}>
          <Flex
            align="center"
            gap={3}
            ml={musicOnly ? "16px" : navPosition === "top" ? "16px" : "112px"}
            transition="margin 0.4s cubic-bezier(0.4, 0, 0.2, 1)"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {/* 品牌图标：标题栏最左侧，配合全屏启动动画统一视觉标识。
                纯播放器模式不显示品牌 Logo，避免遮挡播放器。 */}
            {!musicOnly && (
              <Box
                as="img"
                src={logoSrc}
                alt="NeoBox"
                h="26px"
                objectFit="contain"
                flexShrink={0}
                draggable={false}
                pointerEvents="none"
                sx={{ filter: "drop-shadow(0 1px 2px rgba(0,0,0,0.28))" }}
              />
            )}
            {/* 沉浸页面全屏：搜索框淡出，左上角显示"缩小"（退出全屏）按钮 */}
            {!musicOnly && searchBarVisible && (
              <Box
                opacity={pageFs ? 0 : 1}
                visibility={pageFs ? "hidden" : "visible"}
                transition="opacity 0.3s ease"
                pointerEvents={pageFs ? "none" : "auto"}
              >
                <GlobalSearch />
              </Box>
            )}
          </Flex>
          <HStack id="window-controls" spacing={2} h="48px" align="center">
            <IconButton
              icon={<LuMinus size={18} />}
              aria-label="最小化"
              variant="solid"
              borderRadius="full"
              bg={bgColor}
              backdropFilter="blur(10px)"
              color={iconColor}
              // 44px 是触屏推荐的最小点击区。原来 36px 且三个按钮紧挨着，
              // 手指点击很容易把「最小化」点成「关闭」。
              h="44px"
              minW="44px"
              w="44px"
              _hover={{
                color: hoverColor,
                bg: minimizeHoverBg,
              }}
              onClick={handleMinimize}
            />
            <IconButton
              icon={isMaximized ? <LuCopy size={15} /> : <LuSquare size={15} />}
              aria-label={isMaximized ? "还原" : "最大化"}
              variant="solid"
              borderRadius="full"
              bg={bgColor}
              backdropFilter="blur(10px)"
              color={iconColor}
              // 44px 是触屏推荐的最小点击区。原来 36px 且三个按钮紧挨着，
              // 手指点击很容易把「最小化」点成「关闭」。
              h="44px"
              minW="44px"
              w="44px"
              _hover={{
                color: hoverColor,
                bg: minimizeHoverBg,
              }}
              onClick={handleMaximize}
            />
            <IconButton
              icon={<LuX size={18} />}
              aria-label="关闭"
              variant="solid"
              borderRadius="full"
              bg={bgColor}
              backdropFilter="blur(10px)"
              color={iconColor}
              // 44px 是触屏推荐的最小点击区。原来 36px 且三个按钮紧挨着，
              // 手指点击很容易把「最小化」点成「关闭」。
              h="44px"
              minW="44px"
              w="44px"
              _hover={{
                color: closeHoverColor,
                bg: closeHoverBg,
              }}
              onClick={handleClose}
            />
          </HStack>
        </Flex>
      </Box>

      <CloseConfirmDialog
        isOpen={showCloseDialog}
        onClose={() => setShowCloseDialog(false)}
        onCloseApp={(savePreference) => performClose(savePreference)}
        onMinimizeToTray={(savePreference) => performMinimizeToTray(savePreference)}
      />
    </>
  );
}
