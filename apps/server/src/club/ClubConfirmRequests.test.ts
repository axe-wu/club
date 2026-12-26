import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ClubAgent,
  type ClubToolHostAction,
  type ClubToolHostResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ClubConfirmRequests,
  formatLocalTaskFinishPresentation,
  makeLayer,
  type ClubConfirmLocalTaskFinishItem,
} from "./ClubConfirmRequests.ts";
import * as ClubLoadBalancer from "./ClubLoadBalancer.ts";
import * as ClubOutreach from "./outreach/ClubOutreach.ts";
import { buildOutreachForm } from "./outreach/OutreachForm.ts";

type ConfirmItem = Extract<OrchestrationV2TurnItem, { readonly type: "club_confirm_request" }>;

const agentSeed = (name: string): ClubAgent => ({
  name,
  description: name,
  defaultProjectId: null,
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  },
});

function createHarness(options?: {
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>>;
  readonly onHubAction?: (action: ClubToolHostAction) => ClubToolHostResult;
  readonly ttl?: Duration.Input;
  readonly outreachStart?: ClubOutreach.ClubOutreachShape["start"];
}) {
  const now = DateTime.makeUnsafe("2026-11-27T08:00:00.000Z");
  const nodeId = NodeId.make("node:root");
  const threadMap = new Map<ThreadId, OrchestrationV2ThreadShell>(
    (options?.threads ?? []).map((t) => [t.id, t]),
  );
  const itemsByThread = new Map<ThreadId, Map<string, ConfirmItem>>();
  const runStatusByThread = new Map<ThreadId, Map<RunId, string>>();
  const executedCommands: Array<OrchestrationV2ServerCommand> = [];
  const taskCommands: Array<{ readonly type: string; readonly threadId: ThreadId }> = [];
  const hubActions: Array<ClubToolHostAction> = [];

  const getThreadItems = (threadId: ThreadId) => {
    let map = itemsByThread.get(threadId);
    if (!map) {
      map = new Map();
      itemsByThread.set(threadId, map);
    }
    return map;
  };

  const setRunStatus = (threadId: ThreadId, runId: RunId, status: string) => {
    let map = runStatusByThread.get(threadId);
    if (!map) {
      map = new Map();
      runStatusByThread.set(threadId, map);
    }
    map.set(runId, status);
  };

  const dispatch = (command: OrchestrationV2ServerCommand) =>
    Effect.sync(() => {
      executedCommands.push(command);
      if (command.type === "club_confirm_request.record") {
        const map = getThreadItems(command.threadId);
        const existing = map.get(command.turnItemId);
        const isFailedRecovery =
          existing?.confirmStatus === "failed" &&
          existing.actions !== undefined &&
          existing.actions.length > 0 &&
          (command.confirmStatus === "executing" || command.confirmStatus === "executed");
        const isTerminal =
          existing !== undefined &&
          !isFailedRecovery &&
          existing.confirmStatus !== "pending" &&
          existing.confirmStatus !== "executing";
        if (!isTerminal) {
          map.set(command.turnItemId, {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId: command.nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? map.size + 1,
            status:
              command.confirmStatus === "pending"
                ? "waiting"
                : command.confirmStatus === "executing"
                  ? "running"
                  : command.confirmStatus === "executed" || command.confirmStatus === "approved"
                    ? "completed"
                    : command.confirmStatus === "failed"
                      ? "failed"
                      : "cancelled",
            title: command.title,
            startedAt: existing?.startedAt ?? now,
            completedAt:
              command.confirmStatus === "pending" || command.confirmStatus === "executing"
                ? null
                : now,
            updatedAt: now,
            type: "club_confirm_request",
            detail: command.detail,
            confirmStatus: command.confirmStatus,
            ...(command.answeredFrom === undefined ? {} : { answeredFrom: command.answeredFrom }),
            ...(command.confirmId === undefined ? {} : { confirmId: command.confirmId }),
            ...(command.sourceThreadId === undefined
              ? {}
              : { sourceThreadId: command.sourceThreadId }),
            ...(command.sourceThreadTitle === undefined
              ? {}
              : { sourceThreadTitle: command.sourceThreadTitle }),
            ...(command.sourceTaskNumber === undefined
              ? {}
              : { sourceTaskNumber: command.sourceTaskNumber }),
            ...(command.sourceAgentId === undefined
              ? {}
              : { sourceAgentId: command.sourceAgentId }),
            ...(command.actions === undefined ? {} : { actions: command.actions }),
            ...(command.outreachForm === undefined ? {} : { outreachForm: command.outreachForm }),
            ...(command.sourceAgentName === undefined
              ? {}
              : { sourceAgentName: command.sourceAgentName }),
            ...(command.batchItems === undefined ? {} : { batchItems: command.batchItems }),
            ...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }),
            ...(command.resultSummary === undefined
              ? {}
              : { resultSummary: command.resultSummary }),
            ...(command.failure === undefined ? {} : { failure: command.failure }),
          });
        }
        return {
          commandId: command.commandId,
          sequence: executedCommands.length,
          deduplicated: false,
          storedEvents: [],
        };
      }
      if (command.type === "thread.metadata.update") {
        const current = threadMap.get(command.threadId);
        if (current && command.club !== undefined) {
          const updated: OrchestrationV2ThreadShell = {
            ...current,
            club: command.club,
          };
          threadMap.set(command.threadId, updated);
          return {
            commandId: command.commandId,
            sequence: executedCommands.length,
            deduplicated: false,
            storedEvents: [
              {
                event: {
                  type: "thread.metadata-updated" as const,
                  payload: { title: updated.title, club: command.club },
                },
              },
            ],
          };
        }
      }
      return {
        commandId: command.commandId,
        sequence: executedCommands.length,
        deduplicated: false,
        storedEvents: [],
      };
    });

  const clubTaskCommand: ThreadManagement.ThreadManagementServiceShape["clubTaskCommand"] = (
    command,
  ) =>
    Effect.sync(() => {
      taskCommands.push({ type: command.type, threadId: command.threadId });
      const current = threadMap.get(command.threadId);
      if (current) {
        if (command.type === "thread.settle") {
          threadMap.set(command.threadId, { ...current, settledOverride: "settled" });
        } else if (command.type === "thread.archive") {
          threadMap.set(command.threadId, { ...current, archivedAt: now });
        }
      }
      return {
        commandId: command.commandId,
        sequence: taskCommands.length,
        deduplicated: false,
        storedEvents: [],
      } as never;
    });

  const buildBaseDeps = (sqlLayer: Layer.Layer<SqlClient.SqlClient>) =>
    Layer.mergeAll(
      NodeCrypto.layer,
      sqlLayer,
      ServerSettings.layerTest({
        clubAgents: options?.clubAgents ?? {
          boss: agentSeed("总管"),
          kobe: agentSeed("Kobe"),
          ajiang: agentSeed("A酱"),
        },
      }),
      Layer.mock(DesktopBrowserChannel.DesktopBrowserChannel)({
        available: true,
        isShown: () => false,
        loadFailure: () => undefined,
        requestClubAction: (action) =>
          Effect.sync(() => {
            hubActions.push(action);
            if (options?.onHubAction) return options.onHubAction(action);
            if (action.kind === "handoff_dm_task") return { status: "approved" as const };
            return { status: "hub_result" as const, data: { ok: true } };
          }),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.sync(() => threadMap.get(id) ?? null),
        getShellSnapshot: () =>
          Effect.sync(() => ({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [...threadMap.values()].filter((t) => t.archivedAt === null),
            archivedThreads: [...threadMap.values()].filter((t) => t.archivedAt !== null),
          })),
        getThreadRecords: (threadId) =>
          Effect.sync(() => {
            const shell = threadMap.get(threadId) ?? liveThreadShell(threadId);
            const runsMap = runStatusByThread.get(threadId) ?? new Map<RunId, string>();
            return {
              thread: shell,
              runs: [...runsMap.entries()].map(([id, status]) => ({
                id,
                rootNodeId: nodeId,
                status,
              })),
              turnItems: [...getThreadItems(threadId).values()],
            } as never;
          }),
        dispatch: dispatch as never,
        clubTaskCommand,
      }),
      options?.outreachStart === undefined
        ? Layer.empty
        : Layer.mock(ClubOutreach.ClubOutreach)({
            bindHub: () => {},
            clearHub: () => {},
            start: options.outreachStart,
          }),
    );

  const buildServiceLayer = (sqlLayer: Layer.Layer<SqlClient.SqlClient>) =>
    makeLayer(options?.ttl === undefined ? undefined : { defaultTtl: options.ttl }).pipe(
      Layer.provide(buildBaseDeps(sqlLayer)),
    );

  return {
    threadMap,
    itemsByThread,
    getThreadItems,
    setRunStatus,
    executedCommands,
    taskCommands,
    hubActions,
    buildServiceLayer,
  };
}

