import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  isHiddenPreStartTurnItem,
  isSessionOpenFailure,
  recoverProviderBeforeSessionRetry,
  workspacePreparationRetryRunIds,
} from "./turnItemPresentation.ts";

function command(input: string): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-08-03T00:00:00.000Z");
  return {
    id: TurnItemId.make("item-command"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: "Workspace ready",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input,
    output: "Workspace preparation completed.",
    exitCode: 0,
  };
}

function preparationFailure(
  status: OrchestrationV2TurnItem["status"],
  code: string | null = ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
): OrchestrationV2TurnItem {
  const {
    input: _input,
    output: _output,
    exitCode: _exitCode,
    ...base
  } = command("") as Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;
  return {
    ...base,
    id: TurnItemId.make("item-error"),
    status,
    title: "Workspace preparation failed",
    type: "error",
    failure: { class: "validation_error", message: "fetch failed", code, retryable: false },
  };
}

const worktree = { type: "worktree", baseRef: "main" } as const;
function run(
  status: OrchestrationV2Run["status"],
  workspacePreparation?: typeof worktree,
): Pick<OrchestrationV2Run, "id" | "status" | "workspacePreparation"> {
  return {
    id: RunId.make("run-1"),
    status,
    ...(workspacePreparation === undefined ? {} : { workspacePreparation }),
  };
}

describe("isHiddenPreStartTurnItem", () => {
  it("hides a preparation failure only once a retry cancelled it", () => {
    expect(isHiddenPreStartTurnItem(preparationFailure("failed"))).toBe(false);
    expect(isHiddenPreStartTurnItem(preparationFailure("cancelled"))).toBe(true);
    expect(isHiddenPreStartTurnItem(preparationFailure("cancelled", null))).toBe(false);
  });
});

it("recognizes a stored session open failure only for its own run", () => {
  const item = preparationFailure("failed", null);
  if (item.type !== "error") throw new Error("Expected a failure");
  const legacy = {
    ...item,
    runId: RunId.make("run:1"),
    id: TurnItemId.make("turn-item:run:run%3A1:signal:provider-session-open-failure"),
  };
  expect(isSessionOpenFailure(legacy)).toBe(true);
  expect(isSessionOpenFailure({ ...legacy, runId: RunId.make("run:2") })).toBe(false);
});

it("routes directly to sign-in when refresh discovers revoked credentials", async () => {
  const instanceId = ProviderInstanceId.make("antigravity");
  const warning = {
    instanceId,
    status: "warning" as const,
    auth: { status: "authenticated" as const },
  };
  const expired = {
    instanceId,
    status: "warning" as const,
    auth: { status: "unauthenticated" as const },
  };
  const ready = {
    instanceId,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
  };
  const signedIn: ProviderInstanceId[] = [];
  expect(
    await recoverProviderBeforeSessionRetry({
      provider: warning,
      refresh: async () => ({ ok: false }),
      readLatestProvider: () => expired,
      signIn: (id) => signedIn.push(id),
    }),
  ).toBe(false);
  expect(signedIn).toEqual([instanceId]);

  expect(
    await recoverProviderBeforeSessionRetry({
      provider: warning,
      refresh: async () => ({ ok: true, provider: ready }),
      signIn: (id) => signedIn.push(id),
    }),
  ).toBe(true);
  expect(signedIn).toEqual([instanceId]);
});

describe("workspacePreparationRetryRunIds", () => {
  it("offers a retry while the run still ends in its failed preparation", () => {
    const failure = [preparationFailure("failed")];
    expect([...workspacePreparationRetryRunIds([run("failed", worktree)], failure)]).toEqual([
      RunId.make("run-1"),
    ]);
    expect(workspacePreparationRetryRunIds([run("preparing", worktree)], failure).size).toBe(0);
    expect(workspacePreparationRetryRunIds([run("failed")], failure).size).toBe(0);
    expect(
      workspacePreparationRetryRunIds(
        [run("failed", worktree)],
        [preparationFailure("failed", "provider_crashed")],
      ).size,
    ).toBe(0);
  });
});
