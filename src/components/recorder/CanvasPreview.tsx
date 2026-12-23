import { Box, Flex, Text, HStack, VStack, Spinner, useColorModeValue } from "@chakra-ui/react";
import { useState, useEffect, useRef, useCallback } from "react";
import { Monitor, Camera, AlertTriangle } from "lucide-react";

/**
 * 单个采集图层的布局（画布像素坐标）。
 *
 * # 为什么只有宽度没有高度
 *
 * 采集源（屏幕 / 摄像头）有各自的原始宽高比，拉伸会变形。
 * 因此图层只记录显示**宽度** `w`，高度由源宽高比自动推导（见 `heightForWidth`），
 * 后端对应 `scale=w:-2`。这样缩放、改画布比例都不会让画面变形。
 */
export interface LayerLayout {
  x: number;
  y: number;
  w: number;
  visible: boolean;
}

/** 交互模式（只保留整体拖拽与四角缩放宽高比） */
type DragMode =
  | "none"
  | "move"
  | "resize-tl"
  | "resize-tr"
  | "resize-bl"
  | "resize-br";

/** 角句柄位置 */
const CORNERS = ["tl", "tr", "bl", "br"] as const;
type Corner = (typeof CORNERS)[number];

/**
 * 由宽度算高度：严格保持采集源宽高比。
 *
 * 结果按 2 取整（yuv420p 要求偶数），保证与后端 scale=w:-2 得到相同的比例。
 */
export function heightForWidth(w: number, srcAspect: number): number {
  if (w <= 0 || srcAspect <= 0) return 0;
  const h = Math.round(w / srcAspect);
  return Math.max(2, h - (h % 2));
}

interface CanvasPreviewProps {
  canvasW: number;
  canvasH: number;
  screenLayout: LayerLayout;
  cameraLayout: LayerLayout;
  screenEnabled: boolean;
  cameraDevice: string;
  /** 屏幕源的 MJPEG 流地址 */
  screenStreamUrl: string;
  /** 摄像头源的 MJPEG 流地址 */
  cameraStreamUrl: string;
  activeLayer: "screen" | "camera" | null;
  onActiveLayerChange: (layer: "screen" | "camera" | null) => void;
  onScreenLayoutChange: (layout: LayerLayout) => void;
  onCameraLayoutChange: (layout: LayerLayout) => void;
  disabled?: boolean;
  previewState?: "idle" | "starting" | "running" | "error";
  previewError?: string;
  previewEnabled?: boolean;
  /** 屏幕源预览失败原因（空 = 正常） */
  screenPreviewError?: string;
  /** 摄像头源预览失败原因（空 = 正常） */
  cameraPreviewError?: string;
  /** 屏幕采集源的原始宽高比（宽/高），用于按源比例算图层高度 */
  screenAspect: number;
  /** 摄像头采集源的原始宽高比（宽/高），用于按源比例算图层高度 */
  cameraAspect: number;
}

/**
 * 可拖拽的分层合成画布。
 *
 * # 为什么预览在前端合成
 *
 * 早期让后端 ffmpeg 合成整幅画面，导致任何布局变化都要重启 ffmpeg 进程，
 * 拖动图层时画面要等几百毫秒才更新 —— 用户感受是「拖过去了画面才跳过去」。
 *
 * 现在每个采集源各输出一路原始 MJPEG 流，前端用两条 <img> 叠加并按
 * 图层布局做 CSS 变换。拖拽只改 CSS 内联样式，浏览器合成层下一帧就重绘，
 * 真正做到「手指在动，画面就跟」。
 *
 * 录制成片仍由后端 ffmpeg 按同一套布局参数合成，所以预览所见即录所得。
 */
