"use client";

const GITHUB_OWNER = "bobliu0121";
const GITHUB_REPO = "neobox";
const GITEE_OWNER = "bobliu0121";
const GITEE_REPO = "neobox";

export type UpdateSource = "github" | "gitee";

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
}

interface GiteeRelease {
  tag_name?: string;
  name?: string;
  body?: string;
  created_at?: string;
  published_at?: string;
  html_url?: string;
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
  };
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
): Promise<ReleaseInfo | null> {
  const secondary = getFallbackSource(preferred);
  return fetchWithFallback(
    preferred === "github" ? fetchGithubLatest : fetchGiteeLatest,
    secondary === "github" ? fetchGithubLatest : fetchGiteeLatest,
  );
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

export function compareVersions(current: string, latest: string): boolean {
  const cleanCurrent = current.replace(/^v/, "");
  const cleanLatest = latest.replace(/^v/, "");

  const currentParts = cleanCurrent.split(".").map(Number);
  const latestParts = cleanLatest.split(".").map(Number);

  for (let i = 0; i < Math.max(currentParts.length, latestParts.length); i++) {
    const currentPart = currentParts[i] || 0;
    const latestPart = latestParts[i] || 0;

    if (latestPart > currentPart) return true;
    if (latestPart < currentPart) return false;
  }

  return false;
}
