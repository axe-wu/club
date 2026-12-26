import type { OrchestrationV2ProviderFailure, ServerProvider } from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

/**
 * 瞬时限流（RPM/TPM）通常在数秒到 1~2 分钟内恢复；超过 5 分钟的重置窗口视为周期性额度耗尽（Hit Limit）。
 */
export const HARD_USAGE_LIMIT_RESET_THRESHOLD_MS = 5 * 60 * 1000;

const HARD_QUOTA_FAILURE_CODES: ReadonlySet<string> = new Set([
  "QUOTA_EXHAUSTED",
  "usageLimitExceeded",
  "blocking_limit",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
]);

export function isHardUsageLimitFailure(input: {
  readonly failure: Pick<OrchestrationV2ProviderFailure, "class" | "code" | "resetAt"> | null;
  readonly provider?: ServerProvider | undefined;
  readonly model?: string | undefined;
  readonly nowMs: number;
}): boolean {
  const { failure, provider, model, nowMs } = input;
  if (failure === null || failure.class !== "usage_limit") {
    return false;
  }

  if (failure.resetAt) {
    const resetMs = Date.parse(failure.resetAt);
    if (Number.isFinite(resetMs) && resetMs - nowMs >= HARD_USAGE_LIMIT_RESET_THRESHOLD_MS) {
      return true;
    }
  }

  if (failure.code && HARD_QUOTA_FAILURE_CODES.has(failure.code)) {
    return true;
  }

  if (provider !== undefined && exhaustedUsageWindow(provider, nowMs, model) !== undefined) {
    return true;
  }

  return false;
}
