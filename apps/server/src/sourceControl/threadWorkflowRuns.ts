import type { ThreadWorkflowRunKey, ThreadWorkflowRunWatch } from "@t3tools/contracts";

export function normalizeThreadWorkflowRunKey(key: ThreadWorkflowRunKey): ThreadWorkflowRunKey {
  return {
    host: key.host.trim().toLowerCase(),
    repository: key.repository.trim().toLowerCase(),
    runId: key.runId,
  };
}

export function threadWorkflowRunKeyOf(key: ThreadWorkflowRunKey): string {
  const normalized = normalizeThreadWorkflowRunKey(key);
  return `${normalized.host}/${normalized.repository}#${normalized.runId}`;
}

export function threadWorkflowRunKeysEqual(
  left: ThreadWorkflowRunKey,
  right: ThreadWorkflowRunKey,
): boolean {
  return threadWorkflowRunKeyOf(left) === threadWorkflowRunKeyOf(right);
}

export function threadWorkflowRunsOf(thread: {
  readonly workflowRuns?: ReadonlyArray<ThreadWorkflowRunWatch> | undefined;
}): ReadonlyArray<ThreadWorkflowRunWatch> {
  return thread.workflowRuns ?? [];
}
