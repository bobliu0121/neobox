"use client";

const GITHUB_OWNER = "bobliu0121";
const GITHUB_REPO = "neobox";
const GITEE_OWNER = "bobliu0121";
const GITEE_REPO = "neobox";

export type UpdateSource = "github" | "gitee";
/** 更新通道：stable 只收正式版，prerelease（测试版 / pre-version）同时接收预发布版本 */
export type UpdateChannel = "stable" | "prerelease";

export interface ReleaseInfo {
  tag_name: string;
  name: string;
  body: string;
  assets: Array<{
    name: string;
    browser_download_url: string;
    size: number;
  }>;
  published_at: string;
  html_url: string;
  /** GitHub / Gitee 发布标记：预发布版本 */
  prerelease?: boolean;
  /** GitHub 草稿（列表接口可能返回，不参与更新） */
  draft?: boolean;
}

interface GiteeRelease {
  tag_name?: string;
  name?: string;
  body?: string;
  created_at?: string;
  published_at?: string;
  html_url?: string;
  prerelease?: boolean;
  assets?: Array<{
    name?: string;
    browser_download_url?: string;
    size?: number;
  }>;
}

/** 主更新源超过该时长仍未返回时，并行启动备用源 */
const PRIMARY_SLOW_MS = 5000;
/** 单次接口请求上限，防止任一源无限挂起 */
const REQUEST_TIMEOUT_MS = 15000;

const githubBaseUrl = (path: string, query = "") =>
  `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}${path}${query}`;

const giteeBaseUrl = (path: string, query = "") =>
  `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}${path}${query}`;

// GitHub Releases 公共接口允许匿名读取（未认证限流 60 次/小时），无需令牌
const githubHeaders = {
  Accept: "application/vnd.github+json",
};

const giteeHeaders = {
  Accept: "application/json",
};

