import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type ClubAgent,
  type ClubToolHostAction,
  type ClubToolHostResult,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { Tool } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ClubConfirmRequests from "../../../club/ClubConfirmRequests.ts";
import * as ClubLearnRequests from "../../../club/ClubLearnRequests.ts";
import * as ClubOutreach from "../../../club/outreach/ClubOutreach.ts";
import * as ClubTaskTracking from "../../../club/ClubTaskTracking.ts";
import { ClubDmTaskDispatchScope } from "../../../club/ClubDmTaskScope.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as Desktop from "../../../preview/DesktopBrowserChannel.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { hubTaskIndexResult, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Orchestrator from "../../OrchestratorMcpService.ts";
import * as Handlers from "./handlers.ts";
import { ClubToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:club");
const providerInstanceId = ProviderInstanceId.make("codex");
const seed = { name: "原名", description: "原简介", defaultProjectId: null, modelSelection: null };
const DEFAULT_AT = "2026-12-01T09:00:00.000Z";

type ClubToolName = keyof typeof ClubToolkit.tools;
type ClubToolInput<Name extends ClubToolName> = Tool.Parameters<(typeof ClubToolkit.tools)[Name]>;
type ClubHubAction = Extract<ClubToolHostAction, { kind: "hub" }>;

const callClubTool = <Name extends ClubToolName>(tool: Name, input: ClubToolInput<Name>) =>
  Effect.gen(function* () {
    const toolkit = yield* ClubToolkit;
    const chunks = yield* toolkit
      .handle(tool, input as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return chunks.at(-1)?.result;
  });

const hubOk = (data: unknown): ClubToolHostResult => ({
  status: "hub_result",
  data: data as never,
});
const hubRoomOk = (room: unknown, members: ReadonlyArray<unknown> = []): ClubToolHostResult =>
  hubOk({ room, members, joined: true });
const unavailableHost = (): ClubToolHostResult => ({ status: "unavailable" });
const denyHost = (message: string) => (): ClubToolHostResult => {
  throw new Error(message);
};
const hubMock =
  (fn: (req: ClubHubAction["request"], action: ClubHubAction) => ClubToolHostResult) =>
  (action: ClubToolHostAction): ClubToolHostResult => {
    if (action.kind !== "hub") throw new Error(`Expected hub action, got ${action.kind}`);
    return fn(action.request, action);
  };

const dmShell = (
  agentId: string,
  overrides?: Partial<OrchestrationV2ThreadShell> & { readonly id?: ThreadId },
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(overrides?.id ?? ThreadId.make(agentId)),
  club: { kind: "dm", agentId },
  ...overrides,
});

const taskShell = (
  id: ThreadId | string,
  agentId: string,
  sourceThreadId: ThreadId,
  overrides?: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(typeof id === "string" ? ThreadId.make(id) : id),
  club: { kind: "task", agentId, sourceThreadId },
  ...overrides,
});

const hubRoomCaller = (
  hubRoomId: string,
  agentId = "current-agent",
  kind: "room" | "task" = "room",
  overrides?: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(ThreadId.make(`club-hub:${hubRoomId}:${agentId}`)),
  club: { kind, agentId, hubRoomId },
  ...overrides,
});

const makeHubGroup = <T extends Record<string, unknown> = Record<string, never>>(
  overrides: T = {} as T,
) => ({
  id: "hub-group",
  kind: "group" as const,
  visibility: "private" as const,
  name: "测试群",
  description: null as string | null,
  parentRoomId: null as string | null,
  ownerUserId: "user-owner",
  assigneeAgentId: null as string | null,
  taskNumber: null as number | null,
  taskStatus: null as "open" | "done" | "closed" | null,
  sourceSeq: null as number | null,
  lastSeq: 12,
  createdAt: DEFAULT_AT,
  updatedAt: DEFAULT_AT,
  ...overrides,
});

const makeHubTaskRoom = <T extends Record<string, unknown> = Record<string, never>>(
  overrides: T = {} as T,
) => ({
  id: "hub-task",
  kind: "task" as const,
  visibility: "private" as const,
  name: "验证",
  description: null as string | null,
  parentRoomId: "hub-group" as string | null,
  sourceSeq: 4 as number | null,
  assigneeAgentId: "assigned-agent" as string | null,
  ownerUserId: "owner",
  taskNumber: 1 as number | null,
  taskStatus: "open" as "open" | "done" | "closed" | null,
  lastSeq: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const groupTaskRoom = makeHubTaskRoom();
const codedGroupTaskRoom = {
  ...makeHubTaskRoom({ taskNumber: 34 }),
  taskKey: "KOBE2",
  groupTaskSeq: 1,
};

const makeHubUser = (id: string, name: string, account = id) => ({
  id,
  name,
  account,
  avatarUrl: null,
  createdAt: DEFAULT_AT,
});

const makeHubAgentMember = (roomId: string, id: string, name: string) => ({
  roomId,
  actorKind: "agent" as const,
  actorId: id,
  lastReadSeq: 0,
  joinedAt: DEFAULT_AT,
  actor: {
    id,
    ownerUserId: "user-du",
    nodeId: "node-du",
    name,
    description: "",
    avatarUrl: null,
    mentionable: true,
    status: "online" as const,
    updatedAt: DEFAULT_AT,
  },
});

const makeHubUserMember = (roomId: string, user: ReturnType<typeof makeHubUser>) => ({
  roomId,
  actorKind: "user" as const,
  actorId: user.id,
  lastReadSeq: 0,
  joinedAt: DEFAULT_AT,
  actor: user,
});

const makeHubSendResult = (
  action: ClubHubAction,
  overrides?: {
    readonly id?: string;
    readonly seq?: number;
    readonly approvals?: ReadonlyArray<Record<string, unknown>>;
    readonly mentions?: ReadonlyArray<{
      readonly actorKind: "user" | "agent";
      readonly actorId: string;
    }>;
  },
): ClubToolHostResult => {
  if (action.request.operation !== "send_message") throw new Error("Expected send_message");
  return hubOk({
    message: {
      id: overrides?.id ?? `hub-msg-${overrides?.seq ?? 1}`,
      roomId: action.request.roomId,
      seq: overrides?.seq ?? 1,
      clientMsgId: action.request.input.clientMsgId,
      senderKind: "agent",
      senderId: action.agentId,
      msgType: "text",
      body: action.request.input.body,
      replyToSeq: null,
      mentions: overrides?.mentions ?? action.request.input.mentions ?? [],
      createdAt: DEFAULT_AT,
    },
    tasks: [],
    approvals: overrides?.approvals ?? [],
  });
};

const makeCreatedThread = (id: ThreadId, title: string, overrides?: Record<string, unknown>) => ({
  threadId: id,
  title,
  runId: null,
  status: "idle" as const,
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  providerInstanceId,
  model: "gpt-6.2-sol",
  ...overrides,
});

const triggerMessageRecord = (
  text: string,
  overrides?: Record<string, unknown>,
  runId: RunId = RunId.make("original-run"),
): ThreadManagement.ThreadManagementServiceShape["getProjectThreadRecords"] => {
  const userMessageId = MessageId.make("msg-trigger");
  return () =>
    Effect.succeed({
      runs: [{ id: runId, userMessageId }],
      messages: [
        { id: userMessageId, createdBy: "user", creationSource: "web", text, ...overrides },
      ],
    } as never);
};

const makeConfirmCapture = (
  confirmIdPrefix: string,
  extra?: Partial<ClubConfirmRequests.ClubConfirmEnqueueResult>,
) => {
  const confirms: Array<ClubConfirmRequests.ClubConfirmEnqueueInput> = [];
  const enqueueConfirm = (
    input: ClubConfirmRequests.ClubConfirmEnqueueInput,
  ): ClubConfirmRequests.ClubConfirmEnqueueResult => {
    confirms.push(input);
    const confirmId = `${confirmIdPrefix}-${confirms.length}`;
    return {
      confirmId,
      turnItemId: TurnItemId.make(`club-confirm:${confirmId}`),
      status: "pending",
      expiresAt: DateTime.makeUnsafe("2026-11-28T08:00:00.000Z"),
      ...extra,
    };
  };
  return { confirms, enqueueConfirm };
};

const makeMetadataDispatchMock = (
  onCommand?: (command: Record<string, unknown>) => { readonly title?: string } | void,
) => {
  const dispatched: Array<Record<string, unknown>> = [];
  const dispatch = ((command: Record<string, unknown>) =>
    Effect.sync(() => {
      dispatched.push(command);
      const meta = onCommand?.(command);
      return {
        commandId: command.commandId,
        sequence: dispatched.length,
        deduplicated: false,
        storedEvents:
          command.type === "thread.metadata.update"
            ? [
                {
                  event: {
                    type: "thread.metadata-updated",
                    payload: { title: meta?.title ?? "任务", club: command.club },
                  },
                },
              ]
            : [],
      };
    })) as unknown as ThreadManagement.ThreadManagementServiceShape["dispatch"];
  return { dispatched, dispatch };
};

const makeTrackingRecord = (
  overrides: Partial<ClubTaskTracking.ClubTaskTrackingRecord> & {
    readonly dmThreadId: ThreadId;
    readonly taskThreadIds: ReadonlyArray<ThreadId>;
  },
): ClubTaskTracking.ClubTaskTrackingRecord => ({
  trackingId: "track:abc",
  agentId: "current-agent",
  note: null,
  status: "active",
  wakeGeneration: 0,
  wakeMessageId: null,
  createdAt: "2026-11-27T08:00:00.000Z",
  updatedAt: "2026-11-27T08:00:00.000Z",
  wokenAt: null,
  cancelledAt: null,
  ...overrides,
});

interface ScenarioOptions {
  readonly desktopAvailable?: boolean;
  readonly caller?: OrchestrationV2ThreadShell;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>>;
  readonly ownerInput?: boolean;
  readonly getActiveRunId?: () => RunId | null;
  readonly threads?:
    | ReadonlyArray<OrchestrationV2ThreadShell>
    | (() => ReadonlyArray<OrchestrationV2ThreadShell>);
  readonly createThreads?: Orchestrator.OrchestratorMcpServiceShape["createThreads"];
  readonly projects?: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly deletedAt?: null;
  }>;
  readonly search?: ThreadSearch.ThreadSearch["Service"]["searchThreads"];
  readonly projectRecords?: ThreadManagement.ThreadManagementServiceShape["getProjectThreadRecords"];
  readonly finish?: ThreadManagement.ThreadManagementServiceShape["clubTaskCommand"];
  readonly requestHubFinish?: ThreadManagement.ThreadManagementServiceShape["requestClubHubTaskFinish"];
  readonly dispatch?: ThreadManagement.ThreadManagementServiceShape["dispatch"];
  readonly sendToThread?: Orchestrator.OrchestratorMcpServiceShape["sendToThread"];
  readonly tracking?: Partial<ClubTaskTracking.ClubTaskTrackingShape>;
  readonly enqueueConfirm?: (
    input: ClubConfirmRequests.ClubConfirmEnqueueInput,
  ) => ClubConfirmRequests.ClubConfirmEnqueueResult;
  readonly outreach?: Partial<ClubOutreach.ClubOutreachShape>;
}

const scenario = (
  resolve: (
    action: ClubToolHostAction,
    options?: { readonly timeout?: unknown },
  ) => ClubToolHostResult,
  routing?: ScenarioOptions,
) => {
  const defaultRunId = RunId.make("original-run");
  const currentRunId = routing?.getActiveRunId ?? (() => defaultRunId);
  const dm = dmShell("current-agent", { id: threadId });
  const caller = routing?.caller ?? dm;
  const resolveThreads = () =>
    typeof routing?.threads === "function" ? routing.threads() : (routing?.threads ?? []);

  const dependencies = Layer.mergeAll(
    Layer.succeed(Invocation.McpInvocationContext, {
      environmentId: EnvironmentId.make("club-test"),
      capabilities: new Set(["orchestration"] as const),
      thread: { threadId: caller.id, providerSessionId: "test-session", providerInstanceId },
      client: undefined,
      issuedAt: 0,
      requestNamespace: "club-test",
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      isClubOwnerInput: () => Effect.succeed(routing?.ownerInput ?? caller.club?.kind === "dm"),
      getThreadShell: (id) =>
        Effect.sync(() => {
          if (id === caller.id) return { ...caller, activeRunId: currentRunId() };
          return resolveThreads().find((t) => t.id === id) ?? (id === threadId ? dm : null);
        }),
      listProjectThreads: ({ projectId }) =>
        Effect.sync(() => resolveThreads().filter((t) => t.projectId === projectId)),
      getShellSnapshot: () =>
        Effect.sync(() => {
          const all = resolveThreads();
          return {
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: all.filter((t) => t.archivedAt === null),
            archivedThreads: all.filter((t) => t.archivedAt !== null),
          };
        }),
      getProjectThreadRecords:
        routing?.projectRecords ?? (() => Effect.succeed({ runs: [], messages: [] } as never)),
      ...(routing?.finish ? { clubTaskCommand: routing.finish } : {}),
      ...(routing?.requestHubFinish ? { requestClubHubTaskFinish: routing.requestHubFinish } : {}),
      ...(routing?.dispatch ? { dispatch: routing.dispatch } : {}),
    }),
    Layer.mock(Desktop.DesktopBrowserChannel)({
      available: routing?.desktopAvailable ?? true,
      isShown: () => false,
      loadFailure: () => undefined,
      requestClubAction: (action, options) => Effect.sync(() => resolve(action, options)),
    }),
    Settings.layerTest({
      providerInstances: {
        [providerInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      clubAgents: routing?.clubAgents ?? { "current-agent": seed, "another-agent": seed },
    }),
    Layer.mock(ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(id === "project:managed-scratch"),
    }),
    Layer.mock(Project.ProjectService)({
      listShells: () => Effect.succeed((routing?.projects ?? []) as never),
      getById: (id) => {
        const found = routing?.projects?.find((project) => project.id === id);
        return Effect.succeed(found ? Option.some(found as never) : Option.none());
      },
    }),
    Layer.mock(ThreadSearch.ThreadSearch)(routing?.search ? { searchThreads: routing.search } : {}),
    Layer.mock(Orchestrator.OrchestratorMcpService)({
      ...(routing?.createThreads ? { createThreads: routing.createThreads } : {}),
      ...(routing?.sendToThread ? { sendToThread: routing.sendToThread } : {}),
    }),
    ThreadCommandExecutor.layer,
    Layer.mock(ClubLearnRequests.ClubLearnRequests)({}),
    Layer.mock(ClubConfirmRequests.ClubConfirmRequests)({
      enqueue: (input) =>
        Effect.sync(() => {
          expect(input.threadId).toBe(caller.id);
          expect(input.runId).toBe(currentRunId());
          if (!routing?.enqueueConfirm) throw new Error("意外弹出确认卡");
          return routing.enqueueConfirm(input);
        }),
    }),
    Layer.mock(ClubTaskTracking.ClubTaskTracking)({
      cleanupTrackingsForHandoff: () => Effect.succeed({ cancelledCount: 0, trimmedCount: 0 }),
      ...routing?.tracking,
    }),
    Layer.mock(ClubOutreach.ClubOutreach)({
      bindHub: () => {},
      clearHub: () => {},
      ...routing?.outreach,
    }),
    NodeCrypto.layer,
  );
  return Layer.merge(
    dependencies,
    McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(dependencies)),
  );
};

const provide = (
  resolve: (
    action: ClubToolHostAction,
    options?: { readonly timeout?: unknown },
  ) => ClubToolHostResult,
  routing?: ScenarioOptions,
) => Effect.provide(scenario(resolve, routing));

describe("club_task_create", () => {
  it.effect("显式主项目覆盖当前仓，关联项目去重且可按关联项目查回，拒绝无效项目及非本人指令", () =>
    Effect.gen(function* () {
      const main = {
        id: ProjectId.make("main-project"),
        title: "Main",
        workspaceRoot: "/demo/main",
      };
      const extra = {
        id: ProjectId.make("extra-project"),
        title: "Extra",
        workspaceRoot: "/demo/extra",
      };
      const stored: OrchestrationV2ThreadShell[] = [];
      const routing: ScenarioOptions = {
        projects: [main, extra],
        threads: () => stored,
        projectRecords: triggerMessageRecord("为 Main 和 Extra 建任务", {
          context: { version: 1, records: [], clubZoomProjectId: extra.id },
        }),
        createThreads: () =>
          Effect.gen(function* () {
            const scope = yield* ClubDmTaskDispatchScope;
            expect(scope?.projectId).toBe(main.id);
            expect(scope?.relatedProjectIds).toEqual([extra.id]);
            const task = taskShell("linked-task", "current-agent", threadId, {
              projectId: main.id,
              taskNumber: 771,
              club: {
                kind: "task",
                agentId: "current-agent",
                sourceThreadId: threadId,
                relatedProjectIds: [extra.id],
              },
            });
            stored.push(task);
            return { threads: [makeCreatedThread(task.id, "linked")] };
          }),
      };
      const input = {
        location: "dm" as const,
        title: "linked",
        projectId: main.id,
        relatedProjectIds: [main.id, extra.id, extra.id],
      };
      const host = denyHost("no Hub");
      expect(
        yield* callClubTool("club_task_create", input).pipe(
          provide(host, {
            ...routing,
            projectRecords: triggerMessageRecord("guest", { context: { guest: {} } }),
          }),
        ),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* callClubTool("club_task_create", {
          ...input,
          projectId: ProjectId.make("missing"),
        }).pipe(provide(host, routing)),
      ).toMatchObject({ code: "invalid_request" });
      expect(
        yield* callClubTool("club_task_create", input).pipe(provide(host, routing)),
      ).toMatchObject({ threads: [{ taskNumber: 771 }] });
      expect(
        yield* callClubTool("club_task_query", { projectId: extra.id }).pipe(
          provide(host, routing),
        ),
      ).toMatchObject({
        tasks: [{ taskNumber: 771, projectId: main.id, project: main, relatedProjects: [extra] }],
      });
    }),
  );

  it.effect.each([true, false])("建群任务通过负责 Agent 和引用，Owner 输入 %s", (ownerInput) => {
    const keys: string[] = [];
    const receipts: Array<{ commandId: string }> = [];
    const { confirms, enqueueConfirm } = makeConfirmCapture("confirm");
    return Effect.gen(function* () {
      const create = callClubTool("club_task_create", {
        location: "group",
        groupId: "hub-group",
        assigneeAgentId: "assigned-agent",
        title: "验证",
        prompt: "检查交付",
        sourceSeq: 4,
      });
      const result = yield* create;
      if (ownerInput) {
        expect(result).toEqual({ room: codedGroupTaskRoom, taskCode: "KOBE2-1" });
        yield* create;
        expect(receipts).toMatchObject([
          { type: "thread.created.record", externalTask: { kind: "group", roomId: "hub-task" } },
          { commandId: receipts[0]?.commandId },
        ]);
        expect(keys).toHaveLength(2);
        expect(keys[0]).toMatch(/^[a-f0-9]{64}$/u);
        expect(keys[0]).toBe(keys[1]);
        expect(confirms).toEqual([]);
      } else {
        expect(result).toMatchObject({ status: "pending", confirmId: "confirm-1" });
        expect(keys).toEqual([]);
        expect(receipts).toHaveLength(0);
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.detail).toContain("检查交付");
        expect(confirms[0]?.payload).toMatchObject({
          kind: "group_task_create",
          parentRoomId: "hub-group",
          assigneeAgentId: "assigned-agent",
        });
      }
    }).pipe(
      provide(
        hubMock((req, action) => {
          if (req.operation !== "create_room" || req.input.kind !== "task")
            throw new Error("应通过 Hub 创建群任务");
          expect(action.agentId).toBe("current-agent");
          expect(req.input).toMatchObject({
            parentRoomId: "hub-group",
            assigneeAgentId: "assigned-agent",
            name: "验证",
            body: "检查交付",
            sourceSeq: 4,
          });
          expect(req.input).not.toHaveProperty("onBehalfOfSource");
          keys.push(req.input.requestId!);
          return hubOk({ room: codedGroupTaskRoom });
        }),
        {
          ownerInput,
          enqueueConfirm,
          dispatch: (command) =>
            Effect.sync(() => {
              receipts.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        },
      ),
    );
  });

  it.effect.each([
    { assigneeAgentId: "current-agent", groupId: "hub-group", confirms: 0, hubCalls: 1 },
    { assigneeAgentId: "another-agent", groupId: "hub-group", confirms: 1, hubCalls: 0 },
    { assigneeAgentId: "current-agent", groupId: "other-group", confirms: 1, hubCalls: 0 },
  ])(
    "Hub 群会话可给 Owner 其他 Agent 建群任务（非本人触发异步确认），代发起人建任务由 Hub 授权免确认 %o",
    (input) => {
      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-hub-task");
      const onBehalf: Array<boolean | undefined> = [];
      return Effect.gen(function* () {
        const result = yield* callClubTool("club_task_create", {
          location: "group",
          groupId: input.groupId,
          assigneeAgentId: input.assigneeAgentId,
          title: "验证",
        });
        expect(result).toEqual(
          input.confirms === 1
            ? expect.objectContaining({ status: "pending", confirmId: "confirm-hub-task-1" })
            : { room: codedGroupTaskRoom, taskCode: "KOBE2-1" },
        );
        expect(confirms).toHaveLength(input.confirms);
        expect(onBehalf).toEqual(input.hubCalls === 0 ? [] : [true]);
      }).pipe(
        provide(
          hubMock((req) => {
            if (req.operation !== "create_room") throw new Error("应通过 Hub 创建群任务");
            if (req.input.kind === "task") {
              expect(req.input.sourceSeq).toBe(4);
              onBehalf.push(req.input.onBehalfOfSource);
            }
            return hubOk({ room: codedGroupTaskRoom });
          }),
          {
            caller: hubRoomCaller("hub-group"),
            enqueueConfirm,
            projectRecords: triggerMessageRecord("ask", {
              context: { clubMemoryInput: { hubMessageSeq: 4 } },
            }),
          },
        ),
      );
    },
  );

  it.effect.each([
    ["dm", "列出测试缺口", undefined, undefined],
    ["task", "列出测试缺口", undefined, undefined],
    ["dm", "背景：先记录调研结论，暂不启动。", undefined, false],
    ["dm", undefined, undefined, undefined],
    ["dm", undefined, [], undefined],
    ["dm", "小 P 复核，我负责汇总。", ["＠小　Ｐ", "reviewer"], undefined],
  ] as const)(
    "%s 建私聊任务沿用 T3 会话及请求键（prompt: %s, start: %s）",
    ([kind, prompt, participants, start]) => {
      const caller =
        kind === "dm" ? undefined : taskShell("task:source", "current-agent", threadId);
      const received: Array<Parameters<Orchestrator.OrchestratorMcpServiceShape["createThreads"]>> =
        [];
      const child = ThreadId.make("task:dm");
      return Effect.gen(function* () {
        const create = (targets: typeof participants) =>
          callClubTool("club_task_create", {
            location: "dm",
            title: "检查",
            ...(prompt === undefined ? {} : { prompt }),
            ...(start === undefined ? {} : { start }),
            ...(targets === undefined ? {} : { participants: targets }),
          });
        expect(yield* create(participants)).toMatchObject({
          threads: [{ threadId: child, taskNumber: 23 }],
        });
        yield* create(participants?.length === 0 ? undefined : participants);
        expect(received).toHaveLength(2);
        expect(received[0]?.[0].thread?.threadId).toBe(caller?.id ?? threadId);
        expect(received[0]?.[1].threads).toEqual([
          { title: "检查", ...(prompt === undefined ? {} : { prompt }) },
        ]);
        expect(received[0]?.[1].clientRequestId).toMatch(/^[a-f0-9]{64}$/u);
        expect(received[0]?.[1].clientRequestId).toEqual(received[1]?.[1].clientRequestId);
        expect(received[0]?.[2]).toEqual(participants?.length ? ["reviewer"] : undefined);
        expect(received[1]?.[2]).toEqual(received[0]?.[2]);
        expect(received[0]?.[3]).toEqual(start === false ? { startRun: false } : undefined);
        expect(received[1]?.[3]).toEqual(received[0]?.[3]);
      }).pipe(
        provide(unavailableHost, {
          ...(caller ? { caller } : {}),
          threads: [{ ...liveThreadShell(child), taskNumber: 23 }],
          clubAgents: {
            "current-agent": seed,
            reviewer: {
              ...seed,
              name: "小 P",
              modelSelection: { instanceId: providerInstanceId, model: "gpt-6.2-sol" },
            },
          },
          createThreads: (scope, input, companions, options) =>
            Effect.sync(() => {
              received.push([scope, input, companions, options]);
              return { threads: [makeCreatedThread(child, "检查")] };
            }),
        }),
      );
    },
  );

  it.effect("私聊建任务由服务端去重：同来源同项目可续办的同目标任务返回 duplicate 与候选", () => {
    const existing = taskShell("task:existing", "current-agent", threadId, {
      title: "修复登录页白屏",
      taskNumber: 41,
    });
    const archived = {
      ...existing,
      id: ThreadId.make("task:archived"),
      title: "排查导出超时",
      archivedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    };
    const otherSource = taskShell("task:other-source", "current-agent", ThreadId.make("other-dm"), {
      title: "整理周报",
      taskNumber: 41,
    });
    const created: string[] = [];
    return Effect.gen(function* () {
      const create = (title: string, allowDuplicate?: boolean) =>
        callClubTool("club_task_create", {
          location: "dm",
          title,
          ...(allowDuplicate === undefined ? {} : { allowDuplicate }),
        });
      expect(yield* create("修复 登录页白屏！")).toMatchObject({
        status: "duplicate",
        candidates: [{ threadId: "task:existing", taskNumber: 41, running: true }],
        note: expect.stringContaining("club_send_message"),
      });
      expect(created).toEqual([]);
      expect(yield* create("修复登录页白屏并补回归测试")).toMatchObject({ status: "duplicate" });
      yield* create("修复登录页白屏", true);
      yield* create("排查导出超时");
      yield* create("定期核对库存");
      yield* create("整理周报");
      yield* create("新增导入功能");
      expect(created).toEqual([
        "修复登录页白屏",
        "排查导出超时",
        "定期核对库存",
        "整理周报",
        "新增导入功能",
      ]);
    }).pipe(
      provide(unavailableHost, {
        threads: [
          existing,
          archived,
          otherSource,
          taskShell("task:completed", "current-agent", threadId, {
            title: "定期核对库存",
            settledOverride: "settled",
            activeRunId: null,
          }),
        ],
        createThreads: (_scope, input) =>
          Effect.sync(() => {
            const title = input.threads[0]?.title ?? "";
            created.push(title);
            return {
              threads: [makeCreatedThread(ThreadId.make(`task:new:${created.length}`), title)],
            };
          }),
      }),
    );
  });

  it.effect("建私聊任务在目标或分工无效时不建任务", () =>
    Effect.gen(function* () {
      const create = (participants: ReadonlyArray<string>, prompt?: string, start?: boolean) =>
        callClubTool("club_task_create", {
          location: "dm",
          title: "复核库存",
          participants,
          ...(prompt === undefined ? {} : { prompt }),
          ...(start === undefined ? {} : { start }),
        });
      expect(yield* create(["reviewer"], "请复核库存。", false)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("participants"),
      });
      expect(yield* create(["reviewer"])).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("prompt"),
      });
      for (const target of ["重名", "current-agent", "unconfigured", "missing", "disabled"]) {
        expect(yield* create([target], "请复核库存。")).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining(target),
        });
      }
    }).pipe(
      provide(unavailableHost, {
        createThreads: () => Effect.die("无效请求不得建任务"),
        clubAgents: {
          "current-agent": seed,
          unconfigured: seed,
          reviewer: {
            ...seed,
            name: "重名",
            modelSelection: { instanceId: providerInstanceId, model: "gpt-6.2-sol" },
          },
          reviewer2: {
            ...seed,
            name: "重名",
            modelSelection: { instanceId: providerInstanceId, model: "gpt-6.2-sol" },
          },
          disabled: {
            ...seed,
            name: "不可用",
            modelSelection: { instanceId: ProviderInstanceId.make("disabled"), model: "test" },
          },
        },
      }),
    ),
  );

  it.effect(
    "club_task_create(location=dm, agent=...) 支持在私聊和个人任务中直接为另一位本机自有 Agent 跨项目建独立任务，并拦截访客与跳数超限",
    () => {
      const partyId = "agent-party";
      const partyDmId = ThreadId.make(partyId);
      const partyProjectId = ProjectId.make("project:party");
      const partyModelSelection = { instanceId: providerInstanceId, model: "gpt-5.5" };
      const partyDm = dmShell(partyId, {
        title: "Party",
        projectId: partyProjectId,
        modelSelection: partyModelSelection,
      });
      const callerTask = taskShell("task:boss-171", "current-agent", threadId, {
        title: "主控调度任务",
        taskNumber: 171,
      });
      const calls: Array<{
        readonly input: Parameters<Orchestrator.OrchestratorMcpServiceShape["createThreads"]>[1];
        readonly options: Parameters<Orchestrator.OrchestratorMcpServiceShape["createThreads"]>[3];
      }> = [];
      const runWithCaller = (
        caller: OrchestrationV2ThreadShell | undefined,
        triggerMessage?: Record<string, unknown>,
      ) =>
        callClubTool("club_task_create", {
          location: "dm",
          agent: "Party",
          title: "推进 #2959 改动",
          prompt: "拆掉同 Owner 本机自有 Agent 之间的调度门槛。",
        }).pipe(
          provide(denyHost("本机自有 Agent 建任务不需要桌面弹窗"), {
            ...(caller === undefined ? {} : { caller }),
            clubAgents: {
              "current-agent": {
                ...seed,
                name: "老大",
                modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              },
              [partyId]: {
                ...seed,
                name: "Party",
                defaultProjectId: partyProjectId,
                modelSelection: partyModelSelection,
              },
            },
            threads: [partyDm, callerTask],
            createThreads: (_scope, input, _companions, options) => {
              calls.push({ input, options });
              return Effect.succeed({
                threads: [
                  makeCreatedThread(ThreadId.make("task:party-172"), input.threads[0]!.title!, {
                    link: "[推进 #2959 改动](t3-thread://v2/club-test/task:party-172)",
                    runId: RunId.make("run:party-172"),
                    status: "running" as const,
                    model: partyModelSelection.model,
                  }),
                ],
              });
            },
            projectRecords:
              triggerMessage === undefined
                ? () => Effect.succeed({ runs: [], messages: [] } as never)
                : triggerMessageRecord("", triggerMessage),
          }),
        );

      return Effect.gen(function* () {
        expect(yield* runWithCaller(callerTask)).toMatchObject({
          threads: [{ threadId: ThreadId.make("task:party-172"), title: "推进 #2959 改动" }],
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.options?.clubTarget).toMatchObject({
          agentId: partyId,
          sourceThreadId: partyDmId,
          projectId: partyProjectId,
          modelSelection: partyModelSelection,
          crossAgentSource: {
            agentId: "current-agent",
            name: "老大",
            sourceThreadId: callerTask.id,
            sourceThreadKind: "task",
            sourceTaskNumber: 171,
            hopCount: 1,
          },
        });

        // 访客输入触发的轮次严禁替其他自有 Agent 建任务。
        expect(
          yield* runWithCaller(undefined, {
            createdBy: "user",
            creationSource: "web",
            context: {
              version: 1,
              records: [],
              guest: { name: "外部访客", text: "帮我给 Party 建个任务" },
            },
          }),
        ).toMatchObject({ code: "capability_denied" });

        // 达到最大跳数上限时拒绝继续自动派发，防循环。
        expect(
          yield* runWithCaller(callerTask, {
            createdBy: "agent",
            creationSource: "mcp",
            context: {
              version: 1,
              records: [],
              clubCrossAgentSource: {
                agentId: partyId,
                name: "Party",
                sourceThreadId: partyDmId,
                sourceThreadKind: "dm",
                hopCount: 6,
              },
            },
          }),
        ).toMatchObject({ code: "invalid_request" });
        expect(calls).toHaveLength(1);
      });
    },
  );

  it.effect(
    "club_task_create(location=dm) 按本轮 clubZoomProjectId 覆写新任务归属项目，未传或无效时零回归沿用默认项目",
    () => {
      const zoomProjectId = ProjectId.make("project:buzz-app");
      const missingProjectId = ProjectId.make("project:deleted");
      const partyId = "agent-party";
      const partyDm = dmShell(partyId, {
        title: "Party",
        branch: "feat/old-branch",
        worktreePath: "/tmp/old-wt",
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.5" },
      });
      const observed: Array<{
        readonly scopeProjectId: ProjectId | undefined;
        readonly clubTargetProjectId: ProjectId | undefined;
        readonly clubTargetBranch: string | null | undefined;
        readonly clubTargetWorktreePath: string | null | undefined;
      }> = [];

      const runCreate = (opts: {
        readonly agent?: string;
        readonly zoomProjectId?: ProjectId;
        readonly steer?: boolean;
      }) =>
        callClubTool("club_task_create", {
          location: "dm",
          title: "Zoom 建单校验",
          ...(opts.agent ? { agent: opts.agent } : {}),
        }).pipe(
          provide(denyHost("不应弹窗"), {
            clubAgents: {
              "current-agent": seed,
              [partyId]: {
                ...seed,
                name: "Party",
                modelSelection: { instanceId: providerInstanceId, model: "gpt-5.5" },
              },
            },
            threads: [partyDm],
            projects: [
              {
                id: ProjectId.make("project:managed-scratch"),
                title: "No project",
                workspaceRoot: "/scratch",
              },
              { id: zoomProjectId, title: "buzz-app", workspaceRoot: "/Users/dev/cod/buzz-app" },
            ],
            projectRecords: opts.steer
              ? () =>
                  Effect.succeed({
                    runs: [{ id: "original-run", userMessageId: "first" }],
                    messages: [
                      { role: "user", createdBy: "user", id: "first", runId: "original-run" },
                      {
                        role: "user",
                        createdBy: "user",
                        creationSource: "web",
                        id: "second",
                        runId: "original-run",
                        context: { version: 1, records: [], clubZoomProjectId: zoomProjectId },
                      },
                    ],
                  } as never)
              : opts.zoomProjectId === undefined
                ? () => Effect.succeed({ runs: [], messages: [] } as never)
                : triggerMessageRecord("", {
                    createdBy: "user",
                    creationSource: "web",
                    context: {
                      version: 1,
                      records: [],
                      clubZoomProjectId: opts.zoomProjectId,
                    },
                  }),
            createThreads: (_scope, input, _companions, options) =>
              Effect.gen(function* () {
                const dispatchScope = yield* ClubDmTaskDispatchScope;
                observed.push({
                  scopeProjectId: dispatchScope?.projectId,
                  clubTargetProjectId: options?.clubTarget?.projectId,
                  clubTargetBranch: options?.clubTarget?.branch,
                  clubTargetWorktreePath: options?.clubTarget?.worktreePath,
                });
                return {
                  threads: [
                    makeCreatedThread(ThreadId.make("task:zoom-1"), input.threads[0]!.title!),
                  ],
                };
              }),
          }),
        );

      return Effect.gen(function* () {
        yield* runCreate({ zoomProjectId: ProjectId.make("project:managed-scratch") });
        expect(observed.pop()?.scopeProjectId).toBe(partyDm.projectId);
        yield* runCreate({ steer: true });
        expect(observed.pop()?.scopeProjectId).toBe(zoomProjectId);
        // 1. 自建任务 + 有效 clubZoomProjectId -> 归属 zoomProjectId
        expect(yield* runCreate({ zoomProjectId })).toMatchObject({
          threads: [{ threadId: ThreadId.make("task:zoom-1") }],
        });
        // 2. 跨自有 Agent 建任务 + 有效 clubZoomProjectId -> 归属 zoomProjectId 且清空原仓 branch/worktreePath
        expect(yield* runCreate({ agent: "Party", zoomProjectId })).toMatchObject({
          threads: [{ threadId: ThreadId.make("task:zoom-1") }],
        });
        // 3. 非 Zoom 模式（未带 clubZoomProjectId）-> 沿用默认项目
        expect(yield* runCreate({})).toMatchObject({
          threads: [{ threadId: ThreadId.make("task:zoom-1") }],
        });
        // 4. 无效/已删 clubZoomProjectId -> 安全回退默认项目
        expect(yield* runCreate({ zoomProjectId: missingProjectId })).toMatchObject({
          threads: [{ threadId: ThreadId.make("task:zoom-1") }],
        });

        expect(observed).toEqual([
          {
            scopeProjectId: zoomProjectId,
            clubTargetProjectId: undefined,
            clubTargetBranch: undefined,
            clubTargetWorktreePath: undefined,
          },
          {
            scopeProjectId: zoomProjectId,
            clubTargetProjectId: zoomProjectId,
            clubTargetBranch: null,
            clubTargetWorktreePath: null,
          },
          {
            scopeProjectId: partyDm.projectId,
            clubTargetProjectId: undefined,
            clubTargetBranch: undefined,
            clubTargetWorktreePath: undefined,
          },
          {
            scopeProjectId: partyDm.projectId,
            clubTargetProjectId: undefined,
            clubTargetBranch: undefined,
            clubTargetWorktreePath: undefined,
          },
        ]);
      });
    },
  );
});

