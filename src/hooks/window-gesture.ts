/** 每个 WebView 同一时间只有一个手势可以写窗口外框，移动和缩放共用。 */
type ApplyOffset = (dx: number, dy: number) => Promise<void>;
interface GestureOptions {
  threshold: number;
  cursor?: string;
  prepare: (dpr: number) => Promise<ApplyOffset>;
  onEnd?: () => void | Promise<void>;
}

export function trackWindowGesture(
  down: PointerEvent,
  target: Element,
  { threshold, cursor, prepare, onEnd }: GestureOptions,
) {
  const { pointerId, pointerType, screenX, screenY } = down;
  const dpr = window.devicePixelRatio || 1;
  const previousCursor = document.documentElement.style.cursor;
  if (cursor) document.documentElement.style.cursor = cursor;
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // 旧 WebView2 可能不支持显式捕获，保留 window 监听作为兜底。
  }

  let dx = 0,
    dy = 0;
  let acceptedX = 0,
    acceptedY = 0;
  let appliedX = 0,
    appliedY = 0;
  let moved = false;
  let ended = false;
  let aborted = false;
  let raf: number | null = null;
  let inFlight: Promise<void> | null = null;
  let apply: ApplyOffset | undefined;
  let resolveDone: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const ready = prepare(dpr)
    .then((write) => {
      apply = write;
      schedule();
    })
    .catch(() => finish(false));

  // 不在每个 move 上向 IPC 队列追加操作。只保留最新目标，完成后再决定是否需要下一帧。
  function submit() {
    if (!apply || aborted || !moved || (dx === appliedX && dy === appliedY)) return;
    const x = dx,
      y = dy;
    inFlight = apply(x, y)
      .then(() => {
        appliedX = x;
        appliedY = y;
      })
      .catch(() => finish(false))
      .finally(() => {
        inFlight = null;
        schedule();
      });
    return inFlight;
  }

  function schedule() {
    if (ended || !moved || !apply || raf !== null || inFlight) return;
    if (dx === appliedX && dy === appliedY) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      if (!ended) void submit();
    });
  }

  function matches(event: PointerEvent) {
    return event.pointerId === pointerId && event.pointerType === pointerType;
  }

  function move(event: PointerEvent) {
    if (!matches(event)) return;
    if (event.cancelable) event.preventDefault();
    // 取最后一个实际采样点，避免将浏览器对齐到显示帧的预测位置写回窗口。
    const samples = event.getCoalescedEvents?.();
    const point = samples?.length ? samples[samples.length - 1] : event;
    const x = point.screenX - screenX;
    const y = point.screenY - screenY;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!moved && Math.max(Math.abs(x), Math.abs(y)) < threshold) return;
    // 以按下点为固定基准。按住不动时忽略一个 CSS 像素内的触点噪声，
    // 缓慢移动仍会累计越过死区，不会因为逐帧舍入而丢失行程。
    if (moved && Math.max(Math.abs(x - acceptedX), Math.abs(y - acceptedY)) <= 1) return;
    acceptedX = x;
    acceptedY = y;
    dx = Math.round(x * dpr);
    dy = Math.round(y * dpr);
    moved = true;
    schedule();
  }

  function up(event: PointerEvent) {
    if (event.type === "lostpointercapture" && event.target !== target) return;
    if (matches(event)) finish(true);
  }
  function interrupt() {
    finish(true);
  }
  function finish(commit: boolean) {
    if (!commit) aborted = true;
    if (ended) return;
    ended = true;
    window.removeEventListener("pointermove", move, { capture: true });
    window.removeEventListener("pointerup", up, { capture: true });
    window.removeEventListener("pointercancel", up, { capture: true });
    window.removeEventListener("blur", interrupt);
    target.removeEventListener("lostpointercapture", up);
    if (cursor) document.documentElement.style.cursor = previousCursor;
    if (raf !== null) cancelAnimationFrame(raf);
    try {
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    } catch {
      // 失焦或系统取消后，指针可能已被系统释放。
    }
    if (moved && commit) {
      // 部分 WebView2 在拖动结束后仍派发 click。下一次真实按下立即解除拦截。
      const clear = () => {
        window.removeEventListener("click", block, { capture: true });
        window.removeEventListener("pointerdown", clear, { capture: true });
        clearTimeout(timer);
      };
      const block = (e: MouseEvent) => {
        clear();
        e.preventDefault();
        e.stopPropagation();
      };
      const timer = setTimeout(clear, 400);
      window.addEventListener("click", block, { capture: true });
      window.addEventListener("pointerdown", clear, { capture: true });
    }
    // 最后一帧也必须串行。快划可能在起始位置返回之前就抬手。
    void (async () => {
      await ready;
      if (!moved || aborted) return;
      await inFlight;
      await submit();
      if (!aborted) await onEnd?.();
    })()
      .catch((error) => console.warn("保存窗口位置失败", error))
      .finally(resolveDone);
  }
  window.addEventListener("pointermove", move, { capture: true });
  window.addEventListener("pointerup", up, { capture: true });
  window.addEventListener("pointercancel", up, { capture: true });
  window.addEventListener("blur", interrupt);
  target.addEventListener("lostpointercapture", up);
  return {
    done,
    get active() {
      return !ended;
    },
    cancel: () => finish(false),
  };
}
