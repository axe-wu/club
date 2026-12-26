import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  announcesThreadOutcome,
  backgroundWorkHoldsCompletionAlert,
  createThreadNotificationGate,
  isClubRoomApprovalDockVisible,
  isUnexpectedInterruption,
  resolveThreadAttentionEntries,
  resolveThreadAttentionPresentationTarget,
  shouldShowFocusedInAppToast,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";

const monitor = { taskId: "tail", description: "Tail logs", kind: "monitor" } as const;
const devServer = { taskId: "dev", description: "Dev server", kind: "command" } as const;

describe("thread notification triggers", () => {
  it.each([
    ["a plain thread", undefined, true],
    ["an Agent DM", { kind: "dm" }, true],
    ["a task", { kind: "task" }, true],
    ["an Agent's turn in a group chat", { kind: "room", agentId: "a", hubRoomId: "r" }, false],
    [
      "a collaborating participant agent",
      { kind: "participant", agentId: "kobe", sourceThreadId: "task-1" },
      false,
    ],
    ["an implicit watch run", { kind: "watch", agentId: "a", scheduledTaskId: "s" }, false],
  ] as const)("%s announces its outcome: %s", (_case, club, announces) => {
    expect(announcesThreadOutcome({ club: club as never })).toBe(announces);
  });

  it("leaves a group task's Hub thread outcome to the Hub completion alert, like the push relay", () => {
    expect(
      announcesThreadOutcome({
        id: "club-hub:room-1:agent-1" as never,
        club: { kind: "task", agentId: "agent-1" } as never,
      }),
    ).toBe(false);
    expect(
      announcesThreadOutcome({ id: "local-task" as never, club: { kind: "task" } as never }),
    ).toBe(true);
  });

  it("holds a Club completion while any Monitor runs, like the push relay", () => {
    const tasks = [monitor];
    expect(
      backgroundWorkHoldsCompletionAlert({ club: { kind: "task" }, pendingBackgroundTasks: tasks }),
    ).toBe(true);
    // Plain threads keep treating a monitor as a possible dev server watchdog.
    expect(backgroundWorkHoldsCompletionAlert({ pendingBackgroundTasks: tasks })).toBe(false);
    expect(
      backgroundWorkHoldsCompletionAlert({
        club: { kind: "dm" },
        pendingBackgroundTasks: [devServer],
      }),
    ).toBe(false);
  });

  it("alerts an interruption only when the user did not stop the run", () => {
    expect(isUnexpectedInterruption({}, "interrupted")).toBe(true);
    expect(isUnexpectedInterruption({ latestRunStopRequested: true }, "interrupted")).toBe(false);
    expect(isUnexpectedInterruption({}, "completed")).toBe(false);
  });

  it("tracks distinct subagent approval requests separately and alerts each new request", () => {
    const envId = EnvironmentId.make("env-1");
    const participantId = ThreadId.make("participant-1");
    const subA = ThreadId.make("sub-a");
    const subB = ThreadId.make("sub-b");
    const runId = RunId.make("run-1");

    const makeChild = (
      id: ThreadId,
      reqId: string,
      kind: "command" | "user_input" = "command",
    ) => ({
      environmentId: envId,
      id,
      latestRun: { runId } as never,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make(reqId),
          kind,
          createdAt: "2026-01-01T00:00:00.000Z" as never,
        },
      },
    });

    const baseObs: ThreadNotificationObservation = {
      attention: null,
      requestId: null,
      attentionEntries: [],
      settled: false,
      completedAt: null,
      backgroundWake: false,
    };
    const entriesOne = resolveThreadAttentionEntries({
      environmentId: envId,
      rawThread: { id: participantId, pendingRuntimeRequest: null },
      thread: {
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: "approval",
        latestRun: { runId } as never,
      },
      status: "approval",
      announcesOutcome: false,
      childInputs: [makeChild(subA, "req-1")],
    });
    const entriesTwo = resolveThreadAttentionEntries({
      environmentId: envId,
      rawThread: { id: participantId, pendingRuntimeRequest: null },
      thread: {
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: "approval",
        latestRun: { runId } as never,
      },
      status: "approval",
      announcesOutcome: false,
      childInputs: [makeChild(subA, "req-1"), makeChild(subB, "req-2")],
    });
    const entriesRemaining = resolveThreadAttentionEntries({
      environmentId: envId,
      rawThread: { id: participantId, pendingRuntimeRequest: null },
      thread: {
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: "approval",
        latestRun: { runId } as never,
      },
      status: "approval",
      announcesOutcome: false,
      childInputs: [makeChild(subB, "req-2")],
    });

    const alerts: Array<string | undefined> = [];
    const gate = createThreadNotificationGate<ThreadId>((_key, _kind, attentionKey) => {
      alerts.push(attentionKey);
    });
    const opts = { archived: false, quiet: true, snoozed: false };
    const obsOne: ThreadNotificationObservation = {
      ...baseObs,
      attention: entriesOne[0]?.key ?? null,
      requestId: entriesOne[0]?.requestId ?? null,
      attentionEntries: entriesOne,
    };
    const obsTwo: ThreadNotificationObservation = {
      ...baseObs,
      attention: entriesTwo[0]?.key ?? null,
      requestId: entriesTwo[0]?.requestId ?? null,
      attentionEntries: entriesTwo,
    };
    const obsRemaining: ThreadNotificationObservation = {
      ...baseObs,
      attention: entriesRemaining[0]?.key ?? null,
      requestId: entriesRemaining[0]?.requestId ?? null,
      attentionEntries: entriesRemaining,
    };

    gate.observe(participantId, undefined, baseObs, opts);
    gate.observe(participantId, baseObs, obsOne, opts);
    gate.observe(participantId, obsOne, obsTwo, opts);
    gate.observe(participantId, obsTwo, obsRemaining, opts);

    expect(alerts).toEqual([
      `subagent:approval:${envId}:${subA}:req-1`,
      `subagent:approval:${envId}:${subB}:req-2`,
    ]);
  });

  it("alerts auth_refresh and matches card visibility & click target per request type", () => {
    const envId = EnvironmentId.make("env-1");
    const taskId = ThreadId.make("task-1");
    const participantId = ThreadId.make("participant-1");
    const subId = ThreadId.make("sub-1");
    const club = { kind: "participant" as const, agentId: "kobe", sourceThreadId: taskId };

    const authEntries = resolveThreadAttentionEntries({
      environmentId: envId,
      rawThread: {
        id: participantId,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-auth-1"),
          kind: "auth_refresh",
          createdAt: "2026-01-01T00:00:00.000Z" as never,
        },
      },
      thread: {
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: null,
        latestRun: null,
      },
      status: "auth_refresh",
      announcesOutcome: false,
      childInputs: [],
    });
    expect(authEntries).toMatchObject([
      { key: "auth_refresh:req-auth-1", requestId: "req-auth-1", status: "auth_refresh" },
    ]);

    // Participant auth_refresh opens participant's own thread (re-login banner is not on parent task).
    expect(
      resolveThreadAttentionPresentationTarget({
        environmentId: envId,
        threadId: participantId,
        club,
        kind: "input",
        status: "auth_refresh",
        entry: authEntries[0],
      }),
    ).toEqual({
      targetEnvironmentId: envId,
      targetThreadId: participantId,
      forceLocalThread: true,
      cardVisibleThreads: [{ environmentId: envId, threadId: participantId }],
    });

    // Participant subagent approval renders inline on the parent task, participant, and subagent threads.
    expect(
      resolveThreadAttentionPresentationTarget({
        environmentId: envId,
        threadId: participantId,
        club,
        kind: "input",
        status: "approval",
        entry: {
          key: `subagent:approval:${envId}:${subId}:req-1`,
          requestId: "req-1",
          status: "approval",
          requestEnvironmentId: envId,
          requestThreadId: subId,
          isSubagent: true,
        },
      }),
    ).toEqual({
      targetEnvironmentId: envId,
      targetThreadId: taskId,
      forceLocalThread: false,
      cardVisibleThreads: [
        { environmentId: envId, threadId: taskId },
        { environmentId: envId, threadId: participantId },
        { environmentId: envId, threadId: subId },
      ],
    });

    // Subagent user_input only renders on the subagent's own thread.
    expect(
      resolveThreadAttentionPresentationTarget({
        environmentId: envId,
        threadId: participantId,
        club,
        kind: "input",
        status: "input",
        entry: {
          key: `subagent:input:${envId}:${subId}:req-q`,
          requestId: "req-q",
          status: "input",
          requestEnvironmentId: envId,
          requestThreadId: subId,
          isSubagent: true,
        },
      }),
    ).toEqual({
      targetEnvironmentId: envId,
      targetThreadId: subId,
      forceLocalThread: true,
      cardVisibleThreads: [{ environmentId: envId, threadId: subId }],
    });
  });

  it("alerts immediately on running async confirm cards and merges short-window completion without losing long-turn completion", () => {
    const envId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("dm-1");
    const createdAtIso = "2026-12-17T11:55:07.000Z";
    const createdAtMs = Date.parse(createdAtIso);

    const entries = resolveThreadAttentionEntries({
      environmentId: envId,
      rawThread: {
        id: threadId,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("club-confirm:c-1:primary"),
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(createdAtIso),
          confirmId: "c-1",
          title: "批量验收 10 个任务？",
          runId: "run-fast" as never,
        },
      },
      thread: {
        hasPendingApprovals: false,
        hasPendingUserInput: true,
        pendingSubagentRequest: null,
        latestRun: { runId: "run-fast" as never, status: "running" } as never,
      },
      status: "input",
      announcesOutcome: true,
      childInputs: [],
    });
    expect(entries).toMatchObject([
      {
        key: "confirm:c-1",
        requestId: "c-1",
        status: "input",
        confirmId: "c-1",
        title: "批量验收 10 个任务？",
        confirmRunId: "run-fast",
        confirmCreatedAtMs: createdAtMs,
      },
    ]);

    const notified: Array<{ kind: string; attentionKey?: string }> = [];
    const gate = createThreadNotificationGate<ThreadId>((_key, kind, attentionKey) => {
      notified.push({ kind, ...(attentionKey !== undefined ? { attentionKey } : {}) });
    });
    const opts = { archived: false, quiet: false, snoozed: false };

    // 1) Initial sighting while running.
    const running = {
      attention: null,
      requestId: null,
      attentionEntries: [],
      settled: false,
      completedAt: null,
      latestRunId: "run-fast",
      confirmRun: null,
      backgroundWake: false,
    };
    gate.observe(threadId, undefined, running, opts);

    // 2) Confirm card arrives while run is still running -> fires immediately.
    const withConfirm = {
      attention: "confirm:c-1",
      requestId: "c-1",
      attentionEntries: [{ key: "confirm:c-1", requestId: "c-1" }],
      settled: false,
      completedAt: null,
      latestRunId: "run-fast",
      confirmRun: { runId: "run-fast", createdAtMs },
      backgroundWake: false,
    };
    gate.observe(threadId, running, withConfirm, opts);
    expect(notified).toEqual([{ kind: "input", attentionKey: "confirm:c-1" }]);

    // 3) Run completes 4s later while confirm card is pending, then user answers card 60s later ->
    //    must NOT fire a stale completion notification for run-fast.
    const answeredAfterFastRun = {
      attention: null,
      requestId: null,
      attentionEntries: [],
      settled: true,
      completedAt: createdAtMs + 4_000,
      latestRunId: "run-fast",
      confirmRun: null,
      backgroundWake: false,
    };
    gate.observe(threadId, withConfirm, answeredAfterFastRun, opts);
    expect(notified).toEqual([{ kind: "input", attentionKey: "confirm:c-1" }]);

    // 4) Long-running turn (>30s after confirm card) still notifies completion when settled.
    const slowConfirm = {
      attention: "confirm:c-2",
      requestId: "c-2",
      attentionEntries: [{ key: "confirm:c-2", requestId: "c-2" }],
      settled: false,
      completedAt: null,
      latestRunId: "run-slow",
      confirmRun: { runId: "run-slow", createdAtMs: createdAtMs + 100_000 },
      backgroundWake: false,
    };
    gate.observe(threadId, answeredAfterFastRun, slowConfirm, opts);
    const slowSettled = {
      attention: null,
      requestId: null,
      attentionEntries: [],
      settled: true,
      completedAt: createdAtMs + 100_000 + 90_000,
      latestRunId: "run-slow",
      confirmRun: null,
      backgroundWake: false,
    };
    gate.observe(threadId, slowConfirm, slowSettled, opts);
    expect(notified).toEqual([
      { kind: "input", attentionKey: "confirm:c-1" },
      { kind: "input", attentionKey: "confirm:c-2" },
      { kind: "completion" },
    ]);
  });

  it("shows focused in-app toast for blocking approvals even when inAppNotificationsEnabled is false", () => {
    // 默认配置（桌面通知开启、应用内通知关闭）：仅阻塞型权限审批/重登在前台聚焦时补位弹 Toast
    expect(
      shouldShowFocusedInAppToast({
        inAppNotificationsEnabled: false,
        hasDesktopNotifications: true,
        kind: "input",
        status: "approval",
      }),
    ).toBe(true);
    expect(
      shouldShowFocusedInAppToast({
        inAppNotificationsEnabled: false,
        hasDesktopNotifications: true,
        kind: "input",
        status: "auth_refresh",
      }),
    ).toBe(true);
    expect(
      shouldShowFocusedInAppToast({
        inAppNotificationsEnabled: false,
        hasDesktopNotifications: true,
        kind: "completion",
        status: "ready",
      }),
    ).toBe(false);
    expect(
      shouldShowFocusedInAppToast({
        inAppNotificationsEnabled: false,
        hasDesktopNotifications: false,
        kind: "input",
        status: "approval",
      }),
    ).toBe(false);

    // 所在群聊当前可见且无抽屉遮挡时，仅对底部审批栏实际承接的权限审批/重登去重，不误吞普通提问
    expect(
      isClubRoomApprovalDockVisible(
        { navigationMode: "messages", activeGroupId: "group-1", taskOpen: false },
        "group-1",
        { kind: "input", status: "approval" },
      ),
    ).toBe(true);
    expect(
      isClubRoomApprovalDockVisible(
        { navigationMode: "messages", activeGroupId: "group-1", taskOpen: false },
        "group-1",
        { kind: "input", status: "auth_refresh" },
      ),
    ).toBe(true);
    expect(
      isClubRoomApprovalDockVisible(
        { navigationMode: "messages", activeGroupId: "group-1", taskOpen: false },
        "group-1",
        { kind: "input", status: "input" },
      ),
    ).toBe(false);
    expect(
      isClubRoomApprovalDockVisible(
        { navigationMode: "messages", activeGroupId: "group-1", taskOpen: true },
        "group-1",
        { kind: "input", status: "approval" },
      ),
    ).toBe(false);
    expect(
      isClubRoomApprovalDockVisible(
        { navigationMode: "messages", activeGroupId: "group-2", taskOpen: false },
        "group-1",
        { kind: "input", status: "approval" },
      ),
    ).toBe(false);
    expect(
      isClubRoomApprovalDockVisible(
        { navigationMode: "tasks", activeGroupId: "group-1", taskOpen: false },
        "group-1",
        { kind: "input", status: "approval" },
      ),
    ).toBe(false);
  });
});