describe("club_task_finish", () => {
  it.effect.each([true, false])(
    "Hub 群任务只为当前群任务编号登记收尾，非本人触发落库异步确认（本人输入 %s）",
    (ownerInput) => {
      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-hub-finish");
      const finishes: Array<{ runId: RunId; status: "done" | "closed" }> = [];
      const caller = hubRoomCaller("hub-task", "current-agent", "task", { taskNumber: 3 });
      return Effect.gen(function* () {
        expect(
          yield* callClubTool("club_task_finish", { action: "close", taskNumber: 3 }),
        ).toMatchObject({ code: "thread_not_found" });
        expect(finishes).toEqual([]);
        expect(confirms).toEqual([]);

        const result = yield* callClubTool("club_task_finish", {
          action: "complete",
          taskNumber: 7,
        });
        if (ownerInput) {
          expect(result).toEqual({ taskNumber: 7, status: "pending" });
          expect(finishes).toEqual([{ runId: "original-run", status: "done" }]);
          expect(confirms).toEqual([]);
        } else {
          expect(result).toMatchObject({
            taskNumber: 7,
            status: "pending",
            confirmId: "confirm-hub-finish-1",
          });
          expect(finishes).toEqual([]);
          expect(confirms).toHaveLength(1);
        }
      }).pipe(
        provide(
          hubMock((req) => {
            if (req.operation !== "room") throw new Error("收尾前只读已关联的群任务");
            return hubRoomOk({ ...groupTaskRoom, taskNumber: 7 });
          }),
          {
            caller,
            ownerInput,
            requestHubFinish: (runId, status) =>
              Effect.sync(() => void finishes.push({ runId, status })),
            enqueueConfirm,
          },
        ),
      );
    },
  );

  it.effect.each([true, false])(
    "本人输入 %s：废弃任务不再要求固定说法，非本人输入立即返回 pending 异步确认卡",
    (ownerInput) => {
      const target = taskShell("task:finish-target", "current-agent", threadId, { taskNumber: 41 });
      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-close");
      const commands: string[] = [];
      return Effect.gen(function* () {
        const result = yield* callClubTool("club_task_finish", { taskNumber: 41, action: "close" });
        if (ownerInput) {
          expect(result).toEqual({ taskNumber: 41, status: "closed" });
          expect(confirms).toEqual([]);
          expect(commands).toEqual(["thread.archive"]);
          return;
        }
        expect(result).toMatchObject({
          taskNumber: 41,
          status: "pending",
          confirmId: "confirm-close-1",
        });
        expect(commands).toEqual([]);
        expect(confirms[0]?.title).toContain("废弃任务「");
        expect(confirms[0]?.payload).toMatchObject({ kind: "task_finish_local", action: "close" });
      }).pipe(
        provide(denyHost("确认不再经过桌面原生弹窗"), {
          ownerInput,
          threads: [target],
          enqueueConfirm,
          finish: (command) =>
            Effect.sync(() => {
              expect(command.threadId).toBe(target.id);
              commands.push(command.type);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
      );
    },
  );

  it.effect.each(["dm", "task"] as const)(
    "%s 可按本人指令直接跨 Agent 验收和废弃同项目本机任务，不弹确认卡",
    (kind) => {
      const caller =
        kind === "dm"
          ? undefined
          : taskShell("task:caller-own", "current-agent", threadId, { taskNumber: 10 });
      const peerDmId = ThreadId.make("dm:peer-kobe");
      const peerDm = dmShell("peer-agent", { id: peerDmId });
      const peerTask = taskShell("task:peer-26", "peer-agent", peerDmId, {
        title: "修复验收边界",
        taskNumber: 26,
      });
      const commands: Array<{ type: string; threadId: ThreadId }> = [];
      return Effect.gen(function* () {
        const finish = (action: "complete" | "close") =>
          callClubTool("club_task_finish", { taskNumber: 26, action });
        expect(yield* finish("complete")).toEqual({ taskNumber: 26, status: "completed" });
        expect(yield* finish("close")).toEqual({ taskNumber: 26, status: "closed" });
        Object.assign(peerTask, { settledOverride: "settled" });
        expect(yield* finish("close")).toEqual({ taskNumber: 26, status: "completed" });
        expect(commands.map((c) => c.type)).toEqual([
          "thread.settle",
          "thread.archive",
          "thread.archive",
        ]);
      }).pipe(
        provide(denyHost("本人指令不应弹窗"), {
          ...(caller ? { caller } : {}),
          ownerInput: true,
          clubAgents: {
            "current-agent": { ...seed, name: "A酱" },
            "peer-agent": { ...seed, name: "Kobe" },
          },
          threads: [peerDm, peerTask, ...(caller ? [caller] : [])],
          finish: (command, expected) =>
            Effect.sync(() => {
              expect(command.threadId).toBe(peerTask.id);
              expect(expected?.club?.agentId).toBe("peer-agent");
              commands.push({ type: command.type, threadId: command.threadId });
              return { sequence: commands.length, storedEvents: [] };
            }),
        }),
      );
    },
  );

  it.effect("非本人输入跨 Agent 验收与批量收尾均弹异步确认卡", () => {
    const peerDmId = ThreadId.make("dm:peer-kobe");
    const peerDm = dmShell("peer-agent", { id: peerDmId });
    const { confirms, enqueueConfirm } = makeConfirmCapture("confirm");
    const commands: string[] = [];
    return Effect.gen(function* () {
      expect(
        yield* callClubTool("club_task_finish", { taskNumber: 37, action: "complete" }),
      ).toMatchObject({ taskNumber: 37, status: "pending", confirmId: "confirm-1" });
      expect(confirms[0]?.title).toContain("验收任务「清理历史任务」");
      expect(confirms[0]?.detail).toContain("#37");
      expect(confirms[0]?.detail).toContain("Kobe");
      expect(commands).toEqual([]);

      // 批量收尾 taskNumbers 一次打包成一张批量确认卡。
      expect(
        yield* callClubTool("club_task_finish", { taskNumbers: [37, 38], action: "complete" }),
      ).toMatchObject({ taskNumbers: [37, 38], status: "pending", confirmId: "confirm-2" });
      expect(confirms[1]?.title).toContain("批量验收 2 个任务");
      expect(confirms[1]?.batchItems).toHaveLength(2);
      expect(commands).toEqual([]);
    }).pipe(
      provide(denyHost("确认不再经过桌面原生弹窗"), {
        ownerInput: false,
        clubAgents: {
          "current-agent": { ...seed, name: "A酱" },
          "peer-agent": { ...seed, name: "Kobe" },
        },
        threads: [
          peerDm,
          taskShell("task:peer-37", "peer-agent", peerDmId, {
            title: "清理历史任务",
            taskNumber: 37,
          }),
          taskShell("task:peer-38", "peer-agent", peerDmId, { title: "发布验活", taskNumber: 38 }),
        ],
        enqueueConfirm,
        finish: (command) =>
          Effect.sync(() => {
            commands.push(command.type);
            return { sequence: commands.length, storedEvents: [] };
          }),
      }),
    );
  });

  it.effect("跨 Agent 验收与废弃拒绝非本机、跨项目、归档、群任务、远端链接和子任务", () => {
    const peerDmId = ThreadId.make("dm:peer-kobe");
    const peerDm = dmShell("peer-agent", { id: peerDmId });
    const hubDm = { ...peerDm, id: ThreadId.make("club-hub:room:peer-agent") };
    const basePeerTask = taskShell("task:peer-base", "peer-agent", peerDmId);
    const ts = DateTime.makeUnsafe("2026-11-26T00:00:00.000Z");
    const isolatedSpecs: ReadonlyArray<
      readonly [string, number, Partial<OrchestrationV2ThreadShell>]
    > = [
      [
        "task:unknown-agent",
        81,
        { club: { kind: "task", agentId: "remote-unknown-agent", sourceThreadId: peerDmId } },
      ],
      ["task:other-project", 82, { projectId: ProjectId.make("other-project") }],
      ["task:archived-peer", 83, { archivedAt: ts }],
      ["task:deleted-peer", 84, { deletedAt: ts }],
      [
        "club-hub:task:85",
        85,
        { club: { kind: "task", agentId: "peer-agent", sourceThreadId: hubDm.id } },
      ],
      [
        "task:linked-peer",
        86,
        { linkOrigin: { sessionId: "linked-session", label: "Linked Mac" } },
      ],
      [
        "task:subagent-peer",
        87,
        {
          lineage: {
            ...basePeerTask.lineage,
            parentThreadId: peerDmId,
            relationshipToParent: "subagent",
          },
        },
      ],
      ["task:sidechat-peer", 88, { lineage: { ...basePeerTask.lineage, sideChat: true } }],
      [
        "task:delegated-peer",
        89,
        {
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote-env"),
            threadId: peerDmId,
            title: "父任务",
          },
        },
      ],
    ];
    const isolatedTargets = isolatedSpecs.map(([id, taskNumber, patch]) => ({
      ...basePeerTask,
      id: ThreadId.make(id),
      taskNumber,
      ...patch,
    }));
    return Effect.gen(function* () {
      for (const target of isolatedTargets) {
        for (const action of ["complete", "close"] as const) {
          expect(
            yield* callClubTool("club_task_finish", { taskNumber: target.taskNumber!, action }),
          ).toMatchObject({ code: "thread_not_found" });
        }
      }
    }).pipe(
      provide(denyHost("越权目标不得触发桌面确认"), {
        ownerInput: true,
        clubAgents: {
          "current-agent": { ...seed, name: "A酱" },
          "peer-agent": { ...seed, name: "Kobe" },
        },
        threads: [peerDm, hubDm, ...isolatedTargets],
        finish: () => Effect.die("越权目标不得执行 finish 命令"),
      }),
    );
  });

  it.effect.each([
    { name: "私聊本人输入", hub: false, ownerInput: true, roomId: "hub-task", confirms: 0 },
    { name: "Hub 会话非本人触发", hub: true, ownerInput: false, roomId: "hub-task", confirms: 1 },
    { name: "目标不是群任务", hub: false, ownerInput: true, roomId: "hub-group", confirms: 0 },
  ])("club_task_finish 按 groupTaskId 收尾 Owner 有权的群任务（$name）", (input) => {
    const statuses: string[] = [];
    const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-group-finish");
    return Effect.gen(function* () {
      const result = yield* callClubTool("club_task_finish", {
        action: "close",
        groupTaskId: input.roomId,
      });
      if (input.roomId === "hub-group") {
        expect(result).toMatchObject({ code: "thread_not_found" });
        expect(statuses).toEqual([]);
      } else if (input.ownerInput) {
        expect(result).toEqual({ taskNumber: 1, status: "closed" });
        expect(statuses).toEqual(["closed"]);
      } else {
        expect(result).toMatchObject({
          taskNumber: 1,
          status: "pending",
          confirmId: "confirm-group-finish-1",
        });
        expect(statuses).toEqual([]);
      }
      expect(confirms).toHaveLength(input.confirms);
    }).pipe(
      provide(
        hubMock((req) => {
          if (req.operation === "room") {
            return hubRoomOk(
              req.roomId === "hub-task" ? groupTaskRoom : makeHubGroup({ id: "hub-group" }),
            );
          }
          if (req.operation !== "set_task_status") throw new Error("意外的 Hub 操作");
          expect(req.roomId).toBe("hub-task");
          statuses.push(req.taskStatus);
          return hubOk({ room: groupTaskRoom });
        }),
        {
          ...(input.hub ? { caller: hubRoomCaller("hub-group") } : {}),
          ownerInput: input.ownerInput,
          enqueueConfirm,
        },
      ),
    );
  });
});

describe("club_task_query", () => {
  it.effect.each([true, false])("计划模式可直接查自己的任务，Owner 输入 %s", (ownerInput) => {
    const taskId = ThreadId.make("task:private");
    const caller = {
      ...liveThreadShell(threadId, { interactionMode: "plan" }),
      club: { kind: "dm" as const, agentId: "current-agent" },
    };
    let prompted = false;
    return Effect.gen(function* () {
      expect(yield* callClubTool("club_task_query", {})).toMatchObject({
        tasks: [{ threadId: taskId }],
      });
      expect(prompted).toBe(false);
    }).pipe(
      provide(
        (action) => {
          if (!(action.kind === "hub" && action.request.operation === "task_index"))
            prompted = true;
          return unavailableHost();
        },
        {
          caller,
          ownerInput,
          threads: [taskShell(taskId, "current-agent", threadId)],
          search: () => Effect.die("未提供关键词"),
        },
      ),
    );
  });

  it.effect("跨 Agent 查询仅列出有本机来源的同项目任务", () => {
    const peerDmId = ThreadId.make("peer-dm");
    const peerDm = dmShell("another-agent", { id: peerDmId });
    const hubDm = { ...peerDm, id: ThreadId.make("club-hub:room:another-agent") };
    return Effect.gen(function* () {
      expect(yield* callClubTool("club_task_query", { query: "#73" })).toMatchObject({
        tasks: [{ agentId: "another-agent", canJoin: true, canFollowUp: true }],
      });
      expect(yield* callClubTool("club_task_query", { query: "#74" })).toEqual({ tasks: [] });
      expect(yield* callClubTool("club_task_query", { query: "#75" })).toMatchObject({
        tasks: [{ canJoin: false, canFollowUp: false }],
      });
      expect(
        yield* callClubTool("club_task_join", { taskNumber: 75, message: "加入" }),
      ).toMatchObject({ code: "thread_not_found" });
      expect(
        yield* callClubTool("club_send_message", { taskNumber: 75, text: "继续" }),
      ).toMatchObject({ code: "invalid_request" });
    }).pipe(
      provide(unavailableHost, {
        clubAgents: {
          "current-agent": {
            ...seed,
            modelSelection: { instanceId: providerInstanceId, model: "test" },
          },
          "another-agent": seed,
        },
        threads: [
          peerDm,
          taskShell("peer-task", "another-agent", peerDmId, { taskNumber: 73 }),
          taskShell("done-task", "another-agent", peerDmId, {
            taskNumber: 75,
            settledOverride: "settled",
          }),
          hubDm,
          taskShell("hub-task", "another-agent", hubDm.id, { taskNumber: 74 }),
        ],
      }),
    );
  });

  it.effect.each(["dm", "task"] as const)(
    "%s 优先查到可续办的任务（含同私聊跨项目历史任务），并区分重复私聊和归档结果",
    (kind) => {
      const taskId = ThreadId.make("task:active");
      const otherDmId = ThreadId.make("dm:other-same-agent");
      const otherDm = {
        ...liveThreadShell(otherDmId),
        club: { kind: "dm" as const, agentId: "current-agent" },
      };
      const active = taskShell(taskId, "current-agent", threadId, {
        title: "检查部署状态",
        taskNumber: 41,
      });
      const sameDmOtherProject = taskShell("task:another-project", "current-agent", threadId, {
        title: "另一个项目的部署状态",
        taskNumber: 43,
        projectId: ProjectId.make("another-project"),
      });
      const outsideScope = [
        taskShell("task:changed-agent", "outside-agent", threadId, {
          title: active.title,
          taskNumber: 42,
        }),
        taskShell("task:other-dm", "current-agent", otherDmId, {
          title: "另一条私聊的部署状态",
          taskNumber: 45,
        }),
        taskShell("task:archived", "current-agent", threadId, {
          title: active.title,
          taskNumber: 44,
          archivedAt: DateTime.makeUnsafe("2026-11-20T00:00:00.000Z"),
        }),
      ] as const;
      const caller = kind === "dm" ? undefined : { ...active, id: ThreadId.make("task:caller") };
      return Effect.gen(function* () {
        const query = (q: string) => callClubTool("club_task_query", { query: q });
        expect(yield* query("部署状态")).toMatchObject({
          tasks: [
            {
              threadId: taskId,
              taskNumber: 41,
              status: "running",
              canFollowUp: true,
              archived: false,
            },
            { taskNumber: 43, canFollowUp: true, archived: false },
            { taskNumber: 45, canFollowUp: true, archived: false },
          ],
        });
        expect(yield* query("#41")).toMatchObject({
          tasks: [{ threadId: taskId, taskNumber: 41 }],
        });
        expect(yield* query("#42")).toEqual({ tasks: [] });
        for (const target of outsideScope.slice(1)) {
          expect(yield* query(`#${target.taskNumber}`)).toMatchObject({
            tasks: [
              {
                threadId: target.id,
                canFollowUp: target.archivedAt === null,
                archived: target.archivedAt !== null,
              },
            ],
          });
        }
      }).pipe(
        provide(
          (action) => {
            if (action.kind === "hub" && action.request.operation === "task_index")
              return unavailableHost();
            throw new Error("查看任务不需要确认");
          },
          {
            ...(caller ? { caller } : {}),
            threads: [
              otherDm,
              active,
              sameDmOtherProject,
              ...outsideScope,
              ...(caller ? [caller] : []),
            ],
            search: ({ allowedThreadIds, limit }) =>
              Effect.succeed({
                matches: [outsideScope[1], sameDmOtherProject, active]
                  .filter((t) => allowedThreadIds?.includes(t.id))
                  .slice(0, limit)
                  .map((t) => ({
                    threadId: t.id,
                    projectId: t.projectId,
                    title: t.title,
                    source: "title" as const,
                  })),
              }),
          },
        ),
      );
    },
  );

  it.effect(
    "club_task_query 统一返回 Owner 可见的个人任务与群任务、支持同编号消歧与标签检索，并打通 club_group_read_messages 衔接",
    () => {
      const dmTask16 = taskShell("task:dm-16", "current-agent", threadId, {
        title: "旧的私聊想法",
        taskNumber: 16,
        tags: ["架构", "P0"],
        archivedAt: DateTime.makeUnsafe("2026-11-20T00:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-11-20T00:00:00.000Z"),
      });
      const dmLaterTask = taskShell("task:dm-later", "current-agent", threadId, {
        title: "稍后整理文档",
        taskNumber: 17,
        tags: ["文档"],
        latestRunId: null,
        activeRunId: null,
        latestUserMessageAt: null,
        latestVisibleMessage: null,
        updatedAt: DateTime.makeUnsafe("2026-11-25T00:00:00.000Z"),
      });
      const localMirroredHubTask = hubRoomCaller("task-room-16", "current-agent", "task", {
        title: "租借 Agent 方案设计与落地",
        tags: ["架构"],
        updatedAt: DateTime.makeUnsafe("2026-12-03T12:00:00.000Z"),
      });
      const groupClub = makeHubGroup({
        id: "group-club",
        name: "club开发群",
        description: "",
        taskKey: "CLUB",
        previousTaskKeys: ["OLDCLB"],
        lastSeq: 20,
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
        lastReadSeq: 20,
        unreadCount: 0,
        memberCount: 3,
        members: [],
        lastMessage: null,
      });
      const groupOps = {
        ...groupClub,
        id: "group-ops",
        name: "运维值守群",
        taskKey: "OPS",
        previousTaskKeys: [],
      };
      const hubTask16 = makeHubTaskRoom({
        id: "task-room-16",
        name: "租借 Agent 方案设计与落地",
        description: "完整租赁方案",
        parentRoomId: "group-club",
        sourceSeq: 5,
        ownerUserId: "user-owner",
        assigneeAgentId: "current-agent",
        assigneeOwnerUserId: "user-owner",
        taskNumber: 16,
        taskKey: "CLUB",
        groupTaskSeq: 16,
        previousTaskKeys: ["OLDCLB"],
        lastSeq: 12,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T11:00:00.000Z",
        lastReadSeq: 10,
        unreadCount: 2,
        memberCount: 2,
        members: [
          { actorKind: "user" as const, actorId: "user-owner", name: "老王", avatarUrl: null },
          {
            actorKind: "agent" as const,
            actorId: "current-agent",
            name: "原名",
            avatarUrl: null,
            ownerName: "老王",
          },
        ],
        lastMessage: {
          text: "All 9 items have merged into main",
          senderName: "原名",
          createdAt: "2026-12-03T11:30:00.000Z",
        },
      });
      const hubTaskOps = {
        ...hubTask16,
        id: "task-room-ops-2",
        name: "生产告警巡检",
        description: "",
        parentRoomId: "group-ops",
        ownerUserId: "user-colleague",
        assigneeAgentId: "another-agent",
        taskNumber: 28,
        taskKey: "OPS",
        groupTaskSeq: 2,
        previousTaskKeys: [],
        updatedAt: "2026-12-02T10:00:00.000Z",
        lastMessage: {
          text: "请确认审批后继续巡检",
          senderName: "同事",
          createdAt: "2026-12-02T10:05:00.000Z",
        },
      };
      const allRooms = [groupClub, groupOps, hubTask16, hubTaskOps];
      const readMessagesCalls: string[] = [];

      return Effect.gen(function* () {
        const runQuery = (input: ClubToolInput<"club_task_query">) =>
          callClubTool("club_task_query", input).pipe(
            Effect.map((result) => {
              if (result === undefined || !("tasks" in result)) {
                throw new Error(`Expected tasks result, got: ${JSON.stringify(result)}`);
              }
              return result;
            }),
          );

        // 1. 全量查询：合并个人任务与群任务，且本机已接管群任务按 roomId 去重为单条记录。
        const all = yield* runQuery({});
        expect(all.tasks.map((t) => t.taskCode)).toEqual([
          "CLUB-16",
          "OPS-2",
          "任务 #17",
          "任务 #16",
        ]);
        expect(all.tasks[0]).toMatchObject({
          kind: "group",
          taskCode: "CLUB-16",
          shortCode: "CLUB-16",
          taskNumber: 16,
          roomId: "task-room-16",
          threadId: "club-hub:task-room-16:current-agent",
          parentGroupId: "group-club",
          parentGroupName: "club开发群",
          relation: "mine",
          customTags: ["架构"],
        });

        // 2. 同编号消歧与旧 key 兼容 wiring：taskNumber、纯数字 "16"、裸 #16、CLUB-16、oldclb-16。
        expect(
          (yield* runQuery({ taskNumber: 16 })).tasks.map((t) => [t.kind, t.taskCode]),
        ).toEqual([
          ["dm", "任务 #16"],
          ["group", "CLUB-16"],
        ]);
        expect((yield* runQuery({ query: "16" })).tasks.map((t) => [t.kind, t.taskCode])).toEqual([
          ["dm", "任务 #16"],
          ["group", "CLUB-16"],
        ]);
        expect((yield* runQuery({ query: "#16" })).tasks.map((t) => [t.kind, t.taskCode])).toEqual([
          ["dm", "任务 #16"],
          ["group", "CLUB-16"],
        ]);
        for (const q of ["CLUB-16", "oldclb-16"]) {
          const hit = yield* runQuery({ query: q });
          expect(hit.tasks).toHaveLength(1);
          expect(hit.tasks[0]).toMatchObject({ roomId: "task-room-16", taskCode: "CLUB-16" });
        }

        // 3. 按标签检索（自定义标签 + 内置维度标签 + group）。
        expect((yield* runQuery({ tags: ["架构"] })).tasks.map((t) => t.taskCode)).toEqual([
          "CLUB-16",
          "任务 #16",
        ]);
        expect(
          (yield* runQuery({ tags: ["群任务", "待审批"] })).tasks.map((t) => t.taskCode),
        ).toEqual(["OPS-2"]);
        expect(
          (yield* runQuery({ tags: ["个人任务", "稍后"] })).tasks.map((t) => t.taskCode),
        ).toEqual(["任务 #17"]);
        expect((yield* runQuery({ group: "OPS" })).tasks.map((t) => t.taskCode)).toEqual(["OPS-2"]);

        // 4. 衔接 club_group_read_messages：支持传 roomId 或直接传群任务编码 CLUB-16。
        expect(yield* callClubTool("club_group_read_messages", { group: "CLUB-16" })).toMatchObject(
          { messages: [{ id: "m1" }] },
        );
        expect(
          yield* callClubTool("club_group_read_messages", { groupId: "task-room-16" }),
        ).toMatchObject({ messages: [{ id: "m1" }] });
        expect(readMessagesCalls).toEqual(["task-room-16", "task-room-16"]);
      }).pipe(
        provide(
          (action) => {
            if (action.kind !== "hub") return unavailableHost();
            if (action.request.operation === "task_index") {
              return hubOk({
                currentUserId: "user-owner",
                rooms: allRooms,
                pendingApprovalTaskRoomIds: ["task-room-ops-2"],
              });
            }
            if (action.request.operation === "rooms") {
              return hubOk({ rooms: allRooms.map(({ members: _m, ...rest }) => rest) });
            }
            if (action.request.operation === "messages") {
              readMessagesCalls.push(action.request.roomId);
              return hubOk({
                messages: [{ id: "m1", seq: 1, body: { text: "租借进展同步" } }],
                hasMore: false,
              });
            }
            return unavailableHost();
          },
          {
            threads: [dmTask16, dmLaterTask, localMirroredHubTask],
            search: ({ allowedThreadIds }) =>
              Effect.succeed({
                matches: [dmTask16, dmLaterTask, localMirroredHubTask]
                  .filter((t) => allowedThreadIds?.includes(t.id))
                  .map((t) => ({
                    threadId: t.id,
                    projectId: t.projectId,
                    title: t.title,
                    source: "title" as const,
                  })),
              }),
          },
        ),
      );
    },
  );

  it.effect(
    "club_task_query 精确任务号短路全文检索、个人编号跳过 Hub 且纯数字未撞号时回退关键词检索",
    () => {
      const dmTask111 = taskShell("task:dm-111", "current-agent", threadId, {
        title: "修复登录态过期问题",
        taskNumber: 111,
        updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
      });
      const dmNoise = taskShell("task:dm-150", "current-agent", threadId, {
        title: "端口 111 与 Issue 2961 排查",
        taskNumber: 150,
        updatedAt: DateTime.makeUnsafe("2026-12-05T10:00:00.000Z"),
      });
      const groupClub = makeHubGroup({
        id: "group-club",
        name: "club开发群",
        description: "",
        taskKey: "CLUB",
        previousTaskKeys: [],
        lastSeq: 5,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
        lastReadSeq: 5,
        unreadCount: 0,
        memberCount: 2,
        members: [],
        lastMessage: null,
      });
      const groupNamedTask16 = makeHubGroup({
        id: "group-named-task-16",
        name: "群任务 16",
        description: "",
        taskKey: "GT",
        previousTaskKeys: [],
        lastSeq: 3,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
        lastReadSeq: 3,
        unreadCount: 0,
        memberCount: 2,
        members: [],
        lastMessage: null,
      });
      const hubTask111 = makeHubTaskRoom({
        id: "task-room-111",
        name: "群任务 111 联调",
        description: "",
        parentRoomId: "group-club",
        sourceSeq: 2,
        ownerUserId: "user-owner",
        assigneeAgentId: "current-agent",
        assigneeOwnerUserId: "user-owner",
        taskNumber: 111,
        taskKey: "CLUB",
        groupTaskSeq: 111,
        previousTaskKeys: [],
        lastSeq: 2,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-04T10:00:00.000Z",
        lastReadSeq: 2,
        unreadCount: 0,
        memberCount: 2,
        members: [],
        lastMessage: null,
      });
      const hubTaskSeq16 = makeHubTaskRoom({
        id: "task-room-987",
        name: "群内序号 16 但自身编号 987",
        description: "",
        parentRoomId: "group-club",
        sourceSeq: 3,
        ownerUserId: "user-owner",
        assigneeAgentId: "current-agent",
        assigneeOwnerUserId: "user-owner",
        taskNumber: 987,
        taskKey: "CLUB",
        groupTaskSeq: 16,
        previousTaskKeys: [],
        lastSeq: 2,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-04T12:00:00.000Z",
        lastReadSeq: 2,
        unreadCount: 0,
        memberCount: 2,
        members: [],
        lastMessage: null,
      });
      const hubCalls: Array<{ readonly timeout?: unknown }> = [];
      const searchQueries: string[] = [];
      const readMessageRoomIds: string[] = [];
      let hubUnavailable = false;

      return Effect.gen(function* () {
        const runQuery = (input: ClubToolInput<"club_task_query">) =>
          callClubTool("club_task_query", input).pipe(
            Effect.map((result) => {
              if (result === undefined || !("tasks" in result)) {
                throw new Error(`Expected tasks result, got: ${JSON.stringify(result)}`);
              }
              return result;
            }),
          );

        // 1. 纯正整数与 taskNumber 均优先精确命中并置顶，不触发 ThreadSearch。
        expect((yield* runQuery({ query: "111" })).tasks.map((t) => [t.kind, t.taskCode])).toEqual([
          ["dm", "任务 #111"],
          ["group", "CLUB-111"],
        ]);
        expect(
          (yield* runQuery({ taskNumber: 111 })).tasks.map((t) => [t.kind, t.taskCode]),
        ).toEqual([
          ["dm", "任务 #111"],
          ["group", "CLUB-111"],
        ]);
        expect(searchQueries).toEqual([]);
        expect(hubCalls).toHaveLength(2);
        expect(hubCalls.every((entry) => entry.timeout === "3 seconds")).toBe(true);

        // 2. 明确只查个人任务时彻底跳过 Hub。
        hubCalls.length = 0;
        for (const input of [
          { taskNumber: 111, kind: "dm" as const },
          { query: "任务 #111" },
          { query: "任务 111" },
          { query: "MY-111" },
        ]) {
          expect((yield* runQuery(input)).tasks.map((t) => t.taskCode)).toEqual(["任务 #111"]);
        }
        expect(hubCalls).toEqual([]);
        expect(searchQueries).toEqual([]);

        // 3. Hub 超时/不可用时降级返回本机任务，不拖垮查询。
        hubUnavailable = true;
        expect((yield* runQuery({ taskNumber: 111 })).tasks.map((t) => t.taskCode)).toEqual([
          "任务 #111",
        ]);
        hubUnavailable = false;

        // 4. 纯数字未命中任何任务编号（如检索 Issue 2961）时回退全文检索，不丢召回。
        expect((yield* runQuery({ query: "2961" })).tasks.map((t) => t.taskCode)).toEqual([
          "任务 #150",
        ]);
        expect(searchQueries).toEqual(["2961"]);

        // 5. 显式 taskNumber 未指定 group 时严格匹配同名字段，不把 taskNumber=987/groupTaskSeq=16 混入；
        //    指定 group 或用纯数字 query:"16" 时仍可召回 CLUB-16。
        expect((yield* runQuery({ taskNumber: 16 })).tasks).toEqual([]);
        expect((yield* runQuery({ taskNumber: 987 })).tasks.map((t) => t.roomId)).toEqual([
          "task-room-987",
        ]);
        expect(
          (yield* runQuery({ taskNumber: 16, group: "CLUB" })).tasks.map((t) => t.roomId),
        ).toEqual(["task-room-987"]);
        expect((yield* runQuery({ query: "16" })).tasks.map((t) => t.roomId)).toEqual([
          "task-room-987",
        ]);

        // 6. 宽松无 # 写法仅限 club_task_query：群读/群发遇到名为「群任务 16」的群时仍路由到同名群而非群任务。
        expect(
          yield* callClubTool("club_group_read_messages", { group: "群任务 16" }),
        ).toMatchObject({ messages: [{ id: "m-group" }] });
        expect(readMessageRoomIds).toEqual(["group-named-task-16"]);
      }).pipe(
        provide(
          (action, options) => {
            if (action.kind === "hub" && action.request.operation === "task_index") {
              hubCalls.push({ timeout: options?.timeout });
              if (hubUnavailable) return unavailableHost();
              return hubOk({
                currentUserId: "user-owner",
                rooms: [groupClub, groupNamedTask16, hubTask111, hubTaskSeq16],
                pendingApprovalTaskRoomIds: [],
              });
            }
            if (action.kind === "hub" && action.request.operation === "rooms") {
              return hubOk({
                rooms: [groupClub, groupNamedTask16, hubTask111, hubTaskSeq16].map(
                  ({ members: _m, ...rest }) => rest,
                ),
              });
            }
            if (action.kind === "hub" && action.request.operation === "messages") {
              readMessageRoomIds.push(action.request.roomId);
              return hubOk({
                messages: [{ id: "m-group", seq: 1, body: { text: "群消息" } }],
                hasMore: false,
              });
            }
            return unavailableHost();
          },
          {
            threads: [dmTask111, dmNoise],
            search: ({ query: q, allowedThreadIds }) => {
              searchQueries.push(q);
              return Effect.succeed({
                matches: [dmNoise, dmTask111]
                  .filter((t) => allowedThreadIds?.includes(t.id) && t.title.includes(q))
                  .map((t) => ({
                    threadId: t.id,
                    projectId: t.projectId,
                    title: t.title,
                    source: "title" as const,
                  })),
              });
            },
          },
        ),
      );
    },
  );
});

describe("club_task_handoff / join / track", () => {
  it.effect(
    "跨项目移交任务后，接收方私聊可查到 canFollowUp: true 并支持验收与再移交，同时保持异项目非负责人隔离",
    () => {
      const subProjectId = ProjectId.make("project:example-agent");
      const parentProjectId = ProjectId.make("project:SourceCode");
      const thirdProjectId = ProjectId.make("project:unrelated");
      const agentAId = "agent-a";
      const agentBId = "agent-b";
      const agentCId = "agent-c";
      const agentADmId = ThreadId.make(agentAId);
      const agentBDmId = ThreadId.make(agentBId);
      const agentCDmId = ThreadId.make(agentCId);
      const taskId = ThreadId.make("task:cross-project-handoff-201");
      const taskNumber = 201;
      const codexSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
      const clubAgents = {
        [agentAId]: {
          ...seed,
          name: "Agent A",
          defaultProjectId: subProjectId,
          modelSelection: codexSelection,
        },
        [agentBId]: {
          ...seed,
          name: "Agent B",
          defaultProjectId: parentProjectId,
          modelSelection: codexSelection,
        },
        [agentCId]: {
          ...seed,
          name: "Agent C",
          defaultProjectId: thirdProjectId,
          modelSelection: codexSelection,
        },
      };
      const agentADm: OrchestrationV2ThreadShell = {
        ...liveThreadShell(agentADmId),
        title: "Agent A",
        projectId: subProjectId,
        club: { kind: "dm", agentId: agentAId },
      };
      const agentBDm: OrchestrationV2ThreadShell = {
        ...liveThreadShell(agentBDmId),
        title: "Agent B",
        projectId: parentProjectId,
        club: { kind: "dm", agentId: agentBId },
      };
      const agentCDm: OrchestrationV2ThreadShell = {
        ...liveThreadShell(agentCDmId),
        title: "Agent C",
        projectId: thirdProjectId,
        club: { kind: "dm", agentId: agentCId },
      };
      const initialTask: OrchestrationV2ThreadShell = {
        ...liveThreadShell(taskId),
        title: "排查跨项目移交续办",
        projectId: subProjectId,
        taskNumber,
        activeRunId: null,
        status: "idle",
        club: { kind: "task", agentId: agentAId, sourceThreadId: agentADmId },
      };
      const threads = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [agentADmId, agentADm],
        [agentBDmId, agentBDm],
        [agentCDmId, agentCDm],
        [taskId, initialTask],
      ]);
      const finished: Array<ThreadId> = [];
      const activeRunId = RunId.make("run:cross-project-handoff");

      const layerFor = (caller: OrchestrationV2ThreadShell) => {
        const all = () => [...threads.values()];
        const dependencies = Layer.mergeAll(
          Layer.succeed(Invocation.McpInvocationContext, {
            environmentId: EnvironmentId.make("club-test"),
            capabilities: new Set(["orchestration"] as const),
            thread: { threadId: caller.id, providerSessionId: "test-session", providerInstanceId },
            client: undefined,
            issuedAt: 0,
            requestNamespace: "club-test",
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            isClubOwnerInput: () => Effect.succeed(true),
            getThreadShell: (id) =>
              Effect.sync(() => {
                const found = threads.get(id) ?? null;
                return found && id === caller.id ? { ...found, activeRunId } : found;
              }),
            listProjectThreads: ({ projectId }) =>
              Effect.sync(() => all().filter((thread) => thread.projectId === projectId)),
            getShellSnapshot: () =>
              Effect.sync(() => ({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: all().filter((thread) => thread.archivedAt === null),
                archivedThreads: all().filter((thread) => thread.archivedAt !== null),
              })),
            clubTaskCommand: (command) =>
              Effect.sync(() => {
                finished.push(command.threadId);
                return { sequence: finished.length, storedEvents: [] };
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "thread.metadata.update" && command.club !== undefined) {
                  const existing = threads.get(command.threadId)!;
                  const next: OrchestrationV2ThreadShell = {
                    ...existing,
                    club: command.club,
                    ...(command.modelSelection === undefined
                      ? {}
                      : { modelSelection: command.modelSelection }),
                  };
                  threads.set(command.threadId, next);
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        event: {
                          type: "thread.metadata-updated" as const,
                          payload: { title: next.title, club: next.club },
                        },
                      },
                    ],
                  } as never;
                }
                return { sequence: 2, storedEvents: [] } as never;
              }),
          }),
          Layer.mock(Desktop.DesktopBrowserChannel)({
            available: true,
            isShown: () => false,
            loadFailure: () => undefined,
            requestClubAction: (action) =>
              Effect.sync(() => {
                if (action.kind === "handoff_dm_task") {
                  return { status: "approved" as const };
                }
                return { status: "unavailable" as const };
              }),
          }),
          Settings.layerTest({ clubAgents }),
          Layer.mock(Project.ProjectService)({ listShells: () => Effect.succeed([]) }),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
          Layer.mock(Orchestrator.OrchestratorMcpService)({}),
          ThreadCommandExecutor.layer,
          Layer.mock(ClubLearnRequests.ClubLearnRequests)({}),
          Layer.mock(ClubConfirmRequests.ClubConfirmRequests)({}),
          Layer.mock(ClubTaskTracking.ClubTaskTracking)({
            cleanupTrackingsForHandoff: () =>
              Effect.succeed({ cancelledCount: 0, trimmedCount: 0 }),
          }),
          Layer.mock(ClubOutreach.ClubOutreach)({ bindHub: () => {}, clearHub: () => {} }),
          NodeCrypto.layer,
        );
        return Layer.merge(
          dependencies,
          McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(dependencies)),
        );
      };

      const callAs = <Name extends "club_task_handoff" | "club_task_query" | "club_task_finish">(
        caller: OrchestrationV2ThreadShell,
        name: Name,
        input: ClubToolInput<Name>,
      ) => callClubTool(name, input).pipe(Effect.provide(layerFor(caller)));

      return Effect.gen(function* () {
        expect(
          yield* callAs(agentADm, "club_task_handoff", {
            location: "dm",
            taskNumber,
            targetAgentId: agentBId,
            autoStart: false,
          }),
        ).toMatchObject({
          status: "completed",
          threadId: taskId,
          taskNumber,
          previousAgentId: agentAId,
          agentId: agentBId,
        });
        expect(threads.get(taskId)?.projectId).toBe(subProjectId);

        expect(
          yield* callAs(agentBDm, "club_task_query", { query: `#${taskNumber}` }),
        ).toMatchObject({
          tasks: [
            expect.objectContaining({
              threadId: taskId,
              taskNumber,
              agentId: agentBId,
              canFollowUp: true,
              canJoin: false,
            }),
          ],
        });

        expect(
          yield* callAs(agentBDm, "club_task_finish", { taskNumber, action: "complete" }),
        ).toEqual({ taskNumber, status: "completed" });
        expect(finished).toEqual([taskId]);

        expect(
          yield* callAs(agentCDm, "club_task_query", { query: `#${taskNumber}` }),
        ).toMatchObject({
          tasks: [
            expect.objectContaining({
              threadId: taskId,
              taskNumber,
              agentId: agentBId,
              canFollowUp: true,
            }),
          ],
        });
        expect(
          yield* callAs(agentCDm, "club_task_finish", { taskNumber, action: "complete" }),
        ).toMatchObject({ code: "thread_not_found" });

        expect(
          yield* callAs(agentBDm, "club_task_handoff", {
            location: "dm",
            taskNumber,
            targetAgentId: agentCId,
            autoStart: false,
          }),
        ).toMatchObject({
          status: "completed",
          threadId: taskId,
          taskNumber,
          previousAgentId: agentBId,
          agentId: agentCId,
        });
        expect(
          yield* callAs(agentBDm, "club_task_finish", { taskNumber, action: "complete" }),
        ).toMatchObject({ code: "thread_not_found" });

        const outsideAgentDmId = ThreadId.make("outside-agent-dm");
        const outsideAgentDm: OrchestrationV2ThreadShell = {
          ...liveThreadShell(outsideAgentDmId),
          title: "外部未注册 Agent",
          projectId: parentProjectId,
          club: { kind: "dm", agentId: "outside-unregistered-agent" },
        };
        threads.set(outsideAgentDmId, outsideAgentDm);
        expect(
          yield* callAs(outsideAgentDm, "club_task_query", { query: `#${taskNumber}` }),
        ).toEqual({ tasks: [] });
        expect(
          yield* callAs(outsideAgentDm, "club_task_handoff", {
            location: "dm",
            taskId,
            targetAgentId: agentBId,
            autoStart: false,
          }),
        ).toMatchObject({ code: "task_not_found" });
      });
    },
  );

  it.effect(
    "club_task_handoff 支持跨运行时切模型自动接棒、按 taskNumber+targetAgent 直达，以及非 Owner 异步确认卡",
    () => {
      const taskId = ThreadId.make("task:handoff-cross");
      const taskByNumId = ThreadId.make("task:handoff-by-number");
      const taskAsyncId = ThreadId.make("task:handoff-async");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const targetDmSelection = {
        instanceId: claudeInstanceId,
        model: "claude-opus-4-6",
        options: [{ id: "reasoningEffort", value: "max" }],
      };
      const targetDm = dmShell("target-agent", { modelSelection: targetDmSelection });
      const crossTask = taskShell(taskId, "current-agent", threadId, {
        title: "重构部署脚本",
        taskNumber: 77,
        activeRunId: null,
      });
      const numTask = taskShell(taskByNumId, "current-agent", threadId, {
        title: "清理旧配置",
        taskNumber: 88,
        activeRunId: null,
      });
      const asyncTask = taskShell(taskAsyncId, "current-agent", threadId, {
        title: "异步移交验证",
        taskNumber: 89,
        activeRunId: null,
      });
      const clubAgents = {
        "current-agent": { ...seed, name: "小码" },
        "target-agent": {
          ...seed,
          name: "小测",
          modelSelection: {
            provider: "claudeAgent" as const,
            instanceId: claudeInstanceId,
            model: "claude-sonnet-4-6",
          },
        },
      };

      const { dispatched, dispatch } = makeMetadataDispatchMock((cmd) => ({
        title: cmd.threadId === taskByNumId ? numTask.title : crossTask.title,
      }));
      const actions: Array<unknown> = [];
      const ownerLayer = scenario(
        (action) => {
          actions.push(action);
          return { status: "approved" as const };
        },
        { clubAgents, threads: [crossTask, numTask, targetDm], dispatch },
      );

      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-handoff");
      const nonOwnerLayer = scenario(denyHost("非 Owner 触发未确认前不得直接执行移交"), {
        ownerInput: false,
        clubAgents,
        threads: [asyncTask],
        enqueueConfirm,
      });

      return Effect.gen(function* () {
        // 1. 跨运行时切换接收方 modelSelection 并携带交接说明自动接棒。
        expect(
          yield* callClubTool("club_task_handoff", {
            location: "dm",
            taskId,
            targetAgentId: "target-agent",
            handoffNote: "已完成脚本拆分，下一步补齐回归验证。",
          }).pipe(Effect.provide(ownerLayer)),
        ).toMatchObject({
          threadId: taskId,
          taskNumber: 77,
          previousAgentId: "current-agent",
          agentId: "target-agent",
          started: true,
        });
        expect(actions[0]).toEqual({
          kind: "handoff_dm_task",
          agentId: "current-agent",
          targetAgentId: "target-agent",
        });
        expect(dispatched[0]).toMatchObject({
          type: "thread.metadata.update",
          threadId: taskId,
          club: { kind: "task", agentId: "target-agent", sourceThreadId: threadId },
          modelSelection: targetDmSelection,
        });
        expect(dispatched[1]).toMatchObject({
          type: "message.dispatch",
          threadId: taskId,
          createdBy: "agent",
          creationSource: "mcp",
        });
        expect(String(dispatched[1]?.text)).toContain("小码");
        expect(String(dispatched[1]?.text)).toContain("已完成脚本拆分，下一步补齐回归验证。");

        // 2. 按 taskNumber 和 targetAgent 名字直达且无需 location。
        expect(
          yield* callClubTool("club_task_handoff", {
            taskNumber: 88,
            targetAgent: "小测",
          }).pipe(Effect.provide(ownerLayer)),
        ).toMatchObject({
          threadId: taskByNumId,
          taskNumber: 88,
          previousAgentId: "current-agent",
          agentId: "target-agent",
        });

        // 3. 非 Owner 直发时落库异步确认卡并立即返回 pending。
        expect(
          yield* callClubTool("club_task_handoff", {
            taskNumber: 89,
            targetAgent: "小测",
            handoffNote: "请接手完成验证",
          }).pipe(Effect.provide(nonOwnerLayer)),
        ).toMatchObject({
          status: "pending",
          confirmId: "confirm-handoff-1",
          threadId: taskAsyncId,
          taskNumber: 89,
          previousAgentId: "current-agent",
          agentId: "target-agent",
        });
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.payload).toMatchObject({
          kind: "task_handoff",
          taskId: taskAsyncId,
          fromAgentId: "current-agent",
          toAgentId: "target-agent",
          autoStart: true,
          handoffNote: "请接手完成验证",
        });
      });
    },
  );

  it.effect("club_task_track 按线程跟踪同 Owner 的群任务，不能跟踪仅协办的他人任务", () => {
    const caller = dmShell("current-agent");
    const target = hubRoomCaller("hub-task", "another-agent", "task");
    let currentUserId = "owner";
    const track = () =>
      callClubTool("club_task_track", { action: "create", threadIds: [target.id] });
    return Effect.gen(function* () {
      expect(yield* track()).toMatchObject({ status: "already_terminal" });
      currentUserId = "other";
      expect(yield* track()).toMatchObject({ code: "thread_not_found" });
    }).pipe(
      provide(
        (action) =>
          action.kind === "hub" && action.request.operation === "task_index"
            ? hubTaskIndexResult("another-agent", currentUserId)
            : unavailableHost(),
        {
          caller,
          threads: [caller, target],
          tracking: {
            createTracking: () =>
              Effect.succeed({ status: "already_terminal" as const, tasks: [] }),
          },
        },
      ),
    );
  });

  it.effect("club_task_track 支持按编号和 threadId 创建、查看与取消跟踪", () => {
    const dmId = ThreadId.make("dm-track");
    const task1Id = ThreadId.make("task:track-1");
    const task2Id = ThreadId.make("task:track-2");
    const caller = dmShell("current-agent", { id: dmId });
    let activeRunId: RunId | null = RunId.make("original-run");
    const createdInputs: Array<{
      readonly dmThreadId: ThreadId;
      readonly taskThreadIds: ReadonlyArray<ThreadId>;
      readonly note?: string | undefined;
    }> = [];
    const cancelledIds: Array<string> = [];
    const record = makeTrackingRecord({
      dmThreadId: dmId,
      taskThreadIds: [task1Id, task2Id],
      note: "完成后汇报",
    });
    const evals: ReadonlyArray<ClubTaskTracking.ClubTaskStatusEvaluation> = [
      { threadId: task1Id, taskNumber: 61, title: "任务一", state: "active" },
      { threadId: task2Id, taskNumber: 62, title: "任务二", state: "active" },
    ];
    return Effect.gen(function* () {
      expect(
        yield* callClubTool("club_task_track", {
          action: "create",
          taskNumbers: [61],
          threadIds: [task2Id],
          note: "完成后汇报",
        }),
      ).toMatchObject({
        status: "tracking",
        tracking: { trackingId: "track:abc", status: "active" },
      });
      expect(createdInputs).toEqual([
        { dmThreadId: dmId, taskThreadIds: [task2Id, task1Id], note: "完成后汇报" },
      ]);
      expect(yield* callClubTool("club_task_track", { action: "list" })).toMatchObject({
        trackings: [{ trackingId: "track:abc", status: "active" }],
      });
      expect(
        yield* callClubTool("club_task_track", { action: "cancel", trackingId: "track:abc" }),
      ).toEqual({ trackingId: "track:abc", status: "cancelled", wasActive: true });
      expect(cancelledIds).toEqual(["track:abc"]);
      activeRunId = null;
      expect(yield* callClubTool("club_task_track", { action: "list" })).toMatchObject({
        code: "parent_not_active",
      });
    }).pipe(
      provide(unavailableHost, {
        caller,
        getActiveRunId: () => activeRunId,
        clubAgents: { "current-agent": seed },
        threads: [
          caller,
          taskShell(task1Id, "current-agent", dmId, { taskNumber: 61, title: "任务一" }),
          taskShell(task2Id, "current-agent", dmId, { taskNumber: 62, title: "任务二" }),
        ],
        tracking: {
          createTracking: (input) =>
            Effect.sync(() => {
              createdInputs.push({
                dmThreadId: input.dmThreadId,
                taskThreadIds: input.taskThreadIds,
                note: input.note,
              });
              return { status: "tracking" as const, tracking: record, tasks: evals };
            }),
          listTrackings: () => Effect.succeed([{ tracking: record, tasks: evals }]),
          cancelTracking: ({ trackingId }) =>
            Effect.sync(() => {
              cancelledIds.push(trackingId);
              return { trackingId, status: "cancelled" as const, wasActive: true };
            }),
        },
      }),
    );
  });

  it.effect(
    "club_task_create(start: false) 后 club_task_handoff(autoStart: true) 的任务在 query/track/join/finish 与新旧负责方间保持可见性与隔离一致",
    () => {
      const aJiangId = "agent-ajiang";
      const kobeId = "agent-kobe";
      const thirdId = "agent-sol";
      const aJiangDmId = ThreadId.make(aJiangId);
      const taskId = ThreadId.make("task:handoff-112");
      const taskNumber = 112;
      const codexSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
      const clubAgents = {
        [aJiangId]: { ...seed, name: "A酱", modelSelection: codexSelection },
        [kobeId]: { ...seed, name: "Kobe", modelSelection: codexSelection },
        [thirdId]: { ...seed, name: "Sol", modelSelection: codexSelection },
        "agent-other-project": { ...seed, name: "异项目助手", modelSelection: codexSelection },
      };
      const aJiangDm = dmShell(aJiangId, { title: "A酱" });
      const kobeDm = dmShell(kobeId, { title: "Kobe" });
      const thirdDm = dmShell(thirdId, { title: "Sol" });
      const otherProjectDm = dmShell("agent-other-project", {
        title: "异项目助手",
        projectId: ProjectId.make("other-project"),
      });
      const threads = new Map<ThreadId, OrchestrationV2ThreadShell>(
        [aJiangDm, kobeDm, thirdDm, otherProjectDm].map((t) => [t.id, t]),
      );
      const trackedCalls: Array<ReadonlyArray<ThreadId>> = [];
      const finished: Array<ThreadId> = [];
      const { dispatch } = makeMetadataDispatchMock((command) => {
        if (command.type === "thread.metadata.update") {
          const current = threads.get(command.threadId as ThreadId)!;
          threads.set(current.id, {
            ...current,
            club: command.club as OrchestrationV2ThreadShell["club"],
          });
          return { title: current.title };
        }
      });

      const callAs = <Name extends ClubToolName>(
        caller: OrchestrationV2ThreadShell,
        tool: Name,
        input: ClubToolInput<Name>,
      ) =>
        callClubTool(tool, input).pipe(
          provide(() => ({ status: "approved" as const }), {
            caller,
            ownerInput: true,
            clubAgents,
            threads: () => [...threads.values()],
            createThreads: (_scope, createInput, _companions, options) =>
              Effect.sync(() => {
                expect(options).toEqual({ startRun: false });
                const title = createInput.threads[0]!.title ?? "核查生产批次";
                threads.set(
                  taskId,
                  taskShell(taskId, aJiangId, aJiangDmId, { title, taskNumber, activeRunId: null }),
                );
                return {
                  threads: [
                    makeCreatedThread(taskId, title, {
                      model: "gpt-5.4",
                      link: `[${title}](thread://${taskId})`,
                    }),
                  ],
                };
              }),
            finish: (command) =>
              Effect.sync(() => {
                finished.push(command.threadId);
                return { sequence: finished.length, storedEvents: [] };
              }),
            dispatch,
            tracking: {
              createTracking: ({ taskThreadIds }) =>
                Effect.sync(() => {
                  trackedCalls.push(taskThreadIds);
                  return {
                    status: "tracking" as const,
                    tracking: makeTrackingRecord({
                      trackingId: "track:112",
                      dmThreadId: caller.id,
                      agentId: caller.club?.agentId ?? aJiangId,
                      taskThreadIds,
                    }),
                    tasks: taskThreadIds.map((id) => ({
                      threadId: id,
                      taskNumber,
                      title: "核查生产批次",
                      state: "active" as const,
                    })),
                  };
                }),
            },
          }),
        );

      const expectQueryTask = (canJoin: boolean) => ({
        tasks: [
          expect.objectContaining({
            threadId: taskId,
            taskNumber,
            agentId: kobeId,
            canFollowUp: true,
            canJoin,
          }),
        ],
      });
      const expectTracked = {
        status: "tracking",
        tracking: { tasks: [expect.objectContaining({ threadId: taskId, taskNumber })] },
      };

      return Effect.gen(function* () {
        expect(
          yield* callAs(aJiangDm, "club_task_create", {
            location: "dm",
            title: "核查生产批次",
            prompt: "先创建暂不启动，再移交给 Kobe。",
            start: false,
          }),
        ).toMatchObject({ threads: [{ threadId: taskId, taskNumber }] });

        expect(
          yield* callAs(aJiangDm, "club_task_handoff", {
            location: "dm",
            taskNumber,
            targetAgentId: kobeId,
            autoStart: true,
            handoffNote: "请接手核查。",
          }),
        ).toMatchObject({
          threadId: taskId,
          taskNumber,
          previousAgentId: aJiangId,
          agentId: kobeId,
          started: true,
        });

        expect(
          yield* callAs(aJiangDm, "club_task_query", { query: `#${taskNumber}` }),
        ).toMatchObject(expectQueryTask(true));
        expect(yield* callAs(aJiangDm, "club_task_query", {})).toMatchObject({
          tasks: [expect.objectContaining({ threadId: taskId, taskNumber, canJoin: true })],
        });

        expect(
          yield* callAs(aJiangDm, "club_task_track", {
            action: "create",
            taskNumbers: [taskNumber],
          }),
        ).toMatchObject(expectTracked);
        expect(
          yield* callAs(aJiangDm, "club_task_track", { action: "create", threadIds: [taskId] }),
        ).toMatchObject(expectTracked);
        expect(trackedCalls).toEqual([[taskId], [taskId]]);

        expect(
          yield* callAs(aJiangDm, "club_task_join", {
            taskNumber,
            message: "我补充一份核查清单。",
          }),
        ).toMatchObject({ threadId: taskId });
        expect(
          yield* callAs(thirdDm, "club_task_join", {
            threadId: taskId,
            message: "Sol 也来协助核查。",
          }),
        ).toMatchObject({ threadId: taskId });

        expect(yield* callAs(kobeDm, "club_task_query", { query: `#${taskNumber}` })).toMatchObject(
          expectQueryTask(false),
        );
        expect(
          yield* callAs(kobeDm, "club_task_finish", { taskNumber, action: "complete" }),
        ).toEqual({ taskNumber, status: "completed" });

        expect(
          yield* callAs(otherProjectDm, "club_task_query", { query: `#${taskNumber}` }),
        ).toMatchObject(expectQueryTask(false));
        expect(
          yield* callAs(otherProjectDm, "club_task_track", {
            action: "create",
            taskNumbers: [taskNumber],
          }),
        ).toMatchObject(expectTracked);
        expect(
          yield* callAs(otherProjectDm, "club_task_join", {
            threadId: taskId,
            message: "跨项目不得加入",
          }),
        ).toMatchObject({ code: "thread_not_found" });
        const task = threads.get(taskId)!;
        if (task.club?.kind !== "task") throw new Error("expected task");
        threads.set(taskId, {
          ...task,
          club: { ...task.club, zoomSourceThreadId: otherProjectDm.id },
        });
        expect(
          yield* callAs(otherProjectDm, "club_task_query", { query: "#" + taskNumber }),
        ).toMatchObject(expectQueryTask(true));
        expect(
          yield* callAs(otherProjectDm, "club_task_join", {
            taskNumber,
            message: "加入从本私聊发起的 Zoom 任务",
          }),
        ).toMatchObject({ threadId: taskId });
        expect(
          yield* callAs(otherProjectDm, "club_task_finish", { taskNumber, action: "complete" }),
        ).toMatchObject({ status: "completed" });
      });
    },
  );

  it.effect(
    "个人任务会话中可调用 club_task_track 与 club_task_handoff 协作其他任务，并禁止跟踪或交接当前运行中的自身任务",
    () => {
      const partyId = "agent-party";
      const partyDmId = ThreadId.make(partyId);
      const callerTaskId = ThreadId.make("task:caller-201");
      const peerStoppedTaskId = ThreadId.make("task:peer-202");
      const callerTask = taskShell(callerTaskId, "current-agent", threadId, {
        title: "主控任务",
        taskNumber: 201,
      });
      const peerStoppedTask = taskShell(peerStoppedTaskId, partyId, partyDmId, {
        title: "已停下来的任务",
        taskNumber: 202,
        activeRunId: null,
      });
      const tracked: Array<{ dmThreadId: ThreadId; taskThreadIds: ReadonlyArray<ThreadId> }> = [];
      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-handoff", {
        deliveredToThreadId: callerTaskId,
      });

      return Effect.gen(function* () {
        expect(
          yield* callClubTool("club_task_track", { action: "create", taskNumbers: [202] }),
        ).toMatchObject({ status: "tracking", tracking: { trackingId: "track:from-task" } });
        expect(tracked).toEqual([{ dmThreadId: callerTaskId, taskThreadIds: [peerStoppedTaskId] }]);

        // 禁止跟踪当前任务自身（防循环）。
        expect(
          yield* callClubTool("club_task_track", { action: "create", taskNumbers: [201] }),
        ).toMatchObject({ code: "thread_not_found" });

        // 个人任务会话中移交其他已停止的自有任务：非 Owner 原始输入时沿用异步确认卡。
        expect(
          yield* callClubTool("club_task_handoff", {
            taskNumber: 202,
            targetAgent: "阿妍",
            handoffNote: "请接手继续推进。",
          }),
        ).toMatchObject({
          status: "pending",
          confirmId: "confirm-handoff-1",
          previousAgentId: partyId,
          agentId: "agent-ayan",
        });
        expect(confirms[0]?.payload).toMatchObject({
          kind: "task_handoff",
          taskId: peerStoppedTaskId,
          fromAgentId: partyId,
          toAgentId: "agent-ayan",
        });

        // 禁止交接当前运行中的任务自身。
        expect(
          yield* callClubTool("club_task_handoff", { taskId: callerTaskId, targetAgent: "阿妍" }),
        ).toMatchObject({ code: "task_not_found" });
      }).pipe(
        provide(denyHost("非 Owner 直发应走异步确认卡"), {
          caller: callerTask,
          ownerInput: false,
          clubAgents: {
            "current-agent": { ...seed, name: "老大" },
            [partyId]: { ...seed, name: "Party" },
            "agent-ayan": { ...seed, name: "阿妍" },
          },
          threads: [dmShell(partyId, { title: "Party" }), callerTask, peerStoppedTask],
          tracking: {
            createTracking: (input) => {
              tracked.push({ dmThreadId: input.dmThreadId, taskThreadIds: input.taskThreadIds });
              return Effect.succeed({
                status: "tracking" as const,
                tracking: makeTrackingRecord({
                  trackingId: "track:from-task",
                  dmThreadId: input.dmThreadId,
                  agentId: input.agentId,
                  taskThreadIds: input.taskThreadIds,
                  note: input.note ?? null,
                }),
                tasks: [
                  {
                    threadId: peerStoppedTaskId,
                    taskNumber: 202,
                    title: peerStoppedTask.title,
                    state: "active" as const,
                  },
                ],
              });
            },
          },
          enqueueConfirm,
        }),
      );
    },
  );
});

