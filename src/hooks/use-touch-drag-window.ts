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
 *   pointerdown（pointerType === "touch"）→ 记录手指屏幕坐标 + 窗口当前坐标
 *   pointermove → setPosition(起始窗口坐标 + 累计位移)
 *   pointerup / pointercancel → 保存最终位置
 *
 * 鼠标路径保持原样（系统拖动循环，手感最佳），两条路互不干扰。
 *
 * 监听挂在 window 上而不是元素上：手指拖出元素边界后仍要能继续收到事件，
 * 挂在元素上会在移出瞬间丢失 pointermove。
 *
 * ## 为什么用 screenX/screenY 而不是 clientX/clientY（抽搐的根因）
 *
 * `clientX/clientY` 是**相对窗口客户区**的坐标。我们每帧移动窗口后，
 * 窗口原点跟着变，下一条 pointermove 算出来的 clientX 就会突然变小/变大，
 * 再拿它和起点 clientX 求差 → 目标位置被算回起点 → 窗口被甩回去；
 * 紧接着下一条事件又把窗口甩回来……触摸输入在手指停住时仍会持续派发
 * pointermove，于是形成「窗口原点移动 → client 坐标反向变化 → 位置回弹」
 * 的负反馈振荡，表现为窗口贴着手指不停抽搐。
 *
 * `screenX/screenY` 是**屏幕坐标系**，与窗口自身位置无关，不会形成反馈环。
 * 再乘 `devicePixelRatio` 换算成物理像素（`outerPosition` / `setPosition`
 * 都是物理像素），并按事件逐次累加浮点位移，避免每帧取整漂移，
 * 也兼容跨越不同缩放比例显示器的场景。
 *
 * 性能：pointermove 频率可达 120Hz，这里用 requestAnimationFrame 合并到每帧
 * 一次 setPosition，避免高频 IPC 卡顿；同时用「单飞（single-flight）」限制
 * 同一时刻最多只有一个 setPosition 在途——Win10 机器上 IPC 往返可能超过一帧，
 * 无限制连发会让旧的移动指令积压、松手后窗口再补跳几帧，表现为拖拽拖尾/抽搐。
 *
 * ## 兼容鼠标事件双流
 *
 * 触摸 pointerdown 若不取消默认行为，Chromium 会按规范继续派发一套兼容鼠标事件
 * （compat mousedown / mousemove / mouseup）。拖窗时窗口在移动，这套鼠标事件的
 * client 坐标会随窗口原点反向变化，既可能误触发窗口内的鼠标 hover/拖拽逻辑，
 * 也可能在旧 WebView2 上因 `firesTouchEvents` 识别失败而同时进入 `startDragging()`
 * 原生拖动循环与自定义 setPosition 循环，两个循环抢同一个窗口 → 剧烈抽搐。
 * 因此接管触摸时立刻 `preventDefault()`（设置 PREVENT MOUSE EVENT 标志），
 * 只保留一条 pointer 事件流；调用方原有的 `isTouchCompatMouseEvent` 过滤保留作兜底。
 */
import { useCallback, useEffect, useRef } from "react";
import {
  availableMonitors,
  getCurrentWindow,
  PhysicalPosition,
} from "@tauri-apps/api/window";

export interface TouchDragOptions {
  /** 拖动结束回调最终窗口位置（物理像素），用于持久化 */
  onDragEnd?: (pos: { x: number; y: number }) => void;
  /** 返回 false 时忽略本次拖动（例如歌词锁定状态） */
  enabled?: () => boolean;
  /**
   * 是否把窗口限制在显示器工作区（排除任务栏）内。
   * 桌面歌词窗在鼠标拖动时由 Rust 侧 WM_MOVING 钩子实时钳制，
   * 触摸路径走 setPosition 绕过了该钩子，需要在这里做同样的钳制。
   * 主窗口不设此项：允许像鼠标拖动一样把窗口的一部分拖出屏幕。
   */
  clampToWorkArea?: boolean;
}

interface DragState {
  pointerId: number;
  startScreenX: number;
  startScreenY: number;
  lastScreenX: number;
  lastScreenY: number;
  startWinX: number;
  startWinY: number;
  /** 已累计的物理像素位移（浮点，避免逐帧取整产生漂移） */
  offsetX: number;
  offsetY: number;
  /** 窗口尺寸（物理像素），仅钳制模式使用 */
  winW: number;
  winH: number;
  /** 显示器工作区（物理像素），仅钳制模式使用 */
  workAreas: WorkArea[];
  moved: boolean;
  rafId: number | null;
  pendingX: number;
  pendingY: number;
  /** 最近一次已提交 setPosition 的位置（或起始位置），作为拖动结束时的最终位置 */
  appliedX: number;
  appliedY: number;
  /** 是否已有一次 setPosition IPC 在途（单飞，防止指令积压造成拖尾/抖动） */
  inFlight: boolean;
  /** 窗口初始位置是否已取到（异步 IPC 返回后置位） */
  ready: boolean;
}

