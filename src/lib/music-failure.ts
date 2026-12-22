/**
 * 播放失败说明（全平台统一）
 *
 * 背景：各平台取址接口的失败原因五花八门（VIP/会员、未登录、无版权、平台限制、
 * 缺少歌曲标识、欠依赖……），此前前端只把后端 message 原样弹一下，甚至全部归成
 * 「无版权」，用户看不出到底卡在哪、下一步该做什么。
 *
 * 这里把「后端 reason 码 + 后端 message + 前端异常文本」归一成若干类失败，
 * 每类给出独立的标题与可操作说明；覆盖网易云 / 酷狗 / QQ 音乐 / 咪咕 / 汽水
 * 以及本地文件与 <audio> 媒体错误，不只针对某一个平台。
 */

export type PlayFailureKind =
  | "deps_missing"
  | "vip_required"
  | "login_required"
  | "login_or_vip"
  | "copyright"
  | "copyright_or_vip"
  | "platform_restricted"
  | "song_info_missing"
  | "source_unavailable"
  | "network"
  | "timeout"
  | "expired"
  | "decode"
  | "aborted"
  | "unknown";

export interface PlayFailureInfo {
  kind: PlayFailureKind;
  /** 简短标题（灵动岛第一行） */
  label: string;
  /** 原因 + 建议操作的详细说明（灵动岛展开第二行） */
  detail: string;
  /** 灵动岛状态色 */
  status: "warning" | "error" | "info";
  /** 是否为单曲级失败（是则允许按队列自动跳下一首；系统性故障不跳） */
  autoSkip: boolean;
}

export interface MusicToastPayload {
  type: "warning" | "success" | "error" | "info";
  message: string;
  description?: string;
}

export const PROVIDER_LABELS: Record<string, string> = {
  netease: "网易云音乐",
  kugou: "酷狗音乐",
  qqmusic: "QQ 音乐",
  migu: "咪咕音乐",
  qishui: "汽水音乐",
  local: "本地文件",
};

function providerName(provider?: string | null): string {
  return (provider && PROVIDER_LABELS[provider]) || "当前平台";
}

