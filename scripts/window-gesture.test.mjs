// node --experimental-strip-types --test scripts/window-gesture.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { trackWindowGesture } from "../src/hooks/window-gesture.ts";
import { hitTestTopResizeEdge, resizeRect } from "../src/hooks/use-touch-edge-resize.ts";

function setup(options = {}, dpr = 1) {
  const frames = new Map();
  let id = 0;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (key) => frames.delete(key);
  const win = new globalThis.EventTarget();
  win.devicePixelRatio = dpr;
  globalThis.window = win;
  globalThis.document = { documentElement: { style: { cursor: "auto" } } };
  const target = new globalThis.EventTarget();
  target.setPointerCapture = (key) => {
    target.captured = key;
  };
  target.hasPointerCapture = (key) => target.captured === key;
  target.releasePointerCapture = () => {
    target.captured = null;
  };

  const event = (type, x, extra = {}) =>
    Object.assign(new globalThis.Event(type, { cancelable: true }), {
      pointerId: 3,
      pointerType: "touch",
      screenX: x,
      screenY: 100,
      ...extra,
    });
  const calls = [];
  const gesture = trackWindowGesture(event("pointerdown", -100), target, {
    threshold: 6,
    prepare: async () => async (dx, dy) => {
      calls.push([dx, dy]);
    },
    onEnd: () => calls.push("saved"),
    ...options,
  });
  return {
    calls,
    target,
    gesture,
    send: (type, x, extra) => win.dispatchEvent(event(type, x, extra)),
    loseCapture: () => target.dispatchEvent(event("lostpointercapture", 0)),
    async frame() {
      await tick();
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback());
      await tick();
    },
  };
}

test("慢 IPC 期间松手，只在第一帧返回后提交最新位置，完成后保存", async () => {
  const writes = [],
    gates = [];
  const { gesture, send, frame, calls } = setup({
    prepare: async () => (x) =>
      new Promise((resolve) => {
        writes.push(x);
        gates.push(resolve);
      }),
  });
  send("pointermove", -90);
  await frame();
  send("pointermove", -70);
  send("pointermove", -40);
  await frame();
  send("pointerup", -40);
  await tick();
  assert.deepEqual(writes, [10]);
  gates.shift()();
  await tick();
  assert.deepEqual(writes, [10, 60]);
  assert.deepEqual(calls, []);
  gates.shift()();
  await gesture.done;
  assert.deepEqual(calls, ["saved"]);
});

test("快速划动在起始位置返回前结束，保留位移并按起始 DPI 换算", async () => {
  const { gesture, send, calls } = setup({}, 1.5);
  globalThis.window.devicePixelRatio = 2;
  send("pointermove", -80, { screenY: 92 });
  send("pointerup", -80);
  await gesture.done;
  assert.deepEqual(calls, [[30, -12], "saved"]);
});

test("手指停住时忽略客户区反向跳变、微抖和预测位置", async () => {
  const { gesture, send, frame, calls } = setup({}, 1.25);
  send("pointermove", -60, { getCoalescedEvents: () => [{ screenX: -80, screenY: 100 }] });
  await frame();
  for (const x of [-79, -81, -80, -80]) {
    send("pointermove", x, { clientX: 500 - x, clientY: -200 });
    await frame();
  }
  send("pointerup", -80);
  await gesture.done;
  assert.deepEqual(calls, [[25, 0], "saved"]);
});

test("第二根手指与兼容鼠标消息不影响首指，取消后不再移动", async () => {
  const { gesture, send, target, calls } = setup();
  send("pointermove", -20, { pointerId: 4 });
  send("pointerup", -20, { pointerId: 4 });
  send("pointermove", -30, { pointerType: "mouse" });
  send("mousedown", -10);
  assert.equal(gesture.active, true);
  send("pointermove", -90);
  send("pointercancel", 0);
  send("pointermove", -60);
  await gesture.done;
  assert.equal(target.captured, null);
  assert.deepEqual(calls, [[10, 0], "saved"]);
});

test("失焦和捕获丢失时结束手势、恢复光标；下一次点按不被吞掉", async () => {
  for (const mode of ["blur", "lostpointercapture"]) {
    const { gesture, send, loseCapture, calls } = setup({ cursor: "ns-resize" });
    send("pointermove", -85);
    if (mode === "blur") send("blur", 0);
    else loseCapture();
    await gesture.done;
    assert.equal(globalThis.document.documentElement.style.cursor, "auto");
    assert.deepEqual(calls, [[15, 0], "saved"]);
    send("pointerdown", -82);
    assert.equal(send("click", -82), true);
  }
});

test("点按、卸载或提交失败时不保存虚假位置", async () => {
  for (const mode of ["tap", "cancel", "error"]) {
    const { gesture, send, calls } = setup(
      mode === "error"
        ? {
            prepare: async () => async () => {
              throw new Error("maximized");
            },
          }
        : {},
    );
    send("pointermove", mode === "tap" ? -96 : -80);
    if (mode === "cancel") gesture.cancel();
    else send("pointerup", -80);
    await gesture.done;
    assert.deepEqual(calls, []);
  }
});

test("顶边与两角的命中和缩放，固定底边、对侧和最小尺寸", () => {
  const base = {
    startX: 50,
    startY: 50,
    startW: 1000,
    startH: 800,
    dpr: 1.25,
    workArea: { x: 0, y: 0, width: 1200, height: 900 },
  };
  for (const [x, edge] of [
    [1, "nw"],
    [500, "n"],
    [999, "ne"],
  ]) {
    assert.equal(hitTestTopResizeEdge(x, 12, 1000, true), edge);
    assert.equal(hitTestTopResizeEdge(x, 12, 1000, false), null);
    assert.equal(hitTestTopResizeEdge(x, 24, 1000, true), null);
    for (const offset of [-500, -2, 30, 600]) {
      const r = resizeRect({ ...base, edge }, offset, offset);
      assert.equal(r.y + r.height, 850);
      assert.ok(r.y >= 0 && r.x >= 0 && r.x + r.width <= 1200);
      assert.ok(r.width >= 800 && r.height >= 600);
      if (edge !== "ne") assert.equal(r.x + r.width, 1050);
      if (edge !== "nw") assert.equal(r.x, 50);
    }
  }
});
