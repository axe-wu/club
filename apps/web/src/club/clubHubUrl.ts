export function normalizeConfiguredClubHubUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || /[?#\s]/.test(trimmed)) return undefined;
    const normalized = trimmed.replace(/\/+$/, "");
    return normalized || "/";
  }
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}