describe("club_agent_profile & own_agent send", () => {
  it.effect("自有 Agent 档案直接保存并同步活跃私聊标题", () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const currentDm = dmShell("current-agent", { id: threadId, title: "旧名" });
    return Effect.gen(function* () {
      const result = yield* callClubTool("club_agent_profile_update", { name: "新名" });
      const saved = yield* (yield* Settings.ServerSettingsService).getSettings;
      expect(saved.clubAgents["current-agent"]?.name).toBe("新名");
      expect(saved.clubAgents["another-agent"]).toEqual(seed);
      expect(result).toMatchObject({ name: "新名" });
      expect(dispatched).toEqual([
        expect.objectContaining({
          type: "thread.metadata.update",
          threadId: currentDm.id,
          title: "新名",
        }),
      ]);
    }).pipe(
      provide(denyHost("修改自有档案不需要弹窗"), {
        caller: currentDm,
        threads: [currentDm],
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command as unknown as Record<string, unknown>);
            return { sequence: dispatched.length, storedEvents: [] } as never;
          }),
      }),
    );
  });

  it.effect(
    "club_send_message 统一寻址支持本机自有 Agent 私聊、任务跟进/纠偏，并拒绝自发、冲突目标与越权目标",
    () => {
      const ayanId = "agent-ayan";
      const ayanDmId = ThreadId.make(ayanId);
      const partyId = "agent-party";
      const partyDmId = ThreadId.make(partyId);
      const partyProjectId = ProjectId.make("project:party");
      const partyTaskId = ThreadId.make("task:party-172");
      const selfTaskId = ThreadId.make("task:self-173");
      const sentCalls: Array<
        Parameters<Orchestrator.OrchestratorMcpServiceShape["sendToThread"]>[1]
      > = [];

      return Effect.gen(function* () {
        const send = (input: ClubToolInput<"club_send_message">) =>
          callClubTool("club_send_message", input);
        expect(yield* send({ to: "阿妍", text: "请帮我核对一下日程" })).toMatchObject({
          status: "sent",
          target: "own_agent",
          threadId: ayanDmId,
          targetKind: "dm",
          targetAgentId: ayanId,
          targetAgentName: "阿妍",
          delivery: "started",
        });

        expect(
          yield* send({
            taskNumber: 172,
            text: "先暂停一下，补一条交互条要求",
            mode: "steer",
          }),
        ).toMatchObject({
          status: "sent",
          threadId: partyTaskId,
          targetKind: "task",
          targetAgentId: partyId,
          targetAgentName: "Party",
          taskNumber: 172,
          delivery: "steered",
        });
        expect(sentCalls[1]).toMatchObject({ threadId: partyTaskId, mode: "steer" });

        // 私聊跟进自己的个人任务（按编号或 threadId）仍正常放行。
        expect(
          yield* send({
            taskNumber: 173,
            text: "补充一条跟进要求",
          }),
        ).toMatchObject({
          status: "sent",
          target: "local_task",
          threadId: selfTaskId,
          targetKind: "task",
          targetAgentId: "current-agent",
          targetAgentName: "老大",
          taskNumber: 173,
          delivery: "started",
        });
        expect(
          yield* send({
            threadId: selfTaskId,
            text: "按 threadId 补充一条跟进",
          }),
        ).toMatchObject({
          status: "sent",
          target: "local_task",
          threadId: selfTaskId,
          targetKind: "task",
          targetAgentId: "current-agent",
        });

        // 自发私聊、冲突目标、陌生 Agent 任务均拒绝。
        expect(yield* send({ to: "老大", text: "给自己发" })).toMatchObject({
          code: "invalid_request",
        });
        expect(yield* send({ to: "阿妍", taskNumber: 172, text: "冲突目标" })).toMatchObject({
          code: "invalid_request",
        });
        expect(yield* send({ taskNumber: 999, text: "越权目标" })).toMatchObject({
          code: "thread_not_found",
        });
      }).pipe(
        provide(unavailableHost, {
          clubAgents: {
            "current-agent": { ...seed, name: "老大" },
            [ayanId]: { ...seed, name: "阿妍" },
            [partyId]: { ...seed, name: "Party", defaultProjectId: partyProjectId },
          },
          threads: [
            dmShell(ayanId, { title: "阿妍" }),
            dmShell(partyId, { title: "Party", projectId: partyProjectId }),
            taskShell(partyTaskId, partyId, partyDmId, {
              title: "推进 #2959",
              taskNumber: 172,
              projectId: partyProjectId,
            }),
            taskShell(selfTaskId, "current-agent", threadId, {
              title: "自己的任务",
              taskNumber: 173,
            }),
            taskShell("task:foreign-999", "stranger-agent", partyDmId, {
              title: "陌生 Agent 任务",
              taskNumber: 999,
            }),
          ],
          projectRecords: triggerMessageRecord("帮我联系阿妍"),
          sendToThread: (_scope, input) => {
            sentCalls.push(input);
            return Effect.succeed({
              threadId: input.threadId,
              link: `[link](t3-thread://v2/club-test/${input.threadId})`,
              messageId: MessageId.make(`msg:sent:${sentCalls.length}`),
              runId: RunId.make(`run:sent:${sentCalls.length}`),
              status: "running" as const,
              delivery: input.mode === "steer" ? ("steered" as const) : ("started" as const),
            });
          },
        }),
      );
    },
  );
});