async function fetchJson<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeGiteeRelease(raw: GiteeRelease): ReleaseInfo | null {
  const tag = raw.tag_name?.trim();
  if (!tag) return null;
  const assets = (raw.assets ?? [])
    .map((asset) => {
      const name = asset.name?.trim();
      if (!name) return null;
      const downloadUrl =
        asset.browser_download_url ||
        `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
      return {
        name,
        browser_download_url: downloadUrl,
        size: Number(asset.size) || 0,
      };
    })
    .filter((asset): asset is ReleaseInfo["assets"][number] => asset !== null);

  return {
    tag_name: tag,
    name: raw.name?.trim() || tag,
    body: raw.body || "",
    assets,
    published_at: raw.published_at || raw.created_at || "",
    html_url:
      raw.html_url ||
      `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/tag/${encodeURIComponent(tag)}`,
    prerelease: !!raw.prerelease || isPrereleaseVersion(tag),
  };
}

/** 列表接口取更新候选项：草稿不参与；正式版通道过滤预发布版本 */
function pickBestRelease(list: ReleaseInfo[], channel: UpdateChannel): ReleaseInfo | null {
  const candidates = list.filter(
    (r) =>
      !!r &&
      typeof r.tag_name === "string" &&
      r.tag_name.trim().length > 0 &&
      !r.draft &&
      (channel === "prerelease" ||
        (!r.prerelease && !isPrereleaseVersion(r.tag_name))),
  );
  if (candidates.length === 0) return null;
  return candidates.reduce((best, cur) =>
    compareSemver(cur.tag_name, best.tag_name) > 0 ? cur : best,
  );
}

async function fetchGithubList(channel: UpdateChannel): Promise<ReleaseInfo | null> {
  const raw = await fetchJson<ReleaseInfo[]>(
    githubBaseUrl("/releases", "?per_page=50"),
    githubHeaders,
  );
  if (!Array.isArray(raw)) return null;
  return pickBestRelease(raw, channel);
}

async function fetchGiteeList(channel: UpdateChannel): Promise<ReleaseInfo | null> {
  const raw = await fetchJson<GiteeRelease[]>(
    giteeBaseUrl("/releases", "?direction=desc&page=1&per_page=50"),
    giteeHeaders,
  );
  if (!Array.isArray(raw)) return null;
  const list = raw
    .map((item) => normalizeGiteeRelease(item))
    .filter((item): item is ReleaseInfo => item !== null);
  return pickBestRelease(list, channel);
}

async function fetchGithubLatest(): Promise<ReleaseInfo | null> {
  const raw = await fetchJson<ReleaseInfo>(githubBaseUrl("/releases/latest"), githubHeaders);
  return raw?.tag_name ? raw : null;
}

async function fetchGiteeLatest(): Promise<ReleaseInfo | null> {
  const raw = await fetchJson<GiteeRelease>(giteeBaseUrl("/releases/latest"), giteeHeaders);
  return raw ? normalizeGiteeRelease(raw) : null;
}

async function fetchGithubByTag(tag: string): Promise<ReleaseInfo | null> {
  const raw = await fetchJson<ReleaseInfo>(
    githubBaseUrl(`/releases/tags/${encodeURIComponent(tag)}`),
    githubHeaders,
  );
  return raw?.tag_name ? raw : null;
}

async function fetchGiteeByTag(tag: string): Promise<ReleaseInfo | null> {
  const raw = await fetchJson<GiteeRelease>(
    giteeBaseUrl(`/releases/tags/${encodeURIComponent(tag)}`),
    giteeHeaders,
  );
  return raw ? normalizeGiteeRelease(raw) : null;
}

function getFallbackSource(source: UpdateSource): UpdateSource {
  return source === "github" ? "gitee" : "github";
}

/**
 * 主源优先；超过 PRIMARY_SLOW_MS 仍未返回时并行请求备用源，
 * 之后以先成功返回的结果为准。主源快速失败会直接切换备用源。
 */
async function fetchWithFallback(
  primary: () => Promise<ReleaseInfo | null>,
  fallback: () => Promise<ReleaseInfo | null>,
): Promise<ReleaseInfo | null> {
  const SLOW = "slow" as const;
  const primaryPromise = primary();

  const primaryResult = await Promise.race<ReleaseInfo | null | typeof SLOW>([
    primaryPromise,
    new Promise<typeof SLOW>((resolve) => setTimeout(() => resolve(SLOW), PRIMARY_SLOW_MS)),
  ]);

  if (primaryResult !== SLOW) {
    if (primaryResult) return primaryResult;
    return fallback();
  }

  // 主源已判定为缓慢：备用源加入竞争，但保留主源结果作为兜底
  const fallbackPromise = fallback();
  const winner = await Promise.race([primaryPromise, fallbackPromise]);
  if (winner) return winner;
  return (await primaryPromise) || (await fallbackPromise);
}

export async function fetchLatestRelease(
  preferred: UpdateSource = "gitee",
  channel: UpdateChannel = "stable",
): Promise<ReleaseInfo | null> {
  const secondary = getFallbackSource(preferred);
  const fetchLatestFrom = (source: UpdateSource) =>
    source === "github" ? fetchGithubLatest : fetchGiteeLatest;
  const fetchListFrom = (source: UpdateSource) => () =>
    source === "github" ? fetchGithubList(channel) : fetchGiteeList(channel);

  // 两个通道都优先看发布列表：/latest 接口在 Gitee 上不区分预发布，可能把 -pre 当成最新正式版
  const fromList = await fetchWithFallback(
    fetchListFrom(preferred),
    fetchListFrom(secondary),
  );
  if (fromList) return fromList;
  if (channel === "prerelease") {
    // 列表接口异常时退回 latest 接口（至少还能拿到正式版）
    return fetchWithFallback(fetchLatestFrom(preferred), fetchLatestFrom(secondary));
  }
  // 正式版通道：列表中没有符合条件的正式版（或接口失败）时不提示更新
  return null;
}

export async function fetchAllReleases(): Promise<ReleaseInfo[]> {
  try {
    const response = await fetch(githubBaseUrl("/releases", "?per_page=100"), {
      headers: githubHeaders,
    });

    if (!response.ok) {
      return [];
    }

    return (await response.json()) as ReleaseInfo[];
  } catch (error) {
    return [];
  }
}

export async function fetchReleaseByTag(
  tag: string,
  preferred: UpdateSource = "github",
): Promise<ReleaseInfo | null> {
  const secondary = getFallbackSource(preferred);
  return fetchWithFallback(
    () => (preferred === "github" ? fetchGithubByTag(tag) : fetchGiteeByTag(tag)),
    () => (secondary === "github" ? fetchGithubByTag(tag) : fetchGiteeByTag(tag)),
  );
}

interface ParsedVersion {
  core: number[];
  /** 预发布标识（空数组表示正式版） */
  pre: string[];
}

function parseVersion(version: string): ParsedVersion {
  const cleaned = version.trim().replace(/^v/i, "").split("+")[0];
  const dash = cleaned.indexOf("-");
  const coreStr = dash >= 0 ? cleaned.slice(0, dash) : cleaned;
  const preStr = dash >= 0 ? cleaned.slice(dash + 1) : "";
  const core = coreStr.split(".").map((part) => {
    const n = parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
  const pre = preStr ? preStr.split(".").filter((part) => part.length > 0) : [];
  return { core, pre };
}

/** 是否为预发布版本（如 1.5.0-pre1、1.5.0-beta.2） */
export function isPrereleaseVersion(version: string): boolean {
  return parseVersion(version).pre.length > 0;
}

/** 自然比较：pre2 < pre10（纯按 SemVer 字典序会反过来，这里对字母数字混合段逐段比数字） */
function compareIdentifier(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const d = parseInt(a, 10) - parseInt(b, 10);
    return d === 0 ? 0 : d > 0 ? 1 : -1;
  }
  // SemVer：数字标识优先级低于字母标识
  if (aNum !== bNum) return aNum ? -1 : 1;
  const aParts = a.match(/\d+|\D+/g) ?? [a];
  const bParts = b.match(/\d+|\D+/g) ?? [b];
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const x = aParts[i];
    const y = bParts[i];
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d !== 0) return d > 0 ? 1 : -1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

/** 比较两个版本，a 比 b 新返回正数，旧返回负数，相同返回 0（支持 v 前缀与 -pre1 预发布） */
export function compareSemver(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const coreLen = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < coreLen; i++) {
    const d = (pa.core[i] || 0) - (pb.core[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  // 同主版本：正式版 > 预发布版
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    // 前缀相同则标识更少者更旧：1.0.0-alpha < 1.0.0-alpha.1
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const d = compareIdentifier(pa.pre[i], pb.pre[i]);
    if (d !== 0) return d;
  }
  return 0;
}

export function compareVersions(current: string, latest: string): boolean {
  return compareSemver(latest, current) > 0;
}