interface WorkArea {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 超过这个位移（CSS 像素）才算拖动，用于区分点按 */
const TOUCH_DRAG_THRESHOLD = 6;

/** 找出包含指定点的工作区；不在任何工作区内时取最近的一个（与 MONITOR_DEFAULTTONEAREST 一致） */
function workAreaAt(areas: WorkArea[], x: number, y: number): WorkArea | null {
  let best: WorkArea | null = null;
  let bestDist = Infinity;
  for (const wa of areas) {
    if (x >= wa.left && x < wa.right && y >= wa.top && y < wa.bottom) return wa;
    const dx = x < wa.left ? wa.left - x : x >= wa.right ? x - wa.right + 1 : 0;
    const dy = y < wa.top ? wa.top - y : y >= wa.bottom ? y - wa.bottom + 1 : 0;
    const d = dx * dx + dy * dy;
    if (d < bestDist) {
      bestDist = d;
      best = wa;
    }
  }
  return best;
}

/**
 * 与 Rust 侧 `clamp_rect_to_work_area` 相同的跨屏钳制：
 * 每条边都不得越过该边所在显示器的工作区边界，允许跨屏，保持窗口宽高不变。
 */
function clampToWorkAreas(
  x: number,
  y: number,
  w: number,
  h: number,
  areas: WorkArea[]
): { x: number; y: number } {
  if (areas.length === 0 || w <= 0 || h <= 0) return { x, y };
  let left = x;
  let top = y;
  const right = x + w;
  const bottom = y + h;
  const cx = left + Math.floor(w / 2);
  const cy = top + Math.floor(h / 2);

  let wa = workAreaAt(areas, left, cy);
  if (wa && left < wa.left) left = wa.left;

  wa = workAreaAt(areas, right - 1, cy);
  if (wa && right > wa.right) left = Math.min(left, wa.right - w);

  wa = workAreaAt(areas, cx, top);
  if (wa && top < wa.top) top = wa.top;

  wa = workAreaAt(areas, cx, bottom - 1);
  if (wa && bottom > wa.bottom) top = Math.min(top, wa.bottom - h);

  return { x: left, y: top };
}

/**
 * 判断某个鼠标事件是否是触摸结束后浏览器补发的「兼容鼠标事件」。
 * 触摸拖窗走自实现路径；这类补发的 mousedown 若再触发原生拖动逻辑，
 * 会以鼠标光标位置再拉一次窗口或进入无按键的系统拖动循环。
 */
export function isTouchCompatMouseEvent(e: { nativeEvent: Event }): boolean {
  const caps = (
    e.nativeEvent as Event & {
      sourceCapabilities?: { firesTouchEvents?: boolean } | null;
    }
  ).sourceCapabilities;
  return caps?.firesTouchEvents === true;
}

export function useTouchDragWindow(opts: TouchDragOptions = {}) {
  const { onDragEnd, enabled, clampToWorkArea } = opts;
  const stateRef = useRef<DragState | null>(null);
  /** 当前挂在 window 上的事件处理器，供 detach 精确移除 */
  const handlersRef = useRef<{
    move: (e: Event) => void;
    up: (e: Event) => void;
    cancel: (e: Event) => void;
  } | null>(null);
  const win = getCurrentWindow();

  // 用 ref 保存最新回调，window 级监听器只注册一次即可拿到最新值
  const onDragEndRef = useRef(onDragEnd);
  const enabledRef = useRef(enabled);
  const clampRef = useRef(clampToWorkArea);
  useEffect(() => {
    onDragEndRef.current = onDragEnd;
    enabledRef.current = enabled;
    clampRef.current = clampToWorkArea;
  });

  /** 合并到每帧一次的窗口移动（单飞：在途未返回时不继续发，返回后补发最新目标） */
  const scheduleMoveRef = useRef<() => void>(() => {});
  const scheduleMove = useCallback(() => {
    const st = stateRef.current;
    if (!st || st.rafId != null || st.inFlight) return;
    st.rafId = requestAnimationFrame(() => {
      const s = stateRef.current;
      if (!s) return;
      s.rafId = null;
      if (s.inFlight) return;
      if (s.pendingX === s.appliedX && s.pendingY === s.appliedY) return;
      s.appliedX = s.pendingX;
      s.appliedY = s.pendingY;
      s.inFlight = true;
      win
        .setPosition(new PhysicalPosition(s.appliedX, s.appliedY))
        .catch(() => {})
        .finally(() => {
          s.inFlight = false;
          const cur = stateRef.current;
          if (cur === s && (s.pendingX !== s.appliedX || s.pendingY !== s.appliedY)) {
            scheduleMoveRef.current();
          }
        });
    });
  }, [win]);
  scheduleMoveRef.current = scheduleMove;

  const detach = useCallback(() => {
    const h = handlersRef.current;
    if (!h) return;
    window.removeEventListener("pointermove", h.move, true);
    window.removeEventListener("pointerup", h.up, true);
    window.removeEventListener("pointercancel", h.cancel, true);
    handlersRef.current = null;
  }, []);

  /** 根据累计位移计算下一帧要设置的目标位置 */
  const computeTarget = useCallback((st: DragState) => {
    let x = Math.round(st.startWinX + st.offsetX);
    let y = Math.round(st.startWinY + st.offsetY);
    if (clampRef.current) {
      const clamped = clampToWorkAreas(x, y, st.winW, st.winH, st.workAreas);
      x = clamped.x;
      y = clamped.y;
    }
    st.pendingX = x;
    st.pendingY = y;
  }, []);

  const onMove = useCallback(
    (e: PointerEvent) => {
      const st = stateRef.current;
      // pointerId 在鼠标与首个触摸指针之间可能同为 1，必须同时校验 pointerType
      if (!st || e.pointerType !== "touch" || e.pointerId !== st.pointerId) return;
      // 取消 pointermove 默认动作（兼容 mousemove），双保险压掉残留的兼容鼠标流
      e.preventDefault();

      // 屏幕坐标增量（CSS 像素）→ 物理像素；与窗口移动完全解耦，不会形成反馈环
      const dpr = window.devicePixelRatio || 1;
      const dxCss = e.screenX - st.lastScreenX;
      const dyCss = e.screenY - st.lastScreenY;
      st.lastScreenX = e.screenX;
      st.lastScreenY = e.screenY;
      if (dxCss === 0 && dyCss === 0) return;

      // 窗口初始位置还没取到时也先累计位移，ready 后一并补上，不丢这一段行程
      st.offsetX += dxCss * dpr;
      st.offsetY += dyCss * dpr;

      if (!st.moved) {
        const totalCssX = e.screenX - st.startScreenX;
        const totalCssY = e.screenY - st.startScreenY;
        if (
          Math.abs(totalCssX) < TOUCH_DRAG_THRESHOLD &&
          Math.abs(totalCssY) < TOUCH_DRAG_THRESHOLD
        ) {
          return;
        }
        st.moved = true;
      }
      if (!st.ready) return;
      computeTarget(st);
      scheduleMove();
    },
    [computeTarget, scheduleMove]
  );

  const endDrag = useCallback(
    (cancelled: boolean) => {
      const st = stateRef.current;
      if (!st) return;
      if (st.rafId != null) {
        cancelAnimationFrame(st.rafId);
        st.rafId = null;
      }
      // 松手事件可能早于下一次 rAF：把还没提交的最后一帧补上，避免最终位置落后一帧
      if (
        st.moved &&
        st.ready &&
        (st.pendingX !== st.appliedX || st.pendingY !== st.appliedY)
      ) {
        st.appliedX = st.pendingX;
        st.appliedY = st.pendingY;
        win.setPosition(new PhysicalPosition(st.appliedX, st.appliedY)).catch(() => {});
      }
      const moved = st.moved;
      const ready = st.ready;
      const finalPos = { x: st.appliedX, y: st.appliedY };
      stateRef.current = null;
      detach();
      // 还没拿到起始坐标就松手（ready=false）时窗口根本没动过，
      // 不能用占位的 (0,0) 去覆盖调用方持久化的位置。
      // pointercancel（系统手势打断等）时窗口已被移动到 finalPos，也必须通知调用方
      // 保存位置，否则持久化位置会落后于实际窗口位置；cancelled 只用于拦截后续 click。
      if (moved && ready && onDragEndRef.current) {
        onDragEndRef.current(finalPos);
      }

      // 拖动结束后拦掉紧随的 click，避免松手时误点到下面的按钮
      if (moved) {
        const block = (ev: Event) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        window.addEventListener("click", block, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", block, { capture: true }), 400);
      }
    },
    [detach, win]
  );

  const onUp = useCallback(
    (e: PointerEvent) => {
      const st = stateRef.current;
      // 只认发起拖动的那根手指：第二根手指抬起不应结束第一根的拖动
      if (!st || e.pointerType !== "touch" || e.pointerId !== st.pointerId) return;
      endDrag(false);
    },
    [endDrag]
  );
  const onCancel = useCallback(
    (e: PointerEvent) => {
      const st = stateRef.current;
      if (!st || e.pointerType !== "touch" || e.pointerId !== st.pointerId) return;
      endDrag(true);
    },
    [endDrag]
  );

  /** 绑到可拖动元素的 onPointerDown；鼠标事件原样放过，由调用方走系统拖动 */
  const handlePointerDown = useCallback(
    async (e: React.PointerEvent) => {
      if (e.pointerType !== "touch") return;
      if (enabledRef.current && !enabledRef.current()) return;
      if (stateRef.current) return; // 已在拖，忽略第二根手指
      // 取消 pointerdown 默认动作：按 Pointer Events 规范设置 PREVENT MOUSE EVENT 标志，
      // 后续不再派发 compat mousedown / mousemove / mouseup / click。
      // 必须在任何 await 之前同步调用，否则默认动作已经开始派发。
      e.preventDefault();

      // 先挂监听、再取窗口位置。
      //
      // `outerPosition()` 是一次异步 IPC，往返可能几十毫秒；若先 await 再挂监听，
      // 用户「点一下就松手」时 pointerup 已经发生、监听还没挂上，这次触摸会被整个
      // 漏掉，表现为「第一次拖不动、第二次才生效」。
      // 因此这里先用占位状态登记本次触摸并挂好监听，位置到达后再补进状态。
      const pointerId = e.pointerId;
      const pendingState: DragState = {
        pointerId,
        startScreenX: e.screenX,
        startScreenY: e.screenY,
        lastScreenX: e.screenX,
        lastScreenY: e.screenY,
        startWinX: 0,
        startWinY: 0,
        offsetX: 0,
        offsetY: 0,
        winW: 0,
        winH: 0,
        workAreas: [],
        moved: false,
        rafId: null,
        pendingX: 0,
        pendingY: 0,
        appliedX: 0,
        appliedY: 0,
        inFlight: false,
        ready: false,
      };
      stateRef.current = pendingState;

      const move = (ev: Event) => onMove(ev as PointerEvent);
      const up = (ev: Event) => onUp(ev as PointerEvent);
      const cancel = (ev: Event) => onCancel(ev as PointerEvent);
      handlersRef.current = { move, up, cancel };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", cancel, true);

      let pos: { x: number; y: number } | null = null;
      let winW = 0;
      let winH = 0;
      let workAreas: WorkArea[] = [];
      try {
        if (clampRef.current) {
          // 三个 IPC 并行发起（此前 outerPosition 与 outerSize/availableMonitors 串行，
          // 慢机器上首帧要等两轮往返，窗口在手指已移动后才突然弹到位，观感像抽一下）
          const [p, s, monitors] = await Promise.all([
            win.outerPosition(),
            win.outerSize().catch(() => null),
            availableMonitors().catch(() => []),
          ]);
          pos = p;
          // 尺寸/工作区拿不到时降级为不钳制，不能让整个拖动直接失效
          if (s) {
            winW = s.width;
            winH = s.height;
          }
          workAreas = monitors.map((m) => {
            const wa = m.workArea ?? { position: m.position, size: m.size };
            return {
              left: wa.position.x,
              top: wa.position.y,
              right: wa.position.x + wa.size.width,
              bottom: wa.position.y + wa.size.height,
            };
          });
        } else {
          pos = await win.outerPosition();
        }
      } catch {
        pos = null;
      }

      // 等待期间可能已经抬手（stateRef 被清空）或被新触摸取代，此时直接放弃
      if (stateRef.current !== pendingState) return;
      if (!pos) {
        detach();
        stateRef.current = null;
        return;
      }

      pendingState.startWinX = pos.x;
      pendingState.startWinY = pos.y;
      pendingState.appliedX = pos.x;
      pendingState.appliedY = pos.y;
      pendingState.pendingX = pos.x;
      pendingState.pendingY = pos.y;
      pendingState.winW = winW;
      pendingState.winH = winH;
      pendingState.workAreas = workAreas;
      pendingState.ready = true;

      // 等待 IPC 期间手指可能已经移动并越过阈值：把这段时间累计的位移立刻补上
      if (pendingState.moved) {
        computeTarget(pendingState);
        scheduleMove();
      }
    },
    [win, onMove, onUp, onCancel, detach, computeTarget, scheduleMove]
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