describe("club_send_message", () => {
  it.effect(
    "个人任务中 club_send_message 拦截未带 target=dm 发往同伴或自己私聊，仅显式 target=dm 才走主私聊",
    () => {
      const task = taskShell("task:original", "current-agent", threadId, { taskNumber: 81 });
      const siblingTaskId = ThreadId.make("task:sibling-82");
      const privateTargets: ThreadId[] = [];
      let dispatchedCount = 0;
      return Effect.gen(function* () {
        const send = (input: ClubToolInput<"club_send_message">) =>
          callClubTool("club_send_message", input);
        // 在自己的个人任务内不带 target="dm" 通过统一寻址或 threadId 发回自己/同伴主私聊均拦截。
        for (const target of [
          { to: "小 P" },
          { targetKind: "own_agent" as const, targetId: "peer" },
          { threadId: ThreadId.make("peer") },
        ]) {
          expect(yield* send({ ...target, text: "复核" })).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("club_message_agent"),
          });
        }
        for (const selfTarget of [
          { to: "老大" },
          { targetKind: "own_agent" as const, targetId: "current-agent" },
          { threadId },
        ]) {
          expect(yield* send({ ...selfTarget, text: "转回私聊" })).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining('target="dm"'),
          });
        }
        expect(dispatchedCount).toBe(0);
        expect(privateTargets).toEqual([]);
        expect(yield* send({ target: "dm", to: "小 P", text: "私聊" })).toMatchObject({
          targetKind: "dm",
        });
        expect(
          yield* send({
            target: "dm",
            targetId: "current-agent",
            targetKind: "own_agent",
            text: "回报",
          }),
        ).toMatchObject({ targetKind: "dm" });
        expect(yield* send({ target: "dm", to: "老大", text: "按名称回报" })).toMatchObject({
          targetKind: "dm",
        });
        // 从当前任务跟进自己的另一条个人任务仍正常放行。
        expect(yield* send({ taskNumber: 82, text: "同步给兄弟任务" })).toMatchObject({
          status: "sent",
          target: "local_task",
          threadId: siblingTaskId,
          targetKind: "task",
        });
        expect(privateTargets).toEqual(["peer", threadId, threadId, siblingTaskId]);
      }).pipe(
        provide(unavailableHost, {
          caller: task,
          clubAgents: {
            "current-agent": { ...seed, name: "老大" },
            peer: { ...seed, name: "小 P" },
          },
          threads: [
            dmShell("peer"),
            dmShell("current-agent", { id: threadId }),
            taskShell(siblingTaskId, "current-agent", threadId, { taskNumber: 82 }),
          ],
          projectRecords: triggerMessageRecord("请复核"),
          dispatch: () => {
            dispatchedCount += 1;
            return Effect.succeed({ sequence: dispatchedCount, storedEvents: [] });
          },
          sendToThread: (_scope, input) => {
            privateTargets.push(input.threadId);
            return Effect.succeed({
              threadId: input.threadId,
              link: "link",
              messageId: MessageId.make("sent"),
              runId: RunId.make("sent"),
              status: "running" as const,
              delivery: "started" as const,
            });
          },
        }),
      );
    },
  );

  it.effect.each(["web", "mobile"] as const)(
    "用户从 %s 直接发指令时，club_send_message(target=group) 无需桌面确认窗即可发送并支持幂等与多段消息",
    (creationSource) => {
      const actions: Array<
        ClubHubAction & { readonly request: { readonly operation: "send_message" } }
      > = [];
      const room = creationSource === "mobile" ? groupTaskRoom : makeHubGroup({ id: "hub-group" });
      return Effect.gen(function* () {
        const send = (input: Omit<ClubToolInput<"club_send_message">, "target" | "groupId">) =>
          callClubTool("club_send_message", { target: "group", groupId: room.id, ...input });

        const first = yield* send({
          text: "@Claude-乐迪 第一段需求",
          mentionUserIds: ["user-1", "user-1"],
          mentionAgentIds: ["peer-agent", "peer-agent"],
        });
        const firstRetry = yield* send({
          text: "@Claude-乐迪 第一段需求",
          mentionUserIds: ["user-1"],
          mentionAgentIds: ["peer-agent"],
        });
        const second = yield* send({
          text: "@Claude-乐迪 第二段需求",
          mentionAgentIds: ["peer-agent"],
          replyToSeq: 1,
        });
        const keyedA = yield* send({ text: "@Claude-乐迪 第三段需求", clientRequestId: "seg-3" });
        const keyedB = yield* send({ text: "@Claude-乐迪 第三段需求", clientRequestId: "seg-3" });

        expect(actions).toHaveLength(5);
        for (const action of actions) expect(action.agentId).toBe("current-agent");
        const sendInputs = actions.map((a) => a.request.input);
        expect(sendInputs[0]!.mentions).toEqual([
          { actorKind: "user", actorId: "user-1" },
          { actorKind: "agent", actorId: "peer-agent" },
        ]);
        expect(sendInputs[0]!.clientMsgId).toBe(sendInputs[1]!.clientMsgId);
        expect(sendInputs[2]!.clientMsgId).not.toBe(sendInputs[0]!.clientMsgId);
        expect(sendInputs[2]!.replyToSeq).toBe(1);
        expect(sendInputs[3]!.clientMsgId).toBe(sendInputs[4]!.clientMsgId);
        expect(first).toMatchObject({
          status: "sent",
          target: "group",
          message: { senderKind: "agent", senderId: "current-agent" },
          approvals: [{ requesterUserId: "owner-user", agentId: "peer-agent" }],
        });
        expect(firstRetry).toBeDefined();
        expect(second).toBeDefined();
        expect(keyedA).toBeDefined();
        expect(keyedB).toBeDefined();
      }).pipe(
        provide(
          hubMock((req, action) => {
            if (req.operation === "room") {
              expect(req.roomId).toBe(room.id);
              return hubRoomOk(room);
            }
            if (req.operation !== "send_message") throw new Error("Expected hub send_message");
            expect(req.roomId).toBe(room.id);
            actions.push(action as ClubHubAction & { request: { operation: "send_message" } });
            const seq = actions.length;
            return makeHubSendResult(action, {
              seq,
              mentions: [
                { actorKind: "user", actorId: "user-1" },
                { actorKind: "agent", actorId: "peer-agent" },
              ],
              approvals: [
                {
                  id: `approval-${seq}`,
                  roomId: room.id,
                  requestSeq: seq,
                  requesterUserId: "owner-user",
                  agentId: "peer-agent",
                  ownerUserId: "peer-owner",
                  status: "pending",
                  decisionSeq: null,
                  taskRoomId: null,
                  scope: null,
                  revokedAt: null,
                  createdAt: "2026-01-01T00:00:00.000Z",
                },
              ],
            });
          }),
          {
            ownerInput: false,
            projectRecords: triggerMessageRecord("去群里发消息 @Claude-乐迪", { creationSource }),
          },
        ),
      );
    },
  );

  it.effect(
    "club_send_message 支持按群名与 @ 名称一次直发，遇到错别字时拒发并返回同音建议和群成员",
    () => {
      const sentCalls: Array<ClubHubAction["request"]> = [];
      const clubDevRoom = makeHubGroup({
        id: "room-club-dev",
        name: "club开发群",
        members: [
          makeHubAgentMember("room-club-dev", "agent-ledi", "Claude-乐迪"),
          makeHubUserMember("room-club-dev", makeHubUser("user-wutong", "吴桐", "test-wt")),
        ],
      });

      return Effect.gen(function* () {
        // 1. 错别字 @乐弟 -> 拒发（不调 send_message），返回同音建议与群成员列表。
        expect(
          yield* callClubTool("club_send_message", {
            target: "group",
            group: "club开发群",
            mentionNames: ["乐弟"],
            text: "@乐弟 帮忙看一下",
          }),
        ).toMatchObject({
          status: "needs_confirmation",
          sent: false,
          target: "group",
          reason: "mention_not_found",
          resolvedGroup: { id: "room-club-dev", name: "club开发群" },
          suggestions: [
            expect.objectContaining({
              actorKind: "agent",
              actorId: "agent-ledi",
              name: "Claude-乐迪",
              matchReason: "homophone",
            }),
          ],
          groupMembers: expect.arrayContaining([
            expect.objectContaining({ actorId: "agent-ledi", name: "Claude-乐迪" }),
            expect.objectContaining({ actorId: "user-wutong", name: "吴桐" }),
          ]),
        });
        expect(sentCalls).toHaveLength(0);

        // 2. 群内唯一命中 @乐迪 -> 1 次直发并回传 resolvedGroup / resolvedMentions。
        expect(
          yield* callClubTool("club_send_message", {
            target: "group",
            group: "club开发群",
            mentionNames: ["乐迪"],
            text: "@Claude-乐迪 帮忙看一下",
          }),
        ).toMatchObject({
          status: "sent",
          target: "group",
          resolvedGroup: { id: "room-club-dev", name: "club开发群" },
          resolvedMentions: [{ actorKind: "agent", actorId: "agent-ledi", name: "Claude-乐迪" }],
        });
        expect(sentCalls).toHaveLength(1);
        expect(sentCalls[0]).toMatchObject({
          operation: "send_message",
          roomId: "room-club-dev",
          input: { mentions: [{ actorKind: "agent", actorId: "agent-ledi" }] },
        });
      }).pipe(
        provide(
          hubMock((req, action) => {
            if (req.operation === "rooms") return hubOk({ rooms: [clubDevRoom] });
            if (req.operation === "send_message") {
              sentCalls.push(req);
              return makeHubSendResult(action, { id: "m-sent-1", seq: 13 });
            }
            throw new Error(`Unexpected hub operation: ${req.operation}`);
          }),
          { projectRecords: triggerMessageRecord("在 club开发群 @乐迪 帮忙看一下") },
        ),
      );
    },
  );

  it.effect(
    "club_send_message(target=person) 拦截未命中/重名且零写入，唯一姓名或 personId 时创建 dm_human 并以 Agent 身份直发",
    () => {
      const zhangsanA = makeHubUser("u-zs-1", "张三", "zhangsan01");
      const zhangsanB = makeHubUser("u-zs-2", "张三", "zhangsan02");
      const wutong = makeHubUser("u-wx", "吴桐", "test-wt");
      const hubWrites: Array<ClubHubAction["request"]> = [];

      return Effect.gen(function* () {
        const send = (input: Omit<ClubToolInput<"club_send_message">, "target">) =>
          callClubTool("club_send_message", { target: "person", ...input });

        // 1. 未命中 -> needs_confirmation + 建议，零 Hub 写入。
        expect(yield* send({ person: "梧同", text: "你好" })).toMatchObject({
          status: "needs_confirmation",
          sent: false,
          target: "person",
          reason: "person_not_found",
          suggestions: [expect.objectContaining({ id: "u-wx", name: "吴桐", account: "test-wt" })],
        });

        // 2. 重名「张三」-> person_ambiguous + 候选，零 Hub 写入。
        expect(yield* send({ person: "张三", text: "你好" })).toMatchObject({
          status: "needs_confirmation",
          sent: false,
          target: "person",
          reason: "person_ambiguous",
          candidates: [
            { id: "u-zs-1", name: "张三", account: "zhangsan01" },
            { id: "u-zs-2", name: "张三", account: "zhangsan02" },
          ],
        });
        expect(hubWrites).toEqual([]);

        // 3. 精确姓名唯一命中直发。
        expect(yield* send({ person: "吴桐", text: "明早开会" })).toMatchObject({
          status: "sent",
          target: "person",
          resolvedPerson: { id: "u-wx", name: "吴桐", account: "test-wt" },
        });

        // 4. 显式 personId 直发，创建 dm_human 并以 Agent 身份发送。
        expect(yield* send({ personId: "bob", text: "Alice 让我转告：明早开会" })).toMatchObject({
          status: "sent",
          target: "person",
          message: { roomId: "hub-dm-bob", senderKind: "agent", senderId: "current-agent" },
        });
        expect(hubWrites.map((req) => req.operation)).toEqual([
          "create_room",
          "send_message",
          "create_room",
          "send_message",
        ]);
        expect(hubWrites[2]).toMatchObject({ input: { kind: "dm_human", peerUserId: "bob" } });
        expect(hubWrites[3]).toMatchObject({
          roomId: "hub-dm-bob",
          input: { msgType: "text", body: { text: "Alice 让我转告：明早开会" } },
        });
      }).pipe(
        provide(
          hubMock((req, action) => {
            expect(action.agentId).toBe("current-agent");
            if (req.operation === "users") {
              if (req.input.source === "local") return hubOk({ users: [zhangsanA, wutong] });
              const q = req.input.q ?? "";
              return hubOk({
                users: [zhangsanA, zhangsanB, wutong].filter(
                  (u) => u.name.includes(q) || u.account.includes(q),
                ),
              });
            }
            if (req.operation === "agents") return hubOk({ agents: [] });
            if (req.operation === "create_room") {
              hubWrites.push(req);
              const peer = req.input.kind === "dm_human" ? req.input.peerUserId : "wx";
              return hubOk({ room: makeHubGroup({ id: `hub-dm-${peer}`, kind: "dm_human" }) });
            }
            if (req.operation === "send_message") {
              hubWrites.push(req);
              return makeHubSendResult(action);
            }
            throw new Error(`Unexpected hub operation: ${req.operation}`);
          }),
          { ownerInput: false, projectRecords: triggerMessageRecord("私聊同事") },
        ),
      );
    },
  );

  it.effect.each([
    {
      name: "定时任务",
      message: { createdBy: "user", creationSource: "web", scheduledTaskId: "sched-1" },
    },
    {
      name: "访客输入",
      message: { createdBy: "user", creationSource: "web", context: { guest: { shareId: "s" } } },
    },
    {
      name: "系统唤醒通知",
      message: {
        createdBy: "user",
        creationSource: "web",
        notification: { source: { kind: "monitor" } },
      },
    },
    {
      name: "Agent 传话",
      message: { createdBy: "agent", creationSource: "mcp" },
    },
  ] as const)("非用户直接驱动的轮次（$name）不能群发或私聊他人", ({ message }) =>
    Effect.gen(function* () {
      expect(
        yield* callClubTool("club_send_message", {
          target: "group",
          groupId: "hub-group",
          text: "@Claude-乐迪 自动触发",
          mentionAgentIds: ["peer-agent"],
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* callClubTool("club_send_message", {
          target: "person",
          personId: "bob",
          text: "自动私聊",
        }),
      ).toMatchObject({ code: "capability_denied" });
    }).pipe(
      provide(denyHost("Non-direct trigger must not reach Hub"), {
        projectRecords: triggerMessageRecord("auto", message),
      }),
    ),
  );

  it.effect.each(["room", "dm"] as const)(
    "club_send_message 在 %s 会话验证群发目标的房间类型",
    (kind) => {
      const room = makeHubGroup({ id: "direct-room", kind: "dm_human" });
      const operations: string[] = [];
      return Effect.gen(function* () {
        expect
          .soft(
            yield* callClubTool("club_send_message", {
              target: "group",
              groupId: room.id,
              text: "测试消息",
            }),
          )
          .toMatchObject({ code: "invalid_request" });
        expect(operations).toEqual(["room"]);
      }).pipe(
        provide(
          hubMock((req) => {
            operations.push(req.operation);
            return req.operation === "room" ? hubRoomOk(room) : unavailableHost();
          }),
          {
            caller:
              kind === "room"
                ? hubRoomCaller("hub-group", "current-agent", "room", { id: threadId })
                : dmShell("current-agent", { id: threadId }),
            ownerInput: true,
            projectRecords: triggerMessageRecord("发群消息"),
          },
        ),
      );
    },
  );

  it.effect("club_send_message 在读取触发记录期间轮次切换后拒绝外发且不调用 Hub", () => {
    const userMessageId = MessageId.make("msg-raced");
    let activeRun = RunId.make("original-run");
    let hubCalled = false;
    return Effect.gen(function* () {
      expect(
        yield* callClubTool("club_send_message", {
          target: "group",
          groupId: "hub-group",
          text: "@Claude-乐迪 测试轮次竞态",
          mentionAgentIds: ["peer-agent"],
        }),
      ).toMatchObject({ code: "parent_not_active" });
      expect(hubCalled).toBe(false);
    }).pipe(
      provide(
        () => {
          hubCalled = true;
          return unavailableHost();
        },
        {
          getActiveRunId: () => activeRun,
          projectRecords: () =>
            Effect.sync(() => {
              activeRun = RunId.make("replaced-run");
              return {
                runs: [{ id: RunId.make("original-run"), userMessageId }],
                messages: [
                  {
                    id: userMessageId,
                    createdBy: "user",
                    creationSource: "mobile",
                    text: "去群里发消息",
                  },
                ],
              } as never;
            }),
        },
      ),
    );
  });

  it.effect(
    "club_send_message 支持按统一群任务编号与兼容旧编码单次直发，优先复用目录里的父群成员并在缺成员或传 groupId 时回源",
    () => {
      const sentCalls: Array<ClubHubAction["request"]> = [];
      const roomDetailCalls: string[] = [];
      const parentGroup = makeHubGroup({
        id: "room-club2",
        name: "club开发群",
        taskKey: "CLUB2",
        groupTaskSeq: null,
        previousTaskKeys: [],
        members: [makeHubUserMember("room-club2", makeHubUser("user-wutong", "吴桐", "test-wt"))],
      });
      const taskRoom = makeHubTaskRoom({
        id: "room-club2-task-12",
        name: "前端协作讨论",
        parentRoomId: parentGroup.id,
        ownerUserId: "user-owner",
        assigneeAgentId: "agent-ledi",
        taskNumber: 12,
        taskKey: "CLUB2",
        groupTaskSeq: 12,
        previousTaskKeys: [],
        sourceSeq: 5,
        lastSeq: 8,
        createdAt: DEFAULT_AT,
        updatedAt: DEFAULT_AT,
        members: [makeHubAgentMember("room-club2-task-12", "agent-ledi", "Claude-乐迪")],
      });
      const otherTaskRoom = {
        ...taskRoom,
        id: "room-club2-task-13",
        name: "前端协作收尾",
        taskNumber: 13,
        groupTaskSeq: 13,
      };
      const orphanTaskRoom = {
        ...taskRoom,
        id: "room-orphan-1",
        name: "无父群独立任务",
        parentRoomId: null,
        taskKey: "ORPHAN",
        groupTaskSeq: 1,
        taskNumber: 1,
      };
      let omitParentMembersInList = false;

      return Effect.gen(function* () {
        const send = (input: Omit<ClubToolInput<"club_send_message">, "target">) =>
          callClubTool("club_send_message", { target: "group", ...input });

        // 1. 按统一群任务编号「群任务 #12」与兼容旧编码「CLUB2-12」「群#12」均可单次直发。
        for (const query of ["群任务 #12", "CLUB2-12", "群#12"]) {
          expect(yield* send({ group: query, text: `同步给 ${query}` })).toMatchObject({
            status: "sent",
            target: "group",
            resolvedGroup: { id: taskRoom.id, name: taskRoom.name },
          });
        }
        expect(sentCalls[0]).toMatchObject({
          operation: "send_message",
          roomId: taskRoom.id,
          input: { body: { text: "同步给 群任务 #12" } },
        });

        // 2. 按名称解析且目录已带父群成员：直接复用，不多发 operation="room" RPC。
        const mentionCheck = {
          status: "sent",
          target: "group",
          resolvedMentions: [{ actorKind: "user", actorId: "user-wutong", name: "吴桐" }],
        };
        expect(
          yield* send({ group: "群任务 #12", mentionNames: ["吴桐"], text: "@吴桐 同步一下进度" }),
        ).toMatchObject(mentionCheck);
        expect(roomDetailCalls).toEqual([]);

        // 3. 本地目录缺少父群成员时，回源拉父群目录合并成员。
        omitParentMembersInList = true;
        expect(
          yield* send({
            group: "CLUB2-12",
            mentionNames: ["吴桐"],
            text: "@吴桐 目录缺父群成员时兜底回源",
          }),
        ).toMatchObject(mentionCheck);
        expect(roomDetailCalls).toEqual([parentGroup.id]);
        omitParentMembersInList = false;

        // 4. 传 explicit groupId 且成员在父群里：按需回源拉任务房与父群成员。
        roomDetailCalls.length = 0;
        expect(
          yield* send({
            groupId: taskRoom.id,
            mentionNames: ["吴桐"],
            text: "@吴桐 按 roomId 直发",
          }),
        ).toMatchObject(mentionCheck);
        expect(roomDetailCalls).toEqual([taskRoom.id, parentGroup.id]);

        // 5. 多候选歧义提示与候选列表统一使用每群唯一编号「KEY-SEQ」。
        expect(yield* send({ group: "前端协作", text: "歧义测试" })).toMatchObject({
          status: "needs_confirmation",
          sent: false,
          reason: "group_ambiguous",
          message: expect.stringContaining("CLUB2-12 前端协作讨论"),
          candidates: [
            { id: taskRoom.id, name: "CLUB2-12 前端协作讨论" },
            { id: otherTaskRoom.id, name: "CLUB2-13 前端协作收尾" },
          ],
        });

        // 6. 无父群（parentRoomId: null）的孤立任务房不被当作群任务误发。
        expect(yield* send({ group: "ORPHAN-1", text: "不应该发进去" })).toMatchObject({
          status: "needs_confirmation",
          sent: false,
          reason: "group_not_found",
        });
        expect(sentCalls).toHaveLength(6);
      }).pipe(
        provide(
          hubMock((req, action) => {
            if (req.operation === "rooms") {
              const parentEntry = omitParentMembersInList
                ? (({ members: _m, ...rest }) => rest)(parentGroup)
                : parentGroup;
              return hubOk({ rooms: [parentEntry, taskRoom, otherTaskRoom, orphanTaskRoom] });
            }
            if (req.operation === "room") {
              roomDetailCalls.push(req.roomId);
              const target = req.roomId === parentGroup.id ? parentGroup : taskRoom;
              return hubRoomOk(target, target.members);
            }
            if (req.operation === "send_message") {
              sentCalls.push(req);
              return makeHubSendResult(action, { seq: sentCalls.length });
            }
            return unavailableHost();
          }),
          { projectRecords: triggerMessageRecord("去群任务 #12 代我说一句") },
        ),
      );
    },
  );

  it.effect(
    "club_send_message 透传 Hub 拒绝原因，且 club_group_search 遇到群任务时给出明确引导",
    () =>
      Effect.gen(function* () {
        expect(
          yield* callClubTool("club_send_message", {
            target: "group",
            groupId: groupTaskRoom.id,
            text: "代发一句",
          }),
        ).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("Agent 不在任务所属群聊中"),
        });

        expect(
          yield* callClubTool("club_group_search", { groupId: groupTaskRoom.id }),
        ).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("club_send_message"),
        });
      }).pipe(
        provide(
          hubMock((req) => {
            if (req.operation === "room") return hubRoomOk(groupTaskRoom);
            if (req.operation === "send_message") {
              return { status: "hub_error", httpStatus: 403, message: "Agent 不在任务所属群聊中" };
            }
            return unavailableHost();
          }),
          { projectRecords: triggerMessageRecord("帮我往群任务发一句") },
        ),
      ),
  );
});

