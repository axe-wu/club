import {
  EnvironmentId,
  type DesktopClubAuthSession,
  type HubClientEvent,
  type HubComputer,
  type HubConnectionState,
  type HubUser,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveWebClubHubEndpoints } from "./webClubAuth";
import {
  createDesktopClubComputerSource,
  createWebClubComputerCoordinator,
  planWebClubComputerPairings,
  resolveWebClubComputerPairingUrl,
  WEB_CLUB_MANAGED_COMPUTERS_KEY,
  type WebClubSavedEnvironmentSnapshot,
} from "./webClubComputers";
import { createAuthedWebClubAuth, createMemoryStorage } from "./webClubHubTestFixtures";

const USER_A: HubUser = {
  id: "user-a",
  memberId: "AA1111",
  name: "用户甲",
  account: "user_a",
  avatarUrl: null,
  createdAt: "2026-11-27T00:00:00.000Z",
};

const ONLINE_COMPUTER: HubComputer = {
  id: "node-mac-1",
  name: "甲的 MacBook",
  status: "online",
  lastSeenAt: "2026-11-27T06:00:00.000Z",
  endpoints: ["https://staging.example.test/club/api/hub/relay/node-mac-1/"],
  pairingUrl:
    "https://staging.example.test/club/api/hub/relay/node-mac-1/pair#token=pair-tok-1",
};

const OFFLINE_COMPUTER: HubComputer = {
  id: "node-mac-2",
  name: "离线电脑",
  status: "offline",
  lastSeenAt: "2026-11-27T05:00:00.000Z",
  endpoints: ["https://staging.example.test/club/api/hub/relay/node-mac-2/"],
  pairingUrl:
    "https://staging.example.test/club/api/hub/relay/node-mac-2/pair#token=pair-tok-2",
};

