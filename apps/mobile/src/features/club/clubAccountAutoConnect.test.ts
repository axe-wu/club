import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: vi.fn(),
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    catalogValueAtom: "catalog",
    networkStatusValueAtom: "network",
  },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: vi.fn(),
    subscribe: vi.fn(() => () => {}),
  },
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: vi.fn(),
  },
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  pairEnvironment: vi.fn(),
}));
vi.mock("../../state/workspace", () => ({
  workspaceConnections: {
    environmentsAtom: "environments",
    isReadyAtom: "isReady",
  },
}));

import {
  BearerConnectionProfile,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureStore from "expo-secure-store";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { workspaceConnections } from "../../state/workspace";
vi.mock("./clubHubEnvironment", () => ({
  getActiveClubHubUrl: () =>
    process.env.EXPO_PUBLIC_CLUB_HUB_URL ?? "https://staging.example.test/club",
  isClubHubEnvironmentLoaded: () => true,
  ensureClubHubEnvironmentLoaded: async () => "production",
  clubStorageScope: "test",
}));
import {
  expireClubSession,
  getCurrentClubSession,
  resetClubSessionLoadedForTest,
  setClubSessionForTest,
  signOutClubSession,
  subscribeClubAccountClear,
  syncClubComputersForSession,
  type ClubAccountConnectOutcome,
  type ClubAccountSession,
  type ClubSavedEnvironmentState,
} from "./clubAccountAuth";
import {
  connectClubComputerPairingUrl,
  createClubAccountAutoConnectCoordinator,
  getManagedRoutesSnapshotForTest,
  installClubAccountAutoConnect,
  isMismatchedClubHubRelayUrl,
  pauseClubEnvironmentsForSignedOut,
  removeManagedClubEnvironmentsForUser,
  resetManagedEnvironmentsForTest,
  resumeAuthPausedClubEnvironments,
  runInteractiveClubComputerSync,
} from "./clubAccountAutoConnect";
import { makeClubAccountSession } from "./clubTestFixtures";

const SESSION = makeClubAccountSession({
  hubUrl: "https://staging.example.test/club",
  token: "hub-token-1",
  expiresAt: "2026-12-23T00:00:00.000Z",
  user: { name: "吴桐", account: "test-wt", createdAt: "2026-11-22T00:00:00.000Z" },
});

function installMemorySecureStore() {
  const store = new Map<string, string>();
  vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => store.get(key) ?? null);
  vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    store.set(key, value);
  });
  vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    store.delete(key);
  });
  return store;
}

function makeRelayCatalogSnapshot(
  routes: ReadonlyArray<{
    readonly environmentId: string;
    readonly routeBaseUrl: string;
    readonly label?: string;
    readonly connectionId?: string;
  }>,
) {
  return {
    isReady: true,
    entries: new Map(
      routes.map(({ environmentId, routeBaseUrl, label, connectionId }) => {
        const id = EnvironmentId.make(environmentId);
        const params = {
          connectionId: connectionId ?? `conn-${id}`,
          environmentId: id,
          label: label ?? id,
        };
        return [
          id,
          {
            target: new BearerConnectionTarget(params),
            profile: Option.some(
              new BearerConnectionProfile({
                ...params,
                httpBaseUrl: routeBaseUrl,
                wsBaseUrl: routeBaseUrl.replace(/^http/, "ws"),
              }),
            ),
            routes: [],
            enabled: true,
          },
        ];
      }),
    ),
  };
}