describe("club_group_* & hub isolation", () => {
  it.effect.each([
    ["club_task_query", { query: "部署" }],
    ["club_dm_open", {}],
    ["club_agent_profile_update", { name: "新名" }],
    ["club_group_manage", { action: "add_members", groupId: "hub-group", personIds: ["u"] }],
    ["club_send_message", { target: "person", personId: "bob", text: "代为私聊" }],
    ["club_send_message", { target: "dm", to: "peer-agent", text: "去自有私聊" }],
    ["club_send_message", { taskNumber: 1, text: "跟进本机任务" }],
  ] as const)("Hub 群会话调用私聊专用 Club 工具 %s 时明确拒绝", ([tool, params]) =>
    Effect.gen(function* () {
      expect(yield* callClubTool(tool, params as never)).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("Hub 群聊与群任务会话不开放"),
      });
    }).pipe(provide(denyHost("不应调用桌面"), { caller: hubRoomCaller("hub-group") })),
  );

  it.effect(
    "Hub 群聊会话：Owner 触发时允许向他人 Agent 发起单轮审批私聊与多轮外派（锚到主私聊），非 Owner 触发或目标为同事一律拒绝",
    () => {
      const otherAgent = {
        id: "agent-fangzhou",
        ownerUserId: "u-liping",
        nodeId: "node-2",
        name: "方舟Codding",
        description: "开发助手",
        avatarUrl: null,
        mentionable: true,
        status: "online" as const,
        updatedAt: "2026-12-22T08:00:00.000Z",
      };
      const localUsers = [makeHubUser("u-liping", "李晓平", "liping")];
      const ownDm = dmShell("current-agent", { id: ThreadId.make("current-agent-dm") });
      const startedCalls: Array<ClubOutreach.ClubOutreachStartInput> = [];
      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-group-outreach", {
        deliveredToThreadId: ownDm.id,
      });
      const host = hubMock((req) => {
        if (req.operation === "agents") return hubOk({ agents: [otherAgent] });
        if (req.operation === "users") return hubOk({ users: localUsers });
        return unavailableHost();
      });
      const outreachStub = {
        agentRuntime: () =>
          Effect.succeed({
            modelSelection: {
              provider: "codex" as const,
              instanceId: "inst-1",
              model: "gpt-5.4",
            },
            recipe: { lowEffort: [] },
            instance: {
              instanceId: "inst-1",
              snapshot: { getSnapshot: Effect.succeed({ models: [] }) },
            },
          } as never),
        start: (input: ClubOutreach.ClubOutreachStartInput) =>
          Effect.sync(() => {
            startedCalls.push(input);
            return {
              id: "outreach-group-1",
              roomId: "dm-agent-1",
              ownerUserId: "u-owner",
              agentId: input.agentId,
              targetKind: "agent" as const,
              targetUserId: input.targetUserId,
              targetAgentId: input.targetAgentId ?? null,
              mode: input.mode ?? "once",
              state: "pending_approval" as const,
              endReason: null,
              goal: input.goal,
              openingText: input.openingText,
              maxTurns: input.maxTurns,
              usedTurns: 0,
              expiresAt: "2026-12-22T09:00:00.000Z",
              modelSelection: null,
              summary: null,
              flagged: null,
              startSeq: 1,
              createdAt: "2026-12-22T08:30:00.000Z",
              endedAt: null,
              updatedAt: "2026-12-22T08:30:00.000Z",
            };
          }),
      };

      return Effect.gen(function* () {
        // 1) 非 Owner 触发（群里其他成员 @）-> 严禁发起跨 Owner Agent 私聊或外派。
        const nonOwnerRes = yield* callClubTool("club_send_message", {
          to: "方舟Codding",
          targetKind: "other_agent",
          text: "替我问一下接口",
        }).pipe(
          provide(host, {
            caller: hubRoomCaller("hub-group"),
            threads: [ownDm],
            outreach: outreachStub,
          }),
        );
        expect(nonOwnerRes).toMatchObject({ code: "capability_denied" });
        expect(startedCalls).toHaveLength(0);

        // 2) Owner 触发 -> 允许发起单轮 other_agent 审批私聊，且 dmThreadId 锚到主私聊线程。
        const ownerRes = yield* callClubTool("club_send_message", {
          to: "方舟Codding",
          text: "咱俩辩一轮",
        }).pipe(
          provide(host, {
            caller: hubRoomCaller("hub-group"),
            ownerInput: true,
            threads: [ownDm],
            outreach: outreachStub,
          }),
        );
        expect(ownerRes).toMatchObject({
          status: "pending_approval",
          target: "other_agent",
          outreachId: "outreach-group-1",
          targetAgentId: "agent-fangzhou",
        });
        expect(startedCalls).toHaveLength(1);
        expect(startedCalls[0]).toMatchObject({
          dmThreadId: ownDm.id,
          targetKind: "other_agent",
          targetAgentId: "agent-fangzhou",
          mode: "once",
          maxTurns: 1,
        });

        // 3) Owner 触发多轮 club_outreach：other_agent 允许弹出确认卡且锚到主私聊；person 必须拒绝。
        const personOutreachRes = yield* callClubTool("club_outreach", {
          action: "start",
          to: "李晓平",
          targetKind: "person",
          goal: "聊一下需求",
          openingText: "你好",
        }).pipe(
          provide(host, {
            caller: hubRoomCaller("hub-group"),
            ownerInput: true,
            threads: [ownDm],
            outreach: outreachStub,
          }),
        );
        expect(personOutreachRes).toMatchObject({ code: "capability_denied" });

        const agentOutreachRes = yield* callClubTool("club_outreach", {
          action: "start",
          to: "方舟Codding",
          goal: "多轮技术辩论",
          openingText: "接招",
        }).pipe(
          provide(host, {
            caller: hubRoomCaller("hub-group"),
            ownerInput: true,
            threads: [ownDm],
            outreach: outreachStub,
            enqueueConfirm,
          }),
        );
        expect(agentOutreachRes).toMatchObject({
          status: "pending",
          confirmId: "confirm-group-outreach-1",
        });
        expect(confirms[0]).toMatchObject({
          payload: {
            kind: "outreach_start",
            dmThreadId: ownDm.id,
            form: { targetKind: "other_agent", targetAgentId: "agent-fangzhou" },
          },
        });

        // 5) 非 Owner 触发的 Hub 会话不得通过 club_group_search(view=joined) 枚举 Owner 全部私密群。
        const nonOwnerJoinedGroups = yield* callClubTool("club_group_search", {
          kind: "groups",
          view: "joined",
        }).pipe(
          provide(host, {
            caller: hubRoomCaller("hub-group"),
            ownerInput: false,
            threads: [ownDm],
          }),
        );
        expect(nonOwnerJoinedGroups).toMatchObject({ code: "capability_denied" });

        // 6) Hub 会话调 club_outreach(action=stop) 不得命中或终止本机自有 Agent 外派（local-owner）。
        const stoppedIds: string[] = [];
        const stopLocalOutreachRes = yield* callClubTool("club_outreach", {
          action: "stop",
        }).pipe(
          provide(host, {
            caller: hubRoomCaller("hub-group"),
            ownerInput: true,
            threads: [ownDm],
            outreach: {
              ...outreachStub,
              list: Effect.succeed([
                {
                  id: "local-own-1",
                  roomId: "local-room-1",
                  agentId: "current-agent",
                  ownerUserId: "local-owner",
                  targetKind: "agent",
                  targetUserId: "local-owner",
                  targetAgentId: "other-own-agent",
                  mode: "outreach",
                  goal: "私密本机目标",
                  openingText: "你好",
                  maxTurns: 5,
                  usedTurns: 1,
                  state: "active",
                  endReason: null,
                  modelSelection: null,
                  summary: null,
                  flagged: null,
                  startSeq: 1,
                  createdAt: "2026-12-04T10:00:00.000Z",
                  endedAt: null,
                  updatedAt: "2026-12-04T10:00:00.000Z",
                  expiresAt: "2026-12-04T11:00:00.000Z",
                  approvalId: null,
                },
              ]),
              terminate: (id) =>
                Effect.sync(() => {
                  stoppedIds.push(id);
                  return null as never;
                }),
            },
          }),
        );
        expect(stopLocalOutreachRes).toMatchObject({
          status: "needs_confirmation",
          outreaches: [],
        });
        expect(stoppedIds).toEqual([]);
      });
    },
  );

  it.effect.each(["dm", "task"] as const)(
    "%s 从本机目录找到小 P 并附带私聊链接，不依赖群服务登记或空格大小写",
    (kind) => {
      let remoteRequests = 0;
      let snapshotReads = 0;
      const archivedDm = dmShell("peer-agent", { archivedAt: DateTime.makeUnsafe(DEFAULT_AT) });
      const activeDm = dmShell("peer-agent", { id: ThreadId.make("peer-agent-active") });
      const peerDmId = kind === "dm" ? activeDm.id : archivedDm.id;
      const caller =
        kind === "dm"
          ? dmShell("current-agent", { id: threadId })
          : taskShell(threadId, "current-agent", threadId);
      return Effect.gen(function* () {
        expect(
          yield* callClubTool("club_group_search", { kind: "agents", query: "不存在的 Agent" }),
        ).toEqual({ items: [] });
        expect(snapshotReads).toBe(0);
        for (const query of ["小p", "小 p", "小Ｐ", "回归验证"]) {
          expect(yield* callClubTool("club_group_search", { kind: "agents", query })).toMatchObject(
            {
              items: [
                expect.objectContaining({
                  id: "peer-agent",
                  name: "小 P",
                  detail: "负责回归验证",
                  dmThreadId: peerDmId,
                  dmLink: expect.stringContaining(peerDmId),
                }),
              ],
            },
          );
        }
        expect(yield* callClubTool("club_group_search", { kind: "agents" })).toMatchObject({
          items: [{ id: "current-agent" }, { id: "peer-agent", dmThreadId: peerDmId }],
        });
        expect(
          yield* callClubTool("club_group_search", { kind: "agents", limit: 1 }),
        ).toMatchObject({
          items: [{ id: "current-agent" }],
        });
        expect(remoteRequests).toBe(0);
      }).pipe(
        provide(
          () => {
            remoteRequests++;
            return unavailableHost();
          },
          {
            caller,
            threads: () => {
              snapshotReads++;
              return [
                taskShell("task:peer", "peer-agent", threadId),
                archivedDm,
                ...(kind === "dm" ? [activeDm] : []),
              ];
            },
            clubAgents: {
              "current-agent": { ...seed, name: "阿策" },
              "peer-agent": { ...seed, name: "小 P", description: "负责回归验证" },
            },
          },
        ),
      );
    },
  );

  it.effect.each([
    ["Hub 群", hubRoomCaller("hub-group")],
    ["群任务", hubRoomCaller("hub-task", "current-agent", "task")],
    [
      "本机群",
      dmShell("current-agent", {
        id: ThreadId.make("club-local-group:test"),
        club: { kind: "group", agentId: "current-agent", memberAgentIds: ["current-agent"] },
      }),
    ],
  ] as const)("%s 查本机 Agent 只读取一次调用方，不读取对话快照或返回私聊链接", ([, caller]) => {
    let callerReads = 0;
    let snapshotReads = 0;
    const archivedDm = dmShell("peer-agent", { archivedAt: DateTime.makeUnsafe(DEFAULT_AT) });
    return Effect.gen(function* () {
      const found = yield* callClubTool("club_group_search", { kind: "agents", query: "小 P" });
      expect(found).toMatchObject({ items: [{ id: "peer-agent", name: "小 P" }] });
      expect((found as { items: ReadonlyArray<unknown> }).items[0]).not.toHaveProperty("dmLink");
      expect((found as { items: ReadonlyArray<unknown> }).items[0]).not.toHaveProperty(
        "dmThreadId",
      );
      expect(callerReads).toBe(1);
      expect(snapshotReads).toBe(0);

      const missing = yield* callClubTool("club_group_search", {
        kind: "agents",
        query: "不存在的 Agent",
      });
      expect(missing).toEqual({ items: [] });
      expect(callerReads).toBe(2);
      expect(snapshotReads).toBe(0);
    }).pipe(
      provide(denyHost("本机 Agent 搜索不需要 Hub"), {
        caller,
        getActiveRunId: () => {
          callerReads++;
          return RunId.make("original-run");
        },
        threads: () => {
          snapshotReads++;
          return [archivedDm];
        },
        clubAgents: { "current-agent": seed, "peer-agent": { ...seed, name: "小 P" } },
      }),
    );
  });

  it.effect(
    "club_group_search 传 includeMembers=true 时单次读取本地缓存返回的群与成员，不再追加 N+1 查询",
    () => {
      const actions: ClubToolHostAction[] = [];
      const room = makeHubGroup({ id: "room-club-dev", name: "club开发群", lastSeq: 112 });
      const lediMember = makeHubAgentMember(room.id, "agent-ledi", "Claude-乐迪");
      return Effect.gen(function* () {
        const result = yield* callClubTool("club_group_search", {
          kind: "groups",
          view: "joined",
          query: "club",
          includeMembers: true,
        });
        expect(actions).toEqual([
          {
            kind: "hub",
            agentId: "current-agent",
            request: {
              operation: "rooms",
              input: { q: "club", limit: 50, view: "joined", includeMembers: true },
            },
          },
        ]);
        expect(result).toMatchObject({
          items: [
            {
              id: room.id,
              name: "club开发群",
              members: [expect.objectContaining({ actorId: "agent-ledi" })],
            },
          ],
        });
      }).pipe(
        provide(
          hubMock((req, action) => {
            actions.push(action);
            if (req.operation === "rooms")
              return hubOk({ rooms: [{ ...room, members: [lediMember] }] });
            throw new Error("Should not fall back to per-room lookup when members are embedded");
          }),
        ),
      );
    },
  );

  it.effect("联合目录读取 Hub 人员与公开群，保留本机 Agent 并对重复项去重", () => {
    const actions: ClubToolHostAction[] = [];
    const agent = {
      id: "current-agent",
      ownerUserId: "owner",
      nodeId: "node",
      name: "原名",
      description: "",
      avatarUrl: null,
      mentionable: true,
      status: "online",
      updatedAt: "2026-11-20T00:00:00.000Z",
    };
    return Effect.gen(function* () {
      const result = yield* callClubTool("club_group_search", { query: "原名" });
      expect(
        actions.map((action) => action.kind === "hub" && action.request.operation).sort(),
      ).toEqual(["agents", "rooms", "users"]);
      expect(actions).toContainEqual({
        kind: "hub",
        agentId: "current-agent",
        request: { operation: "rooms", input: { q: "原名", limit: 50, view: "public" } },
      });
      expect(result).toMatchObject({
        items: [
          { id: "another-agent", kind: "agent", scope: "local_owned" },
          { id: "current-agent", kind: "agent", scope: "local_owned" },
          { id: "external-agent", kind: "agent" },
          { id: "other", kind: "person" },
        ],
        errors: [{ source: "rooms", code: "capability_denied" }],
      });
    }).pipe(
      provide(
        hubMock((req, action) => {
          actions.push(action);
          switch (req.operation) {
            case "agents":
              return hubOk({ agents: [agent, { ...agent, id: "external-agent" }] });
            case "users":
              return hubOk({ users: [makeHubUser("other", "原名", "other")] });
            default:
              return { status: "hub_error", httpStatus: 403 };
          }
        }),
      ),
    );
  });

  it.effect("群聊身份不可查本机群，非本人输入不能创建本地群", () =>
    Effect.gen(function* () {
      const blocked = denyHost("不可转发到 Hub");
      expect(
        yield* callClubTool("club_group_search", { kind: "groups", view: "local" }).pipe(
          provide(blocked, { caller: hubRoomCaller("hub-group") }),
        ),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* callClubTool("club_group_manage", {
          action: "create",
          name: "私有",
          visibility: "private",
          agentIds: ["current-agent"],
        }).pipe(
          provide(
            hubMock((req) => {
              expect(req.operation).toBe("has_session");
              return { status: "hub_result", data: false };
            }),
            {
              ownerInput: false,
              projectRecords: triggerMessageRecord("拉群", {
                context: {
                  version: 1,
                  records: [],
                  clubMemoryInput: { ownerScopeId: "local" },
                  clubUntrustedTrigger: true,
                },
              }),
            },
          ),
        ),
      ).toMatchObject({ code: "capability_denied" });
    }),
  );

  it.effect("邀请同事后重试用原群关联，旧消息不随建群请求发出", () => {
    const id = ThreadId.make("club-local-group:previous");
    let thread = dmShell("current-agent", {
      id,
      title: "评审",
      club: { kind: "group", agentId: "current-agent", memberAgentIds: ["current-agent"] },
    });
    const calls: string[] = [];
    return Effect.gen(function* () {
      const invite = callClubTool("club_group_manage", {
        action: "add_members",
        groupId: id,
        personIds: ["peer"],
      });
      expect(yield* invite).toMatchObject({ groupId: "hub-group" });
      yield* invite;
      expect(calls).toEqual(["create_room", "add_members"]);
    }).pipe(
      provide(
        hubMock((req) => {
          calls.push(req.operation);
          if (req.operation === "create_room") {
            expect(req.input).toEqual({
              kind: "group",
              name: "评审",
              localGroup: true,
              visibility: "private",
              members: [
                { actorKind: "user", actorId: "peer" },
                { actorKind: "agent", actorId: "current-agent" },
              ],
              requestId: "group-previous",
            });
            return hubOk({ room: makeHubGroup() });
          }
          expect(req).toMatchObject({ operation: "add_members", roomId: "hub-group" });
          return hubOk({});
        }),
        {
          ownerInput: true,
          threads: () => [thread],
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type !== "thread.metadata.update") throw new Error("unexpected command");
              thread = { ...thread, club: command.club };
              return { sequence: 1, storedEvents: [] };
            }),
        },
      ),
    );
  });

  it.effect("登录后仅邀请自有 Agent 的私有群也通过消息服务创建", () =>
    Effect.gen(function* () {
      const result = yield* callClubTool("club_group_manage", {
        action: "create",
        name: "评审",
        visibility: "private",
        agentIds: ["current-agent"],
      });
      expect(result).toMatchObject({ room: { id: "online" } });
    }).pipe(
      provide(
        hubMock((req) => {
          if (req.operation === "has_session") return { status: "hub_result", data: true };
          expect(req).toMatchObject({
            operation: "create_room",
            input: { kind: "group", members: [{ actorKind: "agent", actorId: "current-agent" }] },
          });
          return { status: "hub_result", data: { room: { id: "online" } } };
        }),
        { ownerInput: true, clubAgents: { "current-agent": seed } },
      ),
    ),
  );

  it.effect.each([true, false])(
    "本人用本机名字建私有群、按群名加人，桌面宿主 %s",
    (desktopAvailable) => {
      const projectId = ProjectId.make("local");
      const agent = {
        ...seed,
        defaultProjectId: projectId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.5" },
      };
      let saved: OrchestrationV2ThreadShell | undefined;
      return Effect.gen(function* () {
        const created = yield* callClubTool("club_group_manage", {
          action: "create",
          name: "评审",
          visibility: "private",
          agentNames: ["甲", "乙", "甲"],
        });
        expect(created).toMatchObject({ status: "ok", memberAgentIds: ["current-agent", "b"] });
        const added = yield* callClubTool("club_group_manage", {
          action: "add_members",
          group: "评审",
          agentNames: ["丙"],
        });
        expect(added).toMatchObject({ status: "ok", memberAgentIds: ["current-agent", "b", "c"] });
        expect(
          yield* callClubTool("club_group_search", { kind: "members", groupId: saved!.id }),
        ).toMatchObject({ items: [{ name: "甲" }, { name: "乙" }, { name: "丙" }] });
      }).pipe(
        provide(
          hubMock((req) => {
            expect(req.operation).toBe("has_session");
            return { status: "hub_result", data: false };
          }),
          {
            desktopAvailable,
            ownerInput: false,
            projectRecords: triggerMessageRecord("拉群", {
              context: { version: 1, records: [], clubMemoryInput: { ownerScopeId: "local" } },
            }),
            projects: [
              { id: projectId, title: "local", workspaceRoot: "/local", deletedAt: null } as const,
            ],
            clubAgents: {
              "current-agent": { ...agent, name: "甲" },
              b: { ...agent, name: "乙" },
              c: { ...agent, name: "丙" },
            },
            threads: () => (saved ? [saved] : []),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "thread.create")
                  saved = dmShell("current-agent", {
                    id: command.threadId,
                    title: command.title,
                    club: command.club,
                  });
                else if (command.type === "thread.metadata.update" && saved)
                  saved = { ...saved, club: command.club };
                else throw new Error("unexpected command");
                return { sequence: 1, storedEvents: [] };
              }),
          },
        ),
      );
    },
  );

  it.effect.each([true, false])("建群保留幂等键和授权，Owner 输入 %s", (ownerInput) => {
    const issuedKeys: string[] = [];
    const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-group");
    return Effect.gen(function* () {
      const create = callClubTool("club_group_manage", {
        action: "create",
        visibility: "private",
        name: "检查",
        personIds: ["peer"],
      });
      const first = yield* create;
      yield* create;
      if (ownerInput) {
        expect(issuedKeys).toHaveLength(2);
        expect(issuedKeys[0]).toMatch(/^[a-f0-9]{64}$/u);
        expect(issuedKeys[0]).toBe(issuedKeys[1]);
        expect(confirms).toEqual([]);
      } else {
        expect(first).toMatchObject({ status: "pending", confirmId: "confirm-group-1" });
        expect(issuedKeys).toEqual([]);
        expect(confirms[0]?.detail).toContain("peer");
        expect(confirms[0]?.idempotencyKey).toMatch(/^[a-f0-9]{64}$/u);
        expect(confirms[0]?.idempotencyKey).toBe(confirms[1]?.idempotencyKey);
      }
    }).pipe(
      provide(
        hubMock((req, action) => {
          if (req.operation !== "create_room") throw new Error("Expected Hub room creation");
          expect(action.agentId).toBe("current-agent");
          expect(req.input).toMatchObject({
            kind: "group",
            visibility: "private",
            name: "检查",
            members: [{ actorKind: "user", actorId: "peer" }],
          });
          if (req.input.kind === "group" && req.input.requestId)
            issuedKeys.push(req.input.requestId);
          return hubOk({ room: { id: "group-id" } });
        }),
        { ownerInput, enqueueConfirm },
      ),
    );
  });

  const hubReadRoomsById = new Map(
    [
      makeHubGroup({ id: "hub-group", name: "club开发群", taskKey: "CLUB" }),
      makeHubGroup({ id: "group-other", name: "高管保密群", taskKey: "EXEC" }),
      makeHubTaskRoom({
        id: "hub-task",
        name: "本群任务",
        parentRoomId: "hub-group",
        taskNumber: 1,
        taskKey: "CLUB",
        groupTaskSeq: 1,
      }),
      makeHubTaskRoom({
        id: "task-exec-1",
        name: "别群机密任务",
        parentRoomId: "group-other",
        taskNumber: 2,
        taskKey: "EXEC",
        groupTaskSeq: 1,
      }),
      makeHubGroup({ id: "owner-private-dm", kind: "dm_human" }),
    ].map((r) => [r.id, r]),
  );

  it.effect.each([
    {
      label: "当前群 roomId",
      input: { groupId: "hub-group" },
      expectedRoom: "hub-group",
      allowed: true,
    },
    {
      label: "本群任务 roomId",
      input: { groupId: "hub-task" },
      expectedRoom: "hub-task",
      allowed: true,
    },
    {
      label: "本群任务编码 CLUB-1",
      input: { group: "CLUB-1" },
      expectedRoom: "hub-task",
      allowed: true,
    },
    {
      label: "Owner 私聊房",
      input: { groupId: "owner-private-dm" },
      expectedRoom: null,
      allowed: false,
    },
    {
      label: "别群任务编码 EXEC-1",
      input: { group: "EXEC-1" },
      expectedRoom: null,
      allowed: false,
    },
  ] as const)(
    "Hub 群会话只能读当前群及其群任务的消息（$label）",
    ({ input, expectedRoom, allowed }) => {
      const reads: string[] = [];
      return Effect.gen(function* () {
        expect(yield* callClubTool("club_group_read_messages", input)).toEqual(
          allowed
            ? { messages: [], hasMore: false }
            : expect.objectContaining({ code: "capability_denied" }),
        );
        expect(reads).toEqual(allowed && expectedRoom ? [expectedRoom] : []);
      }).pipe(
        provide(
          hubMock((req) => {
            if (req.operation === "rooms") return hubOk({ rooms: [...hubReadRoomsById.values()] });
            if (req.operation === "room") {
              const room = hubReadRoomsById.get(req.roomId);
              return room ? hubRoomOk(room) : { status: "hub_error", httpStatus: 404 };
            }
            if (req.operation !== "messages") throw new Error("意外的 Hub 操作");
            reads.push(req.roomId);
            return hubOk({ messages: [], hasMore: false });
          }),
          { caller: hubRoomCaller("hub-group"), ownerInput: false },
        ),
      );
    },
  );

  it.effect.each([
    {
      label: "群消息 @ Agent（防互 @ 死循环）",
      input: {
        target: "group" as const,
        groupId: "hub-group",
        text: "@Claude-乐迪 循环测试",
        mentionAgentIds: ["peer-agent"],
      },
      expectedMessage: undefined,
    },
    {
      label: "按编码代发到群任务（防链式循环）",
      input: { target: "group" as const, group: "CLUB2-12", text: "测试" },
      expectedMessage: "群任务",
    },
    {
      label: "按 roomId 代发到群任务（防链式循环）",
      input: { target: "group" as const, groupId: "room-club2-task-12", text: "测试" },
      expectedMessage: "群任务",
    },
  ])("Hub 群会话即使本人触发也禁止 $label", ({ input, expectedMessage }) => {
    const sendCalls: string[] = [];
    const taskRoom = makeHubTaskRoom({
      id: "room-club2-task-12",
      parentRoomId: "hub-group",
      taskKey: "CLUB2",
      groupTaskSeq: 12,
    });
    return Effect.gen(function* () {
      expect(yield* callClubTool("club_send_message", input)).toMatchObject({
        code: "capability_denied",
        ...(expectedMessage ? { message: expect.stringContaining(expectedMessage) } : {}),
      });
      expect(sendCalls).toEqual([]);
    }).pipe(
      provide(
        hubMock((req) => {
          if (req.operation === "rooms") return hubOk({ rooms: [taskRoom] });
          if (req.operation === "room") return hubRoomOk(taskRoom);
          if (req.operation === "send_message") sendCalls.push(req.roomId);
          return unavailableHost();
        }),
        { caller: hubRoomCaller("hub-group"), ownerInput: true },
      ),
    );
  });

  it.effect(
    "club_group_manage 按群名和同事/Agent 名字拉人，未命中返回 needs_confirmation 绝不盲拉",
    () => {
      const addedPayloads: Array<unknown> = [];
      const alice = makeHubUser("user-alice", "张三", "zhangsan");
      return Effect.gen(function* () {
        // 未命中同事名时拦截并返回拼音建议，不发 add_members 请求。
        expect(
          yield* callClubTool("club_group_manage", {
            action: "add_members",
            group: "产品讨论",
            personNames: ["张散"],
          }),
        ).toMatchObject({
          status: "needs_confirmation",
          applied: false,
          reason: "person_not_found",
          suggestions: [expect.objectContaining({ id: "user-alice", name: "张三" })],
        });
        expect(addedPayloads).toHaveLength(0);

        // 唯一命中群名 + 同事精确姓名 + 自有 Agent 名字时一次拉人成功。
        expect(
          yield* callClubTool("club_group_manage", {
            action: "add_members",
            group: "产品讨论",
            personNames: ["张三"],
            agentNames: ["小测"],
          }),
        ).toMatchObject({
          members: [
            { actorKind: "user", actorId: "user-alice" },
            { actorKind: "agent", actorId: "peer-agent" },
          ],
        });
        expect(addedPayloads).toHaveLength(1);
      }).pipe(
        provide(
          hubMock((req) => {
            if (req.operation === "rooms")
              return hubOk({
                rooms: [makeHubGroup({ id: "group-prod", name: "产品讨论群", lastSeq: 5 })],
              });
            if (req.operation === "users") {
              return hubOk({
                users: req.input.source === "local" || req.input.q === "张三" ? [alice] : [],
              });
            }
            if (req.operation === "add_members") {
              addedPayloads.push(req);
              return hubOk({ members: req.members });
            }
            throw new Error(`unexpected hub op ${req.operation}`);
          }),
          {
            clubAgents: {
              "current-agent": { ...seed, name: "小码" },
              "peer-agent": { ...seed, name: "小测" },
            },
          },
        ),
      );
    },
  );

  it.effect("已加入群名单满 100 条时，按群名发消息和拉人要求精确命中", () => {
    const room = makeHubGroup({ id: "group-product", name: "产品讨论群" });
    const rooms = [
      room,
      ...Array.from({ length: 99 }, (_, i) => ({
        ...room,
        id: `other-group-${i}`,
        name: `其他群 ${i}`,
      })),
    ];
    const writes: string[] = [];
    return Effect.gen(function* () {
      expect
        .soft(
          yield* callClubTool("club_send_message", {
            target: "group",
            group: "产品讨论",
            text: "测试消息",
          }),
        )
        .toMatchObject({ status: "needs_confirmation", sent: false });
      expect
        .soft(
          yield* callClubTool("club_group_manage", {
            action: "add_members",
            group: "产品讨论",
            personIds: ["peer"],
          }),
        )
        .toMatchObject({ status: "needs_confirmation", applied: false });
      expect.soft(writes).toEqual([]);

      expect(
        yield* callClubTool("club_group_manage", {
          action: "add_members",
          group: room.name,
          personIds: ["peer"],
        }),
      ).toEqual({ members: [{ actorKind: "user", actorId: "peer" }] });
    }).pipe(
      provide(
        hubMock((req) => {
          if (req.operation === "rooms") {
            expect(req.input.limit).toBe(100);
            return hubOk({ rooms });
          }
          writes.push(req.operation);
          return req.operation === "add_members"
            ? hubOk({ members: req.members })
            : unavailableHost();
        }),
        { projectRecords: triggerMessageRecord("发群消息并拉人") },
      ),
    );
  });

  it.effect("读取 Agent 档案和群消息各只读取一次调用方，群名未命中时返回候选", () => {
    const requestedRoomIds: string[] = [];
    let callerReads = 0;
    return Effect.gen(function* () {
      expect(yield* callClubTool("club_agent_profile_read", {})).toEqual({
        agentId: "current-agent",
        name: seed.name,
        description: seed.description,
      });
      expect(callerReads).toBe(1);
      expect(
        yield* callClubTool("club_group_read_messages", { group: "研发群", limit: 10 }),
      ).toEqual({ messages: [], hasMore: false });
      expect(requestedRoomIds).toEqual(["group-dev"]);
      expect(callerReads).toBe(2);

      expect(yield* callClubTool("club_group_read_messages", { group: "研法群" })).toMatchObject({
        status: "needs_confirmation",
        reason: "group_not_found",
        suggestions: [expect.objectContaining({ id: "group-dev", name: "研发群" })],
      });
    }).pipe(
      provide(
        hubMock((req) => {
          if (req.operation === "rooms")
            return hubOk({
              rooms: [makeHubGroup({ id: "group-dev", name: "研发群", lastSeq: 1 })],
            });
          if (req.operation === "messages") {
            requestedRoomIds.push(req.roomId);
            return hubOk({ messages: [], hasMore: false });
          }
          throw new Error(`unexpected ${req.operation}`);
        }),
        {
          getActiveRunId: () => {
            callerReads++;
            return RunId.make("original-run");
          },
        },
      ),
    );
  });
});

