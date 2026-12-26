import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  collectLimitPools,
  type LimitAccount,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";

import {
  buildResetCreditConfirmCopy,
  expandMultiAccountPools,
  formatCompactResetCountdown,
  litSegmentCount,
  pruneSelectedEnvironmentIds,
  resolveQuotaEmptyState,
  selectMachinePill,
  toneForRemaining,
  translateWindowLabel,
} from "./usageQuotaPresentation";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");

function makeWindow(overrides: Partial<ServerProviderUsageWindow> = {}): ServerProviderUsageWindow {
  return {
    id: "weekly",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 20,
    resetsAt: new Date(NOW + (2 * 24 + 1) * 60 * 60_000).toISOString(),
    windowDurationMins: 7 * 24 * 60,
    ...overrides,
  };
}

function makeAccount(overrides: Partial<LimitAccount> = {}): LimitAccount {
  return {
    key: "env-1:codex",
    driver: ProviderDriverKind.make("codex"),
    displayName: null,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [{ environmentId: EnvironmentId.make("env-1"), label: "MacBook Pro" }],
    sourceLabel: null,
    redeem: {
      environmentId: EnvironmentId.make("env-1"),
      input: { instanceId: ProviderInstanceId.make("codex") },
    },
    limits: {
      checkedAt: new Date(NOW).toISOString(),
      windows: [makeWindow()],
    },
    ...overrides,
  };
}

describe("toneForRemaining", () => {
  it("maps remaining percentages to semantic quota tones", () => {
    expect(toneForRemaining(100)).toBe("ok");
    expect(toneForRemaining(50)).toBe("ok");
    expect(toneForRemaining(49)).toBe("warn");
    expect(toneForRemaining(20)).toBe("warn");
    expect(toneForRemaining(19)).toBe("danger");
    expect(toneForRemaining(0)).toBe("danger");
  });
});

describe("litSegmentCount", () => {
  it("computes 20-segment LED lit counts accurately across edge values", () => {
    expect(litSegmentCount(0)).toBe(0);
    expect(litSegmentCount(-5)).toBe(0);
    expect(litSegmentCount(1)).toBe(1);
    expect(litSegmentCount(12)).toBe(2);
    expect(litSegmentCount(69)).toBe(14);
    expect(litSegmentCount(76)).toBe(15);
    expect(litSegmentCount(100)).toBe(20);
    expect(litSegmentCount(120)).toBe(20);
  });
});

describe("formatCompactResetCountdown", () => {
  it("formats compact countdowns matching desktop Quota display", () => {
    expect(formatCompactResetCountdown(makeWindow(), NOW)).toBe("2D1H");
    expect(
      formatCompactResetCountdown(
        makeWindow({ resetsAt: new Date(NOW + 13 * 60_000).toISOString() }),
        NOW,
      ),
    ).toBe("13M");
    expect(
      formatCompactResetCountdown(
        makeWindow({ resetsAt: new Date(NOW + 30_000).toISOString() }),
        NOW,
      ),
    ).toBe("<1M");
    expect(
      formatCompactResetCountdown(
        makeWindow({ resetsAt: new Date(NOW - 10_000).toISOString() }),
        NOW,
      ),
    ).toBe("0M");
    expect(formatCompactResetCountdown(makeWindow({ resetsAt: undefined }), NOW)).toBeNull();
  });
});

describe("translateWindowLabel", () => {
  it("maps exact and compound provider window labels cleanly", () => {
    expect(translateWindowLabel("Weekly", m)).toBe("Weekly quota");
    expect(translateWindowLabel("5-hour", m)).toBe("5-hour window");
    expect(translateWindowLabel("Gemini · 5-hour", m)).toBe("Gemini · 5-hour");
    expect(translateWindowLabel("Claude & GPT · Weekly", m)).toBe("Claude & GPT · Weekly");
  });
});

describe("expandMultiAccountPools", () => {
  it("expands multi-account drivers into separate clearly titled runtime cards", () => {
    const accounts = [
      makeAccount({ key: "env-1:codex-work", displayName: "Codex Work" }),
      makeAccount({ key: "env-2:codex-personal", displayName: null }),
    ];
    const pools = collectLimitPools(accounts, NOW);
    const expanded = expandMultiAccountPools(pools, NOW);

    expect(expanded).toHaveLength(2);
    expect(expanded.map((pool) => pool.accountTitle)).toEqual(["Codex Work", "Codex #2"]);
    expect(expanded[0]?.account.key).toBe("env-1:codex-work");
    expect(expanded[1]?.account.key).toBe("env-2:codex-personal");
  });
});

