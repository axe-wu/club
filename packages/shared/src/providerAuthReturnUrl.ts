import {
  CLUB_HOSTED_APP_URL,
  DEFAULT_HOSTED_APP_URL,
  hostedAppRelativePath,
  STAGING_HOSTED_APP_URL,
} from "./connectAuth.ts";
import { isLoopbackHost } from "./preview.ts";

const isReturnPath = (path: string | null): path is string =>
  path === "/welcome" || path === "/settings" || path?.startsWith("/settings/") === true;

export function providerAuthReturnUrl(
  value: string | undefined,
  allowedOrigins: ReadonlyArray<string> = [],
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;

    let path: string | null = null;
    if (["club:", "t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app") {
      path = url.pathname;
    } else if (["http:", "https:"].includes(url.protocol)) {
      const bases = isLoopbackHost(url.hostname)
        ? [url.origin, `${url.origin}/club`]
        : [DEFAULT_HOSTED_APP_URL, CLUB_HOSTED_APP_URL, STAGING_HOSTED_APP_URL, ...allowedOrigins];
      for (const base of bases) {
        const relative = hostedAppRelativePath(url, base);
        if (isReturnPath(relative)) {
          path = relative;
          break;
        }
      }
    }

    if (!isReturnPath(path)) return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        path === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (path !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