function computersResponse(
  computers: ReadonlyArray<{
    readonly id: string;
    readonly status: "online" | "offline";
    readonly pairingUrl: string | null;
  }>,
) {
  return new Response(
    JSON.stringify({
      computers: computers.map((item) => ({
        id: item.id,
        name: item.id,
        status: item.status,
        lastSeenAt: "2026-11-23T02:00:00.000Z",
        endpoints: item.pairingUrl ? [item.pairingUrl.split("#")[0]] : [],
        pairingUrl: item.pairingUrl,
      })),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("createClubAccountAutoConnectCoordinator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("waits until catalog is ready, auto-replaces offline LAN machine with matching expectedEnvironmentId, and skips disabled/healthy", async () => {
    let catalogReady = false;
    let clock = 10_000;
    let saved: ReadonlyArray<ClubSavedEnvironmentState> = [
      {
        environmentId: "mac-1",
        isEnabled: true,
        connectionState: "offline",
        routeHttpBaseUrls: ["http://192.168.42.21:16758"],
      },
      {
        environmentId: "mac-disabled",
        isEnabled: false,
        connectionState: "offline",
        routeHttpBaseUrls: ["http://192.168.42.22:16758"],
      },
      {
        environmentId: "mac-healthy",
        isEnabled: true,
        connectionState: "connected",
        routeHttpBaseUrls: ["http://192.168.42.23:16758"],
      },
    ];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      computersResponse([
        {
          id: "mac-1",
          status: "online",
          pairingUrl: "https://mac1.example.com/#token=ext-1",
        },
        {
          id: "mac-disabled",
          status: "online",
          pairingUrl: "https://mac-disabled.example.com/#token=ext-2",
        },
        {
          id: "mac-healthy",
          status: "online",
          pairingUrl: "https://mac-healthy.example.com/#token=ext-3",
        },
      ]),
    );
    const connectMock = vi.fn(async () => ({ ok: true, error: null }));

    const coordinator = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => catalogReady,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => SESSION,
      readSavedEnvironments: () => saved,
      connectPairingUrl: connectMock,
      fetchImpl: fetchMock,
      now: () => clock,
    });

    // 目录未就绪时跳过，避免在读取禁用状态前误触发。
    await coordinator.run("launch");
    expect(fetchMock).not.toHaveBeenCalled();

    catalogReady = true;
    await coordinator.run("catalog-ready");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledWith(
      "https://mac1.example.com/#token=ext-1",
      "mac-1",
      expect.objectContaining({ ownerUserId: "user-1" }),
    );

    // 同一 pairingUrl 在冷却期内前台切回不重复配对。
    clock += 6_000;
    await coordinator.run("foreground");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(connectMock).toHaveBeenCalledTimes(1);

    // 超过冷却期且仍离线（或 Hub 换发新 pairingUrl）时，前台恢复会再次自动配对。
    clock += 16_000;
    saved = [
      {
        environmentId: "mac-1",
        isEnabled: true,
        connectionState: "reconnecting",
        routeHttpBaseUrls: ["http://192.168.42.21:16758"],
      },
      {
        environmentId: "mac-disabled",
        isEnabled: false,
        connectionState: "offline",
        routeHttpBaseUrls: ["http://192.168.42.22:16758"],
      },
      {
        environmentId: "mac-healthy",
        isEnabled: true,
        connectionState: "connected",
        routeHttpBaseUrls: ["http://192.168.42.23:16758"],
      },
    ];
    await coordinator.run("foreground");
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it("triggers discovery when an enabled environment newly becomes unhealthy in foreground", async () => {
    const clock = 50_000;
    let saved: ReadonlyArray<ClubSavedEnvironmentState> = [
      {
        environmentId: "mac-1",
        isEnabled: true,
        connectionState: "connected",
        routeHttpBaseUrls: ["http://192.168.42.21:16758"],
      },
    ];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      computersResponse([
        {
          id: "mac-1",
          status: "online",
          pairingUrl: "https://mac1.example.com/#token=ext-failover",
        },
      ]),
    );
    const connectMock = vi.fn(async () => ({ ok: true, error: null }));

    const coordinator = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => true,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => SESSION,
      readSavedEnvironments: () => saved,
      connectPairingUrl: connectMock,
      fetchImpl: fetchMock,
      now: () => clock,
    });

    await coordinator.onEnvironmentsChanged(saved);
    expect(fetchMock).not.toHaveBeenCalled();

    // 从办公局域网切外网后，原 LAN 连接进入 reconnecting，自动触发 Hub 发现并切外网入口。
    saved = [
      {
        environmentId: "mac-1",
        isEnabled: true,
        connectionState: "reconnecting",
        routeHttpBaseUrls: ["http://192.168.42.21:16758"],
      },
    ];
    await coordinator.onEnvironmentsChanged(saved);
    expect(connectMock).toHaveBeenCalledWith(
      "https://mac1.example.com/#token=ext-failover",
      "mac-1",
      expect.objectContaining({ ownerUserId: "user-1" }),
    );
  });

  it("ignores stale discovery results and stale 401 when Club signs out or switches accounts mid-flight", async () => {
    const switchedSession: ClubAccountSession = {
      ...SESSION,
      token: "hub-token-new-account",
      user: { ...SESSION.user, id: "user-2", account: "other" },
    };

    // 场景 A：拉取设备列表在途时登出/切号，旧结果绝不触发配对。
    let activeSession: ClubAccountSession | null = SESSION;
    let resolveList!: (response: Response) => void;
    const fetchListMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveList = resolve;
        }),
    );
    const connectMock = vi.fn(async () => ({ ok: true, error: null }));
    const coordinatorA = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => true,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => activeSession,
      readSavedEnvironments: () => [],
      connectPairingUrl: connectMock,
      fetchImpl: fetchListMock,
      now: () => 200_000,
    });
    const pendingList = coordinatorA.run("launch");
    activeSession = switchedSession;
    resolveList(
      computersResponse([
        { id: "old-account-mac", status: "online", pairingUrl: "https://old.example/#token=1" },
      ]),
    );
    await pendingList;
    expect(connectMock).not.toHaveBeenCalled();

    // 场景 B：旧请求返回 401 时已切换为新账号，旧 401 绝不清除新账号的持久化会话。
    activeSession = SESSION;
    let resolve401!: (response: Response) => void;
    const fetch401Mock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolve401 = resolve;
        }),
    );
    const onUnauthorizedB = vi.fn(async () => undefined);
    const coordinatorB = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => true,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => activeSession,
      readSavedEnvironments: () => [],
      connectPairingUrl: connectMock,
      onUnauthorized: onUnauthorizedB,
      fetchImpl: fetch401Mock,
      now: () => 210_000,
    });
    const pending401 = coordinatorB.run("launch");
    activeSession = switchedSession;
    resolve401(new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 }));
    await pending401;
    expect(onUnauthorizedB).not.toHaveBeenCalled();
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it("does not swallow an unhealthy LAN edge occurring within 5s after launch", async () => {
    let clock = 300_000;
    let saved: ReadonlyArray<ClubSavedEnvironmentState> = [
      {
        environmentId: "mac-1",
        isEnabled: true,
        connectionState: "connected",
        routeHttpBaseUrls: ["http://192.168.42.21:16758"],
      },
    ];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      computersResponse([
        {
          id: "mac-1",
          status: "online",
          pairingUrl: "https://mac1.example.com/#token=ext-2s-later",
        },
      ]),
    );
    const connectMock = vi.fn(async () => ({ ok: true, error: null }));

    const coordinator = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => true,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => SESSION,
      readSavedEnvironments: () => saved,
      connectPairingUrl: connectMock,
      fetchImpl: fetchMock,
      now: () => clock,
    });

    // 启动瞬间旧 LAN 看似已连接，跳过配对。
    await coordinator.run("launch");
    expect(connectMock).not.toHaveBeenCalled();

    // 仅过 2 秒旧 LAN 掉线进入 offline，不应被节流吞掉，立即自动切到外网 pairingUrl。
    clock += 2_000;
    saved = [
      {
        environmentId: "mac-1",
        isEnabled: true,
        connectionState: "offline",
        routeHttpBaseUrls: ["http://192.168.42.21:16758"],
      },
    ];
    await coordinator.onEnvironmentsChanged(saved);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledWith(
      "https://mac1.example.com/#token=ext-2s-later",
      "mac-1",
      expect.objectContaining({ ownerUserId: "user-1" }),
    );
  });

  it("clears expired Club session when Hub returns 401 for the active session", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 }));
    const connectMock = vi.fn(async () => ({ ok: true, error: null }));
    const onUnauthorized = vi.fn(async () => undefined);

    const coordinator = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => true,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => SESSION,
      readSavedEnvironments: () => [],
      connectPairingUrl: connectMock,
      onUnauthorized,
      fetchImpl: fetchMock,
      now: () => 100_000,
    });

    await coordinator.run("launch");
    expect(connectMock).not.toHaveBeenCalled();
    expect(onUnauthorized).toHaveBeenCalledWith(SESSION);
  });

  it("旧电脑配对失败可换票恢复，成功后同地址仅在 Hub 确认离线后再次升级", async () => {
    let clock = 400_000;
    let activeSession = SESSION;
    let pairingUrl = "https://mac-legacy.example.com/#token=expired";
    let saved: ClubSavedEnvironmentState = {
      environmentId: "mac-legacy",
      isEnabled: true,
      connectionState: "connected",
      routeHttpBaseUrls: ["https://mac-legacy.example.com"],
      needsScopeUpgrade: true,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        computersResponse([{ id: "mac-legacy", status: "online", pairingUrl }]),
      );
    const connectMock = vi.fn(async (): Promise<ClubAccountConnectOutcome> => ({
      ok: true,
      error: null,
    }));

    const coordinator = createClubAccountAutoConnectCoordinator({
      isCatalogReady: () => true,
      isNetworkOnline: () => true,
      isAppActive: () => true,
      getSession: () => activeSession,
      readSavedEnvironments: () => [saved],
      connectPairingUrl: connectMock,
      fetchImpl: fetchMock,
      now: () => clock,
    });
    const changeConnectionState = (
      connectionState: ClubSavedEnvironmentState["connectionState"],
    ) => {
      saved = { ...saved, connectionState };
      return coordinator.onEnvironmentsChanged([saved]);
    };

    connectMock.mockResolvedValueOnce({ ok: false, error: "Expired pairing ticket" });
    await coordinator.run("foreground");
    await coordinator.run("foreground");
    expect(connectMock).toHaveBeenCalledTimes(1);
    connectMock.mockClear();

    // 新票据无需等待上次失败的冷却结束。
    for (let attempt = 1; attempt <= 4; attempt++) {
      clock += 4_000;
      pairingUrl = `https://mac-legacy.example.com/#token=upgrade-${attempt}`;
      await coordinator.run("foreground");
    }
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledWith(
      "https://mac-legacy.example.com/#token=upgrade-1",
      "mac-legacy",
      expect.objectContaining({ ownerUserId: "user-1" }),
    );

    clock += 60_000;
    await coordinator.run("foreground");
    expect(connectMock).toHaveBeenCalledTimes(1);

    pairingUrl = "https://mac-legacy.example.com/relay/#token=changed-address";
    await coordinator.run("foreground");
    expect(connectMock).toHaveBeenCalledTimes(2);
    expect(connectMock).toHaveBeenLastCalledWith(pairingUrl, "mac-legacy", expect.anything());

    activeSession = {
      ...SESSION,
      token: "hub-token-new-account",
      user: { ...SESSION.user, id: "user-2" },
    };
    pairingUrl = "https://mac-legacy.example.com/relay/#token=new-account";
    await coordinator.run("foreground");
    expect(connectMock).toHaveBeenCalledTimes(3);
    expect(connectMock).toHaveBeenLastCalledWith(
      pairingUrl,
      "mac-legacy",
      expect.objectContaining({ ownerUserId: "user-2" }),
    );

    clock += 2_000;
    pairingUrl = "https://mac-legacy.example.com/relay/#token=reconnect";
    await changeConnectionState("offline");
    expect(connectMock).toHaveBeenCalledTimes(4);
    expect(connectMock).toHaveBeenLastCalledWith(pairingUrl, "mac-legacy", expect.anything());

    fetchMock.mockResolvedValueOnce(
      computersResponse([{ id: "other-mac", status: "offline", pairingUrl: null }]),
    );
    await coordinator.run("foreground");

    pairingUrl = "https://mac-legacy.example.com/relay/#token=local-recovered";
    await changeConnectionState("connected");
    expect(connectMock).toHaveBeenCalledTimes(4);

    fetchMock.mockResolvedValueOnce(
      computersResponse([{ id: "mac-legacy", status: "offline", pairingUrl: null }]),
    );
    await changeConnectionState("offline");
    expect(connectMock).toHaveBeenCalledTimes(4);

    pairingUrl = "https://mac-legacy.example.com/relay/#token=hub-recovered";
    await changeConnectionState("connected");
    expect(connectMock).toHaveBeenCalledTimes(5);
    expect(connectMock).toHaveBeenLastCalledWith(pairingUrl, "mac-legacy", expect.anything());
  });

  it("P0-1: 低权限与高权限同地址手动连接均不被后台静默接管，仅在用户显式确认替换时接管并托管", async () => {
    resetManagedEnvironmentsForTest();
    installMemorySecureStore();
    setClubSessionForTest(SESSION);

    const routesByEnv = new Map<string, Set<string>>([
      ["mac-manual-low-scope", new Set(["https://low-scope-manual.example.com"])],
      ["mac-same-url-manual", new Set(["https://same-host.example.com"])],
      ["mac-mixed", new Set(["http://192.168.1.10:16758"])],
    ]);
    const readSaved = (): ReadonlyArray<ClubSavedEnvironmentState> => [
      {
        environmentId: "mac-manual-low-scope",
        isEnabled: true,
        connectionState: "connected",
        routeHttpBaseUrls: [...routesByEnv.get("mac-manual-low-scope")!],
        // 即便手动连接是低权限（needsScopeUpgrade=true），后台也绝不能静默接管！
        needsScopeUpgrade: true,
      },
      {
        environmentId: "mac-same-url-manual",
        isEnabled: true,
        connectionState: "offline",
        routeHttpBaseUrls: [...routesByEnv.get("mac-same-url-manual")!],
        needsScopeUpgrade: false,
      },
      {
        environmentId: "mac-mixed",
        isEnabled: true,
        connectionState: "offline",
        routeHttpBaseUrls: [...routesByEnv.get("mac-mixed")!],
        needsScopeUpgrade: false,
      },
    ];

    // 1. 低权限同地址手动连接：默认后台配对绝不接管、绝不写入归属表
    const lowScopePairSpy = vi.fn(async () => ({ ok: true, error: null }));
    const skippedLowScope = await connectClubComputerPairingUrl(
      "https://low-scope-manual.example.com/#token=hub",
      EnvironmentId.make("mac-manual-low-scope"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      { pairImpl: lowScopePairSpy, readSavedEnvironments: readSaved },
    );
    expect(skippedLowScope.ok).toBe(false);
    expect(lowScopePairSpy).not.toHaveBeenCalled();
    expect(await getManagedRoutesSnapshotForTest()).toEqual([]);

    // 2. 高权限同地址手动连接同样跳过
    const sameUrlPairSpy = vi.fn(async () => ({ ok: true, error: null }));
    const skippedSameUrl = await connectClubComputerPairingUrl(
      "https://same-host.example.com/#token=hub",
      EnvironmentId.make("mac-same-url-manual"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      { pairImpl: sameUrlPairSpy, readSavedEnvironments: readSaved },
    );
    expect(skippedSameUrl.ok).toBe(false);
    expect(sameUrlPairSpy).not.toHaveBeenCalled();

    // 3. 仅当用户显式确认 allowReplaceExistingSameRoute=true 时，才允许升级替换并登记托管
    const explicitUpgrade = await connectClubComputerPairingUrl(
      "https://low-scope-manual.example.com/#token=confirmed",
      EnvironmentId.make("mac-manual-low-scope"),
      {
        ownerUserId: "user-1",
        isSessionCurrent: () => true,
        allowReplaceExistingSameRoute: true,
      },
      {
        pairImpl: async () => ({ ok: true, error: null }),
        promoteRouteImpl: async () => true,
        readSavedEnvironments: readSaved,
      },
    );
    expect(explicitUpgrade.ok).toBe(true);

    // 4. 同一台电脑 mac-mixed 原本有手动 LAN 路由，Club 并入不同地址外网路由
    const mixedOutcome = await connectClubComputerPairingUrl(
      "https://mac-mixed.example.com/#token=good",
      EnvironmentId.make("mac-mixed"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      {
        pairImpl: async () => {
          routesByEnv.get("mac-mixed")!.add("https://mac-mixed.example.com");
          return { ok: true, error: null };
        },
        promoteRouteImpl: async () => true,
        readSavedEnvironments: readSaved,
      },
    );
    expect(mixedOutcome.ok).toBe(true);

    // 5. 退出清理：仅移除托管路由，同地址未确认手动路由与 mac-mixed 手动 LAN 路由完好保留
    const removed = await removeManagedClubEnvironmentsForUser(
      "user-1",
      async (envId, routeBaseUrl) => {
        routesByEnv.get(envId)?.delete(routeBaseUrl);
        return true;
      },
    );
    expect(removed).toBe(true);
    expect(routesByEnv.get("mac-manual-low-scope")!.size).toBe(0);
    expect(routesByEnv.get("mac-mixed")!.has("https://mac-mixed.example.com")).toBe(false);
    expect(routesByEnv.get("mac-mixed")!.has("http://192.168.1.10:16758")).toBe(true);
    expect(routesByEnv.get("mac-same-url-manual")!.has("https://same-host.example.com")).toBe(true);
  });

  it("P0-2(同路由并发配对): 同一地址旧链接失败不会删掉并发新链接成功的归属记录", async () => {
    resetManagedEnvironmentsForTest();
    installMemorySecureStore();
    setClubSessionForTest(SESSION);

    let resolveOldPair: ((result: { ok: boolean; error: string | null }) => void) | null = null;
    const oldPairPromise = connectClubComputerPairingUrl(
      "https://mac-same.example.com/#token=expired-old",
      EnvironmentId.make("mac-same"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      {
        pairImpl: async () =>
          new Promise((resolve) => {
            resolveOldPair = resolve;
          }),
        readSavedEnvironments: () => [],
      },
    );
    // 并发发起同地址新 token 配对请求
    const newPairPromise = connectClubComputerPairingUrl(
      "https://mac-same.example.com/#token=fresh-new",
      EnvironmentId.make("mac-same"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      {
        pairImpl: async () => ({ ok: true, error: null }),
        promoteRouteImpl: async () => true,
        readSavedEnvironments: () => [],
      },
    );

    await vi.waitFor(() => expect(resolveOldPair).not.toBeNull());
    // 旧 token 配对失败结束，紧接着新 token 配对成功完成
    resolveOldPair!({ ok: false, error: "expired token" });
    const [oldOutcome, newOutcome] = await Promise.all([oldPairPromise, newPairPromise]);

    expect(oldOutcome.ok).toBe(false);
    expect(newOutcome.ok).toBe(true);

    // 清空内存缓存验证持久化存储：新配对成功的归属记录完好保留，绝不被旧失败请求删掉
    resetManagedEnvironmentsForTest();
    expect(await getManagedRoutesSnapshotForTest()).toEqual([
      {
        environmentId: "mac-same",
        userId: "user-1",
        routeBaseUrl: "https://mac-same.example.com",
      },
    ]);

    const removedUrls: string[] = [];
    const cleared = await removeManagedClubEnvironmentsForUser("user-1", async (_envId, url) => {
      removedUrls.push(url);
      return true;
    });
    expect(cleared).toBe(true);
    expect(removedUrls).toEqual(["https://mac-same.example.com"]);
  });

  it("P0-2(并发登记不丢记录 + 存储Fail-Closed): 两台电脑并发登记全部落盘保留，存储失败阻断配对与放行", async () => {
    resetManagedEnvironmentsForTest();
    setClubSessionForTest(SESSION);

    // 1. 并发登记两台电脑，用显式门闸制造异步读写交错 -> 互斥锁确保两条归属全部保留，一条不丢
    const store = new Map<string, string>();
    let releaseFirstWrite: (() => void) | null = null;
    let firstWriteEntered = false;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => {
      await Promise.resolve();
      return store.get(key) ?? null;
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      if (!firstWriteEntered) {
        firstWriteEntered = true;
        await new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
      store.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      store.delete(key);
    });

    const p1 = connectClubComputerPairingUrl(
      "https://mac-c1.example.com/#token=1",
      EnvironmentId.make("mac-c1"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      {
        pairImpl: async () => ({ ok: true, error: null }),
        promoteRouteImpl: async () => true,
        readSavedEnvironments: () => [],
      },
    );
    const p2 = connectClubComputerPairingUrl(
      "https://mac-c2.example.com/#token=2",
      EnvironmentId.make("mac-c2"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      {
        pairImpl: async () => ({ ok: true, error: null }),
        promoteRouteImpl: async () => true,
        readSavedEnvironments: () => [],
      },
    );
    await vi.waitFor(() => expect(releaseFirstWrite).not.toBeNull());
    releaseFirstWrite!();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);

    // 清空内存缓存模拟重启后从持久化存储重新加载 -> 两台电脑均完整保留
    resetManagedEnvironmentsForTest();
    const persisted = await getManagedRoutesSnapshotForTest();
    expect(persisted.map((item) => item.environmentId).sort()).toEqual(["mac-c1", "mac-c2"]);

    // 2. 归属表写入 SecureStore 失败 -> 必须直接中止配对，绝不能调用 pairImpl 写入高权限连接
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error("keychain locked"));
    const pairSpy = vi.fn(async () => ({ ok: true, error: null }));
    const blocked = await connectClubComputerPairingUrl(
      "https://mac-fail-store.example.com/#token=hi",
      EnvironmentId.make("mac-fail-store"),
      { ownerUserId: "user-1", isSessionCurrent: () => true },
      { pairImpl: pairSpy, readSavedEnvironments: () => [] },
    );
    expect(blocked.ok).toBe(false);
    expect(pairSpy).not.toHaveBeenCalled();

    // 3. 重启后读取归属表失败 -> 清理绝不能把读失败当成空表放行，必须返回 false
    resetManagedEnvironmentsForTest();
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("keychain locked"));
    const cleared = await removeManagedClubEnvironmentsForUser("user-1", async () => true);
    expect(cleared).toBe(false);
  });

  it("P0-2: 退出等待在途旧配对结束，且当回滚和重试均失败时保留归属与上一账号记录不提前报告成功", async () => {
    resetManagedEnvironmentsForTest();
    installMemorySecureStore();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
    setClubSessionForTest(SESSION);

    const catalogRoutes = new Map<string, Set<string>>();
    let resolvePair!: (result: { ok: boolean; error: string | null }) => void;
    let allowRouteRemoval = false;

    const pendingPair = connectClubComputerPairingUrl(
      "https://mac-race.example.com/#token=old",
      EnvironmentId.make("mac-race"),
      {
        ownerUserId: "user-1",
        isSessionCurrent: () => getCurrentClubSession()?.token === SESSION.token,
      },
      {
        pairImpl: async (_url, envId) =>
          new Promise((resolve) => {
            resolvePair = (res) => {
              if (res.ok && envId) {
                const set = catalogRoutes.get(envId) ?? new Set<string>();
                set.add("https://mac-race.example.com");
                catalogRoutes.set(envId, set);
              }
              resolve(res);
            };
          }),
        removeRouteImpl: async (envId, routeBaseUrl) => {
          if (!allowRouteRemoval) return false;
          catalogRoutes.get(envId)?.delete(routeBaseUrl);
          return true;
        },
        readSavedEnvironments: () => [],
      },
    );

    await vi.waitFor(() => expect(resolvePair).toBeDefined());

    let signOutResolved = false;
    const unsubscribe = subscribeClubAccountClear((userId) =>
      removeManagedClubEnvironmentsForUser(userId, async (envId, routeBaseUrl) => {
        if (!allowRouteRemoval) return false;
        catalogRoutes.get(envId)?.delete(routeBaseUrl);
        return true;
      }),
    );

    try {
      // 在旧配对尚未入库前发起退出：退出清理必须等待在途配对 settle，不能提前宣布成功
      const signOutPromise = signOutClubSession().then((res) => {
        signOutResolved = true;
        return res;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(signOutResolved).toBe(false);

      // 此时旧配对完成并入库，但回滚删除与清理重试均失败
      resolvePair({ ok: true, error: null });
      const [pairOutcome, signOutOutcome] = await Promise.all([pendingPair, signOutPromise]);

      expect(pairOutcome.ok).toBe(false);
      expect(signOutOutcome.clearedEnvironments).toBe(false);
      // 归属记录与 last-user 必须保留，防止下一账号误入
      expect(await getManagedRoutesSnapshotForTest()).toEqual([
        {
          environmentId: "mac-race",
          userId: "user-1",
          routeBaseUrl: "https://mac-race.example.com",
        },
      ]);
      expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalledWith(
        "club.test.last-user.v1",
      );

      // 再次退出且删除恢复正常 -> 彻底清理路由、归属表和 last-user 记录
      allowRouteRemoval = true;
      const retrySignOut = await signOutClubSession();
      expect(retrySignOut.clearedEnvironments).toBe(true);
      expect(catalogRoutes.get("mac-race")?.has("https://mac-race.example.com")).toBe(false);
      expect(await getManagedRoutesSnapshotForTest()).toEqual([]);
      expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith("club.test.last-user.v1");
    } finally {
      unsubscribe();
    }
  });

  it("P1-1: 真实 expireClubSession 等待安全存储删除期间若新账号登录，不会被旧 401 踢下线", async () => {
    const newSession: ClubAccountSession = {
      ...SESSION,
      token: "new-token-b",
      user: { ...SESSION.user, id: "user-b", name: "新账号B", account: "user_b" },
    };

    let releaseDelete!: () => void;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseDelete = resolve;
        }),
    );
    vi.mocked(SecureStore.setItemAsync).mockClear();

    setClubSessionForTest(SESSION);
    const pendingExpire = expireClubSession(SESSION);
    await vi.waitFor(() => expect(releaseDelete).toBeDefined());

    // 在旧 401 等待 deleteItemAsync 期间，新账号完成登录
    setClubSessionForTest(newSession);
    releaseDelete();

    const expired = await pendingExpire;
    expect(expired).toBe(false);
    expect(getCurrentClubSession()?.token).toBe("new-token-b");
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledWith(
      "club.test.session.v1",
      JSON.stringify(newSession),
    );
  });

  it("does not reopen the previous account's relink prompt after signing out during sync", async () => {
    setClubSessionForTest(SESSION);
    const confirm = vi.fn();
    const alert = vi.fn();
    await runInteractiveClubComputerSync({
      refreshComputers: async () => {
        setClubSessionForTest(null);
        return {
          connected: 0,
          total: 1,
          skippedExistingSameRoutes: [
            { environmentId: "old", routeBaseUrl: "https://machine.example.org" },
          ],
          error: null,
        };
      },
      confirm,
      alert,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("P0/P1(界面升级入口): 确认范围严格绑定首次命中路由(不扩大到新增电脑)，旧桌面仍低权限时不误报已升级", async () => {
    resetManagedEnvironmentsForTest();
    const store = installMemorySecureStore();
    setClubSessionForTest(SESSION);

    let saved: ClubSavedEnvironmentState[] = [
      {
        environmentId: "mac-legacy-low",
        isEnabled: true,
        connectionState: "connected",
        routeHttpBaseUrls: ["https://mac-legacy.example.com"],
        needsScopeUpgrade: true,
      },
      {
        environmentId: "mac-newly-appeared",
        isEnabled: true,
        connectionState: "offline",
        routeHttpBaseUrls: ["https://mac-new.example.com"],
        needsScopeUpgrade: false,
      },
    ];

    let hubList: Array<{
      readonly id: string;
      readonly status: "online" | "offline";
      readonly pairingUrl: string | null;
    }> = [
      {
        id: "mac-legacy-low",
        status: "online",
        pairingUrl: "https://mac-legacy.example.com/#token=initial-1",
      },
    ];
    const fetchImpl: typeof fetch = vi.fn(async () => computersResponse(hubList));

    const pairedUrls: string[] = [];
    let postPairScopeMode: "still-legacy" | "waiting" | "verified-full" = "still-legacy";
    const makeRefresh =
      () =>
      (options?: {
        readonly replaceExistingSameRoutes?: Parameters<
          typeof syncClubComputersForSession
        >[0]["replaceExistingSameRoutes"];
        readonly filterCandidate?: (
          computer: Parameters<
            NonNullable<Parameters<typeof syncClubComputersForSession>[0]["filterCandidate"]>
          >[0],
        ) => boolean;
      }) =>
        syncClubComputersForSession({
          session: SESSION,
          readSavedEnvironments: () => saved,
          connectPairingUrl: (url, envId, ctx) =>
            connectClubComputerPairingUrl(url, envId, ctx, {
              pairImpl: async (pairingUrl) => {
                pairedUrls.push(pairingUrl);
                saved = saved.map((entry) => {
                  if (entry.environmentId !== envId) return entry;
                  if (postPairScopeMode === "waiting") {
                    return {
                      ...entry,
                      connectionState: "connected",
                      needsScopeUpgrade: false,
                      hasVerifiedSettingsWriteScope: false,
                    };
                  }
                  if (postPairScopeMode === "verified-full") {
                    return {
                      ...entry,
                      connectionState: "connected",
                      needsScopeUpgrade: false,
                      hasVerifiedSettingsWriteScope: true,
                    };
                  }
                  return {
                    ...entry,
                    connectionState: "connected",
                    needsScopeUpgrade: true,
                    hasVerifiedSettingsWriteScope: false,
                  };
                });
                return { ok: true, error: null };
              },
              promoteRouteImpl: async () => true,
              readSavedEnvironments: () => saved,
            }),
          fetchImpl,
          ...(options?.replaceExistingSameRoutes
            ? { replaceExistingSameRoutes: options.replaceExistingSameRoutes }
            : {}),
          ...(options?.filterCandidate ? { filterCandidate: options.filterCandidate } : {}),
        });

    // 1. 取消确认：弹出确认框（显示 1 台），用户取消后原连接和托管表完全不变
    let pendingConfirm:
      | Parameters<Parameters<typeof runInteractiveClubComputerSync>[0]["confirm"]>[0]
      | null = null;
    const alerts: Array<readonly [string | null | undefined, string | null | undefined]> = [];
    await runInteractiveClubComputerSync({
      refreshComputers: makeRefresh(),
      readSavedEnvironments: () => saved,
      confirm: (req) => {
        pendingConfirm = req;
      },
      alert: (title, message) => {
        alerts.push([title, message]);
      },
    });

    expect(pendingConfirm).not.toBeNull();
    expect(pendingConfirm!.title).toBe("Relink existing machine connections?");
    expect(pendingConfirm!.message).toContain("1 machine already has");
    expect(alerts).toEqual([]);
    expect(pairedUrls).toEqual([]);
    expect(await getManagedRoutesSnapshotForTest()).toEqual([]);

    // 2. 弹窗期间账号切换 -> 点击确认必须中止
    setClubSessionForTest({
      ...SESSION,
      token: "token-b",
      user: { ...SESSION.user, id: "user-b", name: "账号B", account: "user_b" },
    });
    pendingConfirm!.onConfirm();
    await vi.waitFor(() => expect(alerts).toHaveLength(1));
    expect(alerts[0]?.[0]).toBe("Account changed");
    expect(pairedUrls).toEqual([]);
    expect(await getManagedRoutesSnapshotForTest()).toEqual([]);

    // 3. P0+P1：首次仅发现 1 台 mac-legacy-low，确认前 Hub 新增第 2 台未同意的 mac-newly-appeared
    //    且 mac-legacy-low 刷新了 token；旧桌面端仍返回 needsScopeUpgrade=true
    setClubSessionForTest(SESSION);
    pendingConfirm = null;
    alerts.length = 0;
    postPairScopeMode = "still-legacy";
    await runInteractiveClubComputerSync({
      refreshComputers: makeRefresh(),
      readSavedEnvironments: () => saved,
      confirm: (req) => {
        pendingConfirm = req;
      },
      alert: (title, message) => {
        alerts.push([title, message]);
      },
    });
    expect(pendingConfirm).not.toBeNull();

    // 第二次查询时：原路由 token 刷新，同时新增了用户从未确认替换的第二台手动电脑
    hubList = [
      {
        id: "mac-legacy-low",
        status: "online",
        pairingUrl: "https://mac-legacy.example.com/#token=refreshed-2",
      },
      {
        id: "mac-newly-appeared",
        status: "online",
        pairingUrl: "https://mac-new.example.com/#token=unapproved",
      },
    ];
    pendingConfirm!.onConfirm();
    await vi.waitFor(() => expect(alerts).toHaveLength(1));

    // 只替换首次确认的那 1 台（使用刷新后的 token），绝不替换 mac-newly-appeared
    expect(pairedUrls).toEqual(["https://mac-legacy.example.com/#token=refreshed-2"]);
    expect(await getManagedRoutesSnapshotForTest()).toEqual([
      {
        environmentId: "mac-legacy-low",
        userId: "user-1",
        routeBaseUrl: "https://mac-legacy.example.com",
      },
    ]);
    // 旧桌面仍签发低权限会话时，绝不误报「已升级连接」
    expect(alerts[0]?.[0]).toBe("Machine still has old permissions");

    // 4. P1(权限查询等待中)：已连接但权限查询尚在 waiting（needsScopeUpgrade=false 且 hasVerifiedSettingsWriteScope=false）
    //    必须提示「已重新关联电脑」，绝不误报「已升级连接」
    resetManagedEnvironmentsForTest();
    store.clear();
    pairedUrls.length = 0;
    alerts.length = 0;
    pendingConfirm = null;
    postPairScopeMode = "waiting";
    saved = saved.map((entry) =>
      entry.environmentId === "mac-legacy-low"
        ? { ...entry, needsScopeUpgrade: true, hasVerifiedSettingsWriteScope: false }
        : entry,
    );
    hubList = [
      {
        id: "mac-legacy-low",
        status: "online",
        pairingUrl: "https://mac-legacy.example.com/#token=waiting-3",
      },
    ];
    await runInteractiveClubComputerSync({
      refreshComputers: makeRefresh(),
      readSavedEnvironments: () => saved,
      confirm: (req) => {
        pendingConfirm = req;
      },
      alert: (title, message) => {
        alerts.push([title, message]);
      },
    });
    expect(pendingConfirm).not.toBeNull();
    pendingConfirm!.onConfirm();
    await vi.waitFor(() => expect(alerts).toHaveLength(1));
    expect(alerts[0]?.[0]).toBe("Machines relinked");
    expect(pairedUrls).toEqual(["https://mac-legacy.example.com/#token=waiting-3"]);

    // 5. 新会话权限查询落定且确认拥有 AuthSettingsWriteScope 后才提示「已升级连接」
    resetManagedEnvironmentsForTest();
    store.clear();
    pairedUrls.length = 0;
    alerts.length = 0;
    pendingConfirm = null;
    postPairScopeMode = "verified-full";
    saved = saved.map((entry) =>
      entry.environmentId === "mac-legacy-low"
        ? { ...entry, needsScopeUpgrade: true, hasVerifiedSettingsWriteScope: false }
        : entry,
    );
    hubList = [
      {
        id: "mac-legacy-low",
        status: "online",
        pairingUrl: "https://mac-legacy.example.com/#token=upgraded-4",
      },
    ];
    await runInteractiveClubComputerSync({
      refreshComputers: makeRefresh(),
      readSavedEnvironments: () => saved,
      confirm: (req) => {
        pendingConfirm = req;
      },
      alert: (title, message) => {
        alerts.push([title, message]);
      },
    });
    expect(pendingConfirm).not.toBeNull();
    pendingConfirm!.onConfirm();
    await vi.waitFor(() => expect(alerts).toHaveLength(1));
    expect(alerts[0]?.[0]).toBe("Connection upgraded");
    expect(pairedUrls).toEqual(["https://mac-legacy.example.com/#token=upgraded-4"]);
  });

  it("识别跨环境 Hub 中继路由，并在未登录时暂停电脑连接、重新登录后仅恢复此前被暂停的电脑", async () => {
    process.env.EXPO_PUBLIC_CLUB_HUB_URL = "https://club.example.test/club";
    try {
      expect(
        isMismatchedClubHubRelayUrl("https://staging.example.test/club/api/hub/relay/ff226188/"),
      ).toBe(true);
      expect(
        isMismatchedClubHubRelayUrl("https://club.example.test/club/api/hub/relay/ff226188/"),
      ).toBe(false);
      expect(isMismatchedClubHubRelayUrl("http://192.168.1.10:16758/")).toBe(false);

      installMemorySecureStore();

      const envA = EnvironmentId.make("env-active");
      const envB = EnvironmentId.make("env-user-disabled");
      const entries = new Map([
        [envA, { enabled: true }],
        [envB, { enabled: false }],
      ]);
      const toggled: Array<readonly [string, boolean]> = [];

      const paused = await pauseClubEnvironmentsForSignedOut({
        readCatalog: () => ({ isReady: true, entries }),
        setEnabledImpl: async (id, enabled) => {
          toggled.push([id, enabled]);
          entries.set(id, { enabled });
          return true;
        },
      });
      expect(paused).toBe(1);
      expect(entries.get(envA)?.enabled).toBe(false);
      expect(entries.get(envB)?.enabled).toBe(false);
      expect(toggled).toEqual([["env-active", false]]);

      const resumed = await resumeAuthPausedClubEnvironments({
        readCatalog: () => ({ isReady: true, entries }),
        setEnabledImpl: async (id, enabled) => {
          toggled.push([id, enabled]);
          entries.set(id, { enabled });
          return true;
        },
      });
      expect(resumed).toBe(1);
      expect(entries.get(envA)?.enabled).toBe(true);
      expect(entries.get(envB)?.enabled).toBe(false);
      expect(toggled).toEqual([
        ["env-active", false],
        ["env-active", true],
      ]);
    } finally {
      delete process.env.EXPO_PUBLIC_CLUB_HUB_URL;
    }
  });

  it("removeRoute 返回 Failure 时不将当前 Hub 缓存为已清理，后续对账可重试清理", async () => {
    resetClubSessionLoadedForTest();
    resetManagedEnvironmentsForTest();
    process.env.EXPO_PUBLIC_CLUB_HUB_URL = "https://club.example.test/club";

    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
    vi.mocked(SecureStore.setItemAsync).mockResolvedValue(undefined);

    const catalogSnapshot = makeRelayCatalogSnapshot([
      {
        environmentId: "env-stale-uat",
        label: "Stale UAT Mac",
        connectionId: "conn-stale-uat",
        routeBaseUrl: "https://staging.example.test/club/api/hub/relay/env-stale-uat",
      },
    ]);

    const originalRemoveRoute = (environmentCatalog as Record<string, unknown>).removeRoute;
    const removeRouteRunSpy = vi
      .fn()
      .mockReturnValueOnce(Effect.fail({ _tag: "RemoveRouteFailed" as const }))
      .mockReturnValueOnce(Effect.void);
    (environmentCatalog as Record<string, unknown>).removeRoute = {
      label: "removeRoute",
      run: removeRouteRunSpy,
    };

    let onCatalogReady: ((isReady: boolean) => void) | undefined;
    vi.mocked(appAtomRegistry.subscribe).mockImplementation(((
      atom: unknown,
      cb: (val: boolean) => void,
    ) => {
      if (atom === workspaceConnections.isReadyAtom) {
        onCatalogReady = cb;
      }
      return () => {};
    }) as typeof appAtomRegistry.subscribe);
    vi.mocked(appAtomRegistry.get).mockImplementation((atom: unknown) => {
      if (atom === workspaceConnections.isReadyAtom) return true;
      if (atom === environmentCatalog.networkStatusValueAtom) return "online";
      if (atom === environmentCatalog.catalogValueAtom) return catalogSnapshot;
      if (atom === workspaceConnections.environmentsAtom) return [];
      return undefined;
    });

    const dispose = installClubAccountAutoConnect();
    try {
      await vi.waitFor(() => {
        expect(removeRouteRunSpy).toHaveBeenCalledTimes(1);
        expect(SecureStore.getItemAsync).toHaveBeenCalledWith("club.test.managed-routes.v1");
      });
      await Promise.resolve();
      // 首次清理因 Failure 未完成，再次触发目录对账必须重试 removeRoute。
      onCatalogReady?.(true);
      await vi.waitFor(() => expect(removeRouteRunSpy).toHaveBeenCalledTimes(2));
    } finally {
      dispose();
      (environmentCatalog as Record<string, unknown>).removeRoute = originalRemoveRoute;
      delete process.env.EXPO_PUBLIC_CLUB_HUB_URL;
      resetClubSessionLoadedForTest();
      resetManagedEnvironmentsForTest();
    }
  });
});
