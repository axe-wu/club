import type { EnvironmentId, ServerProviderUsageWindow } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  collectLimitPools,
  type LimitAccount,
  type LimitPool,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const QUOTA_LED_SEGMENTS = 20;

export type UsageQuotaTone = "ok" | "warn" | "danger";

export function toneForRemaining(remaining: number): UsageQuotaTone {
  if (remaining >= 50) return "ok";
  if (remaining >= 20) return "warn";
  return "danger";
}

export function litSegmentCount(remaining: number, totalSegments = QUOTA_LED_SEGMENTS): number {
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  const clamped = Math.min(100, remaining);
  return Math.max(1, Math.min(totalSegments, Math.round((clamped / 100) * totalSegments)));
}

export function formatCompactResetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): string | null {
  if (!window.resetsAt) return null;
  const resetsAt = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAt)) return null;
  if (resetsAt <= now) return "0M";
  const remainingMs = resetsAt - now;
  if (remainingMs < MINUTE) return "<1M";
  const days = Math.floor(remainingMs / DAY);
  const hours = Math.floor((remainingMs % DAY) / HOUR);
  const minutes = Math.floor((remainingMs % HOUR) / MINUTE);
  if (days > 0) return `${days}D${hours}H`;
  if (hours > 0) return `${hours}H${minutes}M`;
  return `${Math.max(1, minutes)}M`;
}

const WINDOW_LABEL_EXACT: Readonly<Record<string, string>> = {
  "5-hour": msg("5-hour window"),
  "5-hour limit": msg("5-hour window"),
  "5h": msg("5-hour window"),
  Session: msg("5-hour window"),
  "Session limit": msg("5-hour window"),
  Weekly: msg("Weekly quota"),
  "Weekly limit": msg("Weekly quota"),
  "7-day": msg("Weekly quota"),
  "7-day limit": msg("Weekly quota"),
  Monthly: msg("Monthly quota"),
  "Monthly limit": msg("Monthly quota"),
  Overall: msg("Overall quota"),
  "Cursor Models": msg("Cursor models"),
  "Other Models": msg("Third-party models"),
  "All models": msg("All models"),
  "Sonnet only": msg("Sonnet only"),
  "Opus only": msg("Opus only"),
  Sonnet: "Sonnet",
  Opus: "Opus",
  "Extra usage": msg("Extra usage"),
};

/** Maps provider-supplied English window labels to localized display labels without truncating. */
export function translateWindowLabel(label: string, resolve: MessageResolver): string {
  const trimmed = label.trim();
  const exact = WINDOW_LABEL_EXACT[trimmed];
  if (exact) return resolve(exact);
  return trimmed
    .replace(/\b5-hour\b/gi, resolve(msg("5-hour", { $context: "usage window length prefix" })))
    .replace(/\bWeekly\b/gi, resolve(msg("Weekly", { $context: "usage window prefix" })))
    .replace(/\bMonthly\b/gi, resolve(msg("Monthly", { $context: "usage window prefix" })))
    .replace(/\bSession\b/gi, resolve(msg("Session", { $context: "usage window prefix" })))
    .replace(/\bAll models\b/gi, resolve(msg("All models")));
}

export interface DisplayLimitPool extends LimitPool {
  readonly poolKey: string;
  readonly account: LimitAccount;
  readonly accountTitle: string;
  readonly splitIndex?: number;
  readonly splitTotal?: number;
}

export function accountRuntimeTitle(
  account: LimitAccount,
  splitIndex?: number,
  splitTotal?: number,
): string {
  const baseLabel = providerClients.get(account.driver)?.label ?? String(account.driver);
  if (account.displayName?.trim()) return account.displayName.trim();
  if (splitTotal !== undefined && splitTotal > 1 && splitIndex !== undefined) {
    return `${baseLabel} #${splitIndex}`;
  }
  return baseLabel;
}

/**
 * Expands multi-account drivers into individual runtime cards so each instance or account
 * shows its own clear quota bars and reset credits without ambiguous pooling.
 */
