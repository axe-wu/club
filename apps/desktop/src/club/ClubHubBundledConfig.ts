import type { DesktopClubHubEnvironment } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const DEFAULT_CLUB_HUB_SCOPE = "club-hub:access";
export function clubDesktopUpdateFeedUrlForEnvironment(_environment: DesktopClubHubEnvironment) {
  return "https://github.com/axe-wu/club/releases/latest/download";
}
export function clubHubUrlForEnvironment(_environment: DesktopClubHubEnvironment) {
  return "";
}

export interface ClubHubRuntimeConfig {
  readonly hubUrl: string | undefined;
  readonly hubResource: string;
  readonly hubScope: string;
  readonly usedBundledFallback: boolean;
  readonly environment: DesktopClubHubEnvironment;
  readonly override: DesktopClubHubEnvironment | null;
  readonly lockedByEnv: boolean;
}

function normalizeClubHubUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export const resolveClubHubRuntimeConfig = Effect.fn("desktop.club.resolveClubHubRuntimeConfig")(
  function* (): Effect.fn.Return<ClubHubRuntimeConfig> {
    const raw = yield* Config.String("CLUB_HUB_URL").pipe(Config.withDefault(""), Effect.orDie);
    const hubUrl = normalizeClubHubUrl(raw);
    if (
      raw.trim() &&
      (!hubUrl ||
        (!hubUrl.startsWith("https://") &&
          !["localhost", "127.0.0.1", "[::1]"].includes(new URL(hubUrl).hostname)))
    ) {
      return yield* Effect.die(
        new Error("CLUB_HUB_URL must use HTTPS or a loopback HTTP address."),
      );
    }
    return {
      hubUrl,
      hubResource: hubUrl ? hubUrl + "/api/hub" : "",
      hubScope: DEFAULT_CLUB_HUB_SCOPE,
      usedBundledFallback: false,
      environment: "production",
      override: null,
      lockedByEnv: true,
    };
  },
);
