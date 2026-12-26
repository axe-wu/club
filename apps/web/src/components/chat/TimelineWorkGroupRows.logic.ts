import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";

export interface ActiveRetryCountdown {
  readonly updatedAtMs: number;
  readonly retryDelayMs: number;
}

export function activeRetryCountdownWindow(
  item: OrchestrationV2TurnItem | undefined,
): ActiveRetryCountdown | null {
  if (
    item?.type !== "error" ||
    item.status !== "running" ||
    item.retry === undefined ||
    item.retry.retryDelayMs === null ||
    item.retry.retryDelayMs <= 0
  ) {
    return null;
  }
  return {
    updatedAtMs: DateTime.toEpochMillis(item.updatedAt),
    retryDelayMs: item.retry.retryDelayMs,
  };
}

export function formatWorkingTimerNow(startIso: string, environmentId: EnvironmentId): string {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs)) {
    return m(msg("{seconds}s", { seconds: 0 }));
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((toServerClock(environmentId, Date.now()) - startedAtMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return m(msg("{seconds}s", { seconds: elapsedSeconds }));
  }

  return formatDuration(elapsedSeconds * 1_000, m);
}

export function formatRetryCountdownNow(
  updatedAtMs: number,
  retryDelayMs: number,
  environmentId: EnvironmentId,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(updatedAtMs) || retryDelayMs <= 0) {
    return "";
  }
  const remainingMs = Math.max(0, updatedAtMs + retryDelayMs - toServerClock(environmentId, nowMs));
  if (remainingMs <= 0) {
    return "";
  }
  const seconds = Math.ceil(remainingMs / 1_000);
  return ` · ${m(msg("{seconds}s", { seconds }))}`;
}