function clipText(text: string, max = 90): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function explainPlayFailure(input: {
  provider?: string | null;
  reason?: string | null;
  message?: string | null;
  error?: unknown;
}): PlayFailureInfo {
  const p = providerName(input.provider);
  const reason = (input.reason || "").trim().toUpperCase();
  const rawErr = input.error == null ? "" : String(input.error);
  const rawMsg = input.message || "";
  const text = `${rawMsg}\n${rawErr}`;
  const lower = text.toLowerCase();

  const vip = (): PlayFailureInfo => ({
    kind: "vip_required",
    label: "需要会员（VIP）",
    detail: `该歌曲在${p}需要会员或付费权限才能播放。请在音乐页登录已开通会员的${p}账号后重试，或切换到其他平台搜索同名歌曲。`,
    status: "warning",
    autoSkip: true,
  });

  const login = (): PlayFailureInfo => ({
    kind: "login_required",
    label: "需要登录",
    detail: `该歌曲需要登录${p}账号后才能播放。请在音乐页平台选择弹窗中登录${p}账号（会员歌曲还需会员）；若已登录，请退出后重新登录以刷新授权。`,
    status: "warning",
    autoSkip: true,
  });

  const loginOrVip = (): PlayFailureInfo => ({
    kind: "login_or_vip",
    label: "需要登录或会员",
    detail: `${p}未返回该歌曲的播放地址：可能尚未登录、账号没有会员权限，或歌曲受版权保护。请确认已登录${p}账号（会员歌曲需开通会员），也可切换到其他平台搜索同名歌曲。`,
    status: "warning",
    autoSkip: true,
  });

  const copyright = (): PlayFailureInfo => ({
    kind: "copyright",
    label: "无版权或已下架",
    detail: `该歌曲在${p}暂无播放版权或已下架。可切换到其他平台搜索同名歌曲。`,
    status: "warning",
    autoSkip: true,
  });

  const copyrightOrVip = (): PlayFailureInfo => ({
    kind: "copyright_or_vip",
    label: "无版权或需要会员",
    detail: `该歌曲在${p}未提供播放地址：可能是暂无版权、歌曲已下架，或需要会员/付费权限。登录会员账号后可再试，或切换到其他平台搜索同名歌曲。`,
    status: "warning",
    autoSkip: true,
  });

  // ── 1. 系统性依赖缺失（汽水签名组件）：优先级最高，不应自动跳歌 ──
  if (/QISHUI_DEPS_MISSING|Node 包|bdms/i.test(text)) {
    return {
      kind: "deps_missing",
      label: "缺少汽水签名组件",
      detail:
        "汽水音乐需要本机签名组件（node.exe / bdms.node / metasecml.dll）才能播放 VIP 全曲与「听歌模式」。请在音乐页的汽水提示处点击下载重新补齐 Node 包，或安装汽水音乐客户端后会自动识别。",
      status: "warning",
      autoSkip: false,
    };
  }

  // ── 2. 后端明确标注的 reason 码（各平台统一口径） ──
  if (reason.startsWith("VIP_REQUIRED")) return vip();
  if (reason === "LOGIN_REQUIRED" || reason.endsWith("_LOGIN_REQUIRED") || reason === "KUGOU_AUTH_REQUIRED") {
    return login();
  }
  if (reason === "MISSING_HASH" || reason === "MISSING_ID") {
    return {
      kind: "song_info_missing",
      label: "歌曲信息缺失",
      detail: `缺少该歌曲在${p}的播放标识（hash / id），歌单数据可能不完整。请重新搜索后再播放，或换一个平台。`,
      status: "warning",
      autoSkip: true,
    };
  }
  if (reason === "QQ_URL_UNAVAILABLE") {
    if (text.includes("播放授权") || text.includes("重新登录")) {
      return {
        kind: "login_required",
        label: "登录授权不完整",
        detail:
          "QQ 音乐当前只拿到了网页登录状态，缺少播放授权。请在音乐页退出 QQ 音乐后重新登录一次，再播放该歌曲。",
        status: "warning",
        autoSkip: true,
      };
    }
    if (text.includes("客户端限制") || text.includes("官方客户端")) {
      return {
        kind: "platform_restricted",
        label: "平台限制",
        detail:
          "QQ 音乐未返回可用播放地址：可能受版权、会员或官方客户端限制。可尝试登录会员账号后重试，或切换到其他平台搜索同名歌曲。",
        status: "warning",
        autoSkip: true,
      };
    }
    return copyrightOrVip();
  }
  if (reason.startsWith("MIGU_URL_BLOCKED")) return copyrightOrVip();
  if (reason === "REQUEST_TIMEOUT") {
    return {
      kind: "timeout",
      label: "请求超时",
      detail: `连接${p}服务器超时，请检查网络后重试。`,
      status: "error",
      autoSkip: true,
    };
  }
  if (reason === "REQUEST_FAILED") {
    return {
      kind: "network",
      label: "网络请求失败",
      detail: `无法正常连接${p}服务器（网络错误或请求失败），请检查网络后重试。`,
      status: "error",
      autoSkip: true,
    };
  }
  if (reason === "URL_UNAVAILABLE") return loginOrVip();
  if (reason === "SOURCE_UNAVAILABLE") {
    return {
      kind: "source_unavailable",
      label: "未获取到音频地址",
      detail: `${p}未返回可播放的音频地址，可能是歌曲已下架、地区受限或接口临时异常。可稍后重试，或切换到其他平台搜索同名歌曲。`,
      status: "warning",
      autoSkip: true,
    };
  }

  // ── 3. 按各平台 message / 异常文本关键词归类 ──
  if (/仅试听|试听片段|试听|trial/.test(lower)) {
    return {
      kind: "source_unavailable",
      label: "仅可试听片段",
      detail: `该歌曲在${p}仅提供试听片段（约 30 秒），开通该平台会员后可播放完整版。`,
      status: "warning",
      autoSkip: true,
    };
  }
  if (/重新登录|缺少播放授权|播放授权|需要.*授权|授权失败|未登录|需要登录|登录后再播放|登录或授权|http\s*40[13]|unauthorized|forbidden/.test(lower)) {
    return login();
  }
  if (/官方客户端|客户端限制|平台限制|地区限制|区域限制/.test(text)) {
    return {
      kind: "platform_restricted",
      label: "平台限制",
      detail: `${p}未返回可用播放地址：可能受版权、会员或官方客户端/地区限制。可尝试登录会员账号后重试，或切换到其他平台搜索同名歌曲。`,
      status: "warning",
      autoSkip: true,
    };
  }
  const hasVip = /vip|会员|付费/.test(lower);
  const hasCopyright = /无版权|暂无版权|没有版权|版权|下架/.test(text);
  if (hasVip && hasCopyright) return copyrightOrVip();
  if (hasVip) return vip();
  if (hasCopyright) return copyright();
  if (/超时|timeout|timed out/.test(lower)) {
    return {
      kind: "timeout",
      label: "请求超时",
      detail: `连接${p}服务器超时，请检查网络后重试。`,
      status: "error",
      autoSkip: true,
    };
  }
  if (/http\s*\d{3}|请求失败|网络错误|network|连接失败|dns/.test(lower)) {
    return {
      kind: "network",
      label: "网络请求失败",
      detail: `无法正常连接${p}服务器（${clipText(rawErr || rawMsg || "网络异常", 60)}），请检查网络后重试。`,
      status: "error",
      autoSkip: true,
    };
  }
  if (/缺少.*(hash|id|标识)/.test(lower)) {
    return {
      kind: "song_info_missing",
      label: "歌曲信息缺失",
      detail: `缺少该歌曲在${p}的播放标识，歌单数据可能不完整。请重新搜索后再播放，或换一个平台。`,
      status: "warning",
      autoSkip: true,
    };
  }

  // ── 4. 兜底：保留后端原话（截断），避免把未知错误说成「无版权」 ──
  const rawTail = clipText(rawErr || rawMsg);
  return {
    kind: "unknown",
    label: "播放失败",
    detail: rawTail
      ? `${p}未能播放：${rawTail}`
      : `${p}未返回可播放的音频地址，可能是版权、会员或平台限制。可稍后重试，或切换到其他平台。`,
    status: "error",
    autoSkip: true,
  };
}

