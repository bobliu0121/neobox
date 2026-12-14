import { Box, Text, useColorModeValue } from "@chakra-ui/react";
import { LuShieldCheck } from "react-icons/lu";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { LiquidGlassCard } from "@/components/special/liquid-glass-card";
import { useThemeColor } from "@/contexts/theme-color-context";
import { useDynamicIsland } from "@/components/ui/dynamic-island";

/**
 * 首页「以管理员身份重启」卡片（80px 方形，与问题反馈卡片同款）。
 *
 * 为什么需要它：NeoBox 默认以普通权限运行——管理员进程受 UIPI 约束，会阻断
 * 权限较低的输入法进程向窗口发消息，导致整个窗口无法用 Shift 切换中英文。
 * 但 MFT 整盘搜索、SMART 磁盘健康、驱动安装等功能需要管理员权限，
 * 所以把提权入口放在明显的位置，由用户按需触发。
 *
 * 已经是管理员时**不渲染这张卡**：此时再点「以管理员重启」没有意义，
 * 而且提权后的窗口会重新出现输入法问题，不该引导用户多按一次。
 */
export function AdminRestartCard() {
  const { t } = useTranslation();
  const { getActiveColor } = useThemeColor();
  const titleColor = useColorModeValue("gray.800", "#ffffff");
  const iconBg = useColorModeValue("#f1f2f4", "#262626");
  // react-icons 的 <svg color> 不经过 Chakra 主题解析，必须传真实 hex，
  // 不能用 gray.800 这类 token，否则浅色模式下图标会变成白色看不见。
  // 且必须在这里（组件顶层）取：useColorModeValue 是 Hook。
  const iconColor = useColorModeValue("#1a202c", "#ffffff");
  const toast = useDynamicIsland("shield");

  // null = 尚未查询完成（避免先渲染一次再消失造成闪烁）
  const [isElevated, setIsElevated] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<boolean>("is_running_elevated")
      .then((v) => setIsElevated(!!v))
      .catch(() => setIsElevated(false));
  }, []);

  const handleClick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await invoke("restart_as_admin");
      // 后端会在提权实例启动后退出当前进程，正常情况不会走到这里
    } catch (e) {
      setBusy(false);
      toast({
        title: String(e),
        status: "error",
        duration: 4000,
        isClosable: true,
      });
    }
  };

  // 查询未完成或已是管理员：什么都不渲染
  if (isElevated === null || isElevated) return null;

  return (
    <LiquidGlassCard
      className="no-bounce"
      w="80px"
      h="80px"
      p={0}
      gap={1.5}
      display="flex"
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      cursor={busy ? "progress" : "pointer"}
      onClick={() => void handleClick()}
      title={t("home.adminRestartCard.subtitle")}
      transition="border-color 0.2s"
      _hover={{ borderColor: getActiveColor() }}
      opacity={busy ? 0.6 : 1}
    >
      <Box
        w="34px"
        h="34px"
        borderRadius="lg"
        bg={iconBg}
        display="flex"
        alignItems="center"
        justifyContent="center"
        flexShrink={0}
        overflow="hidden"
      >
        <LuShieldCheck size={18} color={iconColor} />
      </Box>
      <Text fontSize="xs" fontWeight="medium" color={titleColor} noOfLines={1} maxW="72px" textAlign="center">
        {t("home.adminRestartCard.title")}
      </Text>
    </LiquidGlassCard>
  );
}
