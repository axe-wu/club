import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    club: true,
    updateCheckAvailable: true,
    otaInfo: {
      isEnabled: true,
      runtimeVersion: "91aed473e513078c6417f6884931513485c6f66b",
      updateId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890" as string | null,
      isEmbeddedLaunch: false,
      channel: "production" as string | null,
    },
    runAppUpdateCheck: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onPress?.();
      }}
      type="button"
    >
      {children}
    </button>
  ),
}));
vi.mock("expo-secure-store", () => ({
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock("expo-updates", () => ({
  isEnabled: true,
  runtimeVersion: "91aed473e513078c6417f6884931513485c6f66b",
  updateId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  isEmbeddedLaunch: false,
  channel: "production",
  checkForUpdateAsync: vi.fn(),
  fetchUpdateAsync: vi.fn(),
  reloadAsync: vi.fn(),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("expo-application", () => ({
  nativeBuildVersion: "202612101000",
}));
vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      version: "0.2.44",
      extra: { appVariant: "production" },
    },
  },
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    detail,
    disabled,
    onPress,
  }: {
    label: string;
    detail?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      disabled={disabled}
      onClick={() => {
        if (!disabled) onPress();
      }}
      type="button"
    >
      {label}
      {detail ? ` | ${detail}` : ""}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <section data-section={title}>{children}</section>
  ),
}));
vi.mock("./components/SettingsRow", () => ({
  SettingsRow: ({ label }: { label: string }) => <div>{label}</div>,
}));
vi.mock("../club/clubMode", () => ({
  isClubMobileApp: () => mocks.club,
}));
vi.mock("../club/clubTheme", () => ({
  useClubMobilePalette: () => ({
    hair: "#ccc",
    statusWaiting: "#f59e0b",
    statusRunning: "#10b981",
    onStatus: "#fff",
    surfaceRaised: "#eee",
  }),
}));
vi.mock("../updates/app-updates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../updates/app-updates")>();
  return {
    ...actual,
    isAppUpdateCheckAvailable: () => mocks.updateCheckAvailable,
    readOtaRuntimeInfo: () => mocks.otaInfo,
    runAppUpdateCheck: mocks.runAppUpdateCheck,
  };
});

import { SettingsAboutRouteScreen } from "./SettingsAboutRouteScreen";

describe("SettingsAboutRouteScreen", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.club = true;
    mocks.updateCheckAvailable = true;
    mocks.otaInfo = {
      isEnabled: true,
      runtimeVersion: "91aed473e513078c6417f6884931513485c6f66b",
      updateId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      isEmbeddedLaunch: false,
      channel: "production",
    };
    mocks.runAppUpdateCheck.mockReset();
    mocks.runAppUpdateCheck.mockImplementation(
      async (options?: { readonly onStateChange?: (state: string) => void }) => {
        options?.onStateChange?.("checking");
        options?.onStateChange?.("current");
      },
    );
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("shows a manual Check for updates row with active OTA id in Club mode and invokes immediate update check", async () => {
    act(() => {
      root.render(<SettingsAboutRouteScreen />);
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const checkButton = buttons.find((button) => button.textContent?.includes("Check for updates"));
    expect(checkButton).toBeDefined();
    expect(checkButton?.textContent).toContain("OTA a1b2c3d4");

    await act(async () => {
      checkButton?.click();
    });

    expect(mocks.runAppUpdateCheck).toHaveBeenCalledOnce();
    expect(mocks.runAppUpdateCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        applyMode: "immediate",
      }),
    );
    expect(checkButton?.textContent).toContain("Up to date");
  });

  it("preserves the 7-tap version gesture to unlock Club UAT environment switching", () => {
    mocks.otaInfo = {
      ...mocks.otaInfo,
      isEmbeddedLaunch: true,
    };
    act(() => {
      root.render(<SettingsAboutRouteScreen />);
    });

    const checkButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Check for updates"),
    );
    expect(checkButton?.textContent).toContain("Built-in");
    expect(container.querySelector('[data-section="Service environment"]')).toBeNull();

    const versionButton = container.querySelector('button[aria-label*="0.2.44"]');
    expect(versionButton).not.toBeNull();

    act(() => {
      for (let i = 0; i < 7; i += 1) {
        (versionButton as HTMLButtonElement).click();
      }
    });

    expect(container.querySelector('[data-section="Service environment"]')).not.toBeNull();
    expect(mocks.runAppUpdateCheck).not.toHaveBeenCalled();
  });

  it("hides the manual update row when expo-updates is unavailable", () => {
    mocks.updateCheckAvailable = false;
    act(() => {
      root.render(<SettingsAboutRouteScreen />);
    });

    const checkButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Check for updates"),
    );
    expect(checkButton).toBeUndefined();
  });
});