/** <audio> 元素媒体错误（MediaError.code）→ 独立的失败说明 */
export function explainMediaError(
  provider?: string | null,
  code?: number | null
): PlayFailureInfo {
  const p = providerName(provider);
  switch (code) {
    case 1:
      return {
        kind: "aborted",
        label: "加载被中止",
        detail: "音频加载被中断，请重新点击播放。",
        status: "warning",
        autoSkip: true,
      };
    case 2:
      return {
        kind: "network",
        label: "网络错误",
        detail: `音频加载失败：网络连接异常，或${p}的音源服务器无法访问。请检查网络后重试。`,
        status: "error",
        autoSkip: true,
      };
    case 3:
      return {
        kind: "decode",
        label: "音频解码失败",
        detail:
          "音频数据无法解码：来源文件可能损坏，或当前音质格式不受支持。可尝试在播放页切换较低音质后重试。",
        status: "error",
        autoSkip: true,
      };
    case 4:
      return {
        kind: "expired",
        label: "链接已失效或格式不受支持",
        detail:
          "在线歌曲的播放地址可能已过期（通常几分钟内有效），重新点击播放即可获取新链接；若仍失败，请尝试切换音质或换一个平台。",
        status: "error",
        autoSkip: true,
      };
    default:
      return {
        kind: "unknown",
        label: "播放失败",
        detail: `音频播放异常${code ? `（错误码 ${code}）` : ""}，请重新点击播放；若持续失败可尝试切换音质或平台。`,
        status: "error",
        autoSkip: true,
      };
  }
}

/** 只拿到试听片段（后端 trial=true）时的说明 */
export function explainTrialNotice(provider?: string | null): MusicToastPayload {
  const p = providerName(provider);
  return {
    type: "info",
    message: "仅播放试听片段",
    description: `该歌曲在${p}仅提供约 30 秒试听片段，开通该平台会员后可播放完整版。`,
  };
}

export function failureToast(info: PlayFailureInfo): MusicToastPayload {
  return { type: info.status, message: info.label, description: info.detail };
}