describe("buildResetCreditConfirmCopy", () => {
  it("includes target runtime, 1 credit consumed, available count, and remaining count", () => {
    const choice: ResetCreditChoice = {
      key: "next",
      summary: "2 reset credits banked",
      actionLabel: "Use reset",
      confirmDescription:
        "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
      availableCount: 2,
      input: { instanceId: ProviderInstanceId.make("codex") },
    };

    const copy = buildResetCreditConfirmCopy({
      runtimeLabel: "Codex",
      choice,
      resolve: m,
    });

    expect(copy.title).toBe("Use reset credit for Codex?");
    expect(copy.message).toContain("consume 1 reset credit (2 available, 1 left after)");
    expect(copy.message).toContain("cannot be undone");
    expect(copy.confirmText).toBe("Use 1 credit");
    expect(copy.cancelText).toBe("Cancel");
  });
});

describe("resolveQuotaEmptyState", () => {
  it("distinguishes no machines, offline, connecting, loading, and no-quota states", () => {
    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 0,
        selectedEnvironmentCount: 0,
        connectedSelectedCount: 0,
        connectingSelectedCount: 0,
        hasQuotaContent: false,
        refreshing: false,
      }),
    ).toBe("no-environments");

    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 2,
        selectedEnvironmentCount: 0,
        connectedSelectedCount: 0,
        connectingSelectedCount: 0,
        hasQuotaContent: false,
        refreshing: false,
      }),
    ).toBe("none-selected");

    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 1,
        selectedEnvironmentCount: 1,
        connectedSelectedCount: 0,
        connectingSelectedCount: 1,
        hasQuotaContent: false,
        refreshing: false,
      }),
    ).toBe("connecting");

    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 1,
        selectedEnvironmentCount: 1,
        connectedSelectedCount: 0,
        connectingSelectedCount: 0,
        hasQuotaContent: false,
        refreshing: false,
      }),
    ).toBe("all-offline");

    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 1,
        selectedEnvironmentCount: 1,
        connectedSelectedCount: 1,
        connectingSelectedCount: 0,
        hasQuotaContent: false,
        refreshing: true,
      }),
    ).toBe("loading");

    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 1,
        selectedEnvironmentCount: 1,
        connectedSelectedCount: 1,
        connectingSelectedCount: 0,
        hasQuotaContent: false,
        refreshing: false,
      }),
    ).toBe("no-quota");

    expect(
      resolveQuotaEmptyState({
        totalEnvironmentCount: 1,
        selectedEnvironmentCount: 1,
        connectedSelectedCount: 0,
        connectingSelectedCount: 0,
        hasQuotaContent: true,
        refreshing: false,
      }),
    ).toBe("ready");
  });
});

describe("pruneSelectedEnvironmentIds", () => {
  it("drops removed environments and falls back to null when empty or all remain", () => {
    const a = EnvironmentId.make("a");
    const b = EnvironmentId.make("b");
    const c = EnvironmentId.make("c");
    const available = new Set([a, b]);

    expect(pruneSelectedEnvironmentIds(null, available)).toBeNull();
    expect(pruneSelectedEnvironmentIds(new Set([a]), available)).toEqual(new Set([a]));
    expect(pruneSelectedEnvironmentIds(new Set([c]), available)).toBeNull();
    expect(pruneSelectedEnvironmentIds(new Set([a, b, c]), available)).toBeNull();
    expect(pruneSelectedEnvironmentIds(new Set([a, c]), available)).toEqual(new Set([a]));
  });
});

describe("selectMachinePill", () => {
  it("focuses one machine from All, toggles cleanly, and returns to All", () => {
    const a = EnvironmentId.make("a");
    const b = EnvironmentId.make("b");
    const c = EnvironmentId.make("c");
    const all = [a, b, c];

    expect(selectMachinePill(null, all, a)).toEqual(new Set([a]));
    expect(selectMachinePill(new Set([a]), all, a)).toBeNull();
    expect(selectMachinePill(new Set([a]), all, b)).toEqual(new Set([a, b]));
    expect(selectMachinePill(new Set([a, b]), all, c)).toBeNull();
  });
});
