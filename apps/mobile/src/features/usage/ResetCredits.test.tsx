import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  canManageProviders: true,
  confirmCalls: [] as ConfirmDialogRequest[],
  consume: vi.fn(),
  refreshEnvironmentLimits: vi.fn(),
}));

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span>loading</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: (request: ConfirmDialogRequest) => {
    state.confirmCalls.push(request);
  },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: {} },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { consumeResetCredit: { label: "consumeResetCredit" } },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => state.canManageProviders,
  readEnvironmentScope: () => state.canManageProviders,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => state.consume,
}));
vi.mock("../../lib/clock", () => ({
  useNowMinuteMs: () => 0,
}));
vi.mock("./usageProviders", () => ({
  usageProviderKind: () => "codex",
  useProviderColors: () => ({ codex: "#10b981" }),
}));
vi.mock("./usageLimitsRefresh", () => ({
  environmentIdsKey: () => "",
  limitsAutoRefreshSetAtom: () => ({}),
  limitsRefreshFailuresAtom: () => ({}),
  refreshEnvironmentLimits: (...args: unknown[]) => state.refreshEnvironmentLimits(...args),
}));

import { ResetCredits } from "./UsageLimitsSection";

const ENV_ID = EnvironmentId.make("env-1");
const NOW = Date.parse("2026-12-08T12:00:00.000Z");

describe("ResetCredits", () => {
  beforeEach(() => {
    state.canManageProviders = true;
    state.confirmCalls = [];
    state.consume.mockReset();
    state.refreshEnvironmentLimits.mockReset();
  });

  it("requires explicit confirmation with runtime and count, then redeems and refreshes quota", async () => {
    state.consume.mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() => {
      root.render(
        <ResetCredits
          environmentId={ENV_ID}
          input={{ instanceId: ProviderInstanceId.make("codex") }}
          credits={{ availableCount: 2 }}
          now={NOW}
          runtimeLabel="Codex"
        />,
      );
    });

    expect(container.textContent).toContain("2 reset credits banked");
    const button = container.querySelector("button");
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain("Use reset");

    act(() => {
      button?.click();
    });

    expect(state.consume).not.toHaveBeenCalled();
    expect(state.confirmCalls).toHaveLength(1);
    expect(state.confirmCalls[0]?.title).toBe("Use reset credit for Codex?");
    expect(state.confirmCalls[0]?.message).toContain(
      "consume 1 reset credit (2 available, 1 left after)",
    );

    await act(async () => {
      state.confirmCalls[0]?.onConfirm();
      await Promise.resolve();
    });

    expect(state.consume).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { instanceId: ProviderInstanceId.make("codex") },
    });
    expect(state.refreshEnvironmentLimits).toHaveBeenCalledWith(expect.anything(), ENV_ID);
    expect(container.textContent).toContain("Reset applied. Your windows have cleared.");
  });

  it("surfaces error feedback when redemption fails", async () => {
    state.consume.mockResolvedValue({
      _tag: "Failure",
      cause: { error: new Error("Quota service unavailable") },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() => {
      root.render(
        <ResetCredits
          environmentId={ENV_ID}
          input={{ instanceId: ProviderInstanceId.make("codex") }}
          credits={{ availableCount: 1 }}
          now={NOW}
          runtimeLabel="Codex"
        />,
      );
    });

    act(() => {
      container.querySelector("button")?.click();
    });

    await act(async () => {
      state.confirmCalls[0]?.onConfirm();
      await Promise.resolve();
    });

    expect(state.refreshEnvironmentLimits).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Quota service unavailable");
  });

  it("disables redemption when the session lacks provider management scope", () => {
    state.canManageProviders = false;
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() => {
      root.render(
        <ResetCredits
          environmentId={ENV_ID}
          input={{ instanceId: ProviderInstanceId.make("codex") }}
          credits={{ availableCount: 2 }}
          now={NOW}
          runtimeLabel="Codex"
        />,
      );
    });

    const button = container.querySelector("button");
    expect(button?.disabled).toBe(true);
    expect(container.textContent).toContain("This connection cannot manage provider accounts.");
  });
});
