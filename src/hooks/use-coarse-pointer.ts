import { useEffect, useState } from "react";

const QUERY = "(pointer: coarse)";

/**
 * 是否为粗指针（触摸 / 触控笔为主）环境。
 *
 * 仅用于触屏下调整可见性与命中区；鼠标环境返回 false，所有行为保持现状。
 * 初始值在窗口不可用时兜底为 false，避免 SSR / 无头环境误判为触屏。
 */
export function useCoarsePointer(): boolean {
  const [isCoarse, setIsCoarse] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(QUERY).matches
      : false
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(QUERY);
    const onChange = () => setIsCoarse(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return isCoarse;
}