export function expandMultiAccountPools(
  pools: readonly LimitPool[],
  now: number,
): readonly DisplayLimitPool[] {
  return pools.flatMap((pool): readonly DisplayLimitPool[] => {
    const firstAccount = pool.accounts[0];
    if (!firstAccount) return [];
    if (pool.accounts.length === 1) {
      return [
        {
          ...pool,
          poolKey: `${pool.driver}:${firstAccount.key}`,
          account: firstAccount,
          accountTitle: accountRuntimeTitle(firstAccount),
        },
      ];
    }
    const ordered = [...pool.accounts].sort((left, right) =>
      (left.displayName ?? left.email ?? left.key).localeCompare(
        right.displayName ?? right.email ?? right.key,
        undefined,
        { numeric: true },
      ),
    );
    return ordered.flatMap((account, index): readonly DisplayLimitPool[] => {
      const singlePool = collectLimitPools([account], now)[0];
      if (!singlePool) return [];
      const splitIndex = index + 1;
      return [
        {
          ...singlePool,
          poolKey: `${pool.driver}:${account.key}`,
          account,
          accountTitle: accountRuntimeTitle(account, splitIndex, ordered.length),
          splitIndex,
          splitTotal: ordered.length,
        },
      ];
    });
  });
}

export interface ResetCreditConfirmCopy {
  readonly title: string;
  readonly message: string;
  readonly confirmText: string;
  readonly cancelText: string;
}

export function buildResetCreditConfirmCopy(input: {
  readonly runtimeLabel?: string | undefined;
  readonly choice: ResetCreditChoice;
  readonly resolve: MessageResolver;
}): ResetCreditConfirmCopy {
  const { runtimeLabel, choice, resolve } = input;
  const available = Math.max(0, choice.availableCount);
  const remainingAfter = Math.max(0, available - 1);
  const target = runtimeLabel?.trim();
  const title = target
    ? resolve(msg("Use reset credit for {runtime}?", { runtime: target }))
    : resolve(msg("Use a reset credit?"));
  const countLine = resolve(
    msg("This will consume 1 reset credit ({available} available, {remainingAfter} left after).", {
      available,
      remainingAfter,
    }),
  );
  const message = `${countLine}\n\n${choice.confirmDescription}`;
  return {
    title,
    message,
    confirmText: resolve(msg("Use 1 credit")),
    cancelText: resolve(msg("Cancel")),
  };
}

export type QuotaEmptyStateKind =
  | "no-environments"
  | "none-selected"
  | "connecting"
  | "all-offline"
  | "loading"
  | "no-quota"
  | "ready";

export function resolveQuotaEmptyState(input: {
  readonly totalEnvironmentCount: number;
  readonly selectedEnvironmentCount: number;
  readonly connectedSelectedCount: number;
  readonly connectingSelectedCount: number;
  readonly hasQuotaContent: boolean;
  readonly refreshing: boolean;
}): QuotaEmptyStateKind {
  if (input.hasQuotaContent) return "ready";
  if (input.totalEnvironmentCount === 0) return "no-environments";
  if (input.selectedEnvironmentCount === 0) return "none-selected";
  if (input.connectedSelectedCount === 0) {
    return input.connectingSelectedCount > 0 ? "connecting" : "all-offline";
  }
  if (input.refreshing) return "loading";
  return "no-quota";
}

/** Drops removed machine ids from the local filter; restores null (All) if nothing remains valid. */
export function pruneSelectedEnvironmentIds(
  selected: ReadonlySet<EnvironmentId> | null,
  availableIds: ReadonlySet<EnvironmentId>,
): ReadonlySet<EnvironmentId> | null {
  if (selected === null || availableIds.size === 0) return selected;
  let changed = false;
  const next = new Set<EnvironmentId>();
  for (const id of selected) {
    if (availableIds.has(id)) {
      next.add(id);
    } else {
      changed = true;
    }
  }
  if (!changed) return selected;
  return next.size === 0 || next.size === availableIds.size ? null : next;
}

/**
 * Handles tapping a machine pill in the horizontal switcher:
 * - From "All" (null), focuses that single machine.
 * - Tapping the sole active machine returns to "All".
 * - Otherwise toggles membership and collapses back to "All" when every machine is active.
 */
export function selectMachinePill(
  selected: ReadonlySet<EnvironmentId> | null,
  availableIds: readonly EnvironmentId[],
  toggledId: EnvironmentId,
): ReadonlySet<EnvironmentId> | null {
  if (!availableIds.includes(toggledId)) return selected;
  if (selected === null) {
    return availableIds.length <= 1 ? null : new Set([toggledId]);
  }
  if (selected.size === 1 && selected.has(toggledId)) {
    return null;
  }
  const next = new Set(selected);
  if (next.has(toggledId)) next.delete(toggledId);
  else next.add(toggledId);
  if (next.size === 0 || availableIds.every((id) => next.has(id))) {
    return null;
  }
  return next;
}
