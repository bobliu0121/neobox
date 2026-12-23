import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface FeatureFlagsStatus {
  supported: boolean;
  os_build: number;
  is_admin: boolean;
  boot_pending: boolean;
  dictionary_count: number;
  change_stamp: number;
}

/**
 * 本机 Windows build 号（来自后端 `feature_flags_status.os_build`，读注册表 CurrentBuildNumber，
 * 与 RtlGetVersion 同源，不受应用兼容性清单欺骗）。
 *
 * 返回 `null` 表示尚未获取或获取失败：调用方必须按「未知 → 放行全部」处理，
 * 避免 Win11 用户因请求延迟 / 异常而看不到、用不了相关条目。
 */
export function useOsBuild(): number | null {
  const [osBuild, setOsBuild] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    invoke<FeatureFlagsStatus>("feature_flags_status")
      .then((status) => {
        if (cancelled) return;
        const build = status.os_build;
        setOsBuild(typeof build === "number" && build > 0 ? build : null);
      })
      .catch((err) => {
        console.warn("获取系统 build 失败，按未知系统放行优化条目:", err);
        if (!cancelled) setOsBuild(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return osBuild;
}
