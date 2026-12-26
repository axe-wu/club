const HUB_BASE_PATH = "/club";
const DOT_SEGMENT_PATTERN = /^(?:\.|%2e){1,2}$/i;

// 按原始未解码字符串无损剥除单层 /club 前缀，避免经 new URL 重构改写 %3A/%2F 等百分号编码。
export function stripHubBasePath(rawUrl: string): string {
  if (!rawUrl.startsWith(`${HUB_BASE_PATH}/`)) return rawUrl;
  const stripped = rawUrl.slice(HUB_BASE_PATH.length);
  if (
    stripped.startsWith("//") ||
    stripped.startsWith("/\\") ||
    stripped === "/." ||
    stripped === "/.." ||
    stripped.startsWith("/./") ||
    stripped.startsWith("/../")
  ) {
    return rawUrl;
  }
  return stripped;
}

export function parseHubRequestUrl(rawUrl: string): URL | null {
  const normalized = stripHubBasePath(rawUrl);
  if (!normalized.startsWith("/") || normalized.startsWith("//") || normalized.startsWith("/\\")) {
    return null;
  }
  const rawPath = normalized.split(/[?#]/, 1)[0]!;
  if (rawPath.includes("\\")) return null;
  for (const segment of rawPath.split("/")) {
    if (DOT_SEGMENT_PATTERN.test(segment)) return null;
  }
  try {
    const url = new URL(normalized, "http://hub");
    return url.origin === "http://hub" ? url : null;
  } catch {
    return null;
  }
}
