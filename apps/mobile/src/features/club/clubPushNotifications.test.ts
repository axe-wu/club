import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ClubAccountSession } from "./clubAccountAuth";
import { makeClubAccountSession } from "./clubTestFixtures";

let mockCurrentSession: ClubAccountSession | null = null;

const appStateListeners = new Set<(state: string) => void>();
const sessionListeners = new Set<(session: ClubAccountSession | null) => void>();
const pushTokenListeners = new Set<
  (event: { readonly type: string; readonly data: string }) => void
>();

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return {
        remove: () => {
          appStateListeners.delete(listener);
        },
      };
    },
  },
  Linking: { openSettings: vi.fn() },
}));

const syncClubPushAppGroupStateMock = vi.fn();

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    syncClubPushAppGroupState: (...args: unknown[]) => syncClubPushAppGroupStateMock(...args),
  }),
  requireNativeModule: vi.fn(),
}));

vi.mock("expo-application", () => ({
  applicationId: "dev.club.ios",
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      ios: { bundleIdentifier: "dev.club.ios" },
      extra: { appVariant: "production" },
    },
  },
}));

const getPermissionsAsyncMock = vi.fn();
const getDevicePushTokenAsyncMock = vi.fn();

vi.mock("expo-notifications", () => ({
  getPermissionsAsync: (...args: unknown[]) => getPermissionsAsyncMock(...args),
  requestPermissionsAsync: vi.fn(),
  getDevicePushTokenAsync: (...args: unknown[]) => getDevicePushTokenAsyncMock(...args),
  addPushTokenListener: vi.fn(
    (listener: (event: { readonly type: string; readonly data: string }) => void) => {
      pushTokenListeners.add(listener);
      return {
        remove: () => {
          pushTokenListeners.delete(listener);
        },
      };
    },
  ),
  setBadgeCountAsync: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(() => Promise.resolve("ios_test_device_id_123456")),
  setItemAsync: vi.fn(() => Promise.resolve()),
}));

vi.mock("./clubMode", () => ({
  isClubMobileApp: () => true,
}));

const ensureClubSessionLoadedMock = vi.fn(() => Promise.resolve(mockCurrentSession));

vi.mock("./clubAccountAuth", () => ({
  configuredClubHubUrl: () => "https://staging.example.test/club",
  ensureClubSessionLoaded: () => ensureClubSessionLoadedMock(),
  getCurrentClubSession: vi.fn(() => mockCurrentSession),
  subscribeClubAccountClear: vi.fn(() => () => {}),
  subscribeClubSession: vi.fn((listener: (session: typeof mockCurrentSession) => void) => {
    sessionListeners.add(listener);
    return () => {
      sessionListeners.delete(listener);
    };
  }),
}));

import {
  getClubPushNotificationSnapshot,
  installClubPushNotifications,
  normalizeApnsDeviceToken,
  refreshClubPushRegistration,
  unregisterClubPushSession,
  updateClubPushPreferences,
} from "./clubPushNotifications";

const STAGE_HUB_URL = "https://staging.example.test/club";