describe("webClubComputers pairing URL resolution & sync planning", () => {
  it("rewrites Hub relay pairing URLs to local Vite dev proxy and rejects retired Cloudflare tunnels", () => {
    const devEndpoints = resolveWebClubHubEndpoints(
      "https://staging.example.test/club",
      true,
      "http://localhost:5733",
    )!;
    expect(resolveWebClubComputerPairingUrl(ONLINE_COMPUTER.pairingUrl!, devEndpoints)).toBe(
      "http://localhost:5733/api/hub/relay/node-mac-1/pair#token=pair-tok-1",
    );

    const uatEndpoints = resolveWebClubHubEndpoints(
      "/club",
      false,
      "https://staging.example.test",
    )!;
    expect(resolveWebClubComputerPairingUrl(ONLINE_COMPUTER.pairingUrl!, uatEndpoints)).toBe(
      ONLINE_COMPUTER.pairingUrl,
    );

    expect(
      resolveWebClubComputerPairingUrl(
        "https://abc.trycloudflare.com/pair#token=legacy",
        uatEndpoints,
      ),
    ).toBeNull();
  });

  it("skips healthy writable environments, retries low-scope/offline ones, and honors cooldown unless forced", () => {
    const endpoints = resolveWebClubHubEndpoints(
      "/club",
      false,
      "https://staging.example.test",
    )!;
    const baseUrl = "https://staging.example.test/club/api/hub/relay/node-mac-1";
    const healthyWritable: WebClubSavedEnvironmentSnapshot = {
      environmentId: EnvironmentId.make("env-1"),
      enabled: true,
      phase: "connected",
      routeHttpBaseUrls: [baseUrl],
      hasVerifiedSettingsWriteScope: true,
      needsScopeUpgrade: false,
    };

    expect(
      planWebClubComputerPairings({
        computers: [ONLINE_COMPUTER, OFFLINE_COMPUTER],
        endpoints,
        savedEnvironments: [healthyWritable],
        recentAttempts: new Map(),
        nowMs: 100_000,
      }),
    ).toEqual([]);

    // Connected but missing AuthSettingsWriteScope -> planned for upgrade
    const lowScope: WebClubSavedEnvironmentSnapshot = {
      ...healthyWritable,
      hasVerifiedSettingsWriteScope: false,
      needsScopeUpgrade: true,
    };
    const planned = planWebClubComputerPairings({
      computers: [ONLINE_COMPUTER],
      endpoints,
      savedEnvironments: [lowScope],
      recentAttempts: new Map(),
      nowMs: 100_000,
    });
    expect(planned).toHaveLength(1);
    expect(planned[0]!.pairingUrl).toBe(ONLINE_COMPUTER.pairingUrl);

    // Within 15s cooldown -> skipped unless force=true
    const recentAttempts = new Map([[ONLINE_COMPUTER.pairingUrl!, 95_000]]);
    expect(
      planWebClubComputerPairings({
        computers: [ONLINE_COMPUTER],
        endpoints,
        savedEnvironments: [],
        recentAttempts,
        nowMs: 100_000,
      }),
    ).toEqual([]);
    expect(
      planWebClubComputerPairings({
        computers: [ONLINE_COMPUTER],
        endpoints,
        savedEnvironments: [],
        recentAttempts,
        nowMs: 100_000,
        force: true,
      }),
    ).toHaveLength(1);
  });

  it("excludes desktop local hosts, skips healthy same-id direct environments, and respects disabled entries unless forced", () => {
    const endpoints = resolveWebClubHubEndpoints(
      "/club",
      false,
      "https://staging.example.test",
    )!;
    const localMac: HubComputer = {
      id: "env-local-mac",
      name: "本机 Mac",
      status: "online",
      lastSeenAt: "2026-11-27T06:00:00.000Z",
      endpoints: ["https://staging.example.test/club/api/hub/relay/env-local-mac/"],
      pairingUrl:
        "https://staging.example.test/club/api/hub/relay/env-local-mac/pair#token=tok-local",
    };
    const vpsComputer: HubComputer = {
      id: "env-vps-1",
      name: "Linux VPS",
      status: "online",
      lastSeenAt: "2026-11-27T06:00:00.000Z",
      endpoints: ["https://staging.example.test/club/api/hub/relay/env-vps-1/"],
      pairingUrl:
        "https://staging.example.test/club/api/hub/relay/env-vps-1/pair#token=tok-vps",
    };

    // Local host excluded via excludedEnvironmentIds or isLocal even when force=true
    expect(
      planWebClubComputerPairings({
        computers: [localMac, vpsComputer],
        endpoints,
        savedEnvironments: [
          {
            environmentId: EnvironmentId.make("env-local-mac"),
            enabled: true,
            phase: "connected",
            routeHttpBaseUrls: ["http://127.0.0.1:16758"],
            hasVerifiedSettingsWriteScope: true,
            needsScopeUpgrade: false,
            isLocal: true,
          },
        ],
        excludedEnvironmentIds: new Set(["env-local-mac"]),
        recentAttempts: new Map(),
        nowMs: 100_000,
        force: true,
      }).map((item) => item.computer.id),
    ).toEqual(["env-vps-1"]);

    // Remote VPS already connected directly (e.g. Tailscale) with matching environmentId -> skipped
    expect(
      planWebClubComputerPairings({
        computers: [vpsComputer],
        endpoints,
        savedEnvironments: [
          {
            environmentId: EnvironmentId.make("env-vps-1"),
            enabled: true,
            phase: "connected",
            routeHttpBaseUrls: ["https://vps.tailnet.ts.net"],
            hasVerifiedSettingsWriteScope: true,
            needsScopeUpgrade: false,
          },
        ],
        recentAttempts: new Map(),
        nowMs: 100_000,
      }),
    ).toEqual([]);

    // Explicitly disabled remote machine -> skipped on background sync, retried on force=true
    const disabledVps: WebClubSavedEnvironmentSnapshot = {
      environmentId: EnvironmentId.make("env-vps-1"),
      enabled: false,
      phase: "available",
      routeHttpBaseUrls: ["https://staging.example.test/club/api/hub/relay/env-vps-1"],
      hasVerifiedSettingsWriteScope: false,
      needsScopeUpgrade: false,
    };
    expect(
      planWebClubComputerPairings({
        computers: [vpsComputer],
        endpoints,
        savedEnvironments: [disabledVps],
        recentAttempts: new Map(),
        nowMs: 100_000,
      }),
    ).toEqual([]);
    expect(
      planWebClubComputerPairings({
        computers: [vpsComputer],
        endpoints,
        savedEnvironments: [disabledVps],
        recentAttempts: new Map(),
        nowMs: 100_000,
        force: true,
      }).map((item) => item.computer.id),
    ).toEqual(["env-vps-1"]);
  });
});

