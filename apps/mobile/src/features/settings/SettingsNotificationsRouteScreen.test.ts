import { DEFAULT_CLUB_PUSH_PREFERENCES } from "@t3tools/client-runtime/club-push-preferences";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Linking: { sendIntent: vi.fn(), openSettings: vi.fn() },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
  requireNativeModule: vi.fn(),
}));

vi.mock("expo-application", () => ({
  applicationId: "dev.club.android",
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { android: { package: "dev.club.android" } } },
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { HIGH: 4 },
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  getDevicePushTokenAsync: vi.fn(),
  setNotificationChannelAsync: vi.fn(),
  addPushTokenListener: vi.fn(() => ({ remove: () => {} })),
  setBadgeCountAsync: vi.fn(),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve()),
}));

vi.mock("../club/clubAccountAuth", () => ({
  configuredClubHubUrl: () => "https://staging.example.test/club",
  ensureClubSessionLoaded: vi.fn(() => Promise.resolve(null)),
  getCurrentClubSession: vi.fn(() => null),
  subscribeClubAccountClear: vi.fn(() => () => {}),
  subscribeClubSession: vi.fn(() => () => {}),
}));

import { m } from "../../i18n/messages";
import { clubPushRegistrationLabel } from "../club/clubPushNotifications";

describe("clubPushRegistrationLabel", () => {
  const base = {
    permission: "granted" as const,
    canAskAgain: true,
    registration: "online-ready" as const,
    apnsConfigured: null,
    apsEnvironment: "production" as const,
    preferences: DEFAULT_CLUB_PUSH_PREFERENCES,
    preferencesLoaded: true,
    lastError: null,
  };

  it("formats Android online-ready and unsupported states without falling back to Checking", () => {
    expect(clubPushRegistrationLabel(base, m)).toBe("Online notifications active");
    expect(
      clubPushRegistrationLabel({ ...base, permission: "unsupported", registration: "idle" }, m),
    ).toBe("Not supported");
    expect(
      clubPushRegistrationLabel(
        { ...base, permission: "undetermined", registration: "permission-required" },
        m,
      ),
    ).toBe("System permission not granted");
    expect(clubPushRegistrationLabel({ ...base, registration: "signed-out" }, m)).toBe(
      "Requires Club sign-in",
    );
  });
});
