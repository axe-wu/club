import {
  PROVIDER_SESSION_OPEN_FAILURE_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";

import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
const RAW_SESSION_OPEN_FAILURE_PATTERN = /^Failed to open .*session /i;

// Older servers only persisted the run signal in the item's deterministic id.
export function isSessionOpenFailure(item: Extract<OrchestrationV2TurnItem, { type: "error" }>) {
  return (
    item.failure.code === PROVIDER_SESSION_OPEN_FAILURE_CODE ||
    (item.runId !== null &&
      item.id ===
        `turn-item:run:${encodeURIComponent(item.runId)}:signal:${PROVIDER_SESSION_OPEN_FAILURE_CODE}`)
  );
}

export function isRawSessionOpenFailureMessage(message: string): boolean {
  return RAW_SESSION_OPEN_FAILURE_PATTERN.test(message);
}

export function isHiddenPreStartTurnItem(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.type === "error" &&
      item.status === "cancelled" &&
      (item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE ||
        isSessionOpenFailure(item)))
  );
}

type RecoverableProvider = Pick<ServerProvider, "instanceId" | "status" | "auth">;

export async function recoverProviderBeforeSessionRetry(input: {
  readonly provider: RecoverableProvider | undefined;
  readonly refresh: (instanceId: ProviderInstanceId) => Promise<{
    readonly ok: boolean;
    readonly provider?: RecoverableProvider | undefined;
    readonly requiresSignIn?: boolean | undefined;
  }>;
  readonly readLatestProvider?: () => RecoverableProvider | undefined;
  readonly signIn: (instanceId: ProviderInstanceId) => void;
}): Promise<boolean> {
  const { provider } = input;
  if (!provider) return true;
  if (provider.auth.status === "unauthenticated") {
    input.signIn(provider.instanceId);
    return false;
  }
  if (provider.status !== "ready") {
    const refreshed = await input.refresh(provider.instanceId);
    const latest = refreshed.provider ?? input.readLatestProvider?.();
    if (refreshed.requiresSignIn || latest?.auth.status === "unauthenticated") {
      input.signIn(provider.instanceId);
      return false;
    }
    if (!refreshed.ok) return false;
    if (latest && latest.status !== "ready") return false;
  }
  return true;
}

export function retryableSessionRun(
  projection: Pick<ThreadStructure, "runs" | "turnItems"> | null | undefined,
) {
  if (!projection) return;
  const run = latestExecutedRun(projection.runs);
  if (run?.status !== "failed" || run.startedAt !== null) return;
  return projection.turnItems.some(
    (item) =>
      item.type === "error" &&
      item.status === "failed" &&
      item.runId === run.id &&
      isSessionOpenFailure(item),
  )
    ? run
    : undefined;
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "workspacePreparation">>,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const failedRuns = new Set(
    runs.flatMap((run) =>
      run.status === "failed" && run.workspacePreparation !== undefined ? [run.id] : [],
    ),
  );
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (failedRuns.size === 0) return retryable;
  for (const item of items) {
    if (
      item.type === "error" &&
      item.status === "failed" &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
      item.runId !== null &&
      failedRuns.has(item.runId)
    )
      retryable.add(item.runId);
  }
  return retryable;
}
