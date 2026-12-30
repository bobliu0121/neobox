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
export const TOP_RESIZE_DIRECTION: Record<TopResizeEdge, "North" | "NorthWest" | "NorthEast"> = {
  n: "North",
  nw: "NorthWest",
  ne: "NorthEast",
};

export const RESIZE_CURSOR: Record<TopResizeEdge, string> = {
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
  touch: boolean,
): TopResizeEdge | null {
  const band = touch ? TOP_RESIZE_TOUCH_PX : TOP_RESIZE_MOUSE_PX;
  if (clientY < 0 || clientY > band) return null;
  const corner = touch ? TOP_RESIZE_TOUCH_CORNER_PX : TOP_RESIZE_MOUSE_CORNER_PX;
  if (clientX <= corner) return "nw";
  if (clientX >= viewportWidth - corner) return "ne";
  return "n";
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResizeOrigin {
  edge: TopResizeEdge;
  dpr: number;
  startX: number;
  startY: number;
  startW: number;
  startH: number;
  workArea: Rect | null;
}

/** 先取整物理位移，再计算外框各边，避免半像素时两侧同时向上取整。 */
export function resizeRect(s: ResizeOrigin, offsetX: number, offsetY: number): Rect {
  const minW = Math.max(1, Math.round(MIN_WIDTH_CSS * s.dpr));
  const minH = Math.max(1, Math.round(MIN_HEIGHT_CSS * s.dpr));

  let x = s.startX;
  let width = s.startW;
  const right = s.startX + s.startW;
  const bottom = s.startY + s.startH;

  // 左右角：同步调整宽度与左边界（保持另一边固定）
  if (s.edge === "nw" || s.edge === "ne") {
    let w = s.edge === "nw" ? s.startW - offsetX : s.startW + offsetX;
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
  let h = s.startH - offsetY;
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