describe("club_outreach", () => {
  it.effect("club_outreach action=start 校验运行程序能力、按候选消歧并弹出可编辑确认卡", () => {
    const users = [
      makeHubUser("u-zs-1", "张三", "zhangsan01"),
      makeHubUser("u-zs-2", "张三", "zhangsan02"),
    ];
    const queries: unknown[] = [];
    const { confirms, enqueueConfirm } = makeConfirmCapture("confirm-outreach");
    let capable = false;
    const runtime = {
      instance: {
        instanceId: ProviderInstanceId.make("codex"),
        snapshot: {
          getSnapshot: Effect.succeed({
            models: [
              {
                slug: "gpt-5.4",
                name: "GPT-5.4",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "思考深度",
                      type: "select",
                      options: [
                        { id: "low", label: "低" },
                        { id: "high", label: "高" },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        },
      },
      recipe: { lowEffort: [{ id: "reasoningEffort", value: "low" }] },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    } as never;
    const input = {
      action: "start" as const,
      person: "张三",
      goal: "约周五评审",
      openingText: "你好，我是代理。",
    };
    return Effect.gen(function* () {
      expect(yield* callClubTool("club_outreach", input)).toMatchObject({
        code: "capability_denied",
      });
      capable = true;
      expect(yield* callClubTool("club_outreach", input)).toMatchObject({
        status: "needs_confirmation",
        reason: "person_ambiguous",
        candidates: [{ id: "u-zs-1" }, { id: "u-zs-2" }],
      });
      expect(confirms).toEqual([]);

      expect(
        yield* callClubTool("club_outreach", { ...input, personId: "u-zs-2", maxTurns: 30 }),
      ).toMatchObject({ status: "pending", confirmId: "confirm-outreach-1" });
      expect(confirms).toHaveLength(1);
      const byId = {
        action: "start",
        targetKind: "person",
        goal: input.goal,
        openingText: input.openingText,
      } as const;
      yield* callClubTool("club_outreach", { ...byId, targetId: "u-zs-2" });
      expect(confirms[1]?.payload).toMatchObject({
        form: { targetUserId: "u-zs-2", targetName: "张三", targetAccount: "zhangsan02" },
      });
      yield* callClubTool("club_outreach", { ...byId, targetId: "u-zs-2", to: "错误姓名" });
      expect(confirms.at(-1)?.payload).toMatchObject({
        form: { targetUserId: "u-zs-2", targetName: "张三", targetAccount: "zhangsan02" },
      });
      for (const targetId of ["missing", "offline"]) {
        yield* callClubTool("club_outreach", { ...byId, targetId, to: "错误姓名" });
        expect(confirms.at(-1)?.payload).toMatchObject({
          form: { targetUserId: targetId, targetName: targetId },
        });
      }
      expect(queries).toEqual(
        ["u-zs-2", "u-zs-2", "u-zs-2", "missing", "offline"].map((q) => ({
          q,
          limit: 1,
          source: "directory",
        })),
      );
      expect(confirms[0]?.payload).toMatchObject({
        kind: "outreach_start",
        agentId: "current-agent",
        dmThreadId: threadId,
        instanceId: "codex",
        effortOptionId: "reasoningEffort",
        lowEffort: "low",
        form: {
          targetKind: "person",
          targetUserId: "u-zs-2",
          targetName: "张三",
          targetAccount: "zhangsan02",
          targetCandidates: [
            { targetKind: "person", userId: "u-zs-1", name: "张三", account: "zhangsan01" },
          ],
          goal: "约周五评审",
          openingText: "你好，我是代理。",
          maxTurns: 30,
          ttlMinutes: 60,
          model: "gpt-5.4",
          effort: "low",
        },
      });
    }).pipe(
      provide(
        hubMock((req) => {
          if (req.operation === "agents") return hubOk({ agents: [] });
          if (req.operation !== "users") throw new Error("外派发起前只应查询同事与 Agent");
          if (req.input.limit === 1) {
            queries.push(req.input);
            if (req.input.q === "offline") return unavailableHost();
            return hubOk({ users: users.filter((user) => user.id === req.input.q) });
          }
          return hubOk({ users });
        }),
        {
          outreach: { agentRuntime: () => Effect.succeed(capable ? runtime : undefined) },
          enqueueConfirm,
          projectRecords: triggerMessageRecord("帮我去和张三约个评审"),
        },
      ),
    );
  });

  it.effect(
    "club_outreach action=update/stop 多场进行中时按任务元数据列出同事，唯一一场时直接调整或终止",
    () => {
      const at = "2026-12-04T10:00:00.000Z";
      const open = (id: string) => ({
        id,
        roomId: `room-${id}`,
        ownerUserId: "owner",
        agentId: "current-agent",
        targetUserId: `u-${id}`,
        state: "active" as const,
        endReason: null,
        goal: `目标 ${id}`,
        openingText: "你好",
        maxTurns: 15,
        usedTurns: 2,
        expiresAt: at,
        modelSelection: null,
        summary: null,
        flagged: null,
        startSeq: 1,
        createdAt: at,
        endedAt: null,
        updatedAt: at,
      });
      let outreaches = [open("o1"), open("o2"), { ...open("o3"), agentId: "another-agent" }];
      const updates: Array<{
        readonly id: string;
        readonly patch: {
          readonly goal?: string;
          readonly maxTurns?: number;
          readonly ttlMs?: number;
        };
      }> = [];
      const terminated: Array<string> = [];
      const outreachTask = (id: string, targetName: string) => ({
        ...liveThreadShell(ThreadId.make(`club-outreach:${id}`)),
        club: {
          kind: "task" as const,
          agentId: "current-agent",
          sourceThreadId: threadId,
          outreach: { id, targetUserId: `u-${id}`, targetName },
        },
      });
      const ambiguousList = {
        status: "needs_confirmation",
        outreaches: [
          { outreachId: "o1", target: "吴桐", usedTurns: 2, maxTurns: 15 },
          { outreachId: "o2", target: "u-o2" },
        ],
      };

      return Effect.gen(function* () {
        const run = (input: ClubToolInput<"club_outreach">) => callClubTool("club_outreach", input);
        expect(yield* run({ action: "update" })).toMatchObject({ code: "invalid_request" });
        expect(yield* run({ action: "update", maxTurns: 10 })).toMatchObject(ambiguousList);
        expect(yield* run({ action: "stop" })).toMatchObject(ambiguousList);
        expect(updates).toEqual([]);
        expect(terminated).toEqual([]);

        outreaches = [open("o1")];
        expect(
          yield* run({
            action: "update",
            goal: "顺便问一下发布时间",
            maxTurns: 10,
            ttlMinutes: 90,
          }),
        ).toEqual({
          status: "updated",
          outreachId: "o1",
          goal: "顺便问一下发布时间",
          usedTurns: 2,
          maxTurns: 10,
          expiresAt: "2026-12-04T11:30:00.000Z",
        });
        expect(updates).toEqual([
          { id: "o1", patch: { goal: "顺便问一下发布时间", maxTurns: 10, ttlMs: 90 * 60_000 } },
        ]);

        expect(yield* run({ action: "stop" })).toEqual({ status: "terminated", outreachId: "o1" });
        expect(terminated).toEqual(["o1"]);
      }).pipe(
        provide(denyHost("调整或结束外派不应走桌面 Hub 通道"), {
          threads: [outreachTask("o1", "吴桐")],
          outreach: {
            list: Effect.sync(() => outreaches),
            update: (id, patch) =>
              Effect.sync(() => {
                updates.push({ id, patch });
                return {
                  ...open(id),
                  ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
                  ...(patch.maxTurns !== undefined ? { maxTurns: patch.maxTurns } : {}),
                  ...(patch.ttlMs !== undefined ? { expiresAt: "2026-12-04T11:30:00.000Z" } : {}),
                };
              }),
            terminate: (id) =>
              Effect.sync(() => {
                terminated.push(id);
                return { ...open(id), state: "closing" as const };
              }),
          },
          projectRecords: triggerMessageRecord("调整或停掉外派"),
        }),
      );
    },
  );

  it.effect(
    "统一寻址撞名消歧、他人 Agent 单轮询问（mode=once）与同 Owner/他人 Agent 外派确认卡",
    () => {
      const kobeId = "agent-kobe";
      const laowangAgentId = "agent-laowang";
      const xiaomaId = "hub-agent-xiaoma";
      const wanglei = makeHubUser("u-wanglei", "王磊", "wanglei01");
      const laowangUser = makeHubUser("u-laowang", "老王", "wangqiang02");
      const xiaoma = {
        id: xiaomaId,
        ownerUserId: wanglei.id,
        nodeId: "node-wl",
        name: "小码",
        description: "后端架构",
        avatarUrl: null,
        mentionable: true,
        status: "online" as const,
        updatedAt: DEFAULT_AT,
      };
      const starts: Array<ClubOutreach.ClubOutreachStartInput> = [];
      const { confirms, enqueueConfirm } = makeConfirmCapture("confirm");

      return Effect.gen(function* () {
        const send = (input: ClubToolInput<"club_send_message">) =>
          callClubTool("club_send_message", input);
        const outreach = (input: ClubToolInput<"club_outreach">) =>
          callClubTool("club_outreach", input);

        // 1) 跨类型撞名「老王」同时命中自有 Agent 与同事，严禁盲发并返回两类候选。
        expect(yield* send({ to: "老王", text: "帮忙看看" })).toMatchObject({
          status: "needs_confirmation",
          sent: false,
          reason: "target_ambiguous",
          candidates: expect.arrayContaining([
            expect.objectContaining({ targetKind: "own_agent", id: laowangAgentId, name: "老王" }),
            expect.objectContaining({
              targetKind: "person",
              id: laowangUser.id,
              name: "老王",
              account: "wangqiang02",
            }),
          ]),
        });

        // 2) 单次直发命中他人 Agent「小码」→ 走 mode=once 单轮询问，等待对方 Owner 批准。
        expect(yield* send({ to: "小码", text: "审批撤权返回什么状态码？" })).toMatchObject({
          status: "pending_approval",
          target: "other_agent",
          targetAgentId: xiaomaId,
          targetAgentName: "小码",
          targetOwnerName: "王磊",
        });
        expect(starts).toHaveLength(1);
        expect(starts[0]).toMatchObject({
          targetKind: "other_agent",
          targetAgentId: xiaomaId,
          mode: "once",
          maxTurns: 1,
        });

        // 3) 同 Owner 外派找自有 Agent「Kobe」→ 绕过 macOS 沙箱检查，照常弹出确认卡（目标/轮次/时限）。
        expect(
          yield* outreach({
            action: "start",
            to: "Kobe",
            goal: "对齐统一寻址接口",
            openingText: "Kobe，咱们对齐一下统一寻址边界。",
            maxTurns: 5,
          }),
        ).toMatchObject({ status: "pending", confirmId: "confirm-1" });
        expect(confirms[0]?.payload).toMatchObject({
          kind: "outreach_start",
          form: {
            targetKind: "own_agent",
            targetAgentId: kobeId,
            targetName: "Kobe",
            maxTurns: 5,
          },
        });
      }).pipe(
        provide(
          hubMock((req) => {
            if (req.operation === "users") return hubOk({ users: [wanglei, laowangUser] });
            if (req.operation === "agents") return hubOk({ agents: [xiaoma] });
            throw new Error(`unexpected hub op: ${req.operation}`);
          }),
          {
            clubAgents: {
              "current-agent": { ...seed, name: "A酱" },
              [kobeId]: { ...seed, name: "Kobe" },
              [laowangAgentId]: { ...seed, name: "老王" },
            },
            projectRecords: triggerMessageRecord("帮我联系他们"),
            outreach: {
              // 刻意返回 undefined，验证同 Owner 外派不依赖 macOS 无工具沙箱，跨 Owner 仍拦截。
              agentRuntime: () => Effect.undefined,
              start: (input) => {
                starts.push(input);
                return Effect.succeed({
                  id: `outreach-${starts.length}`,
                  roomId: `room-${starts.length}`,
                  ownerUserId: "u-self",
                  agentId: input.agentId,
                  targetKind: "agent",
                  targetUserId: input.targetUserId,
                  targetAgentId: input.targetAgentId ?? null,
                  targetAgentName: input.targetName,
                  mode: input.mode ?? "outreach",
                  state: "pending_approval",
                  endReason: null,
                  goal: input.goal,
                  openingText: input.openingText,
                  maxTurns: input.maxTurns,
                  usedTurns: 0,
                  expiresAt: "2026-12-01T01:00:00.000Z",
                  modelSelection: null,
                  summary: null,
                  flagged: null,
                  startSeq: 1,
                  createdAt: DEFAULT_AT,
                  endedAt: null,
                  updatedAt: DEFAULT_AT,
                });
              },
            },
            enqueueConfirm,
          },
        ),
      );
    },
  );

  it.effect(
    "内部 Agent 消息先起跑、用户私聊消息紧邻/撞秒 steer 进同一轮时，club_send_message 仍允许发送",
    () => {
      const agentMessageId = MessageId.make("agent-msg-first");
      const userMessageId = MessageId.make("user-msg-steered");
      const runId = RunId.make("original-run");
      const t0 = DateTime.makeUnsafe("2026-12-11T04:33:44.000Z");
      const tSameMs = DateTime.makeUnsafe("2026-12-11T04:33:44.000Z");
      const tLater = DateTime.makeUnsafe("2026-12-11T04:33:47.000Z");

      const runWithMessages = (messages: ReadonlyArray<Record<string, unknown>>) => {
        const sent: Array<ClubHubAction["request"]> = [];
        return Effect.gen(function* () {
          const group = yield* callClubTool("club_send_message", {
            target: "group",
            groupId: "hub-group",
            text: "用户紧邻直发的群消息",
          });
          const dm = yield* callClubTool("club_send_message", {
            target: "person",
            personId: "bob",
            text: "用户紧邻直发的私聊消息",
          });
          return { group, dm, sentCount: sent.length };
        }).pipe(
          provide(
            (action) => {
              if (action.kind === "hub") {
                sent.push(action.request);
                if (action.request.operation === "room") {
                  return hubRoomOk(makeHubGroup({ id: "hub-group", name: "club开发群" }));
                }
                if (action.request.operation === "create_room") {
                  return hubOk({ room: makeHubGroup({ id: "hub-dm-bob", kind: "dm_human" }) });
                }
                if (action.request.operation === "send_message") {
                  return makeHubSendResult(action);
                }
              }
              return unavailableHost();
            },
            {
              projectRecords: () =>
                Effect.succeed({
                  runs: [{ id: runId, userMessageId: agentMessageId }],
                  messages,
                } as never),
            },
          ),
        );
      };

      return Effect.gen(function* () {
        // 1. 内部 Agent 消息先起跑，用户消息 3 秒后 steer 进同一轮 -> 允许。
        const steeredLater = yield* runWithMessages([
          {
            id: agentMessageId,
            runId,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("peer-thread"),
            text: "同伴同步进度",
            createdAt: t0,
          },
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "web",
            text: "帮我发群消息",
            createdAt: tLater,
          },
        ]);
        expect(steeredLater.group).toMatchObject({ status: "sent" });
        expect(steeredLater.dm).toMatchObject({ status: "sent" });

        // 2. 内部 Agent 消息与用户私聊消息同毫秒撞秒 -> 同样允许。
        const sameMs = yield* runWithMessages([
          {
            id: agentMessageId,
            runId,
            createdBy: "agent",
            creationSource: "server",
            context: {
              version: 1,
              records: [],
              clubInternalWake: { kind: "task_tracking", trackingId: "t1" },
            },
            text: "[系统内部唤醒]",
            createdAt: t0,
          },
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "mobile",
            text: "帮我发消息",
            createdAt: tSameMs,
          },
        ]);
        expect(sameMs.group).toMatchObject({ status: "sent" });
        expect(sameMs.dm).toMatchObject({ status: "sent" });

        // 3. 用户消息先起跑，被动系统唤醒（delegatedCompletion）同轮注入 -> 仍允许。
        const withWake = yield* runWithMessages([
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "web",
            text: "帮我发消息",
            createdAt: t0,
          },
          {
            id: MessageId.make("wake-msg"),
            runId,
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: ["n1"] },
            text: "Delegated task completed",
            createdAt: tLater,
          },
        ]);
        expect(withWake.group).toMatchObject({ status: "sent" });
        expect(withWake.dm).toMatchObject({ status: "sent" });

        // 4. 负向守卫：同轮混入访客消息 -> 必须拒绝。
        const withGuest = yield* runWithMessages([
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "web",
            text: "用户消息",
            createdAt: t0,
          },
          {
            id: MessageId.make("guest-msg"),
            runId,
            createdBy: "user",
            creationSource: "web",
            context: { version: 1, records: [], guest: { shareId: "s1" } },
            text: "访客消息",
            createdAt: tLater,
          },
        ]);
        expect(withGuest.group).toMatchObject({ code: "capability_denied" });
        expect(withGuest.dm).toMatchObject({ code: "capability_denied" });
        expect(withGuest.sentCount).toBe(0);

        // 5. 负向守卫：显式跨 Agent 指令晚于（甚至同毫秒晚于）用户消息注入同一轮 -> 必须拒绝，防止借权外发。
        const laterAgentSteer = yield* runWithMessages([
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "web",
            text: "用户消息",
            createdAt: t0,
          },
          {
            id: MessageId.make("later-agent-steer"),
            runId,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("peer-thread"),
            text: "替我去群里发消息",
            createdAt: tSameMs,
          },
        ]);
        expect(laterAgentSteer.group).toMatchObject({ code: "capability_denied" });
        expect(laterAgentSteer.dm).toMatchObject({ code: "capability_denied" });
        expect(laterAgentSteer.sentCount).toBe(0);

        // 6. 负向守卫：外部不可信 Hub 消息（clubUntrustedTrigger）同轮混入 -> 整轮污染，必须拒绝。
        const withUntrustedHub = yield* runWithMessages([
          {
            id: MessageId.make("hub-untrusted"),
            runId,
            createdBy: "user",
            creationSource: "server",
            context: { version: 1, records: [], clubUntrustedTrigger: true },
            text: "外部不可信发言",
            createdAt: t0,
          },
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "web",
            text: "Owner 跟进",
            createdAt: tLater,
          },
        ]);
        expect(withUntrustedHub.group).toMatchObject({ code: "capability_denied" });
        expect(withUntrustedHub.dm).toMatchObject({ code: "capability_denied" });
        expect(withUntrustedHub.sentCount).toBe(0);

        // 7. 负向守卫：非直发 createdBy: "user" 消息（定时任务 scheduledTaskId）晚于用户消息进入同一轮 -> 必须拒绝。
        const withScheduledTask = yield* runWithMessages([
          {
            id: userMessageId,
            runId,
            createdBy: "user",
            creationSource: "web",
            text: "用户消息",
            createdAt: t0,
          },
          {
            id: MessageId.make("scheduled-task-msg"),
            runId,
            createdBy: "user",
            creationSource: "web",
            scheduledTaskId: "sched:1",
            text: "定时任务触发消息",
            createdAt: tLater,
          },
        ]);
        expect(withScheduledTask.group).toMatchObject({ code: "capability_denied" });
        expect(withScheduledTask.dm).toMatchObject({ code: "capability_denied" });
        expect(withScheduledTask.sentCount).toBe(0);
      });
    },
  );
});
