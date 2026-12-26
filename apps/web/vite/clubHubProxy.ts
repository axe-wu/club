import type { ProxyOptions } from "vite-plus";

import { normalizeConfiguredClubHubUrl } from "../src/club/clubHubUrl";

export { normalizeConfiguredClubHubUrl };

export function buildClubHubDevProxy(
  configuredUrl: string | undefined,
): Record<string, ProxyOptions> | undefined {
  const normalized = normalizeConfiguredClubHubUrl(configuredUrl);
  if (!normalized || normalized.startsWith("/")) return undefined;
  const parsed = new URL(normalized);
  const target = parsed.origin;
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const rewrite = basePath ? (path: string) => `${basePath}${path}` : undefined;
  const baseOptions: ProxyOptions = {
    target,
    changeOrigin: true,
    ...(rewrite ? { rewrite } : {}),
  };
  return {
    "/api/hub": { ...baseOptions, ws: true },
    "/ws/client": { ...baseOptions, ws: true },
  };
}
