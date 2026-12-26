import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ClubAccountSession } from "./clubAccountAuth";
import { makeClubAccountSession } from "./clubTestFixtures";

let mockCurrentSession: ClubAccountSession | null = null;

const sendIntentMock = vi.fn();
const openSettingsMock = vi.fn();

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Linking: {
    sendIntent: (...args: unknown[]) => sendIntentMock(...args),
    openSettings: (...args: unknown[]) => openSettingsMock(...args),
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "ExpoApplication" ? { applicationId: "dev.club.android.dev" } : null,
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      android: { package: "dev.club.android" },
      extra: { appVariant: "development" },
    },
  },
}));

const getPermissionsAsyncMock = vi.fn();
const requestPermissionsAsyncMock = vi.fn();
const getDevicePushTokenAsyncMock = vi.fn();
const setNotificationChannelAsyncMock = vi.fn();

vi.mock("expo-notifications", () => ({
  AndroidImportance: { HIGH: 4 },
  getPermissionsAsync: (...args: unknown[]) => getPermissionsAsyncMock(...args),
  requestPermissionsAsync: (...args: unknown[]) => requestPermissionsAsyncMock(...args),
  getDevicePushTokenAsync: (...args: unknown[]) => getDevicePushTokenAsyncMock(...args),
  setNotificationChannelAsync: (...args: unknown[]) => setNotificationChannelAsyncMock(...args),
  addPushTokenListener: vi.fn(() => ({ remove: () => {} })),
  setBadgeCountAsync: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve()),
}));

vi.mock("./clubMode", () => ({
  isClubMobileApp: () => true,
}));

vi.mock("./clubAccountAuth", () => ({
  configuredClubHubUrl: () => "https://staging.example.test/club",
  ensureClubSessionLoaded: vi.fn(() => Promise.resolve(mockCurrentSession)),
  getCurrentClubSession: vi.fn(() => mockCurrentSession),
  subscribeClubAccountClear: vi.fn(() => () => {}),
  subscribeClubSession: vi.fn(() => () => {}),
}));

import {
  CLUB_ANDROID_CHANNEL_APPROVALS,
  CLUB_ANDROID_CHANNEL_COMPLETIONS,
  CLUB_ANDROID_CHANNEL_MESSAGES,
  enableClubPushNotifications,
  getClubPushNotificationSnapshot,
  openClubNotificationSettings,
  refreshClubPushRegistration,
} from "./clubPushNotifications";

const testSession = makeClubAccountSession({
  hubUrl: "https://staging.example.test/club",
  token: "token",
  expiresAt: "2026-12-01T00:00:00.000Z",
  user: { account: "user" },
});

describe("clubPushNotifications on Android", () => {
  afterEach(() => {
    mockCurrentSession = null;
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("reaches online-ready on Android when permission is granted without waiting on APNs", async () => {
    mockCurrentSession = testSession;
    getPermissionsAsyncMock.mockResolvedValue({
      granted: true,
      status: "granted",
      canAskAgain: true,
    });
    setNotificationChannelAsyncMock.mockResolvedValue(null);

    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string }) => {
        fetchCalls.push(`${init?.method ?? "GET"} ${url}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            preferences: {
              notifyOnApproval: true,
              notifyOnCompletion: false,
              notifyOnMention: true,
            },
          }),
        };
      }),
    );

    await refreshClubPushRegistration({ force: true });
    await vi.waitFor(() => expect(getClubPushNotificationSnapshot().preferencesLoaded).toBe(true));

    const snap = getClubPushNotificationSnapshot();
    expect(snap.permission).toBe("granted");
    expect(snap.registration).toBe("online-ready");
    expect(snap.preferences.notifyOnCompletion).toBe(false);
    expect(getDevicePushTokenAsyncMock).not.toHaveBeenCalled();
    expect(fetchCalls.filter((call) => call.startsWith("POST "))).toEqual([]);
    expect(setNotificationChannelAsyncMock.mock.calls.map((call) => call[0])).toEqual([
      CLUB_ANDROID_CHANNEL_MESSAGES,
      CLUB_ANDROID_CHANNEL_APPROVALS,
      CLUB_ANDROID_CHANNEL_COMPLETIONS,
    ]);
  });

  it("reports permission-required when Android notification permission is undetermined", async () => {
    mockCurrentSession = testSession;
    getPermissionsAsyncMock.mockResolvedValue({
      granted: false,
      status: "undetermined",
      canAskAgain: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          preferences: {
            notifyOnApproval: true,
            notifyOnCompletion: true,
            notifyOnMention: true,
          },
        }),
      })),
    );

    await refreshClubPushRegistration({ force: true });

    const snap = getClubPushNotificationSnapshot();
    expect(snap.permission).toBe("undetermined");
    expect(snap.registration).toBe("permission-required");
    // Does not create channels prematurely before permission is requested/granted on Android 13+.
    expect(setNotificationChannelAsyncMock).not.toHaveBeenCalled();
  });

  it("creates Android notification channels before requesting POST_NOTIFICATIONS permission", async () => {
    mockCurrentSession = testSession;
    const order: string[] = [];
    setNotificationChannelAsyncMock.mockImplementation(async (id: string) => {
      order.push(`channel:${id}`);
      return null;
    });
    requestPermissionsAsyncMock.mockImplementation(async () => {
      order.push("requestPermissions");
      return { granted: true, status: "granted", canAskAgain: true };
    });
    getPermissionsAsyncMock.mockResolvedValue({
      granted: true,
      status: "granted",
      canAskAgain: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          preferences: {
            notifyOnApproval: true,
            notifyOnCompletion: true,
            notifyOnMention: true,
          },
        }),
      })),
    );

    const outcome = await enableClubPushNotifications();

    expect(outcome).toEqual({ granted: true, canAskAgain: true });
    expect(order.indexOf("requestPermissions")).toBeGreaterThan(
      order.indexOf(`channel:${CLUB_ANDROID_CHANNEL_MESSAGES}`),
    );
    expect(getClubPushNotificationSnapshot().registration).toBe("online-ready");
  });

  it("opens Android app notification settings via intent and falls back to openSettings", async () => {
    sendIntentMock.mockResolvedValueOnce(undefined);
    await openClubNotificationSettings();
    expect(sendIntentMock).toHaveBeenCalledWith("android.settings.APP_NOTIFICATION_SETTINGS", [
      {
        key: "android.provider.extra.APP_PACKAGE",
        value: "dev.club.android.dev",
      },
    ]);
    expect(openSettingsMock).not.toHaveBeenCalled();

    sendIntentMock.mockRejectedValueOnce(new Error("intent blocked"));
    openSettingsMock.mockResolvedValueOnce(undefined);
    await openClubNotificationSettings();
    expect(openSettingsMock).toHaveBeenCalledTimes(1);
  });
});