describe("clubPushNotifications helpers", () => {
  afterEach(() => {
    mockCurrentSession = null;
    appStateListeners.clear();
    sessionListeners.clear();
    pushTokenListeners.clear();
    getPermissionsAsyncMock.mockReset();
    getDevicePushTokenAsyncMock.mockReset();
    ensureClubSessionLoadedMock.mockReset();
    ensureClubSessionLoadedMock.mockImplementation(() => Promise.resolve(mockCurrentSession));
    vi.restoreAllMocks();
  });

  it("normalizes valid APNs hex tokens and rejects invalid values", () => {
    const valid = "a".repeat(64);
    expect(normalizeApnsDeviceToken(valid)).toBe(valid);
    expect(normalizeApnsDeviceToken(`<${"ab ".repeat(32)}>`)).toBe("ab".repeat(32));
    expect(normalizeApnsDeviceToken("not-a-hex-token")).toBeNull();
    expect(normalizeApnsDeviceToken("abcd")).toBeNull();
    expect(normalizeApnsDeviceToken(null)).toBeNull();
  });

  it("does not re-register the old account if sign-out happens while token lookup is pending", async () => {
    const oldSession = makeClubAccountSession({
      hubUrl: STAGE_HUB_URL,
      token: "old-token",
      expiresAt: "2026-12-01T00:00:00.000Z",
      user: { id: "user-old", name: "旧账号", account: "old" },
    });
    mockCurrentSession = oldSession;
    getPermissionsAsyncMock.mockResolvedValue({
      granted: true,
      status: "granted",
      canAskAgain: true,
    });

    let resolveToken!: (value: { type: "ios"; data: string }) => void;
    let markTokenRequested!: () => void;
    const tokenRequested = new Promise<void>((resolve) => {
      markTokenRequested = resolve;
    });
    getDevicePushTokenAsyncMock.mockImplementationOnce(() => {
      markTokenRequested();
      return new Promise((resolve) => {
        resolveToken = resolve;
      });
    });

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string }) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({ apnsConfigured: true }),
        };
      }),
    );

    const registerPromise = refreshClubPushRegistration({ force: true });
    // 等待原生 APNs token 查询真正开始后，再退出旧账号并触发串行注销。
    await tokenRequested;
    mockCurrentSession = null;
    const unregisterPromise = unregisterClubPushSession(oldSession);

    resolveToken({ type: "ios", data: "a".repeat(64) });
    await Promise.all([registerPromise, unregisterPromise]);

    // 读取账号推送范围的 GET 无副作用，这里只关心注册与注销。
    expect(calls.filter((call) => !call.startsWith("GET "))).toEqual([
      "DELETE https://staging.example.test/club/api/hub/push/devices/ios_test_device_id_123456",
    ]);
  });

  it("reads the account switches from the Hub and registers without a local copy", async () => {
    mockCurrentSession = makeClubAccountSession({
      hubUrl: STAGE_HUB_URL,
      token: "token",
      expiresAt: "2026-12-01T00:00:00.000Z",
      user: { account: "user" },
    });
    getPermissionsAsyncMock.mockResolvedValue({
      granted: true,
      status: "granted",
      canAskAgain: true,
    });
    getDevicePushTokenAsyncMock.mockResolvedValue({ type: "ios", data: "c".repeat(64) });
    const registrations: unknown[] = [];
    const hubPreferences = {
      notifyOnApproval: true,
      notifyOnCompletion: true,
      notifyOnMention: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") registrations.push(JSON.parse(init.body ?? "null"));
        return {
          ok: true,
          status: 200,
          json: async () =>
            url.endsWith("/push/preferences")
              ? { preferences: hubPreferences, deviceCount: 1 }
              : { apnsConfigured: true },
        };
      }),
    );

    await refreshClubPushRegistration({ force: true });
    await vi.waitFor(() => expect(getClubPushNotificationSnapshot().preferencesLoaded).toBe(true));

    expect(getClubPushNotificationSnapshot().preferences).toEqual(hubPreferences);
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).not.toHaveProperty("notifyOnMention");
    expect(registrations[0]).not.toHaveProperty("notifyOnApproval");
  });

  it("saves a switch to the Hub at once and rolls it back when the Hub refuses", async () => {
    mockCurrentSession = makeClubAccountSession({
      hubUrl: STAGE_HUB_URL,
      token: "token",
      expiresAt: "2026-12-01T00:00:00.000Z",
      user: { account: "user" },
    });
    const before = getClubPushNotificationSnapshot().preferences;
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    let answer!: (ok: boolean) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        requests.push({
          method: init?.method ?? "GET",
          url,
          body: JSON.parse(init?.body ?? "null"),
        });
        const ok = await new Promise<boolean>((resolve) => {
          answer = resolve;
        });
        return {
          ok,
          status: ok ? 200 : 503,
          json: async () => ({
            preferences: { ...before, notifyOnCompletion: !before.notifyOnCompletion },
            deviceCount: 1,
          }),
        };
      }),
    );

    const saved = updateClubPushPreferences({ notifyOnCompletion: !before.notifyOnCompletion });
    expect(getClubPushNotificationSnapshot().preferences.notifyOnCompletion).toBe(
      !before.notifyOnCompletion,
    );
    expect(requests).toHaveLength(1);
    answer(true);
    await saved;
    expect(requests[0]).toEqual({
      method: "PATCH",
      url: "https://staging.example.test/club/api/hub/push/preferences",
      body: { notifyOnCompletion: !before.notifyOnCompletion },
    });
    expect(getClubPushNotificationSnapshot().preferences.notifyOnCompletion).toBe(
      !before.notifyOnCompletion,
    );

    const failed = updateClubPushPreferences({ notifyOnApproval: !before.notifyOnApproval });
    expect(getClubPushNotificationSnapshot().preferences.notifyOnApproval).toBe(
      !before.notifyOnApproval,
    );
    expect(requests).toHaveLength(2);
    answer(false);
    await failed;
    expect(getClubPushNotificationSnapshot().preferences.notifyOnApproval).toBe(
      before.notifyOnApproval,
    );
    expect(getClubPushNotificationSnapshot().lastError).toContain("503");
  });

  it("coalesces startup triggers and suppresses duplicate registrations on echoed APNs tokens, foreground transitions, and profile refreshes", async () => {
    const initialSession = makeClubAccountSession({
      hubUrl: STAGE_HUB_URL,
      token: "token-1",
      expiresAt: "2026-12-01T00:00:00.000Z",
      user: { id: "user-dedupe", account: "user" },
    });
    const tokenA = "d".repeat(64);
    const tokenB = "e".repeat(64);
    mockCurrentSession = null;

    getPermissionsAsyncMock.mockResolvedValue({
      granted: true,
      status: "granted",
      canAskAgain: true,
    });
    ensureClubSessionLoadedMock.mockImplementation(async () => {
      if (!mockCurrentSession) {
        mockCurrentSession = initialSession;
        for (const listener of sessionListeners) listener(initialSession);
      }
      return mockCurrentSession;
    });
    getDevicePushTokenAsyncMock.mockImplementation(async () => {
      // Simulate iOS echoing didRegisterForRemoteNotificationsWithDeviceToken whenever getDevicePushTokenAsync runs.
      for (const listener of pushTokenListeners) {
        listener({ type: "ios", data: tokenA });
      }
      return { type: "ios", data: tokenA };
    });

    const postBodies: Array<{ readonly pushToken?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") {
          postBodies.push(JSON.parse(init.body ?? "{}") as { readonly pushToken?: string });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ apnsConfigured: true }),
        };
      }),
    );

    const dispose = installClubPushNotifications();
    try {
      // Simulate concurrent startup events (app becoming active, duplicate token echo, concurrent refresh calls).
      for (const listener of appStateListeners) listener("active");
      for (const listener of pushTokenListeners) listener({ type: "ios", data: tokenA });
      await Promise.all([refreshClubPushRegistration(), refreshClubPushRegistration()]);

      await vi.waitFor(() => {
        expect(postBodies).toHaveLength(1);
        expect(getClubPushNotificationSnapshot().registration).toBe("registered");
      });
      expect(postBodies[0]?.pushToken).toBe(tokenA);

      const tokenLookupsAfterBoot = getDevicePushTokenAsyncMock.mock.calls.length;

      // Repeated foreground returns, same-session profile updates, and echoed same APNs token must not re-POST or re-query APNs.
      for (let index = 0; index < 5; index += 1) {
        for (const listener of appStateListeners) listener("active");
        for (const listener of sessionListeners) {
          listener({
            ...initialSession,
            user: { ...initialSession.user, name: `用户-${index}` },
          });
        }
        for (const listener of pushTokenListeners) listener({ type: "ios", data: tokenA });
      }
      await refreshClubPushRegistration();

      expect(postBodies).toHaveLength(1);
      expect(getDevicePushTokenAsyncMock.mock.calls.length).toBe(tokenLookupsAfterBoot);

      // Genuine APNs token rotation must register the rotated token immediately.
      for (const listener of pushTokenListeners) listener({ type: "ios", data: tokenB });
      await vi.waitFor(() => {
        expect(postBodies).toHaveLength(2);
      });
      expect(postBodies[1]?.pushToken).toBe(tokenB);

      // Explicit manual force refresh still re-registers on demand.
      await refreshClubPushRegistration({ force: true });
      expect(postBodies).toHaveLength(3);
    } finally {
      dispose();
    }
  });
});