export default function CanvasPreview({
  canvasW,
  canvasH,
  screenLayout,
  cameraLayout,
  screenEnabled,
  cameraDevice,
  screenStreamUrl,
  cameraStreamUrl,
  activeLayer,
  onActiveLayerChange,
  onScreenLayoutChange,
  onCameraLayoutChange,
  disabled = false,
  previewState = "idle",
  previewError = "",
  previewEnabled = false,
  screenPreviewError = "",
  cameraPreviewError = "",
  screenAspect,
  cameraAspect,
}: CanvasPreviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [displayW, setDisplayW] = useState(0);
  const [dragMode, setDragMode] = useState<DragMode>("none");
  const [dragLayer, setDragLayer] = useState<"screen" | "camera" | null>(null);
  const [dragStart, setDragStart] = useState<{ mx: number; my: number; x: number; y: number; w: number; pointerId: number; origin: LayerLayout | null }>({ mx: 0, my: 0, x: 0, y: 0, w: 0, pointerId: -1, origin: null });
  // 父组件回调放进 ref：拖动过程中每帧都在改布局，若把回调/布局放进 effect 依赖会让
  // window 监听器每帧「卸载→重装」，恰好落在两次 pointermove 之间时还会丢事件，表现为拖拽顿挫。
  // 这里只在一次拖动开始时挂一次监听，结束（pointerup/pointercancel）时再卸载。
  const screenChangeRef = useRef(onScreenLayoutChange);
  screenChangeRef.current = onScreenLayoutChange;
  const cameraChangeRef = useRef(onCameraLayoutChange);
  cameraChangeRef.current = onCameraLayoutChange;
  // 从 MJPEG 流实测到的真实宽高比（0 = 尚未测得）。
  // 这是「源比例」最可靠的事实来源：配置里的 camera_width/height 常为 0。
  const [screenMeasuredAspect, setScreenMeasuredAspect] = useState(0);
  const [cameraMeasuredAspect, setCameraMeasuredAspect] = useState(0);

  const borderColor = useColorModeValue("gray.300", "rgba(255,255,255,0.2)");
  const canvasBg = useColorModeValue("#111", "#0a0a0a");
  const activeColor = useColorModeValue("blue.500", "#4B8BD6");
  const labelBg = useColorModeValue("rgba(0,0,0,0.75)", "rgba(0,0,0,0.8)");

  // 按容器宽度等比缩放画布。
  //
  // 用 ref callback 而不是「effect 里 observe 一个 ref」：
  // displayW===0 时组件会先渲染一个占位 Box，真正的画布 Box 稍后才出现。
  // 若在 effect 里 observe，观察的就是那个随即被卸载的占位节点，
  // 之后即使窗口缩放、侧栏折叠、全屏切换都不会再回调，
  // displayW 永久冻结 → scale 用旧值 → 图层尺寸与拖拽灵敏度全部错位。
  const roRef = useRef<ResizeObserver | null>(null);
  const attachContainer = useCallback((node: HTMLDivElement | null) => {
    // 先解绑旧的
    if (roRef.current) {
      roRef.current.disconnect();
      roRef.current = null;
    }
    containerRef.current = node;
    if (!node) return;
    const measure = () => {
      const avail = node.clientWidth;
      if (avail > 0) setDisplayW(avail);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    roRef.current = ro;
  }, []);
  useEffect(() => {
    return () => {
      if (roRef.current) {
        roRef.current.disconnect();
        roRef.current = null;
      }
    };
  }, []);

  const scale = displayW > 0 && canvasW > 0 ? displayW / canvasW : 0;
  const displayH = canvasH * scale;

  const toCanvasDelta = useCallback(
    (dxPx: number, dyPx: number) => {
      if (scale <= 0) return { dx: 0, dy: 0 };
      return { dx: Math.round(dxPx / scale), dy: Math.round(dyPx / scale) };
    },
    [scale]
  );

  const startDrag = useCallback(
    (e: React.PointerEvent, layer: "screen" | "camera", mode: DragMode) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const layout = layer === "screen" ? screenLayout : cameraLayout;
      setDragLayer(layer);
      setDragMode(mode);
      setDragStart({
        mx: e.clientX, my: e.clientY,
        x: layout.x, y: layout.y,
        // 存「生效宽度」而不是配置值：w=0 是「铺满画布」哨兵，
        // 渲染时按 canvasW 处理。若这里原样存 0，拖角会以真实宽度 0 计算，
        // 首次 mousemove 就把满屏图层压成 64px 细条（后端也按 64 宽合成，成片近乎全黑）。
        w: layout.w > 0 ? layout.w : canvasW,
        pointerId: e.pointerId,
        origin: { ...layout },
      });
      onActiveLayerChange(layer);
    },
    [disabled, screenLayout, cameraLayout, onActiveLayerChange, canvasW]
  );

  // 全局拖拽：不限制在画布内（允许把图层拖到画面外）
  useEffect(() => {
    if (dragMode === "none" || !dragLayer) return;

    const onMove = (e: PointerEvent) => {
      if (dragStart.pointerId !== -1 && e.pointerId !== dragStart.pointerId) return;
      const { dx, dy } = toCanvasDelta(e.clientX - dragStart.mx, e.clientY - dragStart.my);
      const layer = dragLayer;
      const origin = dragStart.origin;
      if (!origin) return;
      const apply = (next: LayerLayout) => {
        if (layer === "screen") screenChangeRef.current(next);
        else cameraChangeRef.current(next);
      };

      if (dragMode === "move") {
        // 不钳制：允许拖到画布外（后端 overlay 支持负坐标）
        apply({ ...origin, x: dragStart.x + dx, y: dragStart.y + dy });
        return;
      }

      // 四角缩放：**只改变宽度**，高度由源宽高比自动推导，保证不变形。
      //
      // 拖左侧的角（tl / bl）时，右边界固定，左边界随鼠标移动，因此
      // 宽度 = 右边界 - 新左边界，同时 x 要跟着变；拖右侧的角则只改宽度。
      const minW = 64;
      const fromLeft = dragMode === "resize-tl" || dragMode === "resize-bl";

      if (fromLeft) {
        const right = dragStart.x + dragStart.w;
        const movedX = Math.min(right - minW, dragStart.x + dx);
        const nw = right - movedX;
        apply({ ...origin, x: movedX, w: Math.max(minW, nw - (nw % 2)) });
      } else {
        const nw = Math.max(minW, dragStart.w + dx);
        apply({ ...origin, w: nw - (nw % 2) });
      }
      // 高度无需处理：渲染时按 aspect 自动算（heightForWidth）
    };

    const onUp = () => {
      setDragMode("none");
      setDragLayer(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [dragMode, dragLayer, dragStart, toCanvasDelta]);

  /** 渲染「无画面」占位：有错误原因就显示原因，否则显示「无画面」 */
  const renderNoPicture = (key: "screen" | "camera", error: string) => (
    <Box
      position="absolute"
      inset={0}
      bg={key === "screen" ? "rgba(59,130,246,0.18)" : "rgba(16,185,129,0.18)"}
      border="1px dashed"
      borderColor="rgba(255,255,255,0.25)"
      display="flex"
      alignItems="center"
      justifyContent="center"
      px={2}
    >
      {error ? (
        <VStack spacing={0.5} textAlign="center">
          <AlertTriangle size={14} color="orange.400" />
          <Text fontSize="2xs" color="orange.300" noOfLines={4}>
            {error}
          </Text>
        </VStack>
      ) : (
        <Text fontSize="2xs" color="rgba(255,255,255,0.45)">
          {key === "screen" ? "屏幕" : "摄像头"}无画面
        </Text>
      )}
    </Box>
  );

  /** 该源在图层的宽高比：优先用实测值，其次用配置推导 */
  const aspectOf = useCallback(
    (key: "screen" | "camera") => {
      const measured = key === "screen" ? screenMeasuredAspect : cameraMeasuredAspect;
      // 实测值来自 MJPEG 流的真实像素尺寸，是最可靠的比例来源。
      // 配置推导的 cameraAspect 只能猜（camera_width/height 常为 0，
      // 多数摄像头实际是 4:3 而默认值按 16:9 估），会导致预览框与真实画面
      // 高度不符、摄像头叠放位置与成片错位。
      if (measured > 0) return measured;
      return key === "screen" ? screenAspect : cameraAspect;
    },
    [screenMeasuredAspect, cameraMeasuredAspect, screenAspect, cameraAspect]
  );

  /** 源画面加载完成时记录真实宽高比 */
  const handleImgLoad = useCallback(
    (key: "screen" | "camera", e: React.SyntheticEvent<HTMLImageElement>) => {
      const img = e.currentTarget;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        const a = img.naturalWidth / img.naturalHeight;
        // 变化足够大才更新，避免每帧 MJPEG 换帧都触发 re-render
        if (key === "screen") {
          setScreenMeasuredAspect((prev) => (Math.abs(prev - a) > 0.01 ? a : prev));
        } else {
          setCameraMeasuredAspect((prev) => (Math.abs(prev - a) > 0.01 ? a : prev));
        }
      }
    },
    []
  );

  /** 渲染图层：源画面 + CSS 变换 + 手柄 */
  const renderLayer = (
    key: "screen" | "camera",
    layout: LayerLayout,
    streamUrl: string,
    icon: React.ReactNode,
    label: string,
    hasSource: boolean
  ) => {
    if (!hasSource) return null;
    const isActive = activeLayer === key;
    // 该源的原始宽高比
    const aspect = aspectOf(key);
    // 图层宽度：w 为 0 表示铺满画布宽度（与后端 scale=canvas_w:-2 一致）
    const layerW = layout.w > 0 ? layout.w : canvasW;
    // 高度**按源比例自动推导**，不读配置里的 h，保证画面永不变形
    const layerH = heightForWidth(layerW, aspect);
    const dx = layout.x * scale;
    const dy = layout.y * scale;
    const dw = layerW * scale;
    const dh = layerH * scale;
    // 该源的预览失败原因（屏幕/摄像头各记各的）
    const sourceError = key === "screen" ? screenPreviewError : cameraPreviewError;

    return (
      <Box
        key={key}
        position="absolute"
        left={`${dx}px`}
        top={`${dy}px`}
        width={`${dw}px`}
        height={`${dh}px`}
        overflow="hidden"
        border="2px solid"
        borderColor={isActive ? activeColor : borderColor}
        borderRadius="2px"
        opacity={layout.visible ? 1 : 0.35}
        cursor={disabled ? "default" : "move"}
        onPointerDown={(e) => startDrag(e, key, "move")}
        zIndex={isActive ? 30 : 20}
        // 拖拽时关掉过渡，保证画面紧跟鼠标；非拖拽时给边框一点动画
        transition={dragMode === "none" ? "border-color 0.15s" : "none"}
        _hover={{ borderColor: activeColor }}
        sx={{ willChange: "left, top, width, height", touchAction: "none" }}
      >
        {/* 源画面 */}
        {sourceError ? (
          // 该源启动失败：直接显示原因。
          // 注意必须放在最前面判断 —— streamUrl 只要端口存在就非空，
          // 若先判 streamUrl，失败那一路会走进 <img> 分支，错误信息永远看不到。
          renderNoPicture(key, sourceError)
        ) : streamUrl ? (
          <img
            src={streamUrl}
            alt={label}
            draggable={false}
            onLoad={(e) => handleImgLoad(key, e)}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              // fill：容器宽高已严格按源比例算出，填满即不变形
              objectFit: "fill",
              pointerEvents: "none",
              userSelect: "none",
            }}
          />
        ) : (
          renderNoPicture(key, "")
        )}

        {/* 图层标签 */}
        <HStack
          position="absolute"
          top="2px"
          left="2px"
          spacing={1}
          px={1.5}
          py={0.5}
          borderRadius="3px"
          bg={labelBg}
          color="white"
          fontSize="2xs"
          pointerEvents="none"
        >
          {icon}
          <Text>{label}</Text>
          {!layout.visible && <Text opacity={0.7}>(隐藏)</Text>}
        </HStack>

        {/* 四角缩放手柄 */}
        {!disabled &&
          CORNERS.map((corner) => {
            const pos: Record<Corner, React.CSSProperties> = {
              tl: { left: -6, top: -6, cursor: "nwse-resize" },
              tr: { right: -6, top: -6, cursor: "nesw-resize" },
              bl: { left: -6, bottom: -6, cursor: "nesw-resize" },
              br: { right: -6, bottom: -6, cursor: "nwse-resize" },
            };
            return (
              <Box
                key={corner}
                position="absolute"
                w="12px"
                h="12px"
                borderRadius="2px"
                bg={activeColor}
                border="1px solid rgba(255,255,255,0.6)"
                style={pos[corner]}
                zIndex={40}
                onPointerDown={(e) => startDrag(e, key, `resize-${corner}` as DragMode)}
                _hover={{ transform: "scale(1.15)" }}
                sx={{ touchAction: "none" }}
              />
            );
          })}
      </Box>
    );
  };

  if (displayW === 0) {
    return <Box ref={attachContainer} w="full" h="200px" />;
  }

  const anyLive = (screenEnabled && screenStreamUrl) || (cameraDevice && cameraStreamUrl);

  return (
    <VStack align="stretch" spacing={2} w="full">
      <Box
        ref={attachContainer}
        position="relative"
        w="full"
        bg={canvasBg}
        borderRadius="md"
        border="1px solid"
        borderColor={borderColor}
        overflow="hidden"
        sx={{ aspectRatio: canvasW > 0 && canvasH > 0 ? `${canvasW} / ${canvasH}` : undefined }}
        minH={`${displayH}px`}
        onMouseDown={() => onActiveLayerChange(null)}
      >
        {/* 无任何画面时给出准确状态 */}
        {!anyLive && (
          <VStack
            position="absolute"
            inset={0}
            align="center"
            justify="center"
            spacing={1}
            color="gray.500"
            px={4}
            textAlign="center"
            pointerEvents="none"
            zIndex={10}
          >
            {previewState === "error" ? (
              <>
                <AlertTriangle size={22} opacity={0.6} />
                <Text fontSize="2xs" color="orange.300">预览失败</Text>
                {previewError && (
                  <Text fontSize="2xs" opacity={0.75} wordBreak="break-all">{previewError}</Text>
                )}
              </>
            ) : previewEnabled && previewState === "starting" ? (
              <>
                <Spinner size="sm" />
                <Text fontSize="2xs">预览启动中…</Text>
              </>
            ) : previewEnabled && previewState === "running" ? (
              <>
                <Monitor size={22} opacity={0.4} />
                <Text fontSize="2xs">等待画面…</Text>
              </>
            ) : previewEnabled ? (
              <>
                <Monitor size={22} opacity={0.4} />
                <Text fontSize="2xs">预览未启动</Text>
              </>
            ) : (
              <>
                <Monitor size={22} opacity={0.4} />
                <Text fontSize="2xs">预览已关闭</Text>
              </>
            )}
          </VStack>
        )}

        {/* 图层（屏幕在下、摄像头在上） */}
        {renderLayer("screen", screenLayout, screenEnabled ? screenStreamUrl : "", <Monitor size={10} />, "屏幕", screenEnabled)}
        {renderLayer("camera", cameraLayout, cameraDevice !== "" ? cameraStreamUrl : "", <Camera size={10} />, "摄像头", cameraDevice !== "")}
      </Box>

      <HStack justify="space-between" fontSize="2xs" color="gray.500" px={1}>
        <Text>画布 {canvasW}×{canvasH}</Text>
        <Text>显示比例 {scale > 0 ? `${(scale * 100).toFixed(1)}%` : "-"}</Text>
      </HStack>
    </VStack>
  );
}
