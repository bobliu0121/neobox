"use client";

import { Box, Flex, HStack, IconButton, Image, useColorModeValue } from "@chakra-ui/react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { LuMinus, LuSquare, LuCopy, LuX } from "react-icons/lu";
import { useCallback, useState, useEffect, useRef } from "react";
import { GlobalSearch } from "./global-search";
import { CloseConfirmDialog } from "../CloseConfirmDialog";
import { store } from "@/lib/store";
import {
  isTouchCompatMouseEvent,
  useTouchDragWindow,
} from "@/hooks/use-touch-drag-window";
import {
  hitTestTopResizeEdge,
  TOP_RESIZE_DIRECTION,
  useTopEdgeResize,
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

  /**
   * 标题栏拖动。
   *
   * `startDragging()` 会让 Windows 进入**系统级模态拖动循环**：鼠标捕获从 WebView
   * 转交 OS，直到松开左键才退出。原来的写法在 `mousedown` 里无条件调用它，带来两个问题：
   *
   * 1. **拖出窗口后松开**：鼠标移出窗口再松手时，WebView 可能收不到 `mouseup`，
   *    而系统循环已经结束，前端却没有任何信号，表现为“窗口还黏在鼠标上”。
   * 2. **快速点击误触发**：双击标题栏、或想点空白处却带了一两像素位移时，
   *    也会进入模态拖动循环，与随后的点击事件互相干扰。
   *
   * 处理方式：按下后先不拖动，等指针**移动超过阈值**（4px）才启动系统拖动；
   * 若 `mouseup` 先于阈值发生，就当作普通点击、完全不进入拖动循环。
   * 这样既保留“按住就能拖”的手感，又不会为一次点击付出模态循环的代价。
   */
  const dragStateRef = useRef<{ x: number; y: number; started: boolean } | null>(null);

  /** 结束本轮拖动跟踪，清理挂在 window 上的监听 */
  const stopDragTracking = useCallback(() => {
    dragStateRef.current = null;
    window.removeEventListener("mousemove", handleDragMove, true);
    window.removeEventListener("mouseup", handleDragUp, true);
    // 函数声明提升让这两个引用始终指向同一份实现，无需 ref 间接层
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleDragMove(e: MouseEvent) {
    const state = dragStateRef.current;
    if (!state || state.started) return;
    if (Math.abs(e.clientX - state.x) < 4 && Math.abs(e.clientY - state.y) < 4) return;
    state.started = true;
    // 不 await：await 期间鼠标可能已松开，导致拖动不触发
    getCurrentWindow()
      .startDragging()
      .catch(() => {
        /* 拖动失败（如窗口不可移动）不应影响后续交互 */
      })
      .finally(stopDragTracking);
  }

  function handleDragUp() {
    // 松手时还没越过阈值 → 这是一次点击，不进入拖动循环
    stopDragTracking();
  }

  // 触摸拖窗：Windows 原生拖动循环只认鼠标消息，手指拖不动窗口，
  // 这里改由前端跟踪 pointer 位移并直接 setPosition（详见该 hook 的说明）。
  const { handlePointerDown: handleTouchDragStart, touchDragStyle } = useTouchDragWindow();
  // 触摸顶部边缘缩放：Win10 无边框窗口顶部 inset 为 0，系统只剩一条
  // 4~8px 的极窄热区，手指落在标题栏上会被判成拖窗；这里在顶部留一条
  // 更厚、优先于拖窗的缩放命中带（触摸走指针手动缩放，鼠标走系统缩放）。
  const { handleTouchResizePointerDown } = useTopEdgeResize();

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    // 只响应左键：右键/中键不应触发窗口拖动
    if (e.button !== 0) return;
    // 触摸结束后补发的兼容 mousedown 不应进入系统拖动循环（触摸走 useTouchDragWindow）
    if (isTouchCompatMouseEvent(e)) return;
    const target = e.target as HTMLElement;
    if (target.closest("button") || target.closest("input") || target.closest('[role="search"]')) {
      return;
    }
    // 顶部窄带：系统 WM_NCHITTEST 没先接住时，鼠标走原生缩放循环而不是拖窗
    // （最大化状态下顶边不缩放，维持原行为）
    if (!isMaximized) {
      const topEdge = hitTestTopResizeEdge(e.clientX, e.clientY, window.innerWidth, false);
      if (topEdge) {
        e.preventDefault();
        getCurrentWindow()
          .startResizeDragging(TOP_RESIZE_DIRECTION[topEdge])
          .catch(() => {
            /* 缩放失败（如窗口不可缩放）不应影响后续交互 */
          });
        return;
      }
    }
    // 已在拖动中（系统循环进行时）不要重复进入
    if (dragStateRef.current?.started) return;

    dragStateRef.current = { x: e.clientX, y: e.clientY, started: false };
    // 捕获阶段监听：即使鼠标移出窗口，只要事件仍派发到文档也能收到
    window.addEventListener("mousemove", handleDragMove, true);
    window.addEventListener("mouseup", handleDragUp, true);
    // handleDragMove / handleDragUp 是稳定的函数声明；isMaximized 变化时需要
    // 重新生成闭包，否则最大化后仍按「非最大化」去顶边缩放。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopDragTracking, isMaximized]);

  useEffect(() => {
    // 组件卸载时务必解绑，避免残留监听器在窗口销毁后继续持有闭包
    return () => {
      window.removeEventListener("mousemove", handleDragMove, true);
      window.removeEventListener("mouseup", handleDragUp, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
        onMouseDown={handleMouseDown}
        // 触摸按下：顶部缩放命中带优先于拖窗（Win10 顶边无系统热区，
        // 手指落点稍偏上就会落进标题栏 → 此前一律被当成移动窗口）
        onPointerDown={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest("button") || target.closest("input") || target.closest('[role="search"]')) {
            return;
          }
          if (e.pointerType === "touch" && !isMaximized) {
            const edge = hitTestTopResizeEdge(e.clientX, e.clientY, window.innerWidth, true);
            if (edge && handleTouchResizePointerDown(e, edge)) return;
          }
          void handleTouchDragStart(e);
        }}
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
            onMouseDown={(e) => e.stopPropagation()}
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
