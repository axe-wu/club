import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const getItemAsyncMock = vi.fn();
const setItemAsyncMock = vi.fn();

vi.mock("expo-secure-store", () => ({
  getItemAsync: (...args: unknown[]) => getItemAsyncMock(...args),
  setItemAsync: (...args: unknown[]) => setItemAsyncMock(...args),
}));

import {
  CLUB_NOTIFICATION_PROMPT_DISMISSED_KEY,
  dismissClubNotificationPrompt,
  resolveClubNotificationPromptAction,
  shouldShowClubNotificationPrompt,
} from "./clubNotificationPrompt";

describe("clubNotificationPrompt", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("resolves prompt actions, visibility gating, and SecureStore dismissal persistence", () => {
    expect(resolveClubNotificationPromptAction("undetermined")).toBe("request-permission");
    expect(resolveClubNotificationPromptAction("denied")).toBe("open-settings");
    expect(resolveClubNotificationPromptAction("granted")).toBeNull();
    expect(resolveClubNotificationPromptAction("checking")).toBeNull();
    expect(resolveClubNotificationPromptAction("unsupported")).toBeNull();

    const base = {
      isClubApp: true,
      showcaseEnabled: false,
      signedIn: true,
      hydrated: true,
      dismissed: false,
      permission: "undetermined" as const,
    };
    expect(shouldShowClubNotificationPrompt(base)).toBe(true);
    expect(shouldShowClubNotificationPrompt({ ...base, permission: "denied" })).toBe(true);
    expect(shouldShowClubNotificationPrompt({ ...base, permission: "granted" })).toBe(false);
    expect(shouldShowClubNotificationPrompt({ ...base, permission: "checking" })).toBe(false);
    expect(shouldShowClubNotificationPrompt({ ...base, dismissed: true })).toBe(false);
    expect(shouldShowClubNotificationPrompt({ ...base, hydrated: false })).toBe(false);
    expect(shouldShowClubNotificationPrompt({ ...base, signedIn: false })).toBe(false);
    expect(shouldShowClubNotificationPrompt({ ...base, showcaseEnabled: true })).toBe(false);

    setItemAsyncMock.mockResolvedValueOnce(undefined);
    dismissClubNotificationPrompt();
    expect(setItemAsyncMock).toHaveBeenCalledWith(CLUB_NOTIFICATION_PROMPT_DISMISSED_KEY, "1");
  });
});
