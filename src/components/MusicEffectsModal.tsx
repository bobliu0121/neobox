/**
 * 音效与歌曲过渡设置面板（移植自 cloudy 的音效面板与「歌曲过渡」设置）。
 *
 * - 音效页：左侧预设（原声/流行/摇滚/爵士/古典/电子/人声/重低音/夜间/自定义），
 *   右侧 10 段均衡曲线（竖滑杆，双击归零）、低音/高音/人声/响度/纵深/声场六项细调、
 *   空间（关 / 8D 环绕含转速 / 360° 环绕）与环境（无/浴室/教堂/演唱会/大厅/房间）。
 * - 过渡页：关闭 / 淡入淡出（1·2·3·5·8 秒）/ 智能混音（显示当前曲目的分析结果）。
 */
import { useEffect, useState } from "react";
import {
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalCloseButton,
  Box,
  HStack,
  VStack,
  Text,
  Button,
  Switch,
  useColorModeValue,
} from "@chakra-ui/react";
import { useThemeColor } from "@/contexts/theme-color-context";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import {
  EFFECT_BANDS,
  EFFECT_PRESETS,
  EFFECT_RANGE,
  EFFECT_ROOMS,
  SPATIAL_MODES,
  CUSTOM_PRESET,
  useEffectsState,
  setEffectsEnabled,
  applyEffectsPreset,
  setEffectsFine,
  setEffectBand,
  resetEffectsFine,
  setEffectsSpace,
  setEffectsCompare,
  effectPresetLabel,
  effectPresetDesc,
  effectFreqLabel,
  effectGainLabel,
  effectAmountLabel,
  type EffectsFineKey,
} from "@/lib/audio-effects";
import {
  CROSSFADE_CHOICES,
  useTransitionSettings,
  setTransitionMode,
  setCrossfadeSec,
  describeSmartPlanForCurrent,
  type TransitionMode,
} from "@/lib/song-transition";

interface MusicEffectsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const FINE_CONTROLS: { key: EffectsFineKey; label: string; tip: string; lo: number }[] = [
  { key: "bass", label: "低音", tip: "低音：向左减弱，向右加强", lo: -1 },
  { key: "treble", label: "高音", tip: "高音：向左减弱，向右加强", lo: -1 },
  { key: "vocal", label: "人声", tip: "人声增强：居中的人声更靠前、更清楚，伴奏不受影响", lo: 0 },
  { key: "loudness", label: "响度", tip: "响度均衡：压低过响的段落、抬起轻柔的段落", lo: 0 },
  { key: "depth", label: "纵深", tip: "环绕深度：声音前后的层次", lo: 0 },
  { key: "width", label: "声场", tip: "声场宽度：左右声场更开阔", lo: 0 },
];