describe("ClubConfirmRequests (async persisted + direct execution)", () => {
  it.effect(
    "异步 enqueue 立即返回 pending 不阻塞，服务端重启且原轮次结束后点确认仍可幂等直执，二次点击被拒",
    () =>
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:boss");
        const runId = RunId.make("run:1");
        const dmShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(dmId),
          title: "总管",
          club: { kind: "dm", agentId: "boss" },
        };
        const harness = createHarness({ threads: [dmShell] });
        harness.setRunStatus(dmId, runId, "running");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sql);

          // 第一阶段：在进程实例 1 登记确认卡（立即返回 pending，不阻塞）。
          const queued = yield* Effect.gen(function* () {
            const service = yield* ClubConfirmRequests;
            return yield* service.enqueue({
              threadId: dmId,
              runId,
              agentId: "boss",
              title: "添加群成员？",
              detail: "群：发版群\n邀请人员：小王",
              idempotencyKey: "add-members-1",
              payload: {
                kind: "group_add_members",
                agentId: "boss",
                roomId: "group-release",
                groupLabel: "发版群",
                members: [{ actorKind: "user", actorId: "u-wang" }],
              },
            });
          }).pipe(Effect.provide(harness.buildServiceLayer(sharedSqlLayer)));

          assert.equal(queued.status, "pending");
          assert.equal(harness.hubActions.length, 0);
          assert.equal(
            harness.getThreadItems(dmId).get(queued.turnItemId)?.confirmStatus,
            "pending",
          );

          // 模拟原轮次已结束 + 服务端完全重启（全新 ClubConfirmRequests 实例，共用同一 SQLite）。
          harness.setRunStatus(dmId, runId, "completed");

          yield* Effect.gen(function* () {
            const restarted = yield* ClubConfirmRequests;

            // 非 Owner 越权点击被拒，卡片保持 pending 且未执行。
            const forbidden = yield* restarted
              .answer({
                threadId: dmId,
                turnItemId: queued.turnItemId,
                decision: "approve",
                answeredFrom: "web",
                ownerAuthorized: false,
              })
              .pipe(Effect.flip);
            assert.equal(forbidden.code, "forbidden");
            assert.equal(harness.hubActions.length, 0);
            assert.equal(
              harness.getThreadItems(dmId).get(queued.turnItemId)?.confirmStatus,
              "pending",
            );

            // Owner 在手机端点击同意 -> 服务端直接执行并落库 executed。
            yield* restarted.answer({
              threadId: dmId,
              turnItemId: queued.turnItemId,
              decision: "approve",
              answeredFrom: "mobile",
              ownerAuthorized: true,
            });
            assert.equal(harness.hubActions.length, 1);
            const settled = harness.getThreadItems(dmId).get(queued.turnItemId);
            assert.equal(settled?.confirmStatus, "executed");
            assert.equal(settled?.answeredFrom, "mobile");

            // 桌面端重复点击被幂等拒绝，不会二次执行。
            const duplicate = yield* restarted
              .answer({
                threadId: dmId,
                turnItemId: queued.turnItemId,
                decision: "approve",
                answeredFrom: "desktop",
                ownerAuthorized: true,
              })
              .pipe(Effect.flip);
            assert.equal(duplicate.code, "already_answered");
            assert.equal(harness.hubActions.length, 1);
          }).pipe(Effect.provide(harness.buildServiceLayer(sharedSqlLayer)));
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));
      }),
  );

  it.effect(
    "批量任务收尾支持同轮次自动合并为一张卡，确认后跳过已关任务并校验跨 Agent 权限漂移",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:club");
        const dmBossId = ThreadId.make("dm:boss");
        const dmKobeId = ThreadId.make("dm:kobe");
        const runId = RunId.make("run:batch");

        const dmBoss: OrchestrationV2ThreadShell = {
          ...liveThreadShell(dmBossId),
          projectId,
          title: "总管",
          club: { kind: "dm", agentId: "boss" },
        };
        const dmKobe: OrchestrationV2ThreadShell = {
          ...liveThreadShell(dmKobeId),
          projectId,
          title: "Kobe",
          club: { kind: "dm", agentId: "kobe" },
        };
        const task127: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("task:127")),
          projectId,
          taskNumber: 127,
          title: "修复登录态",
          club: { kind: "task", agentId: "kobe", sourceThreadId: dmKobeId },
        };
        const task128: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("task:128")),
          projectId,
          taskNumber: 128,
          title: "发布灰度",
          club: { kind: "task", agentId: "boss", sourceThreadId: dmBossId },
        };
        const task129: OrchestrationV2ThreadShell = {
          ...liveThreadShell(ThreadId.make("task:129")),
          projectId,
          taskNumber: 129,
          title: "更新公告",
          club: { kind: "task", agentId: "kobe", sourceThreadId: dmKobeId },
        };

        const harness = createHarness({
          threads: [dmBoss, dmKobe, task127, task128, task129],
        });
        harness.setRunStatus(dmBossId, runId, "running");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sql);

          yield* Effect.gen(function* () {
            const service = yield* ClubConfirmRequests;
            const makeItem = (
              shell: OrchestrationV2ThreadShell,
              peer: boolean,
              ownerName: string,
            ): ClubConfirmLocalTaskFinishItem => ({
              threadId: shell.id,
              projectId: shell.projectId,
              taskNumber: shell.taskNumber!,
              title: shell.title,
              ...(shell.club?.agentId === undefined ? {} : { ownerAgentId: shell.club.agentId }),
              ownerAgentName: ownerName,
              peer,
              alreadyCompleted: false,
              currentStateLabel: "待处理",
            });

            const firstItems = [makeItem(task127, true, "Kobe"), makeItem(task128, false, "总管")];
            const firstPres = formatLocalTaskFinishPresentation("complete", firstItems);
            const first = yield* service.enqueue({
              threadId: dmBossId,
              runId,
              agentId: "boss",
              title: firstPres.title,
              detail: firstPres.detail,
              idempotencyKey: "batch-1",
              batchItems: firstPres.batchItems,
              payload: {
                kind: "task_finish_local",
                action: "complete",
                callerAgentId: "boss",
                callerThreadId: dmBossId,
                callerRuntimeMode: DEFAULT_RUNTIME_MODE,
                callerInteractionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                items: firstItems,
              },
            });

            // 同一轮次再次登记后续任务时自动合并到同一张批量确认卡。
            const secondItems = [makeItem(task129, true, "Kobe")];
            const secondPres = formatLocalTaskFinishPresentation("complete", secondItems);
            const merged = yield* service.enqueue({
              threadId: dmBossId,
              runId,
              agentId: "boss",
              title: secondPres.title,
              detail: secondPres.detail,
              idempotencyKey: "batch-2",
              batchItems: secondPres.batchItems,
              payload: {
                kind: "task_finish_local",
                action: "complete",
                callerAgentId: "boss",
                callerThreadId: dmBossId,
                callerRuntimeMode: DEFAULT_RUNTIME_MODE,
                callerInteractionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                items: secondItems,
              },
            });

            assert.equal(merged.confirmId, first.confirmId);
            assert.equal(merged.merged, true);
            const pendingCard = harness.getThreadItems(dmBossId).get(first.turnItemId);
            assert.equal(pendingCard?.batchItems?.length, 3);
            assert.include(pendingCard?.title ?? "", "3 个任务");

            // 模拟点击前任务二已被用户手动完成，批量执行应幂等跳过已关项并只派发未关项。
            harness.threadMap.set(task128.id, { ...task128, settledOverride: "settled" });

            yield* service.answer({
              threadId: dmBossId,
              turnItemId: first.turnItemId,
              decision: "approve",
              answeredFrom: "desktop",
              ownerAuthorized: true,
            });

            assert.deepStrictEqual(harness.taskCommands, [
              { type: "thread.settle", threadId: task127.id },
              { type: "thread.settle", threadId: task129.id },
            ]);
            const doneCard = harness.getThreadItems(dmBossId).get(first.turnItemId);
            assert.equal(doneCard?.confirmStatus, "executed");
            assert.include(doneCard?.resultSummary ?? "", "已验收 2 项");
            assert.include(doneCard?.resultSummary ?? "", "跳过 1 项");
            assert.deepStrictEqual(
              doneCard?.batchItems?.map((b) => b.resultStatus),
              ["executed", "skipped", "executed"],
            );

            // 跨 Agent 权限漂移校验：确认期间任务被移交给无关 Agent 或归档异常时拒绝执行并记录 failed。
            const driftTask: OrchestrationV2ThreadShell = {
              ...liveThreadShell(ThreadId.make("task:130")),
              projectId,
              taskNumber: 130,
              title: "跨 Agent 任务",
              club: { kind: "task", agentId: "kobe", sourceThreadId: dmKobeId },
            };
            harness.threadMap.set(driftTask.id, driftTask);
            const driftItems = [makeItem(driftTask, true, "Kobe")];
            const driftPres = formatLocalTaskFinishPresentation("complete", driftItems);
            const driftRunId = RunId.make("run:drift");
            harness.setRunStatus(dmBossId, driftRunId, "running");
            const driftCard = yield* service.enqueue({
              threadId: dmBossId,
              runId: driftRunId,
              agentId: "boss",
              title: driftPres.title,
              detail: driftPres.detail,
              idempotencyKey: "drift-130",
              batchItems: driftPres.batchItems,
              payload: {
                kind: "task_finish_local",
                action: "complete",
                callerAgentId: "boss",
                callerThreadId: dmBossId,
                callerRuntimeMode: DEFAULT_RUNTIME_MODE,
                callerInteractionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                items: driftItems,
              },
            });
            // 点击确认前负责人已漂移给其他 Agent
            harness.threadMap.set(driftTask.id, {
              ...driftTask,
              club: { kind: "task", agentId: "ajiang", sourceThreadId: dmKobeId },
            });
            const driftErr = yield* service
              .answer({
                threadId: dmBossId,
                turnItemId: driftCard.turnItemId,
                decision: "approve",
                answeredFrom: "desktop",
                ownerAuthorized: true,
              })
              .pipe(Effect.flip);
            assert.equal(driftErr.code, "execution_failed");
            assert.equal(
              harness.getThreadItems(dmBossId).get(driftCard.turnItemId)?.confirmStatus,
              "failed",
            );
            assert.equal(
              harness.taskCommands.some((c) => c.threadId === driftTask.id),
              false,
            );
          }).pipe(Effect.provide(harness.buildServiceLayer(sharedSqlLayer)));
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));
      }),
  );

  it.effect("后台任务与协作者触发确认卡归口投递到主私聊，任一端处理后双端/三端同步收起", () =>
    Effect.gen(function* () {
      const dmBossId = ThreadId.make("dm:boss");
      const taskId = ThreadId.make("task:bg-1");
      const participantId = ThreadId.make("club-participant:task%3Abg-1:kobe");
      const runId = RunId.make("run:participant");

      const dmBoss: OrchestrationV2ThreadShell = {
        ...liveThreadShell(dmBossId),
        title: "总管",
        club: { kind: "dm", agentId: "boss" },
      };
      const bgTask: OrchestrationV2ThreadShell = {
        ...liveThreadShell(taskId),
        taskNumber: 88,
        title: "核对发布清单",
        club: { kind: "task", agentId: "boss", sourceThreadId: dmBossId },
      };
      const participant: OrchestrationV2ThreadShell = {
        ...liveThreadShell(participantId),
        title: "Kobe",
        club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
      };

      const harness = createHarness({
        threads: [dmBoss, bgTask, participant],
        onHubAction: () => ({
          status: "hub_result",
          data: {
            room: {
              id: "created-task",
              kind: "task",
              name: "核对回执",
              description: null,
              visibility: "private",
              parentRoomId: "group-release",
              sourceSeq: null,
              assigneeAgentId: "kobe",
              ownerUserId: "owner",
              taskNumber: 34,
              taskKey: "KOBE2",
              groupTaskSeq: 1,
              taskStatus: "open",
              lastSeq: 1,
              createdAt: "2026-11-27T08:00:00.000Z",
              updatedAt: "2026-11-27T08:00:00.000Z",
            },
          },
        }),
      });
      harness.setRunStatus(participantId, runId, "running");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sql);

        yield* Effect.gen(function* () {
          const service = yield* ClubConfirmRequests;
          const queued = yield* service.enqueue({
            threadId: participantId,
            runId,
            agentId: "kobe",
            title: "创建群任务「核对回执」？",
            detail: "群：发版群",
            idempotencyKey: "mirror-test-1",
            payload: {
              kind: "group_task_create",
              agentId: "kobe",
              parentRoomId: "group-release",
              assigneeAgentId: "kobe",
              name: "核对回执",
              requestId: "req-1",
            },
          });

          // 确认卡同步出现在：协作者会话 + 父任务会话 + 发起协调主私聊。
          assert.equal(queued.deliveredToThreadId, dmBossId);
          const participantCard = [...harness.getThreadItems(participantId).values()][0];
          const taskCard = [...harness.getThreadItems(taskId).values()][0];
          const dmCard = [...harness.getThreadItems(dmBossId).values()][0];

          assert.isDefined(participantCard);
          assert.isDefined(taskCard);
          assert.isDefined(dmCard);
          assert.equal(dmCard?.runId, null);
          assert.equal(dmCard?.sourceThreadId, taskId);
          assert.equal(dmCard?.sourceTaskNumber, 88);
          assert.equal(dmCard?.sourceAgentName, "Kobe");

          // 用户在主私聊点击同意 -> 服务端直执，且三端卡片全部同步变为 executed。
          yield* service.answer({
            threadId: dmBossId,
            turnItemId: dmCard!.id,
            decision: "approve",
            answeredFrom: "mobile",
            ownerAuthorized: true,
          });

          assert.equal(harness.hubActions.length, 1);
          assert.equal(harness.getThreadItems(dmBossId).get(dmCard!.id)?.confirmStatus, "executed");
          assert.equal(
            harness.getThreadItems(dmBossId).get(dmCard!.id)?.resultSummary,
            "已创建群任务 KOBE2-1「核对回执」",
          );
          assert.equal(harness.getThreadItems(taskId).get(taskCard!.id)?.confirmStatus, "executed");
          assert.equal(
            harness.getThreadItems(participantId).get(participantCard!.id)?.confirmStatus,
            "executed",
          );

          // 再去任务页点同一张卡被幂等拒绝。
          const dup = yield* service
            .answer({
              threadId: taskId,
              turnItemId: taskCard!.id,
              decision: "decline",
              answeredFrom: "desktop",
              ownerAuthorized: true,
            })
            .pipe(Effect.flip);
          assert.equal(dup.code, "already_answered");
        }).pipe(Effect.provide(harness.buildServiceLayer(sharedSqlLayer)));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    }),
  );

  it.effect("拒绝与过期均不执行动作；移交确认通过后直执移交并自动续跑接收 Agent", () =>
    Effect.gen(function* () {
      const dmBossId = ThreadId.make("dm:boss");
      const dmKobeId = ThreadId.make("dm:kobe");
      const taskId = ThreadId.make("task:handoff-1");
      const runId = RunId.make("run:handoff");

      const dmBoss: OrchestrationV2ThreadShell = {
        ...liveThreadShell(dmBossId),
        title: "总管",
        club: { kind: "dm", agentId: "boss" },
      };
      const dmKobe: OrchestrationV2ThreadShell = {
        ...liveThreadShell(dmKobeId),
        title: "Kobe",
        club: { kind: "dm", agentId: "kobe" },
      };
      const task: OrchestrationV2ThreadShell = {
        ...liveThreadShell(taskId),
        activeRunId: null,
        taskNumber: 66,
        title: "补齐移动端验证",
        club: { kind: "task", agentId: "boss", sourceThreadId: dmBossId },
      };

      const harness = createHarness({
        threads: [dmBoss, dmKobe, task],
        ttl: Duration.minutes(30),
      });
      harness.setRunStatus(dmBossId, runId, "running");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sql);

        yield* Effect.gen(function* () {
          const service = yield* ClubConfirmRequests;

          // 1. 拒绝不执行动作。
          const declinedCard = yield* service.enqueue({
            threadId: dmBossId,
            runId,
            agentId: "boss",
            title: "添加群成员？",
            detail: "邀请：小李",
            idempotencyKey: "decline-case",
            payload: {
              kind: "group_add_members",
              agentId: "boss",
              roomId: "g-1",
              groupLabel: "测试群",
              members: [{ actorKind: "user", actorId: "u-li" }],
            },
          });
          yield* service.answer({
            threadId: dmBossId,
            turnItemId: declinedCard.turnItemId,
            decision: "decline",
            answeredFrom: "desktop",
            ownerAuthorized: true,
          });
          assert.equal(harness.hubActions.length, 0);
          assert.equal(
            harness.getThreadItems(dmBossId).get(declinedCard.turnItemId)?.confirmStatus,
            "declined",
          );

          // 2. 移交确认同意后直执移交并自动派发接棒消息。
          const handoffCard = yield* service.enqueue({
            threadId: dmBossId,
            runId,
            agentId: "boss",
            title: "把任务交接给「Kobe」？",
            detail: "补齐移动端验证",
            idempotencyKey: "handoff-case",
            payload: {
              kind: "task_handoff",
              taskId,
              taskNumber: 66,
              taskTitle: "补齐移动端验证",
              fromAgentId: "boss",
              toAgentId: "kobe",
              sourceThreadId: dmBossId,
              handoffNote: "请接着完成移动端验收",
              autoStart: true,
              requestId: "req-handoff-66",
              callerRuntimeMode: DEFAULT_RUNTIME_MODE,
              callerInteractionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            },
          });
          yield* service.answer({
            threadId: dmBossId,
            turnItemId: handoffCard.turnItemId,
            decision: "approve",
            answeredFrom: "web",
            ownerAuthorized: true,
          });
          assert.equal(harness.threadMap.get(taskId)?.club?.agentId, "kobe");
          const kickoff = harness.executedCommands.find(
            (cmd) => cmd.type === "message.dispatch" && cmd.threadId === taskId,
          );
          assert.isDefined(kickoff);
          assert.equal(
            harness.getThreadItems(dmBossId).get(handoffCard.turnItemId)?.confirmStatus,
            "executed",
          );

          // 3. 过期后点击被拒并标记 expired，不执行动作。
          const expiringCard = yield* service.enqueue({
            threadId: dmBossId,
            runId,
            agentId: "boss",
            title: "创建群「临时群」？",
            detail: "",
            idempotencyKey: "expire-case",
            payload: {
              kind: "group_create",
              agentId: "boss",
              name: "临时群",
              visibility: "private",
              members: [],
              requestId: "req-exp",
            },
          });
          const beforeHubCount = harness.hubActions.length;
          yield* TestClock.adjust("31 minutes");
          const expiredErr = yield* service
            .answer({
              threadId: dmBossId,
              turnItemId: expiringCard.turnItemId,
              decision: "approve",
              answeredFrom: "mobile",
              ownerAuthorized: true,
            })
            .pipe(Effect.flip);
          assert.equal(expiredErr.code, "expired");
          assert.equal(harness.hubActions.length, beforeHubCount);
          assert.equal(
            harness.getThreadItems(dmBossId).get(expiringCard.turnItemId)?.confirmStatus,
            "expired",
          );
        }).pipe(Effect.provide(harness.buildServiceLayer(sharedSqlLayer)));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    }),
  );

  it.effect("负载均衡缺仓确认卡支持三按钮与 Git 预检失败后一键回退本机", () =>
    Effect.gen(function* () {
      const dmBossId = ThreadId.make("thread-dm-lb");
      const runId = RunId.make("run-lb-1");
      const dmBoss: OrchestrationV2ThreadShell = {
        ...liveThreadShell(dmBossId),
        activeRunId: runId,
        club: { kind: "dm", agentId: "boss" },
      };
      const harness = createHarness({
        threads: [dmBoss],
        ttl: Duration.minutes(30),
      });
      harness.setRunStatus(dmBossId, runId, "running");

      const calls: Array<string> = [];
      const mockLoadBalancerLayer = Layer.succeed(ClubLoadBalancer.ClubLoadBalancer, {
        evaluateAndDispatchDmTask: () => Effect.succeed({ kind: "local" as const }),
        executeCloneAndRunRemote: () =>
          Effect.sync(() => {
            calls.push("clone_remote");
            return {
              ok: false,
              failure: "目标机器「VPS-1」无权访问 Git 仓库（Permission denied）",
            };
          }),
        executeRunLocal: (payload) =>
          Effect.sync(() => {
            calls.push("run_local");
            return {
              ok: true,
              resultSummary: `已在本机启动任务「${payload.taskTitle}」`,
            };
          }),
        executeLockProjectLocal: (payload) =>
          Effect.sync(() => {
            calls.push("lock_local");
            return {
              ok: true,
              resultSummary: `已锁定项目「${payload.projectTitle}」始终跑本机`,
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const serviceLayer = harness
          .buildServiceLayer(sharedSqlLayer)
          .pipe(Layer.provide(mockLoadBalancerLayer));

        yield* Effect.gen(function* () {
          const service = yield* ClubConfirmRequests;
          const card = yield* service.enqueue({
            threadId: dmBossId,
            runId,
            agentId: "boss",
            title: "是否克隆项目并在「VPS-1」运行任务？",
            detail: "本机 CPU 88% vs 候选机 VPS-1 CPU 10%",
            idempotencyKey: "lb-clone-case",
            payload: {
              kind: "load_balance_clone_and_run",
              callerAgentId: "boss",
              callerThreadId: dmBossId,
              callerThreadTitle: "老大",
              callerProjectId: ProjectId.make("project-1"),
              callerRuntimeMode: DEFAULT_RUNTIME_MODE,
              callerInteractionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              targetEnvironmentId: "env-vps-1" as never,
              targetEnvironmentLabel: "VPS-1",
              remoteUrl: "git@github.com:axe-wu/club.git",
              repositoryKey: "github.com/axe-wu/club",
              projectTitle: "club",
              destinationPath: "/home/dev/projects/club",
              taskTitle: "执行多机测试",
              taskPrompt: "运行单测",
              start: true,
              localModelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
              remoteModelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
              requestId: "req-lb-1",
            },
          });

          const pendingItem = harness.getThreadItems(dmBossId).get(card.turnItemId);
          assert.equal(pendingItem?.actions?.length, 3);
          assert.equal(pendingItem?.actions?.[0]?.id, "clone_and_run_remote");
          assert.equal(pendingItem?.actions?.[1]?.id, "run_local");
          assert.equal(pendingItem?.actions?.[2]?.id, "lock_project_local");

          // 1. 点击「克隆并在 VPS-1 运行」，模拟 Git 预检失败 -> 卡片带回退按钮进入 failed。
          const failedErr = yield* service
            .answer({
              threadId: dmBossId,
              turnItemId: card.turnItemId,
              decision: "approve",
              actionId: "clone_and_run_remote",
              answeredFrom: "desktop",
              ownerAuthorized: true,
            })
            .pipe(Effect.flip);
          assert.equal(failedErr.code, "execution_failed");
          const failedItem = harness.getThreadItems(dmBossId).get(card.turnItemId);
          assert.equal(failedItem?.confirmStatus, "failed");
          assert.equal(failedItem?.actions?.[0]?.id, "run_local");

          // 2. 点击一键回退「改在本机运行」-> 成功恢复并变为 executed。
          yield* service.answer({
            threadId: dmBossId,
            turnItemId: card.turnItemId,
            decision: "approve",
            actionId: "run_local",
            answeredFrom: "mobile",
            ownerAuthorized: true,
          });
          assert.deepEqual(calls, ["clone_remote", "run_local"]);
          const recoveredItem = harness.getThreadItems(dmBossId).get(card.turnItemId);
          assert.equal(recoveredItem?.confirmStatus, "executed");
          assert.include(recoveredItem?.resultSummary ?? "", "已在本机启动任务");
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));
    }),
  );
  it.effect("外派确认卡按 Owner 改过的表单发起，不合法的改动保持待确认", () =>
    Effect.gen(function* () {
      const dmBossId = ThreadId.make("dm:boss");
      const runId = RunId.make("run:outreach");
      const dmBoss: OrchestrationV2ThreadShell = {
        ...liveThreadShell(dmBossId),
        title: "总管",
        club: { kind: "dm", agentId: "boss" },
      };
      const started: Array<ClubOutreach.ClubOutreachStartInput> = [];
      const harness = createHarness({
        threads: [dmBoss],
        outreachStart: (input) =>
          Effect.sync(() => {
            started.push(input);
            return { id: "o-1" } as never;
          }),
      });
      harness.setRunStatus(dmBossId, runId, "running");
      const form = buildOutreachForm({
        targetUserId: "u-wu",
        targetName: "吴桐",
        targetAccount: "wutong",
        targetCandidates: [{ userId: "u-wu2", name: "吴桐", account: "wutong2" }],
        goal: "约周五评审",
        openingText: "你好，我是杜小宇的代理。",
        models: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            efforts: [
              { id: "low", label: "低" },
              { id: "high", label: "高" },
            ],
          },
          { id: "gpt-5.4-mini", label: "GPT-5.4 mini" },
        ],
        currentModel: "gpt-5.4",
        lowEffort: "low",
      });
      assert.equal(form.maxTurns, 5);
      assert.equal(form.ttlMinutes, 60);
      assert.equal(form.ttlHours, 1);
      assert.equal(form.effort, "low");

      const sql = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const service = yield* ClubConfirmRequests;
        const card = yield* service.enqueue({
          threadId: dmBossId,
          runId,
          agentId: "boss",
          title: "派我去和 吴桐 私聊？",
          detail: form.goal,
          idempotencyKey: "outreach-case",
          payload: {
            kind: "outreach_start",
            agentId: "boss",
            dmThreadId: dmBossId,
            instanceId: "codex",
            effortOptionId: "reasoningEffort",
            lowEffort: "low",
            form,
          },
        });
        assert.deepEqual(harness.getThreadItems(dmBossId).get(card.turnItemId)?.outreachForm, form);

        const invalid = yield* service
          .answer({
            threadId: dmBossId,
            turnItemId: card.turnItemId,
            decision: "approve",
            answeredFrom: "web",
            ownerAuthorized: true,
            outreachValues: { maxTurns: 51 },
          })
          .pipe(Effect.flip);
        assert.equal(invalid.code, "execution_failed");
        assert.equal(started.length, 0);
        assert.equal(
          harness.getThreadItems(dmBossId).get(card.turnItemId)?.confirmStatus,
          "pending",
        );

        yield* service.answer({
          threadId: dmBossId,
          turnItemId: card.turnItemId,
          decision: "approve",
          answeredFrom: "desktop",
          ownerAuthorized: true,
          outreachValues: {
            targetUserId: "u-wu2",
            maxTurns: 8,
            ttlMinutes: 90,
            model: "gpt-5.4",
            effort: "high",
            openingText: "  嗨，打扰一下。 ",
          },
        });
        assert.equal(started.length, 1);
        const [input] = started;
        assert.equal(input?.targetUserId, "u-wu2");
        assert.equal(input?.maxTurns, 8);
        assert.equal(input?.ttlMs, 90 * 60_000);
        assert.equal(input?.openingText, "嗨，打扰一下。");
        assert.deepEqual(input?.modelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
        const item = harness.getThreadItems(dmBossId).get(card.turnItemId);
        assert.equal(item?.confirmStatus, "executed");
        assert.equal(item?.outreachForm?.targetUserId, "u-wu2");
        assert.equal(item?.outreachForm?.targetAccount, "wutong2");
        assert.equal(item?.outreachForm?.outreachId, "o-1");
        assert.deepEqual(item?.outreachForm?.targetCandidates, [
          { userId: "u-wu", name: "吴桐", account: "wutong" },
        ]);
      }).pipe(Effect.provide(harness.buildServiceLayer(Layer.succeed(SqlClient.SqlClient, sql))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
