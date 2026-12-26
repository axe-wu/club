import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: vi.fn(),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationsAtom: {},
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateStateAtom: vi.fn(),
  },
}));
vi.mock("./clubHubEnvironment", () => ({
  getClubHubEnvironment: vi.fn(),
}));
vi.mock("./clubMode", () => ({
  isClubMobileApp: vi.fn(() => true),
}));

import {
  CLUB_DESKTOP_RELEASE_CACHE_TTL_MS,
  recordClubDesktopLatestVersion,
  refreshClubDesktopLatestVersion,
  resetClubDesktopLatestCacheForTest,
} from "./clubDesktopUpdates";

afterEach(() => {
  resetClubDesktopLatestCacheForTest();
});

describe("clubDesktopUpdates cache", () => {
  it("deduplicates concurrent refreshes and reuses cached versions until TTL expires", async () => {
    let nowMs = 100_000;
    let resolveResponse: ((response: Response) => void) | null = null;
    const fetchRelease = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );

    const first = refreshClubDesktopLatestVersion("production", {
      fetchRelease,
      now: () => nowMs,
      timeoutMs: 0,
    });
    const second = refreshClubDesktopLatestVersion("production", {
      fetchRelease,
      now: () => nowMs,
      timeoutMs: 0,
    });
    expect(fetchRelease).toHaveBeenCalledTimes(1);

    resolveResponse!(new Response("version: 0.2.15\n"));
    expect(await Promise.all([first, second])).toEqual(["0.2.15", "0.2.15"]);

    nowMs += CLUB_DESKTOP_RELEASE_CACHE_TTL_MS - 1;
    expect(
      await refreshClubDesktopLatestVersion("production", {
        fetchRelease,
        now: () => nowMs,
        timeoutMs: 0,
      }),
    ).toBe("0.2.15");
    expect(fetchRelease).toHaveBeenCalledTimes(1);

    nowMs += 1;
    const expiredFetch = vi.fn(async () => new Response("version: 0.2.16\n"));
    expect(
      await refreshClubDesktopLatestVersion("production", {
        fetchRelease: expiredFetch,
        now: () => nowMs,
        timeoutMs: 0,
      }),
    ).toBe("0.2.16");
    expect(expiredFetch).toHaveBeenCalledTimes(1);
  });

  it("isolates production and UAT caches", async () => {
    let nowMs = 50_000;
    recordClubDesktopLatestVersion("production", "0.2.15", () => nowMs);
    const fetchUat = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe(
        "https://staging.example.test/club/downloads/desktop/latest-mac.yml",
      );
      return new Response("version: 0.2.17\n");
    });

    expect(
      await refreshClubDesktopLatestVersion("production", {
        fetchRelease: fetchUat,
        now: () => nowMs,
        timeoutMs: 0,
      }),
    ).toBe("0.2.15");
    expect(fetchUat).not.toHaveBeenCalled();

    expect(
      await refreshClubDesktopLatestVersion("uat", {
        fetchRelease: fetchUat,
        now: () => nowMs,
        timeoutMs: 0,
      }),
    ).toBe("0.2.17");
    expect(fetchUat).toHaveBeenCalledTimes(1);
  });
});