function PresetGlyph({ bands, color }: { bands: number[]; color: string }) {
  const w = 30;
  const h = 16;
  const pts = bands.map((g, i) => {
    const v = Math.max(-7, Math.min(7, g));
    const x = 1 + ((w - 2) * i) / (bands.length - 1);
    const y = h / 2 - (v / 7) * (h / 2 - 1.5);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg width={w} height={h} style={{ flexShrink: 0 }}>
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function FadersGlyph({ color }: { color: string }) {
  return (
    <svg width={30} height={16} style={{ flexShrink: 0 }}>
      {[0.35, 0.7, 0.5].map((at, i) => {
        const x = 30 * (0.25 + 0.25 * i);
        const y = 1 + 14 * (1 - at);
        return (
          <g key={i}>
            <line x1={x} y1={1} x2={x} y2={15} stroke={color} strokeOpacity={0.55} strokeWidth={1.5} strokeLinecap="round" />
            <line x1={x - 3} y1={y} x2={x + 3} y2={y} stroke={color} strokeWidth={3} strokeLinecap="round" />
          </g>
        );
      })}
    </svg>
  );
}

export function MusicEffectsModal({ isOpen, onClose }: MusicEffectsModalProps) {
  const [tab, setTab] = useState<"effects" | "transition">("effects");
  const fx = useEffectsState();
  const tr = useTransitionSettings();
  const { getActiveColor } = useThemeColor();
  const activeColor = getActiveColor();

  const bg = useColorModeValue("white", "#1c1c20");
  const panelBg = useColorModeValue("gray.50", "rgba(255,255,255,0.04)");
  const cardBg = useColorModeValue("gray.100", "rgba(255,255,255,0.05)");
  const border = useColorModeValue("gray.200", "rgba(255,255,255,0.1)");
  const text = useColorModeValue("gray.800", "#f3f4f6");
  const muted = useColorModeValue("gray.500", "rgba(255,255,255,0.55)");
  const faint = useColorModeValue("gray.400", "rgba(255,255,255,0.38)");
  const chosenBg = useColorModeValue(`${activeColor}1a`, `${activeColor}2e`);
  const hoverBg = useColorModeValue("gray.100", "rgba(255,255,255,0.06)");

  const [smartInfo, setSmartInfo] = useState<ReturnType<typeof describeSmartPlanForCurrent>>(null);
  const smartPlanVisible = isOpen && tab === "transition" && tr.mode === "smart";
  useEffect(() => {
    if (!smartPlanVisible) setSmartInfo(null);
  }, [smartPlanVisible]);
  // 智能混音说明是纯展示读数：弹窗关闭/切到其它页签或窗口不可见时停表。
  useVisibleInterval(
    () => setSmartInfo(describeSmartPlanForCurrent()),
    700,
    smartPlanVisible,
  );

  const live = fx.on && !fx.compare;
  const fineMoved = ["bass", "treble", "vocal", "loudness", "depth", "width"].some(
    (k) => (fx as unknown as Record<string, number>)[k] !== 0
  );

  const styleLabel = (style: string) => {
    switch (style) {
      case "album":
        return "专辑连曲";
      case "hotCut":
        return "快速叠化";
      case "tailRide":
        return "尾音托起";
      case "bassSwap":
        return "均匀叠化";
      case "plainBlend":
        return "均匀淡入淡出";
      case "cut":
        return "直接接上";
      default:
        return style;
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="4xl" isCentered scrollBehavior="inside" blockScrollOnMount={false}>
      <ModalOverlay bg="blackAlpha.600" backdropFilter="blur(4px)" />
      <ModalContent bg={bg} color={text} borderRadius="2xl" maxW="880px" maxH="88vh" boxShadow="2xl">
        <ModalHeader pb={2} fontSize="lg" fontWeight={700}>
          <HStack spacing={5} align="center">
            <Text>音效与过渡</Text>
            <HStack spacing={1} bg={panelBg} p="3px" borderRadius="lg">
              {(
                [
                  ["effects", "音效"],
                  ["transition", "歌曲过渡"],
                ] as const
              ).map(([id, label]) => (
                <Button
                  key={id}
                  size="xs"
                  h="26px"
                  px={3}
                  borderRadius="md"
                  variant="ghost"
                  bg={tab === id ? chosenBg : "transparent"}
                  color={tab === id ? activeColor : muted}
                  fontWeight={tab === id ? 700 : 500}
                  _hover={{ bg: tab === id ? chosenBg : hoverBg }}
                  onClick={() => setTab(id)}
                >
                  {label}
                </Button>
              ))}
            </HStack>
          </HStack>
        </ModalHeader>
        <ModalCloseButton top="14px" right="14px" />

        <ModalBody px={6} pt={2} pb={6}>
          {tab === "effects" ? (
            <Box>
              {!fx.supported && (
                <Box mb={3} px={3} py={2} borderRadius="lg" bg="orange.500" color="white" fontSize="xs">
                  当前环境不支持 AudioWorklet，音效暂不可用。
                </Box>
              )}
              {/* 顶部：当前预设 + 开关 + 听原声 */}
              <HStack align="flex-start" spacing={4} mb={4}>
                <Box flex={1} minW={0}>
                  <Text fontSize="lg" fontWeight={700} color={fx.on ? text : muted} noOfLines={1}>
                    {effectPresetLabel(fx.preset)}
                  </Text>
                  <Text fontSize="xs" color={muted} mt={0.5} lineHeight={1.5}>
                    {!fx.on
                      ? "音效已关闭，选一个预设就会打开"
                      : fx.compare
                      ? "正在听原声，松开恢复"
                      : effectPresetDesc(fx.preset)}
                  </Text>
                </Box>
                <Button
                  size="xs"
                  h="28px"
                  px={3}
                  borderRadius="full"
                  variant="outline"
                  borderColor={border}
                  color={muted}
                  isDisabled={!fx.on}
                  opacity={fx.on ? 1 : 0.5}
                  onPointerDown={(e) => {
                    try {
                      e.currentTarget.setPointerCapture(e.pointerId);
                    } catch {
                      /* ignore */
                    }
                    setEffectsCompare(true);
                  }}
                  onPointerUp={() => setEffectsCompare(false)}
                  onPointerCancel={() => setEffectsCompare(false)}
                  onLostPointerCapture={() => setEffectsCompare(false)}
                  onBlur={() => setEffectsCompare(false)}
                >
                  按住听原声
                </Button>
                <HStack spacing={2} flexShrink={0} h="28px">
                  <Text fontSize="xs" color={muted}>
                    开启音效
                  </Text>
                  <Switch
                    size="sm"
                    isChecked={fx.on}
                    colorScheme="purple"
                    onChange={(e) => setEffectsEnabled(e.target.checked)}
                  />
                </HStack>
              </HStack>

              <HStack align="stretch" spacing={0}>
                {/* 左侧预设栏 */}
                <VStack align="stretch" w="172px" flexShrink={0} spacing="2px" pr={4} borderRight="1px solid" borderColor={border}>
                  <Text fontSize="11px" fontWeight={600} color={faint} px={2} pt={1} pb={1.5}>
                    风格
                  </Text>
                  {EFFECT_PRESETS.map((p) => {
                    const chosen = fx.preset === p.id;
                    const glyphColor = chosen ? (fx.on ? activeColor : muted) : faint;
                    return (
                      <Button
                        key={p.id}
                        variant="ghost"
                        justifyContent="flex-start"
                        h="32px"
                        px={2.5}
                        borderRadius="lg"
                        bg={chosen ? chosenBg : "transparent"}
                        fontWeight={chosen ? 600 : 400}
                        color={chosen ? text : muted}
                        _hover={{ bg: chosen ? chosenBg : hoverBg, color: text }}
                        onClick={() => applyEffectsPreset(p.id)}
                        leftIcon={<PresetGlyph bands={p.bands} color={glyphColor} />}
                      >
                        <Text fontSize="13px" noOfLines={1}>
                          {p.label}
                        </Text>
                      </Button>
                    );
                  })}
                  <Box h="1px" bg={border} my="6px" mx={2} />
                  <Button
                    variant="ghost"
                    justifyContent="flex-start"
                    h="32px"
                    px={2.5}
                    borderRadius="lg"
                    bg={fx.preset === CUSTOM_PRESET ? chosenBg : "transparent"}
                    fontWeight={fx.preset === CUSTOM_PRESET ? 600 : 400}
                    color={fx.preset === CUSTOM_PRESET ? text : muted}
                    _hover={{ bg: fx.preset === CUSTOM_PRESET ? chosenBg : hoverBg, color: text }}
                    onClick={() => applyEffectsPreset(CUSTOM_PRESET)}
                    leftIcon={<FadersGlyph color={fx.preset === CUSTOM_PRESET ? (fx.on ? activeColor : muted) : faint} />}
                  >
                    <Text fontSize="13px">自定义</Text>
                  </Button>
                </VStack>

                {/* 右侧：均衡曲线 + 细调 + 空间/环境 */}
                <Box flex={1} minW={0} pl={5}>
                  {/* 10 段均衡 */}
                  <Box bg={panelBg} borderRadius="xl" px={3} pt={2} pb={2.5} mb={3}>
                    <HStack align="stretch" spacing={0} justify="space-between">
                      {EFFECT_BANDS.map((freq, i) => (
                        <VStack key={freq} spacing={1} flex={1} minW={0}>
                          <Text fontSize="10px" color={live ? activeColor : faint} fontWeight={600} lineHeight="12px">
                            {effectGainLabel(fx.bands[i])}
                          </Text>
                          <Box
                            as="input"
                            type="range"
                            min={-EFFECT_RANGE}
                            max={EFFECT_RANGE}
                            step={0.5}
                            value={fx.bands[i]}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                              setEffectBand(i, parseFloat(e.target.value))
                            }
                            onDoubleClick={() => setEffectBand(i, 0)}
                            title={`${effectFreqLabel(freq)}Hz · 双击归零`}
                            // 竖向滑杆（Chromium 支持 writing-mode 控制方向）
                            style={{
                              writingMode: "vertical-lr",
                              direction: "rtl",
                              width: 20,
                              height: 114,
                              accentColor: live ? activeColor : "#9ca3af",
                              cursor: "ns-resize",
                            }}
                          />
                          <Text fontSize="10px" color={faint} lineHeight="12px">
                            {effectFreqLabel(freq)}
                          </Text>
                        </VStack>
                      ))}
                    </HStack>
                  </Box>

                  {/* 细调 */}
                  <HStack h="22px" mb={1}>
                    <Text fontSize="11px" fontWeight={600} color={faint} flex={1}>
                      细调
                    </Text>
                    {fineMoved && (
                      <Button
                        size="xs"
                        variant="ghost"
                        h="22px"
                        px={2}
                        borderRadius="md"
                        color={faint}
                        _hover={{ bg: hoverBg, color: text }}
                        onClick={resetEffectsFine}
                      >
                        重置
                      </Button>
                    )}
                  </HStack>
                  <Box display="grid" gridTemplateColumns="1fr 1fr" columnGap="26px" rowGap="2px" mb={3}>
                    {FINE_CONTROLS.map((f) => (
                      <HStack key={f.key} spacing={2} h="30px" minW={0}>
                        <Text fontSize="12.5px" w="30px" flexShrink={0} color={text}>
                          {f.label}
                        </Text>
                        <Box
                          as="input"
                          type="range"
                          min={f.lo}
                          max={1}
                          step={0.01}
                          value={(fx as unknown as Record<string, number>)[f.key]}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                            setEffectsFine(f.key, parseFloat(e.target.value))
                          }
                          onDoubleClick={() => setEffectsFine(f.key, 0)}
                          title={`${f.tip} · 双击归零`}
                          style={{
                            flex: 1,
                            minWidth: 60,
                            accentColor: live ? activeColor : "#9ca3af",
                            cursor: "pointer",
                          }}
                        />
                        <Text fontSize="11px" color={faint} w="38px" textAlign="right" flexShrink={0} sx={{ fontVariantNumeric: "tabular-nums" }}>
                          {effectAmountLabel((fx as unknown as Record<string, number>)[f.key], f.lo)}
                        </Text>
                      </HStack>
                    ))}
                  </Box>

                  <Box h="1px" bg={border} mb={2.5} />

                  {/* 空间 */}
                  <HStack spacing={3} h="34px">
                    <Text fontSize="12.5px" w="30px" flexShrink={0}>
                      空间
                    </Text>
                    <HStack spacing="2px" bg={panelBg} p="2px" borderRadius="lg">
                      {SPATIAL_MODES.map((m) => {
                        const on = fx.spatial === m.id;
                        return (
                          <Button
                            key={m.id}
                            size="xs"
                            h="26px"
                            px={3}
                            borderRadius="md"
                            variant="ghost"
                            bg={on ? chosenBg : "transparent"}
                            color={on ? activeColor : muted}
                            fontWeight={on ? 600 : 400}
                            _hover={{ bg: on ? chosenBg : hoverBg }}
                            onClick={() => setEffectsSpace({ spatial: m.id })}
                          >
                            {m.label}
                          </Button>
                        );
                      })}
                    </HStack>
                    <Text fontSize="11px" color={faint} flex={1}>
                      戴耳机效果最好
                    </Text>
                  </HStack>
                  {fx.spatial === "8d" && (
                    <HStack spacing={3} h="30px">
                      <Text fontSize="12.5px" w="30px" flexShrink={0} color={muted}>
                        转速
                      </Text>
                      <Box
                        as="input"
                        type="range"
                        min={0}
                        max={1}
                        step={0.01}
                        value={fx.orbit}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setEffectsSpace({ orbit: parseFloat(e.target.value) })
                        }
                        style={{ flex: 1, accentColor: live ? activeColor : "#9ca3af", cursor: "pointer" }}
                      />
                      <Text fontSize="11px" color={faint} flexShrink={0} w="96px" textAlign="right">
                        约 {Math.round(16 - 12 * fx.orbit)} 秒一圈
                      </Text>
                    </HStack>
                  )}

                  {/* 环境 */}
                  <HStack spacing={3} h="36px" mt={1}>
                    <Text fontSize="12.5px" w="30px" flexShrink={0}>
                      环境
                    </Text>
                    <HStack spacing="2px" bg={panelBg} p="2px" borderRadius="lg" flexWrap="wrap">
                      {EFFECT_ROOMS.map((r) => {
                        const on = fx.room === r.id;
                        return (
                          <Button
                            key={r.id || "none"}
                            size="xs"
                            h="26px"
                            px={2.5}
                            borderRadius="md"
                            variant="ghost"
                            bg={on ? chosenBg : "transparent"}
                            color={on ? activeColor : muted}
                            fontWeight={on ? 600 : 400}
                            _hover={{ bg: on ? chosenBg : hoverBg }}
                            onClick={() => setEffectsSpace({ room: r.id })}
                          >
                            {r.label}
                          </Button>
                        );
                      })}
                    </HStack>
                  </HStack>
                </Box>
              </HStack>
            </Box>
          ) : (
            <Box maxW="640px" py={1}>
              <Text fontSize="13px" color={muted} mb={3}>
                一首歌放完、接上下一首的方式。开启后手动暂停/切歌会立刻结束过渡。
              </Text>
              <VStack align="stretch" spacing={2}>
                {(
                  [
                    ["off", "关闭", "一首放完再放下一首"],
                    ["fade", "淡入淡出", "每首歌快结束时按等功率曲线淡出，下一首同时淡入"],
                    [
                      "smart",
                      "智能混音",
                      "先听当前歌结尾与下一首开头，再自动决定衔接时长与起点：去掉头尾静音、不盖住最后一句歌词；下一首一开头就满就快速叠过去，尾音渐弱就从尾音里托起；专辑里连着的歌只去掉静音",
                    ],
                  ] as [TransitionMode, string, string][]
                ).map(([id, label, desc]) => {
                  const on = tr.mode === id;
                  return (
                    <Box
                      key={id}
                      as="button"
                      type="button"
                      textAlign="left"
                      w="100%"
                      px={4}
                      py={3}
                      borderRadius="xl"
                      bg={on ? chosenBg : panelBg}
                      border="1px solid"
                      borderColor={on ? activeColor : "transparent"}
                      _hover={{ bg: on ? chosenBg : hoverBg }}
                      transition="background 0.15s ease"
                      onClick={() => setTransitionMode(id)}
                    >
                      <HStack spacing={2}>
                        <Box
                          w="14px"
                          h="14px"
                          borderRadius="full"
                          border="2px solid"
                          borderColor={on ? activeColor : faint}
                          display="flex"
                          alignItems="center"
                          justifyContent="center"
                          flexShrink={0}
                        >
                          {on && <Box w="6px" h="6px" borderRadius="full" bg={activeColor} />}
                        </Box>
                        <Text fontSize="13.5px" fontWeight={on ? 700 : 500} color={on ? text : muted}>
                          {label}
                        </Text>
                      </HStack>
                      <Text fontSize="12px" color={muted} mt={1} ml="22px" lineHeight={1.55}>
                        {desc}
                      </Text>
                    </Box>
                  );
                })}
              </VStack>

              {tr.mode === "fade" && (
                <Box mt={4}>
                  <Text fontSize="12px" fontWeight={600} color={faint} mb={1.5}>
                    淡入淡出时长（最多重叠的时间；短歌会缩到不超过任一首的四分之一）
                  </Text>
                  <HStack spacing={1.5}>
                    {CROSSFADE_CHOICES.map((n) => {
                      const on = tr.fadeSec === n;
                      return (
                        <Button
                          key={n}
                          size="xs"
                          h="28px"
                          px={3.5}
                          borderRadius="lg"
                          variant="ghost"
                          bg={on ? chosenBg : panelBg}
                          color={on ? activeColor : muted}
                          fontWeight={on ? 700 : 400}
                          _hover={{ bg: on ? chosenBg : hoverBg }}
                          onClick={() => setCrossfadeSec(n)}
                        >
                          {n} 秒
                        </Button>
                      );
                    })}
                  </HStack>
                </Box>
              )}

              {tr.mode === "smart" && (
                <Box mt={4} px={4} py={3} borderRadius="xl" bg={panelBg}>
                  <Text fontSize="12px" fontWeight={600} color={faint} mb={1}>
                    当前歌曲
                  </Text>
                  {smartInfo ? (
                    <>
                      <Text fontSize="13px" color={text} fontWeight={600}>
                        {styleLabel(smartInfo.style)} · 约 {smartInfo.duration.toFixed(1)} 秒
                        {smartInfo.startAt > 0 ? ` · 从 ${Math.floor(smartInfo.startAt / 60)}:${String(Math.floor(smartInfo.startAt % 60)).padStart(2, "0")} 开始` : ""}
                      </Text>
                      <Text fontSize="12px" color={muted} mt={1} lineHeight={1.5}>
                        {smartInfo.why}
                      </Text>
                    </>
                  ) : (
                    <Text fontSize="12.5px" color={muted} lineHeight={1.6}>
                      正在后台分析当前歌曲结尾 30 秒与下一首开头 20 秒的响度包络… 未测出前按 3 秒均匀淡入淡出（专辑连曲不混音）。
                    </Text>
                  )}
                  <Text fontSize="11px" color={faint} mt={2} lineHeight={1.55}>
                    基于 cloudy 的响度包络 / 斜率 / 歌词约束规则；不含鼓点对齐、变速、回声与分轨（WebView2 单 audio 架构的简化）。
                  </Text>
                </Box>
              )}
            </Box>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

export default MusicEffectsModal;