describe("webClubComputerCoordinator", () => {
  it("auto-connects online Hub computers after Club login and cleans up managed routes on logout", async () => {
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === "/club/api/hub/me") {
        return new Response(JSON.stringify(USER_A), { status: 200 });
      }
      if (url.pathname === "/club/api/hub/computers") {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer web-session-token-a");
        return new Response(JSON.stringify({ computers: [ONLINE_COMPUTER, OFFLINE_COMPUTER] }), {
          status: 200,
        });
      }
      if (url.pathname === "/club/api/hub/logout") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const { auth, localStorage } = createAuthedWebClubAuth({
      user: USER_A,
      fetchImpl,
      token: "web-session-token-a",
      hubUrl: "/club",
      isDev: false,
      origin: "https://staging.example.test",
      pathname: "/club/",
      nowMs: Date.parse("2026-11-27T06:00:00.000Z"),
    });
    expect((await auth.getClubAuthSession()).status).toBe("authenticated");

    const pairedUrls: string[] = [];
    const removedRoutes: Array<{ environmentId: string; routeBaseUrl: string }> = [];
    const coordinator = createWebClubComputerCoordinator({
      auth,
      fetchImpl,
      storage: localStorage,
      now: () => Date.parse("2026-11-27T06:00:00.000Z"),
      readCatalogEntries: () => new Map(),
      readSavedEnvironments: () => [],
      isCatalogReady: () => true,
      pairComputer: async (pairingUrl) => {
        pairedUrls.push(pairingUrl);
        return EnvironmentId.make("env-mac-1");
      },
      enableEnvironment: async () => undefined,
      removeManagedRoute: async (environmentId, routeBaseUrl) => {
        removedRoutes.push({ environmentId, routeBaseUrl });
      },
    });

    await vi.waitFor(() => {
      expect(pairedUrls).toEqual([ONLINE_COMPUTER.pairingUrl]);
    });
    expect(coordinator.getState()).toMatchObject({
      enabled: true,
      syncing: false,
      error: null,
    });
    expect(localStorage.getItem(WEB_CLUB_MANAGED_COMPUTERS_KEY)).toContain("env-mac-1");

    // Logging out must clean up managed routes before signed-out settles
    expect(await auth.logoutClub()).toEqual({ status: "signed-out" });
    expect(removedRoutes).toEqual([
      {
        environmentId: "env-mac-1",
        routeBaseUrl: "https://staging.example.test/club/api/hub/relay/node-mac-1",
      },
    ]);
    expect(localStorage.getItem(WEB_CLUB_MANAGED_COMPUTERS_KEY)).toBeNull();
    coordinator.dispose();
  });

  it("expires browser session on 401 from /api/hub/computers", async () => {
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === "/club/api/hub/me") {
        return new Response(JSON.stringify(USER_A), { status: 200 });
      }
      return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
    });

    const { auth, localStorage } = createAuthedWebClubAuth({
      user: USER_A,
      fetchImpl,
      token: "stale-token",
      hubUrl: "/club",
      isDev: false,
      origin: "https://staging.example.test",
      pathname: "/club/",
      nowMs: Date.parse("2026-11-27T06:00:00.000Z"),
    });
    await auth.getClubAuthSession();

    const coordinator = createWebClubComputerCoordinator({
      auth,
      fetchImpl,
      storage: localStorage,
      readCatalogEntries: () => new Map(),
      readSavedEnvironments: () => [],
      isCatalogReady: () => true,
      pairComputer: async () => null,
      enableEnvironment: async () => undefined,
      removeManagedRoute: async () => undefined,
    });

    await vi.waitFor(() => {
      expect(auth.getCurrentHubSession()).toBeNull();
    });
    coordinator.dispose();
  });

  it("auto-discovers online remote Hub computers on desktop while skipping local host and cleaning up on sign-out", async () => {
    const localStorage = createMemoryStorage();
    const hubListeners = new Set<(event: HubClientEvent) => void>();
    const authListeners = new Set<(session: DesktopClubAuthSession) => void>();
    let hubState: HubConnectionState = {
      status: "disconnected",
      url: "https://club.example.test",
      userId: null,
    };

    const localHostComputer: HubComputer = {
      id: "env-local-mac",
      name: "本机 Mac",
      status: "online",
      lastSeenAt: "2026-11-27T06:00:00.000Z",
      endpoints: ["https://club.example.test/api/hub/relay/env-local-mac/"],
      pairingUrl: "https://club.example.test/api/hub/relay/env-local-mac/pair#token=tok-local",
    };
    const remoteVpsComputer: HubComputer = {
      id: "env-linux-vps",
      name: "Linux VPS",
      status: "online",
      lastSeenAt: "2026-11-27T06:00:00.000Z",
      endpoints: ["https://club.example.test/api/hub/relay/env-linux-vps/"],
      pairingUrl: "https://club.example.test/api/hub/relay/env-linux-vps/pair#token=tok-vps",
    };

    const listClubHubComputers = vi.fn(async () => ({
      computers: [localHostComputer, remoteVpsComputer, OFFLINE_COMPUTER],
    }));

    const source = createDesktopClubComputerSource({
      getClubHubState: async () => hubState,
      onClubHubEvent: (listener) => {
        hubListeners.add(listener);
        return () => hubListeners.delete(listener);
      },
      onClubAuthChanged: (listener) => {
        authListeners.add(listener);
        return () => authListeners.delete(listener);
      },
      listClubHubComputers,
    });

    const pairedUrls: string[] = [];
    const removedRoutes: Array<{ environmentId: string; routeBaseUrl: string }> = [];
    const coordinator = createWebClubComputerCoordinator({
      source,
      storage: localStorage,
      now: () => Date.parse("2026-11-27T06:00:00.000Z"),
      readCatalogEntries: () => new Map(),
      readSavedEnvironments: () => [],
      readExcludedEnvironmentIds: () => new Set(["env-local-mac"]),
      isCatalogReady: () => true,
      pairComputer: async (pairingUrl) => {
        pairedUrls.push(pairingUrl);
        return EnvironmentId.make("env-linux-vps");
      },
      enableEnvironment: async () => undefined,
      removeManagedRoute: async (environmentId, routeBaseUrl) => {
        removedRoutes.push({ environmentId, routeBaseUrl });
      },
    });

    // Hub connects after desktop sign-in -> discovers and pairs only the remote VPS
    hubState = {
      status: "connected",
      url: "https://club.example.test",
      userId: USER_A.id,
    };
    for (const listener of hubListeners) {
      listener({ type: "state", state: hubState });
    }

    await vi.waitFor(() => {
      expect(pairedUrls).toEqual([remoteVpsComputer.pairingUrl]);
    });
    expect(listClubHubComputers).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(WEB_CLUB_MANAGED_COMPUTERS_KEY)).toContain("env-linux-vps");
    expect(localStorage.getItem(WEB_CLUB_MANAGED_COMPUTERS_KEY)).not.toContain("env-local-mac");

    // 同账号 WS 瞬断重连：保留电脑列表缓存与受管路由，不触发清理也不重复请求 listClubHubComputers。
    hubState = {
      status: "disconnected",
      url: "https://club.example.test",
      userId: USER_A.id,
      error: "Disconnected",
    };
    for (const listener of hubListeners) {
      listener({ type: "state", state: hubState });
    }
    hubState = {
      status: "connected",
      url: "https://club.example.test",
      userId: USER_A.id,
    };
    for (const listener of hubListeners) {
      listener({ type: "state", state: hubState });
    }
    await Promise.resolve();
    expect(removedRoutes).toEqual([]);
    expect(listClubHubComputers).toHaveBeenCalledTimes(1);
    expect(coordinator.getState().computers).toEqual([
      localHostComputer,
      remoteVpsComputer,
      OFFLINE_COMPUTER,
    ]);

    // Sign-out removes Hub-managed remote routes
    for (const listener of authListeners) {
      listener({ status: "signed-out" });
    }
    await vi.waitFor(() => {
      expect(removedRoutes).toEqual([
        {
          environmentId: "env-linux-vps",
          routeBaseUrl: "https://club.example.test/api/hub/relay/env-linux-vps",
        },
      ]);
    });
    expect(localStorage.getItem(WEB_CLUB_MANAGED_COMPUTERS_KEY)).toBeNull();
    coordinator.dispose();
  });
});
