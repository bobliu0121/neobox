/**
 * 触摸拖拽窗口。
 *
 * ## 为什么需要自己实现
 *
 * Tauri 的 `startDragging()` 走 Windows 原生标题栏拖动循环
 * （`WM_NCLBUTTONDOWN` + `HTCAPTION`），这套机制**只认鼠标消息**。
 * 触屏电脑上手指按下产生的是触摸/指针事件，系统不会当作标题栏拖动，
 * 于是表现为「手指按在标题栏上完全拖不动窗口」——这与是否改动过
 * 拖拽阈值无关，是原生拖动循环本身的限制。
 *
 * 另外 WebView2 默认 `touch-action: auto`，会把手指拖动解释成滚动/缩放，
 * 连 pointermove 都可能被浏览器先消费，因此必须把 `touch-action` 设为 none。
 *
 * ## 做法
 *
 * 触摸路径不使用系统拖动循环，改为自行跟踪指针位移并直接 `setPosition`：
 *
 *   pointerdown（pointerType === "touch"）→ 记录手指坐标 + 窗口当前坐标
 *   pointermove → setPosition(起始窗口坐标 + 位移)
 *   pointerup / pointercancel → 保存最终位置
 *
 * 鼠标路径保持原样（系统拖动循环，手感最佳），两条路互不干扰。
 *
 * 监听挂在 window 上而不是元素上：手指拖出元素边界后仍要能继续收到事件，
 * 挂在元素上会在移出瞬间丢失 pointermove。
 *
 * 性能：pointermove 频率可达 120Hz，这里用 requestAnimationFrame 合并到每帧
 * 一次 setPosition，避免高频 IPC 卡顿。
 */
import { useCallback, useEffect, useRef } from "react";
import { getCurrentWindow, PhysicalPosition } from "@tauri-apps/api/window";

export interface TouchDragOptions {
  /** 拖动结束回调最终窗口位置（物理像素），用于持久化 */
  onDragEnd?: (pos: { x: number; y: number }) => void;
  /** 返回 false 时忽略本次拖动（例如歌词锁定状态） */
  enabled?: () => boolean;
}

interface DragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startWinX: number;
  startWinY: number;
  lastWinX: number;
  lastWinY: number;
  moved: boolean;
  rafId: number | null;
  pendingX: number;
  pendingY: number;
}

/** 超过这个位移（CSS 像素）才算拖动，用于区分点按 */
const TOUCH_DRAG_THRESHOLD = 6;

export function useTouchDragWindow(opts: TouchDragOptions = {}) {
  const { onDragEnd, enabled } = opts;
  const stateRef = useRef<DragState | null>(null);
  /** 当前挂在 window 上的事件处理器，供 detach 精确移除 */
  const handlersRef = useRef<{
    move: (e: Event) => void;
    up: () => void;
    cancel: () => void;
  } | null>(null);
  const win = getCurrentWindow();

  // 用 ref 保存最新回调，window 级监听器只注册一次即可拿到最新值
  const onDragEndRef = useRef(onDragEnd);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    onDragEndRef.current = onDragEnd;
    enabledRef.current = enabled;
  });

  /** 合并到每帧一次的窗口移动 */
  const scheduleMove = useCallback(() => {
    const st = stateRef.current;
    if (!st || st.rafId != null) return;
    st.rafId = requestAnimationFrame(() => {
      const s = stateRef.current;
      if (!s) return;
      s.rafId = null;
      s.lastWinX = s.pendingX;
      s.lastWinY = s.pendingY;
      win.setPosition(new PhysicalPosition(s.pendingX, s.pendingY)).catch(() => {});
    });
  }, [win]);

  const detach = useCallback(() => {
    const h = handlersRef.current;
    if (!h) return;
    window.removeEventListener("pointermove", h.move, true);
    window.removeEventListener("pointerup", h.up, true);
    window.removeEventListener("pointercancel", h.cancel, true);
    handlersRef.current = null;
  }, []);

  const onMove = useCallback(
    (e: PointerEvent) => {
      const st = stateRef.current;
      if (!st || e.pointerId !== st.pointerId) return;
      e.preventDefault();
      const dx = e.clientX - st.startClientX;
      const dy = e.clientY - st.startClientY;
      if (!st.moved) {
        if (Math.abs(dx) < TOUCH_DRAG_THRESHOLD && Math.abs(dy) < TOUCH_DRAG_THRESHOLD) return;
        st.moved = true;
      }
      st.pendingX = Math.round(st.startWinX + dx);
      st.pendingY = Math.round(st.startWinY + dy);
      scheduleMove();
    },
    [scheduleMove]
  );

  const endDrag = useCallback((cancelled: boolean) => {
    const st = stateRef.current;
    if (!st) return;
    if (st.rafId != null) {
      cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
    const moved = st.moved;
    const finalPos = { x: st.lastWinX, y: st.lastWinY };
    stateRef.current = null;
    detach();
    if (!cancelled && moved && onDragEndRef.current) onDragEndRef.current(finalPos);

    // 拖动结束后拦掉紧随的 click，避免松手时误点到下面的按钮
    if (moved) {
      const block = (ev: Event) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", block, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", block, { capture: true }), 400);
    }
  }, [detach]);

  const onUp = useCallback(() => endDrag(false), [endDrag]);
  const onCancel = useCallback(() => endDrag(true), [endDrag]);

  /** 绑到可拖动元素的 onPointerDown；鼠标事件原样放过，由调用方走系统拖动 */
  const handlePointerDown = useCallback(
    async (e: React.PointerEvent) => {
      if (e.pointerType !== "touch") return;
      if (enabledRef.current && !enabledRef.current()) return;
      if (stateRef.current) return; // 已在拖，忽略第二根手指

      let pos: { x: number; y: number } | null = null;
      try {
        pos = await win.outerPosition();
      } catch {
        return;
      }
      if (!pos) return;

      stateRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startWinX: pos.x,
        startWinY: pos.y,
        lastWinX: pos.x,
        lastWinY: pos.y,
        moved: false,
        rafId: null,
        pendingX: pos.x,
        pendingY: pos.y,
      };
      // 捕获阶段监听：事件先于任何子元素处理器到达。
      // 处理器存进 ref，保证 add/removeEventListener 拿到同一引用，
      // 也避免把函数声明塞进依赖数组导致每次渲染重新绑定。
      const move = (ev: Event) => onMove(ev as PointerEvent);
      const up = () => onUp();
      const cancel = () => onCancel();
      handlersRef.current = { move, up, cancel };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", cancel, true);
    },
    [win, onMove, onUp, onCancel]
  );

  useEffect(() => {
    return () => {
      const st = stateRef.current;
      if (st?.rafId != null) cancelAnimationFrame(st.rafId);
      stateRef.current = null;
      detach();
    };
  }, [detach]);

  /** 拖动目标必须加的样式：禁用浏览器默认触摸手势与文字选择 */
  const touchDragStyle = { touchAction: "none" as const, userSelect: "none" as const };

  return { handlePointerDown, touchDragStyle };
}
