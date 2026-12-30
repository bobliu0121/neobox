import { useCallback, useEffect, useRef, type PointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { RESIZE_CURSOR, resizeRect, type TopResizeEdge } from "./use-touch-edge-resize";
import { trackWindowGesture } from "./window-gesture";

interface TouchDragOptions {
  onDragEnd?: () => void | Promise<void>;
  enabled?: () => boolean;
}

/** 标题栏、歌词窗和竖排悬浮窗共用。鼠标走系统循环，触摸和笔只走指针事件。 */
export function useTouchDragWindow(opts: TouchDragOptions = {}) {
  const gesture = useRef<ReturnType<typeof trackWindowGesture> | null>(null);
  useEffect(() => () => gesture.current?.cancel(), []);

  function handlePointerDown(e: PointerEvent, edge: TopResizeEdge | null = null) {
    if (opts.enabled && !opts.enabled()) return;
    if (e.button !== 0 || (e.pointerType !== "touch" && e.pointerType !== "pen")) return;
    e.preventDefault();
    if (!e.isPrimary || gesture.current?.active) return;

    const win = getCurrentWindow();
    const previous = gesture.current;
    const next = trackWindowGesture(e.nativeEvent, e.currentTarget, {
      threshold: edge ? 2 : 6,
      cursor: edge ? RESIZE_CURSOR[edge] : undefined,
      onEnd: opts.onDragEnd,
      async prepare(dpr) {
        // 连续拖动时，上一手势的最后一帧和保存必须先完成，再读取新起点。
        if (previous) await previous.done;
        if (!edge) {
          const pos = await win.outerPosition();
          return (dx, dy) => invoke<void>("move_touch_window", { x: pos.x + dx, y: pos.y + dy });
        }
        const [pos, size, monitor] = await Promise.all([
          win.outerPosition(),
          win.outerSize(),
          currentMonitor().catch(() => null),
        ]);
        const wa = monitor?.workArea;
        const origin = {
          edge,
          dpr,
          startX: pos.x,
          startY: pos.y,
          startW: size.width,
          startH: size.height,
          workArea: wa
            ? { x: wa.position.x, y: wa.position.y, width: wa.size.width, height: wa.size.height }
            : null,
        };
        let last = { x: pos.x, y: pos.y, width: size.width, height: size.height };
        return async (dx, dy) => {
          const rect = resizeRect(origin, dx, dy);
          if (
            rect.x === last.x &&
            rect.y === last.y &&
            rect.width === last.width &&
            rect.height === last.height
          )
            return;
          await invoke("set_main_window_outer_rect", { ...rect });
          last = rect;
        };
      },
    });
    gesture.current = next;
    void next.done.then(() => {
      if (gesture.current === next) gesture.current = null;
    });
  }

  return {
    handlePointerDown,
    busy: useCallback(() => gesture.current !== null, []),
    touchDragStyle: { touchAction: "none" as const, userSelect: "none" as const },
  };
}
