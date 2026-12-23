/**
 * 主窗口「顶部边缘」触摸缩放。
 *
 * ## 背景（Win10 触屏上边缘拖不动 / 被判定为移动窗口）
 *
 * 主窗口是无边框窗口（`decorations: false` + `resizable: true`）。Windows 上
 * 左 / 右 / 下三条边的缩放依赖窗口的非客户区边框：tao 在 `WM_NCCALCSIZE` 里
 * 保留了三边各约 `SM_CXSIZEFRAME + SM_CXPADDEDBORDER` 的非客户区（WebView2 子窗口
 * 不覆盖这几条边），触摸落在那里会由系统原生进入 NC 缩放循环，所以触屏上三边都正常。
 *
 * 但顶部不同：tao 在 Windows 10 上**故意把顶部 inset 设为 0**
 * （`calculate_insets_for_dpi`：顶部一旦有非客户区，系统会画出一条原生标题栏），
 * 顶边只剩 tao 在 `WM_NCHITTEST` 里用 `SM_CYFRAME`（约 4–8 物理像素）判定的
 * 一条极窄热区。手指精度约 8–16px，几乎不可能命中这条热区；点在其余 0–48px 区域
 * 全部落在 WebView2 客户区的自定义标题栏上，被 `useTouchDragWindow` 接管成
 * **移动窗口** —— 这正是「顶部边缘拖动变成移动窗口」的根因。
 *
 * ## 做法
 *
 * - **触摸**：在标题栏顶部留出一条足够厚（`TOP_RESIZE_TOUCH_PX`）且优先于
 *   标题栏拖动的缩放命中带。命中后不等系统循环，直接用指针屏幕坐标驱动
 *   「外框矩形」缩放（`set_main_window_outer_rect` 一次 IPC 原子完成移动 + 改尺寸）。
 *   原因与 `use-touch-drag-window` 相同：`startDragging` / `startResizeDragging`
 *   走的都是 `WM_NCLBUTTONDOWN` 原生模态循环，只跟踪鼠标消息；触摸指针在
 *   WebView2 里由 Chromium 持有，原生循环无法稳定跟随（原生拖动对触摸无效）。
 * - **鼠标**：不经过这里的手动缩放；标题栏在命中顶部窄带时调用系统
 *   `startResizeDragging(North / NorthWest / NorthEast)`（若系统 `WM_NCHITTEST`
 *   已先一步拦截，DOM 根本收不到事件，行为与原来完全一致）。
 *
 * 与拖窗一致的工程约束：
 * - 用 `screenX/screenY` 累加增量（与窗口自身位置解耦，不会负反馈振荡）；
 * - 乘 `devicePixelRatio` 转物理像素，按事件累加浮点位移、提交前 `Math.round`；
 * - rAF 合帧 + 单飞（同一时刻最多一个 IPC 在途），松手后补交最终矩形；
 * - 只认发起缩放的那根 `pointerId` 且校验 `pointerType === "touch"`；
 * - pointerdown 同步 `preventDefault()`，压掉 Chromium 的兼容鼠标事件流；
 * - 缩放时设置对应方向光标，结束/取消/卸载时恢复。
 */
import { useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";

/** 顶部触摸缩放命中带厚度（CSS 像素，约等于一根手指的接触半径） */
export const TOP_RESIZE_TOUCH_PX = 14;
/** 顶部触摸左右角缩放命中区宽度（CSS 像素） */
export const TOP_RESIZE_TOUCH_CORNER_PX = 18;
/** 顶部鼠标缩放命中带厚度（CSS 像素）；仅当系统 WM_NCHITTEST 没先接住时兜底 */
export const TOP_RESIZE_MOUSE_PX = 5;
/** 顶部鼠标左右角缩放命中区宽度（CSS 像素） */
export const TOP_RESIZE_MOUSE_CORNER_PX = 10;

/** 最小窗口尺寸（CSS 像素），防止手动缩放把窗口拖成 0 或压坏布局 */
const MIN_WIDTH_CSS = 640;
const MIN_HEIGHT_CSS = 480;

export type TopResizeEdge = "n" | "nw" | "ne";

/** 传给 Tauri `startResizeDragging` 的方向（鼠标路径） */
export const TOP_RESIZE_DIRECTION: Record<
  TopResizeEdge,
  "North" | "NorthWest" | "NorthEast"
> = {
  n: "North",
  nw: "NorthWest",
  ne: "NorthEast",
};

const RESIZE_CURSOR: Record<TopResizeEdge, string> = {
  n: "ns-resize",
  nw: "nwse-resize",
  ne: "nesw-resize",
};

/**
 * 判断 (clientX, clientY) 是否落在主窗口顶部缩放命中带内。
 * 命中返回方向；否则 null（交给标题栏拖动）。
 */
export function hitTestTopResizeEdge(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  touch: boolean
): TopResizeEdge | null {
  const band = touch ? TOP_RESIZE_TOUCH_PX : TOP_RESIZE_MOUSE_PX;
  if (clientY < 0 || clientY > band) return null;
  const corner = touch ? TOP_RESIZE_TOUCH_CORNER_PX : TOP_RESIZE_MOUSE_CORNER_PX;
  if (clientX <= corner) return "nw";
  if (clientX >= viewportWidth - corner) return "ne";
  return "n";
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface TouchResizeState {
  pointerId: number;
  edge: TopResizeEdge;
  startScreenX: number;
  startScreenY: number;
  lastScreenX: number;
  lastScreenY: number;
  dpr: number;
  /** 物理像素累计位移（屏幕坐标增量 × dpr） */
  offsetX: number;
  offsetY: number;
  /** 起始外框矩形（物理像素，来自 outerPosition / outerSize） */
  startX: number;
  startY: number;
  startW: number;
  startH: number;
  workArea: WorkArea | null;
  ready: boolean;
  /** 最近一次已提交（或已发出）的矩形 */
  applied: Rect | null;
  /** 是否已有一次 IPC 在途（单飞） */
  inFlight: boolean;
  /** 松手时若仍有 IPC 在途，暂存最终矩形，等它返回后补交 */
  finishRect: Rect | null;
  rafId: number | null;
  prevCursor: string;
  detach: (() => void) | null;
}

function toInvokeArgs(r: Rect): { x: number; y: number; width: number; height: number } {
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** 根据起始外框 + 累计位移，算出本次顶部缩放的目标外框矩形（物理像素） */
function rectFromState(s: TouchResizeState): Rect {
  const minW = Math.max(1, Math.round(MIN_WIDTH_CSS * s.dpr));
  const minH = Math.max(1, Math.round(MIN_HEIGHT_CSS * s.dpr));

  let x = s.startX;
  let width = s.startW;
  const right = s.startX + s.startW;
  const bottom = s.startY + s.startH;

  // 左右角：同步调整宽度与左边界（保持另一边固定）
  if (s.edge === "nw" || s.edge === "ne") {
    let w = s.edge === "nw" ? s.startW - s.offsetX : s.startW + s.offsetX;
    if (w < minW) w = minW;
    if (s.edge === "nw") {
      x = right - w;
      if (s.workArea && x < s.workArea.x) {
        x = s.workArea.x;
        w = right - x;
        if (w < minW) {
          w = minW;
          x = right - w;
        }
      }
    } else if (s.workArea) {
      const maxRight = s.workArea.x + s.workArea.width;
      if (x + w > maxRight) w = Math.max(minW, maxRight - x);
    }
    width = w;
  }

  // 上边：底边固定，高度 = 底边 − 新顶边
  let h = s.startH - s.offsetY;
  if (h < minH) h = minH;
  let y = bottom - h;
  if (s.workArea && y < s.workArea.y) {
    y = s.workArea.y;
    h = bottom - y;
    if (h < minH) {
      h = minH;
      y = bottom - h;
    }
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(h)),
  };
}

export function useTopEdgeResize() {
  const stateRef = useRef<TouchResizeState | null>(null);
  const scheduleMoveRef = useRef<() => void>(() => {});

  const finish = useCallback((st: TouchResizeState, commit: boolean) => {
    if (stateRef.current === st) stateRef.current = null;
    if (st.rafId != null) {
      cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
    st.detach?.();
    st.detach = null;
    if (!commit || !st.ready) return;

    const finalRect = rectFromState(st);
    if (sameRect(finalRect, st.applied)) return;
    if (st.inFlight) {
      // 等当前 IPC 返回后在 finally 里补交，避免并发 IPC 乱序覆盖
      st.finishRect = finalRect;
      return;
    }
    st.applied = finalRect;
    st.inFlight = true;
    invoke("set_main_window_outer_rect", toInvokeArgs(finalRect))
      .catch(() => {})
      .finally(() => {
        st.inFlight = false;
      });
  }, []);

  const scheduleMove = useCallback(() => {
    const st = stateRef.current;
    if (!st || !st.ready || st.rafId != null || st.inFlight) return;
    st.rafId = requestAnimationFrame(() => {
      const cur = stateRef.current;
      if (cur !== st) return;
      st.rafId = null;
      if (!st.ready || st.inFlight) return;
      const target = rectFromState(st);
      if (sameRect(target, st.applied)) return;
      st.applied = target;
      st.inFlight = true;
      invoke("set_main_window_outer_rect", toInvokeArgs(target))
        .catch(() => {})
        .finally(() => {
          st.inFlight = false;
          if (st.finishRect) {
            const fin = st.finishRect;
            st.finishRect = null;
            if (!sameRect(fin, st.applied)) {
              st.applied = fin;
              st.inFlight = true;
              invoke("set_main_window_outer_rect", toInvokeArgs(fin))
                .catch(() => {})
                .finally(() => {
                  st.inFlight = false;
                });
            }
            return;
          }
          if (stateRef.current === st) {
            const next = rectFromState(st);
            if (!sameRect(next, st.applied)) scheduleMoveRef.current();
          }
        });
    });
  }, []);
  scheduleMoveRef.current = scheduleMove;

  /**
   * 触摸 pointerdown 时调用（仅在 `hitTestTopResizeEdge` 命中后）。
   * 返回 true 表示已接管本次手势（调用方不要再启动标题栏拖窗）。
   */
  const handleTouchResizePointerDown = useCallback(
    (e: ReactPointerEvent, edge: TopResizeEdge): boolean => {
      if (e.pointerType !== "touch") return false;
      if (stateRef.current) return true;

      // 同步取消默认行为：设置 PREVENT MOUSE EVENT，压掉兼容鼠标事件流；
      // 同时阻止冒泡到外层其它 pointerdown 逻辑。
      e.preventDefault();
      e.stopPropagation();

      const prevCursor = document.documentElement.style.cursor;
      document.documentElement.style.cursor = RESIZE_CURSOR[edge];

      const st: TouchResizeState = {
        pointerId: e.pointerId,
        edge,
        startScreenX: e.screenX,
        startScreenY: e.screenY,
        lastScreenX: e.screenX,
        lastScreenY: e.screenY,
        dpr: window.devicePixelRatio || 1,
        offsetX: 0,
        offsetY: 0,
        startX: 0,
        startY: 0,
        startW: 0,
        startH: 0,
        workArea: null,
        ready: false,
        applied: null,
        inFlight: false,
        finishRect: null,
        rafId: null,
        prevCursor,
        detach: null,
      };
      stateRef.current = st;

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerType !== "touch" || ev.pointerId !== st.pointerId) return;
        ev.preventDefault();
        if (ev.screenX === st.lastScreenX && ev.screenY === st.lastScreenY) return;
        st.offsetX += (ev.screenX - st.lastScreenX) * st.dpr;
        st.offsetY += (ev.screenY - st.lastScreenY) * st.dpr;
        st.lastScreenX = ev.screenX;
        st.lastScreenY = ev.screenY;
        if (st.ready) scheduleMoveRef.current();
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerType !== "touch" || ev.pointerId !== st.pointerId) return;
        finish(st, true);
      };
      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerType !== "touch" || ev.pointerId !== st.pointerId) return;
        finish(st, true);
      };
      st.detach = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        document.documentElement.style.cursor = st.prevCursor;
      };
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);

      // 先挂监听再异步取窗口几何：取几何期间手指的位移已累计在 offset 里，
      // 拿到起始矩形后立刻补交，不丢首帧行程。
      (async () => {
        try {
          const win = getCurrentWindow();
          const [pos, size, monitor, maximized, fullscreen] = await Promise.all([
            win.outerPosition(),
            win.outerSize(),
            currentMonitor().catch(() => null),
            win.isMaximized().catch(() => false),
            win.isFullscreen().catch(() => false),
          ]);
          if (stateRef.current !== st) return;
          if (maximized || fullscreen) {
            finish(st, false);
            return;
          }
          st.startX = pos.x;
          st.startY = pos.y;
          st.startW = size.width;
          st.startH = size.height;
          if (monitor?.workArea) {
            st.workArea = {
              x: monitor.workArea.position.x,
              y: monitor.workArea.position.y,
              width: monitor.workArea.size.width,
              height: monitor.workArea.size.height,
            };
          }
          st.ready = true;
          if (st.offsetX !== 0 || st.offsetY !== 0) scheduleMoveRef.current();
        } catch {
          if (stateRef.current === st) finish(st, false);
        }
      })();

      return true;
    },
    [finish]
  );

  // 组件卸载时若仍在缩放，清理监听并恢复光标（不再提交位置）
  useEffect(() => {
    return () => {
      const st = stateRef.current;
      if (st) finish(st, false);
    };
  }, [finish]);

  return { handleTouchResizePointerDown };
}