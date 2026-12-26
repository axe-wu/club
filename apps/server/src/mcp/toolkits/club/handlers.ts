import { extractClubHubTaskRoomId } from "@t3tools/shared/clubHubTask";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import {
  localGroupRequestId,
  type ClubAgent,
  type ClubToolHostAction,
  type HubAddMemberInput,
  HubAgentListResult,
  HubRoomDirectoryResult,
  type HubRoomDirectoryMember,
  HubRoomListWithMembersResult,
  type HubRoomWithMembers,
  HubRoomResult,
  HubSendMessageResult,
  HubUserListResult,
  CommandId,
  MessageId,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  ThreadId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts";
import {
  formatClubHubTaskDisplayCode,
  formatClubTaskDisplayCode,
  parseBareClubTaskNumber,
  parseClubTaskCodeQuery,
  type ParsedClubTaskCodeQuery,
} from "@t3tools/shared/clubTaskCode";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  isBenignWakeMessage,
  isDirectUserTriggerMessage,
  isUntrustedTriggerMessage,
} from "../../../club/ClubDesktopOwnerInput.ts";
import {
  CLUB_AGENT_MESSAGE_TOOL,
  ClubAgentMessageInput,
  matchesClubDirectMessage,
  resolveClubAgent,
  resolveClubAgentModelSelection,
  resolveClubCompanion,
} from "../../../club/ClubAgentMessage.ts";
import {
  resolveAgentTargetProject,
  findClubDirectMessage,
  openClubDirectMessage,
  syncClubDirectMessageTitle,
} from "../../../club/ClubDirectMessages.ts";
import {
  buildClubCrossAgentSource,
  canReachPeerProject,
  recordExternalTask,
  ClubDmTaskDispatchScope,
  clubAgentHopCount,
  clubRequestId,
  clubTaskTitlesMatch,
  findClubDmTaskScope,
  type ClubDmTaskScope,
  isLocalClubDmOrigin,
  isLocalClubThreadEligible,
  isLocalClubOwnDirectMessage,
  canObserveClubTaskPeer,
  readHubTaskIndex,
  isLocalClubTaskPeer,
  MAX_CLUB_CROSS_AGENT_HOPS,
  matchesClubAgentTask,
  matchesLocalClubDmTask,
  matchesLocalClubOwnedTask,
} from "../../../club/ClubDmTaskScope.ts";
import * as ClubConfirmRequests from "../../../club/ClubConfirmRequests.ts";
import * as ClubLearnRequests from "../../../club/ClubLearnRequests.ts";
import * as ClubLoadBalancer from "../../../club/ClubLoadBalancer.ts";
import * as ClubMemories from "../../../club/ClubMemories.ts";
import * as ClubOutreach from "../../../club/outreach/ClubOutreach.ts";
import { buildOutreachForm, outreachModelChoices } from "../../../club/outreach/OutreachForm.ts";
import { OUTREACH_SUPPORTED_RUNTIME_NAMES } from "../../../club/outreach/OutreachSandbox.ts";
import { readClubMemorySection } from "../../../club/ClubMemoryContext.ts";
import {
  defaultClubSendAllowedRoots,
  resolveClubSendAttachments,
} from "../../../club/clubSendAttachments.ts";
import * as ServerConfig from "../../../config.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as ClubTaskTracking from "../../../club/ClubTaskTracking.ts";
import { handoffClubTaskThread } from "../../../club/ClubTaskHandoff.ts";
import { normalizeClubTargetText, scoreClubCandidate } from "../../../club/clubPinyin.ts";
import {
  type GroupCandidate,
  type MentionCandidate,
  type PersonCandidate,
  type UnifiedActorCandidate,
  type UnifiedActorKind,
  type UnifiedActorMatch,
  resolveGroupMentionTarget,
  resolveJoinedGroupTarget,
  resolvePersonDirectMessageTarget,
  resolveUnifiedActorTarget,
} from "../../../club/ClubTargetResolver.ts";
import {
  buildHubTaskItem,
  buildLocalDmTaskItem,
  buildOrphanLocalHubTaskItem,
  type ClubQueryTaskItem,
  matchesClubTaskKeyword,
  matchesPreparedClubTaskFilter,
  prepareClubTaskFilter,
  resolveJoinedHubTaskRoom,
  scoreClubTaskCodeMatch,
  serializeClubQueryTaskItem,
} from "../../../club/ClubTaskQuery.ts";
import { DispatchModeLimit } from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as Desktop from "../../../preview/DesktopBrowserChannel.ts";
import * as Settings from "../../../serverSettings.ts";
import { McpInvocationContext, threadLinkFor } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as Orchestrator from "../../OrchestratorMcpService.ts";
import { dispatchFailure, isLiveCallerShell, unavailable } from "../../threadAccess.ts";
import { ClubToolkit } from "./tools.ts";

const prepareClubSendAttachments = Effect.fn("ClubMcp.prepareClubSendAttachments")(function* (
  before: Effect.Success<typeof requireActive>,
  input: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<string> | undefined;
    readonly hubSession: boolean;
  },
) {
  const projects = yield* Projects.ProjectService;
  const project = yield* projects
    .getById(before.caller.projectId)
    .pipe(Effect.catchCause(() => Effect.succeedNone));
  const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const config = Option.getOrUndefined(configOption);
  const allowedRoots = defaultClubSendAllowedRoots({
    worktreePath: before.caller.worktreePath,
    projectRoot: Option.getOrUndefined(project)?.workspaceRoot,
    attachmentsDir: config?.attachmentsDir,
    browserArtifactsDir: config?.browserArtifactsDir,
  });
  const prepared = yield* Effect.promise(() =>
    resolveClubSendAttachments({
      text: input.text,
      attachments: input.attachments,
      allowedRoots,
      allowAutoExtract: !input.hubSession,
    }),
  );
  if (!prepared.ok) {
    return yield* fail("invalid_request", prepared.message);
  }
  return prepared;
});

const fail = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const storedAgent = Effect.fn("ClubMcp.storedAgent")(function* (agentId: string) {
  const settings = yield* Settings.ServerSettingsService;
  const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
  return Object.hasOwn(clubAgents, agentId) ? clubAgents[agentId] : undefined;
});

const readProfile = Effect.fn("ClubMcp.readProfile")(function* (agentId: string) {
  const agent = yield* storedAgent(agentId);
  if (!agent) return yield* fail("invalid_request", "找不到当前 Agent。");
  return { agentId, name: agent.name, description: agent.description };
});

const requireActive = McpToolAccess.requireClubWriteCaller;

const requireTaskQueryRun = (
  caller: OrchestrationV2ThreadShell,
  scope: McpInvocationContext["Service"],
) =>
  caller.activeRunId !== null && isLiveCallerShell(caller, scope.thread?.providerInstanceId)
    ? Effect.void
    : fail("parent_not_active", "当前 Agent 没有正在执行的会话轮次。");

const dmTaskScope = Effect.fn("ClubMcp.dmTaskScope")(function* ({
  caller,
  agentId,
  threads,
}: Effect.Success<typeof requireActive>) {
  const settings = yield* Settings.ServerSettingsService;
  const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
  const scope = yield* findClubDmTaskScope(
    caller,
    agentId,
    threads.getThreadShell,
    clubAgents,
  ).pipe(Effect.mapError(unavailable));
  if (scope === undefined) {
    return yield* fail("invalid_request", "当前会话没有可协作的 Club 私聊任务范围。");
  }
  return scope;
});

const readTaskShells = Effect.fn("ClubMcp.readTaskShells")(function* (
  { caller, threads }: Pick<Effect.Success<typeof requireActive>, "caller" | "threads">,
  options: Parameters<typeof threads.getShellSnapshot>[0],
) {
  const snapshot = yield* threads
    .getShellSnapshot({ ...options, clubOnly: true })
    .pipe(Effect.mapError(unavailable));
  const allThreads = [...snapshot.threads, ...snapshot.archivedThreads];
  const byId = new Map(allThreads.map((thread) => [thread.id, thread]));
  if (!byId.has(caller.id)) byId.set(caller.id, caller);
  const readShell = (id: ThreadId) => {
    const cached = byId.get(id);
    return cached !== undefined ? Effect.succeed(cached) : threads.getThreadShell(id);
  };
  return { activeThreads: snapshot.threads, allThreads, readShell };
});

const taskQueryLimit = 8;

/** 仅用于只读任务检索 `club_task_query`：在严格编号之外兼容无 `#` 的「任务 111」「群任务 16」口语写法。 */
const parseTaskQueryCode = (rawQuery: string): ParsedClubTaskCodeQuery | null => {
  const strict = parseClubTaskCodeQuery(rawQuery);
  if (strict !== null) return strict;
  const trimmed = rawQuery.normalize("NFKC").trim();
  const lenientPersonal = /^(?:task|任务)\s*([1-9]\d*)$/iu.exec(trimmed);
  if (lenientPersonal) {
    const num = Number(lenientPersonal[1]);
    return Number.isSafeInteger(num) && num > 0 ? { kind: "dm", taskNumber: num } : null;
  }
  const lenientGroup = /^(?:group\s*task|群任务)\s*([1-9]\d*)$/iu.exec(trimmed);
  if (lenientGroup) {
    const num = Number(lenientGroup[1]);
    return Number.isSafeInteger(num) && num > 0 ? { kind: "hub_legacy", taskNumber: num } : null;
  }
  return null;
};

/** 显式 `taskNumber` 精确匹配：未限定群时严格比对同名 `taskNumber` 字段；指定 `group` 时允许匹配该群内 `groupTaskSeq`。 */
const scoreExactTaskNumberMatch = (
  task: ClubQueryTaskItem,
  targetNumber: number,
  options: { readonly kind: "all" | "dm" | "group"; readonly scopedToGroup: boolean },
): number => {
  if (options.kind === "dm") {
    return task.kind === "dm" && task.taskNumber === targetNumber ? 100 : 0;
  }
  if (task.kind === "dm") {
    return options.kind === "group" || options.scopedToGroup
      ? 0
      : task.taskNumber === targetNumber
        ? 100
        : 0;
  }
  if (options.scopedToGroup) {
    if (task.groupTaskSeq === targetNumber) return 100;
    if (task.taskNumber === targetNumber) return 95;
    return 0;
  }
  return task.taskNumber === targetNumber ? 95 : 0;
};

const DUPLICATE_TASK_NOTE =
  "已有同目标、可续办的任务，未新建。续办用 club_send_message（传 taskNumber 或 threadId）把新要求发到候选任务；用户确认要另建时重新调用并传 allowDuplicate=true。";

/** 私聊建任务的服务端去重：同一私聊来源、同项目、未完成且未归档的同目标任务。 */
const findDuplicateDmTasks = Effect.fn("ClubMcp.findDuplicateDmTasks")(function* (
  before: Effect.Success<typeof requireActive>,
  taskScope: ClubDmTaskScope,
  title: string,
  excludeThreadId: ThreadId,
) {
  const settings = yield* Settings.ServerSettingsService;
  const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
  const snapshot = yield* before.threads.getShellSnapshot().pipe(Effect.mapError(unavailable));
  const byId = new Map(
    [...snapshot.threads, ...snapshot.archivedThreads].map((thread) => [thread.id, thread]),
  );
  const candidates = snapshot.threads.filter(
    (thread) =>
      thread.id !== before.caller.id &&
      thread.id !== excludeThreadId &&
      thread.projectId === taskScope.projectId &&
      thread.archivedAt === null &&
      thread.settledOverride !== "settled" &&
      clubTaskTitlesMatch(thread.title, title),
  );
  const matched = yield* Effect.filter(candidates, (thread) =>
    matchesLocalClubDmTask(thread, taskScope, clubAgents, (id) =>
      Effect.succeed(byId.get(id) ?? null),
    ).pipe(Effect.mapError(unavailable)),
  );
  return matched
    .toSorted((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt))
    .slice(0, 5)
    .map((thread) => {
      const taskCode = formatClubTaskDisplayCode("local", thread.taskNumber);
      return {
        threadId: thread.id,
        title: thread.title,
        ...(thread.taskNumber === undefined ? {} : { taskNumber: thread.taskNumber }),
        ...(taskCode === null ? {} : { taskCode }),
        link: threadLinkFor(before.scope, thread.id, thread.title),
        running: thread.activeRunId !== null,
      };
    });
});

const desktopUnavailable = () =>
  fail("orchestration_error", "Club 桌面未返回执行结果，请先查看当前状态再决定是否重试。");

const ASYNC_CONFIRM_NOTE =
  "已弹出异步确认卡，无需等待；请把发卡作为本轮最后一步，简短说明结论或例外项并提示在确认卡操作后立即结束本轮，不要复述卡内清单，也不要继续执行其他耗时调用。";

const enqueueClubConfirmation = Effect.fn("ClubMcp.enqueueClubConfirmation")(function* (
  before: Effect.Success<typeof requireActive>,
  input: {
    readonly title: string;
    readonly detail: string;
    readonly idempotencyKey: string;
    readonly payload: ClubConfirmRequests.ClubConfirmActionPayload;
    readonly batchItems?: ClubConfirmRequests.ClubConfirmEnqueueInput["batchItems"];
    readonly actions?: ClubConfirmRequests.ClubConfirmEnqueueInput["actions"];
    readonly ttl?: ClubConfirmRequests.ClubConfirmEnqueueInput["ttl"];
  },
) {
  const confirms = yield* ClubConfirmRequests.ClubConfirmRequests;
  return yield* confirms.enqueue({
    threadId: before.caller.id,
    runId: before.runId,
    agentId: before.agentId,
    title: input.title,
    detail: input.detail,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
    ...(input.batchItems === undefined ? {} : { batchItems: input.batchItems }),
    ...(input.actions === undefined ? {} : { actions: input.actions }),
    ...(input.ttl === undefined ? {} : { ttl: input.ttl }),
  });
});

const authorizeClubRun = Effect.fn("ClubMcp.authorizeClubRun")(function* (
  before: Effect.Success<typeof requireActive>,
  taskScope?: ClubDmTaskScope,
) {
  const settings = yield* Settings.ServerSettingsService;
  const authorize = Effect.gen(function* () {
    const clubAgents =
      taskScope === undefined
        ? undefined
        : yield* settings.getSettings.pipe(
            Effect.map((current) => current.clubAgents),
            Effect.orElseSucceed(() => undefined),
          );
    return yield* McpToolAccess.isCurrentClubWrite(before, taskScope, clubAgents);
  });
  if (!(yield* authorize))
    return yield* fail("parent_not_active", "发起操作的会话运行已变更，请重试。");
  return authorize;
});

const queueGroupTaskFinishConfirmation = Effect.fn("ClubMcp.queueGroupTaskFinishConfirmation")(
  function* (
    before: Effect.Success<typeof requireActive>,
    action: "complete" | "close",
    room: { readonly id: string; readonly taskNumber: number | null },
    title: string,
    requestKind: "finish-hub-task" | "finish-group-task",
  ) {
    yield* authorizeClubRun(before).pipe(Effect.asVoid);
    const idempotencyKey = yield* requestIdFor(before.runId, [requestKind, room.id, action]);
    const taskNumber = room.taskNumber === null ? {} : { taskNumber: room.taskNumber };
    const queued = yield* enqueueClubConfirmation(before, {
      title: `${action === "complete" ? "验收完成" : "废弃"}群任务「${title}」？`,
      detail: title,
      idempotencyKey,
      payload: {
        kind: "task_finish_group",
        action,
        agentId: before.agentId,
        roomId: room.id,
        ...taskNumber,
        title,
      },
    });
    return {
      ...taskNumber,
      status: "pending" as const,
      confirmId: queued.confirmId,
      ...(queued.deliveredToThreadId === undefined
        ? {}
        : { deliveredToThreadId: queued.deliveredToThreadId }),
      note: ASYNC_CONFIRM_NOTE,
    };
  },
);

const finishHubTask = Effect.fn("ClubMcp.finishHubTask")(function* (
  before: Effect.Success<typeof requireActive>,
  action: "complete" | "close",
  taskNumber: number | undefined,
) {
  const { caller } = before;
  // 本地编号与 Hub 任务编号不同，Hub 会话只收尾当前所在的群任务。
  const roomId = currentHubRoomId(caller);
  if (roomId === undefined) return yield* fail("thread_not_found", "当前会话没有关联的群任务。");
  const { room } = yield* hubRequest({ operation: "room", roomId }, before.agentId).pipe(
    Effect.flatMap(decodeHubRoom),
    Effect.catchTags({ SchemaError: unavailable }),
  );
  if (room.kind !== "task" || (taskNumber !== undefined && taskNumber !== room.taskNumber)) {
    return yield* fail("thread_not_found", "请在指定的群任务中办理收尾。");
  }
  // 群任务由 Hub 判定权限（发起方与负责 Agent 的 Owner 方同权）；非本人触发时落库异步确认卡并立即返回 pending。
  const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
  if (!isOwner) {
    return yield* queueGroupTaskFinishConfirmation(
      before,
      action,
      { id: roomId, taskNumber: room.taskNumber },
      caller.title,
      "finish-hub-task",
    );
  }
  yield* authorizeClubRun(before).pipe(Effect.asVoid);
  yield* before.threads.requestClubHubTaskFinish(
    before.runId,
    action === "complete" ? "done" : "closed",
  );
  return {
    ...(room.taskNumber === null ? {} : { taskNumber: room.taskNumber }),
    status: "pending" as const,
  };
});

const readTrigger = Effect.fn("ClubMcp.readTrigger")(function* (
  before: Effect.Success<typeof requireActive>,
) {
  const records = yield* before.threads
    .getProjectThreadRecords(
      { projectId: before.caller.projectId, threadId: before.caller.id },
      ["runs", "messages"],
      { runIds: [before.runId], messageRunIds: [before.runId], messageRoles: ["user"] },
    )
    .pipe(Effect.mapError(unavailable));
  const run = records.runs.find((item) => item.id === before.runId);
  return {
    run,
    messages: records.messages,
    triggerMessage: run && records.messages.find((item) => item.id === run.userMessageId),
  };
});

/** 对外发言须由用户本人直接触发：私聊/任务里是本人键入，Hub 会话里是 Hub 核验过的 Owner 本人输入。 */
const requireDirectTrigger = Effect.fn("ClubMcp.requireDirectTrigger")(function* (
  before: Effect.Success<typeof requireActive>,
  message: string,
  trigger?: Effect.Success<ReturnType<typeof readTrigger>>,
) {
  // Hub 会话的触发消息由 Hub 核验是否来自 Agent Owner 本人或其自有 Agent。
  if (
    McpToolAccess.isClubHubSession(before.caller) &&
    (yield* before.threads.isClubOwnerInput(before.caller.id, before.runId))
  )
    return;
  const { run, messages } = trigger ?? (yield* readTrigger(before));
  if (!run) {
    return yield* fail("capability_denied", message);
  }
  const runMessages = messages.filter(
    (item) => item.runId === before.runId || item.id === run.userMessageId,
  );
  if (runMessages.some(isUntrustedTriggerMessage)) {
    return yield* fail("capability_denied", message);
  }
  const substantiveMessages = runMessages.filter((item) => !isBenignWakeMessage(item));
  const latestSubstantive = substantiveMessages.at(-1);
  if (!isDirectUserTriggerMessage(latestSubstantive)) {
    return yield* fail("capability_denied", message);
  }
});

const currentHubRoomId = (caller: Effect.Success<typeof requireActive>["caller"]) =>
  caller.club?.kind === "room" || caller.club?.kind === "task" ? caller.club.hubRoomId : undefined;

const resolveTargetDm = Effect.fn("ClubMcp.resolveTargetDm")(function* (
  agentId: string,
  threads: ThreadManagement.ThreadManagementServiceShape,
) {
  const { existing } = yield* findClubDirectMessage(agentId).pipe(Effect.mapError(unavailable));
  if (existing) return existing;
  const opened = yield* openClubDirectMessage(agentId);
  return yield* threads.getThreadShell(opened.threadId).pipe(Effect.mapError(unavailable));
});

const resolveOriginDmThreadId = (agentId: string) =>
  findClubDirectMessage(agentId).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap(({ existing }) =>
      existing && existing.archivedAt === null
        ? Effect.succeed(existing.id)
        : openClubDirectMessage(agentId).pipe(Effect.map((opened) => opened.threadId)),
    ),
  );

/** 直接收尾指定的群任务；Hub 按 Owner 身份判定发起方或负责 Agent 的 Owner 方才有权。 */
const finishGroupTask = Effect.fn("ClubMcp.finishGroupTask")(function* (
  before: Effect.Success<typeof requireActive>,
  action: "complete" | "close",
  roomId: string,
  taskNumber: number | undefined,
) {
  const { room } = yield* hubRequest({ operation: "room", roomId }, before.agentId).pipe(
    Effect.flatMap(decodeHubRoom),
    Effect.catchTags({ SchemaError: unavailable }),
  );
  if (room.kind !== "task" || (taskNumber !== undefined && taskNumber !== room.taskNumber)) {
    return yield* fail("thread_not_found", "找不到指定的群任务。");
  }
  const title = room.name ?? formatClubHubTaskDisplayCode(room) ?? "群任务";
  const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
  if (!isOwner) {
    return yield* queueGroupTaskFinishConfirmation(
      before,
      action,
      { id: roomId, taskNumber: room.taskNumber },
      title,
      "finish-group-task",
    );
  }
  yield* authorizeClubRun(before).pipe(Effect.asVoid);
  const taskStatus = action === "complete" ? "done" : "closed";
  yield* hubRequest({ operation: "set_task_status", roomId, taskStatus }, before.agentId);
  return {
    ...(room.taskNumber === null ? {} : { taskNumber: room.taskNumber }),
    status: action === "complete" ? ("completed" as const) : ("closed" as const),
  };
});

const authorizeDmTask = Effect.fn("ClubMcp.authorizeDmTask")(function* (
  before: Effect.Success<typeof requireActive>,
  taskScope: ClubDmTaskScope,
) {
  return {
    ...taskScope,
    authorize: yield* authorizeClubRun(before, taskScope),
  };
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

type HubAction = Extract<ClubToolHostAction, { kind: "hub" }>;

const hubRequest = Effect.fn("ClubMcp.hubRequest")(function* (
  request: HubAction["request"],
  agentId: string,
) {
  const desktop = yield* Desktop.DesktopBrowserChannel;
  const result = yield* desktop.requestClubAction({ kind: "hub", agentId, request });
  if (result.status === "hub_result") return result.data;
  if (result.status === "hub_error") {
    return yield* fail(
      result.httpStatus === 401 || result.httpStatus === 403
        ? "capability_denied"
        : "orchestration_error",
      result.message
        ? `${result.message}（HTTP ${result.httpStatus}）。`
        : `操作结果未确认（HTTP ${result.httpStatus}）。`,
    );
  }
  return yield* desktopUnavailable();
});

const memberSummary = (people: ReadonlyArray<string>, agents: ReadonlyArray<string>) =>
  [
    people.length ? `邀请人员（${people.length} 人）：${people.join("、")}` : "",
    agents.length ? `加入 Agent（${agents.length} 个）：${agents.join("、")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

const roomMembers = (
  personIds: ReadonlyArray<string>,
  agentIds: ReadonlyArray<string>,
): ReadonlyArray<HubAddMemberInput> => [
  ...[...new Set(personIds)].sort().map((actorId) => ({ actorKind: "user" as const, actorId })),
  ...[...new Set(agentIds)].sort().map((actorId) => ({ actorKind: "agent" as const, actorId })),
];

function matchesDirectoryQuery(name: string, detail: string, query: string) {
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
  const text = normalize(name + " " + detail);
  const compactName = normalize(name).replace(/\s+/gu, "");
  return normalize(query)
    .split(/\s+/u)
    .every((word) => text.includes(word) || compactName.includes(word));
}

const directorySources = ["agents", "users", "rooms"] as const;
const decodeHubRoom = Schema.decodeUnknownEffect(HubRoomDirectoryResult);
const decodeHubUsers = Schema.decodeUnknownEffect(HubUserListResult);
const decodeHubAgents = Schema.decodeUnknownEffect(HubAgentListResult);
const decodeHubRooms = Schema.decodeUnknownEffect(HubRoomListWithMembersResult);
const decodeHubRoomResult = Schema.decodeUnknownEffect(HubRoomResult);
const decodeHubSendMessage = Schema.decodeUnknownEffect(HubSendMessageResult);

const resolveGroupWriteTarget = Effect.fn("ClubMcp.resolveGroupWriteTarget")(function* (
  query: string,
  agentId: string,
  includeMembers?: boolean,
) {
  const limit = 100;
  const { rooms } = yield* hubRequest(
    {
      operation: "rooms",
      input: { view: "joined", limit, ...(includeMembers ? { includeMembers } : {}) },
    },
    agentId,
  ).pipe(Effect.flatMap(decodeHubRooms), Effect.catchTags({ SchemaError: unavailable }));
  return resolveJoinedGroupTarget(query, rooms, rooms.length < limit);
});

const resolveJoinedGroupOrTaskTarget = Effect.fn("ClubMcp.resolveJoinedGroupOrTaskTarget")(
  function* (
    query: string,
    agentId: string,
    options: {
      readonly includeMembers?: boolean;
      readonly requireParentGroup?: boolean;
      readonly action: "send" | "read";
    },
  ) {
    const limit = 100;
    const { rooms } = yield* hubRequest(
      {
        operation: "rooms",
        input: {
          view: "joined",
          kind: "all",
          limit,
          ...(options.includeMembers ? { includeMembers: true } : {}),
        },
      },
      agentId,
    ).pipe(Effect.flatMap(decodeHubRooms), Effect.catchTags({ SchemaError: unavailable }));
    const allowSubstring = rooms.length < limit;
    const taskOptions = {
      allowSubstring,
      ...(options.requireParentGroup ? { requireParentGroup: true } : {}),
    };
    const parsedCode = parseClubTaskCodeQuery(query);
    const isTaskCodeQuery =
      parsedCode !== null && (parsedCode.kind === "group_key" || parsedCode.kind === "hub_legacy");
    const formatTaskCandidateLabel = (candidate: {
      readonly id: string;
      readonly name: string;
      readonly taskCode?: string;
    }) =>
      candidate.taskCode
        ? candidate.name === candidate.taskCode
          ? candidate.taskCode
          : `${candidate.taskCode} ${candidate.name}`
        : candidate.name;
    const formatTaskCandidate = (candidate: {
      readonly id: string;
      readonly name: string;
      readonly taskCode?: string;
    }): GroupCandidate => ({
      id: candidate.id,
      name: formatTaskCandidateLabel(candidate),
    });
    const resolveSuccess = (room: HubRoomWithMembers) => ({
      ok: true as const,
      room,
      parentMembers:
        room.kind === "task" && room.parentRoomId !== null
          ? rooms.find(
              (candidate) => candidate.id === room.parentRoomId && candidate.kind === "group",
            )?.members
          : undefined,
    });

    if (isTaskCodeQuery) {
      const resolvedTask = resolveJoinedHubTaskRoom(query, rooms, taskOptions);
      if (resolvedTask.ok) {
        return resolveSuccess(resolvedTask.room);
      }
      const actionHint =
        options.action === "send"
          ? "未发送，请传具体 roomId 到 groupId 或向用户确认。"
          : "请传具体 roomId 到 groupId 或向用户确认。";
      const message =
        resolvedTask.reason === "task_ambiguous"
          ? `找到多个匹配「${query}」的群任务（${resolvedTask.candidates.map((c) => (c.taskCode ? formatTaskCandidateLabel(c) : `${c.id} ${c.name}`)).join("、")}），${actionHint}`
          : `未找到编号为「${query}」的可见群任务，请先用 club_task_query 确认 roomId。`;
      return {
        ok: false as const,
        reason:
          resolvedTask.reason === "task_ambiguous"
            ? ("group_ambiguous" as const)
            : ("group_not_found" as const),
        message,
        candidates: resolvedTask.candidates.map(formatTaskCandidate),
        suggestions: [] as ReadonlyArray<GroupCandidate>,
      };
    }

    const resolved = resolveJoinedGroupTarget(query, rooms, allowSubstring);
    if (resolved.ok) {
      return resolveSuccess(resolved.room);
    }
    const resolvedTask =
      resolved.reason === "group_not_found"
        ? resolveJoinedHubTaskRoom(query, rooms, taskOptions)
        : undefined;
    if (resolvedTask?.ok) {
      return resolveSuccess(resolvedTask.room);
    }
    const top = resolved.suggestions[0];
    const taskCandidates = resolvedTask && !resolvedTask.ok ? resolvedTask.candidates : [];
    const message =
      resolved.reason === "group_ambiguous"
        ? options.action === "send"
          ? `找到多个匹配「${query}」的群（${resolved.candidates.map((c) => c.name).join("、")}），未发送，请先向用户确认具体目标群。`
          : `找到多个匹配「${query}」的群（${resolved.candidates.map((c) => c.name).join("、")}），请先向用户确认要读取哪一个群。`
        : taskCandidates.length > 0
          ? options.action === "send"
            ? `找到多个匹配「${query}」的群任务（${taskCandidates.map((c) => (c.taskCode ? formatTaskCandidateLabel(c) : `${c.id} ${c.name}`)).join("、")}），未发送，请传具体 roomId 到 groupId 或向用户确认。`
            : `找到多个匹配「${query}」的群任务（${taskCandidates.map((c) => (c.taskCode ? formatTaskCandidateLabel(c) : `${c.id} ${c.name}`)).join("、")}），请传具体 roomId 到 groupId 或向用户确认。`
          : top
            ? options.action === "send"
              ? `已加入群里没找到「${query}」，最相近的是「${top.name}」，未发送，请先向用户确认。`
              : `已加入群里没找到「${query}」，最相近的是「${top.name}」，请先向用户确认。`
            : options.action === "send"
              ? `已加入群或群任务里没找到「${query}」，未发送，请先用 club_task_query 确认 roomId 或向用户确认名称。`
              : `已加入群或群任务里没找到「${query}」，可先用 club_task_query 查找 roomId。`;
    return {
      ok: false as const,
      reason:
        resolved.reason === "group_ambiguous" || taskCandidates.length > 0
          ? ("group_ambiguous" as const)
          : ("group_not_found" as const),
      message,
      candidates:
        taskCandidates.length > 0 ? taskCandidates.map(formatTaskCandidate) : resolved.candidates,
      suggestions: resolved.suggestions,
    };
  },
);

const mergeDirectoryMembers = (
  primary: ReadonlyArray<HubRoomDirectoryMember>,
  secondary: ReadonlyArray<HubRoomDirectoryMember>,
): ReadonlyArray<HubRoomDirectoryMember> => {
  const seen = new Set(primary.map((member) => `${member.actorKind}:${member.actorId}`));
  const merged = [...primary];
  for (const member of secondary) {
    const key = `${member.actorKind}:${member.actorId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(member);
  }
  return merged;
};

const readGroupMessageDirectory = Effect.fn("ClubMcp.readGroupMessageDirectory")(function* (
  roomId: string,
  agentId: string,
) {
  const directory = yield* hubRequest({ operation: "room", roomId }, agentId).pipe(
    Effect.flatMap(decodeHubRoom),
    Effect.catchTags({ SchemaError: unavailable }),
  );
  const { room } = directory;
  if (room.kind !== "group" && !(room.kind === "task" && room.parentRoomId !== null)) {
    return yield* fail("invalid_request", "请指定群聊或群任务。");
  }
  if (!directory.joined) {
    return yield* fail("capability_denied", "加入群后才能在该群发送消息。");
  }
  return directory;
});

const searchHub = Effect.fn("ClubMcp.searchHub")(function* (
  source: (typeof directorySources)[number],
  input: {
    readonly q?: string;
    readonly limit?: number;
    readonly view?: "joined" | "public";
    readonly includeMembers?: boolean;
    readonly userSource?: "local" | "cache_first" | "directory";
  },
  agentId: string,
) {
  switch (source) {
    case "users": {
      const { userSource, q, limit } = input;
      const { users } = yield* hubRequest(
        {
          operation: source,
          input: {
            ...(q === undefined ? {} : { q }),
            ...(limit === undefined ? {} : { limit }),
            ...(userSource === undefined ? {} : { source: userSource }),
          },
        },
        agentId,
      ).pipe(Effect.flatMap(decodeHubUsers), Effect.catchTags({ SchemaError: unavailable }));
      return users.map((user) => ({ ...user, kind: "person" as const }));
    }
    case "agents": {
      const { q, limit } = input;
      const { agents } = yield* hubRequest(
        {
          operation: source,
          input: {
            ...(q === undefined ? {} : { q }),
            ...(limit === undefined ? {} : { limit }),
          },
        },
        agentId,
      ).pipe(Effect.flatMap(decodeHubAgents), Effect.catchTags({ SchemaError: unavailable }));
      return agents.map((agent) => ({ ...agent, kind: "agent" as const }));
    }
    case "rooms": {
      const { q, limit, view, includeMembers } = input;
      const { rooms } = yield* hubRequest(
        {
          operation: source,
          input: {
            ...(q === undefined ? {} : { q }),
            ...(limit === undefined ? {} : { limit }),
            ...(view === undefined ? {} : { view }),
            ...(includeMembers ? { includeMembers } : {}),
          },
        },
        agentId,
      ).pipe(Effect.flatMap(decodeHubRooms), Effect.catchTags({ SchemaError: unavailable }));
      return rooms
        .filter((room) => room.kind === "group")
        .map((room) => ({ ...room, kind: "group" as const }));
    }
  }
});

const resolveLocalOwnedAgent = (
  clubAgents: Readonly<Record<string, ClubAgent>>,
  rawQuery: string,
) => {
  const cleaned = rawQuery
    .trim()
    .replace(/^[@＠]+/u, "")
    .trim();
  if (cleaned.length === 0) {
    return {
      ok: false as const,
      reason: "agent_not_found" as const,
      query: rawQuery,
      candidates: [] as Array<{ readonly id: string; readonly name: string }>,
      suggestions: [] as Array<{
        readonly id: string;
        readonly name: string;
        readonly matchReason?: string;
      }>,
    };
  }
  if (Object.hasOwn(clubAgents, cleaned)) {
    return { ok: true as const, id: cleaned, agent: clubAgents[cleaned]! };
  }
  const norm = normalizeClubTargetText(cleaned);
  const entries = Object.entries(clubAgents);
  const exact = entries.filter(([, agent]) => normalizeClubTargetText(agent.name) === norm);
  if (exact.length === 1) {
    return { ok: true as const, id: exact[0]![0], agent: exact[0]![1] };
  }
  if (exact.length > 1) {
    const candidates = exact.map(([id, agent]) => ({ id, name: agent.name }));
    return {
      ok: false as const,
      reason: "agent_ambiguous" as const,
      query: cleaned,
      candidates,
      suggestions: candidates,
    };
  }
  const suggestions = entries
    .map(([id, agent], index) => {
      const scored = scoreClubCandidate(cleaned, agent.name, [id]);
      return scored
        ? { id, name: agent.name, matchReason: scored.matchReason, score: scored.score, index }
        : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, 5)
    .map(({ id, name, matchReason }) => ({ id, name, matchReason }));
  return {
    ok: false as const,
    reason: "agent_not_found" as const,
    query: cleaned,
    candidates: [],
    suggestions,
  };
};

const groupCandidateToJson = (item: GroupCandidate): Schema.JsonObject => ({
  id: item.id,
  name: item.name,
  ...(item.matchReason !== undefined ? { matchReason: item.matchReason } : {}),
});

const personCandidateToJson = (item: PersonCandidate): Schema.JsonObject => ({
  id: item.id,
  name: item.name,
  account: item.account,
  ...(item.matchReason !== undefined ? { matchReason: item.matchReason } : {}),
});

const searchLocalAgents = Effect.fn("ClubMcp.searchLocalAgents")(function* (
  query: string,
  limit: number,
  dmContext?: {
    readonly scope: McpInvocationContext["Service"];
    readonly threads: ThreadManagement.ThreadManagementServiceShape;
  },
) {
  const settings = yield* Settings.ServerSettingsService;
  const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
  const matches = Object.entries(clubAgents)
    .filter(([, agent]) => matchesDirectoryQuery(agent.name, agent.description, query))
    .toSorted(
      ([aId, a], [bId, b]) =>
        a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }) || aId.localeCompare(bId),
    )
    .slice(0, limit);
  if (matches.length === 0) return [];

  const snapshot =
    dmContext !== undefined
      ? yield* dmContext.threads.getShellSnapshot().pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const dmByAgentId = new Map<string, OrchestrationV2ThreadShell>();
  if (snapshot !== undefined) {
    const pending = new Set(matches.map(([id]) => id));
    findLinks: for (const threads of [snapshot.threads, snapshot.archivedThreads]) {
      for (const thread of threads) {
        const id = thread.club?.agentId;
        if (id !== undefined && pending.has(id) && matchesClubDirectMessage(thread, id)) {
          dmByAgentId.set(id, thread);
          pending.delete(id);
          if (pending.size === 0) break findLinks;
        }
      }
    }
  }
  return matches.map(([id, agent]) => {
    const dm = dmByAgentId.get(id);
    return {
      id,
      name: agent.name,
      detail: agent.description.slice(0, 500),
      avatarUrl: agent.avatarUrl ?? null,
      kind: "agent" as const,
      scope: "local_owned" as const,
      ...(dm !== undefined && dmContext !== undefined
        ? { dmThreadId: dm.id, dmLink: threadLinkFor(dmContext.scope, dm.id, dm.title) }
        : {}),
    };
  });
});

// 两个工具共用同一条任务内定向消息路径，私下说明不进入公开正文。
const sendTaskNote = Effect.fn("ClubMcp.sendTaskNote")(function* (
  threads: ThreadManagement.ThreadManagementServiceShape,
  conversationId: ThreadId,
  sender: { threadId: ThreadId; runId: RunId; agentId: string },
  recipientId: string,
  input: { note: string; requiresReply: boolean; finish?: boolean; clientRequestId?: string },
) {
  const requestId = yield* requestIdFor(sender.runId, [
    CLUB_AGENT_MESSAGE_TOOL,
    ...(input.clientRequestId
      ? [input.clientRequestId]
      : [recipientId, input.note, String(input.requiresReply), String(input.finish === true)]),
  ]);
  const commandId = CommandId.make(`club-agent-message:${requestId}`);
  const messageId = MessageId.make(commandId);
  yield* threads
    .dispatch({
      type: "message.dispatch",
      commandId,
      messageId,
      threadId: conversationId,
      text: "收到同一任务的定向消息。",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
      clubRecipients: [recipientId],
    })
    .pipe(
      Effect.provideService(ClubAgentMessageInput, {
        action: "send",
        commandId,
        ...sender,
        requiresReply: input.requiresReply,
        note: input.note,
        ...(input.finish ? { finish: true } : {}),
      }),
      Effect.mapError(dispatchFailure),
    );
  return messageId;
});

// 重发时由同一轮的工具调用回交凭证。重启后重新检查，宁可再次提示也不漏读。
export const layer = McpToolAccess.toLayer(ClubToolkit, {
  [CLUB_AGENT_MESSAGE_TOOL]: McpToolAccess.actsAsClubCollaborator((input, { caller, threads }) =>
    Effect.gen(function* () {
      const club = caller?.club;
      const runId = caller?.activeRunId;
      if (
        !caller ||
        !runId ||
        !club?.agentId ||
        (club.kind !== "task" && club.kind !== "group" && club.kind !== "participant")
      )
        return yield* fail("parent_not_active", "请在正在执行的 Club 任务里传话。");
      const conversationId = club.kind !== "participant" ? caller.id : club.sourceThreadId;
      if (input.action === "dispatch" || input.action === "publish") {
        const targets = new Set<string>();
        if (input.action === "dispatch") {
          const settings = yield* Settings.ServerSettingsService;
          const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          for (const target of input.targets) {
            const companion = resolveClubCompanion(clubAgents, club.agentId, target);
            if (!companion)
              return yield* fail("invalid_request", `「${target}」不是可用的协作 Agent。`);
            targets.add(companion.id);
          }
        }
        const requiresReply = input.action === "dispatch" && (input.requiresReply ?? true);
        const requestId = yield* requestIdFor(runId, [
          CLUB_AGENT_MESSAGE_TOOL,
          input.action,
          input.clientRequestId ??
            (input.action === "publish"
              ? input.text
              : encodeJson([input.text, [...targets].sort(), requiresReply])),
        ]);
        const commandId = CommandId.make(`club-agent-message:${requestId}`);
        const messageId = MessageId.make(commandId);
        yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            messageId,
            threadId: conversationId,
            text: input.text,
            ...(input.action === "dispatch" ? { clubRecipients: [...targets] } : {}),
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.provideService(ClubAgentMessageInput, {
              ...(input.action === "dispatch"
                ? { action: "dispatch" as const, requiresReply }
                : { action: "publish" as const }),
              commandId,
              threadId: caller.id,
              runId,
              agentId: club.agentId,
            }),
            Effect.mapError(dispatchFailure),
          );
        return { messageId };
      }
      const settings = yield* Settings.ServerSettingsService;
      const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const recipient = resolveClubAgent(clubAgents, club.agentId, input.target);
      if (!recipient)
        return yield* fail("invalid_request", "请指定另一位自有 Agent 的唯一完整名字或 ID。");
      const messageId = yield* sendTaskNote(
        threads,
        conversationId,
        { threadId: caller.id, runId, agentId: club.agentId },
        recipient.id,
        input,
      );
      return { messageId, target: recipient.agent.name };
    }),
  ),
  club_agent_profile_read: McpToolAccess.readsAsClubCaller((_, { agentId }) =>
    readProfile(agentId),
  ),
  club_agent_profile_update: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const { agentId, caller, runId } = yield* requireActive;
      const before = yield* readProfile(agentId);
      const patch: Pick<Partial<ClubAgent>, "name" | "description"> = {
        ...(input.name !== undefined && input.name !== before.name ? { name: input.name } : {}),
        ...(input.description !== undefined && input.description !== before.description
          ? { description: input.description }
          : {}),
      };
      if (patch.name === undefined && patch.description === undefined) return before;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const updated = yield* executor.withLock(
        caller.id,
        Effect.gen(function* () {
          const live = yield* requireActive;
          if (live.runId !== runId || live.agentId !== agentId) {
            return yield* fail("parent_not_active", "发起修改的 Agent 运行已变更，请重试。");
          }
          const settings = yield* Settings.ServerSettingsService;
          yield* settings
            .updateSettings({ clubAgents: { [agentId]: patch } })
            .pipe(Effect.mapError(unavailable));
          return yield* readProfile(agentId);
        }),
      );
      if (patch.name !== undefined) {
        yield* syncClubDirectMessageTitle(agentId).pipe(Effect.catchCause(() => Effect.void));
      }
      return updated;
    }),
  ),
  club_group_search: McpToolAccess.readsAsClubCaller((input, { agentId, scope, threads, caller }) =>
    Effect.gen(function* () {
      const hubSession = McpToolAccess.isClubHubSession(caller);
      const { groupId, query, limit = 50, view = "public", includeMembers = false } = input;
      const kind = input.kind ?? (groupId === undefined ? undefined : "members");
      if (view === "local" || groupId?.startsWith("club-local-group:")) {
        if (hubSession) return yield* fail("capability_denied", "群会话不能读取本机群。");
        const candidates = groupId
          ? [
              yield* threads
                .getThreadShell(ThreadId.make(groupId))
                .pipe(Effect.mapError(unavailable)),
            ]
          : (yield* threads.getShellSnapshot().pipe(Effect.mapError(unavailable))).threads;
        const settings = yield* Settings.ServerSettingsService;
        const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        const rooms = candidates.flatMap((thread) => {
          if (
            thread?.club?.kind !== "group" ||
            thread.club.hubRoomId ||
            thread.archivedAt ||
            thread.deletedAt ||
            thread.linkOrigin
          )
            return [];
          const members = thread.club.memberAgentIds.map((id) => ({
            id,
            name: clubAgents[id]?.name ?? id,
          }));
          return [{ id: thread.id, name: thread.title, members }];
        });
        if (kind === "members" && !groupId)
          return yield* fail("target_required", "查询群成员需要群 ID。");
        const items =
          kind === "members"
            ? rooms.flatMap((room) => room.members)
            : includeMembers
              ? rooms
              : rooms.map(({ id, name }) => ({ id, name }));
        return {
          items: items
            .filter((item) => matchesDirectoryQuery(item.name, item.id, query ?? ""))
            .slice(0, limit),
        };
      }
      if (kind === "members" || (kind === "groups" && groupId !== undefined)) {
        if (!groupId) return yield* fail("target_required", "查询群成员需要群 ID。");
        if (hubSession) {
          const current = currentHubRoomId(caller);
          const isOwnerInput =
            caller.activeRunId !== null &&
            (yield* threads.isClubOwnerInput(caller.id, caller.activeRunId));
          if (!isOwnerInput && current !== groupId) {
            return yield* fail("capability_denied", "当前会话仅允许查看所在群的成员信息。");
          }
        }
        const { room, members, joined } = yield* hubRequest(
          { operation: "room", roomId: groupId },
          agentId,
        ).pipe(Effect.flatMap(decodeHubRoom), Effect.catchTags({ SchemaError: unavailable }));
        if (room.kind === "task") {
          return yield* fail(
            "invalid_request",
            "这是一个群任务房间，不是普通群；读消息请用 club_group_read_messages，代发消息请用 club_send_message。",
          );
        }
        if (room.kind !== "group") return yield* fail("invalid_request", "这个房间不是群。");
        if (kind === "groups") {
          return {
            items: [includeMembers && joined ? { ...room, joined, members } : { ...room, joined }],
          };
        }
        if (!joined) return yield* fail("capability_denied", "加入群后才能查看群成员。");
        return {
          items: members
            .filter(
              ({ actor }) =>
                actor &&
                matchesDirectoryQuery(
                  actor.name,
                  "account" in actor ? actor.account : actor.description,
                  query ?? "",
                ),
            )
            .slice(0, limit),
        };
      }
      const search = { ...(query ? { q: query } : {}), limit };
      if (kind === "people") {
        return {
          items: yield* searchHub(
            "users",
            {
              ...search,
              userSource: input.agentScope === "directory" ? "directory" : "cache_first",
            },
            agentId,
          ),
        };
      }
      if (kind === "groups") {
        if (hubSession && view === "joined") {
          const isOwnerInput =
            caller.activeRunId !== null &&
            (yield* threads.isClubOwnerInput(caller.id, caller.activeRunId));
          if (!isOwnerInput) {
            return yield* fail(
              "capability_denied",
              "非 Owner 触发的会话不能枚举已加入私密群列表。",
            );
          }
        }
        const wantsMembers = includeMembers && view === "joined";
        const { rooms } = yield* hubRequest(
          {
            operation: "rooms",
            input: { ...search, view, ...(wantsMembers ? { includeMembers: true } : {}) },
          },
          agentId,
        ).pipe(Effect.flatMap(decodeHubRooms), Effect.catchTags({ SchemaError: unavailable }));
        const groups = rooms
          .filter((room) => room.kind === "group")
          .map((room) => ({ ...room, kind: "group" as const }));
        if (!wantsMembers || groups.length === 0) {
          return { items: groups };
        }
        const missingMembers = groups
          .filter((groupItem) => groupItem.members === undefined)
          .slice(0, 10);
        if (missingMembers.length === 0) {
          return { items: groups };
        }
        const directories = yield* Effect.forEach(
          missingMembers,
          (groupItem) =>
            hubRequest({ operation: "room", roomId: groupItem.id }, agentId).pipe(
              Effect.flatMap(decodeHubRoom),
              Effect.map((directory) => [groupItem.id, directory.members] as const),
              Effect.orElseSucceed(() => [groupItem.id, undefined] as const),
            ),
          { concurrency: 5 },
        );
        const membersByRoomId = new Map(directories);
        return {
          items: groups.map((groupItem) => {
            if (groupItem.members !== undefined) return groupItem;
            const members = membersByRoomId.get(groupItem.id);
            return members ? { ...groupItem, members } : groupItem;
          }),
        };
      }
      const dmContext =
        hubSession || caller.club?.kind === "group" ? undefined : { scope, threads };
      if (kind === "agents") {
        return input.agentScope === "directory"
          ? { items: yield* searchHub("agents", search, agentId) }
          : { items: yield* searchLocalAgents(query ?? "", limit, dmContext) };
      }
      const local = yield* searchLocalAgents(query ?? "", limit, dmContext);
      const localIds = new Set(local.map(({ id }) => id));
      const results = yield* Effect.forEach(
        directorySources,
        (source) =>
          searchHub(source, { ...search, ...(source === "rooms" ? { view } : {}) }, agentId).pipe(
            Effect.result,
            Effect.map((result) => ({ source, result })),
          ),
        { concurrency: "unbounded" },
      );
      return {
        items: [
          ...local,
          ...results.flatMap(({ result }) =>
            result._tag === "Success"
              ? result.success.filter((item) => item.kind !== "agent" || !localIds.has(item.id))
              : [],
          ),
        ],
        errors: results.flatMap(({ source, result }) =>
          result._tag === "Failure"
            ? [{ source, code: result.failure.code, message: result.failure.message }]
            : [],
        ),
      };
    }),
  ),
  club_group_manage: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      const personIds = [...(input.personIds ?? [])];
      const agentIds = [...(input.agentIds ?? [])];
      const personNames = input.personNames ?? [];
      const agentNames = input.agentNames ?? [];
      const personDisplayLabels = [...personIds];
      const agentDisplayLabels = [...agentIds];

      let localGroup: OrchestrationV2ThreadShell | undefined;
      let targetGroupId: string | undefined;
      let targetGroupLabel: string | undefined;
      if (input.action === "add_members") {
        if (input.groupId !== undefined) {
          targetGroupId = input.groupId;
          targetGroupLabel = input.groupId;
        } else {
          if (!input.group) {
            return yield* fail(
              "invalid_request",
              "拉人进群需要提供 groupId 或已加入群名称（group）。",
            );
          }
          const snapshot = yield* before.threads
            .getShellSnapshot()
            .pipe(Effect.mapError(unavailable));
          const matching = snapshot.threads.filter(
            (thread) =>
              thread.club?.kind === "group" &&
              !thread.club.hubRoomId &&
              thread.deletedAt === null &&
              normalizeClubTargetText(thread.title) === normalizeClubTargetText(input.group!),
          );
          if (matching.length > 1)
            return {
              status: "needs_confirmation",
              applied: false,
              reason: "group_ambiguous",
              candidates: matching.map((thread) => ({ id: thread.id, name: thread.title })),
            };
          if (matching[0]) {
            localGroup = matching[0];
            targetGroupId = localGroup.id;
          } else {
            const resolved = yield* resolveGroupWriteTarget(input.group, before.agentId);
            if (!resolved.ok) {
              const top = resolved.suggestions[0];
              const message =
                resolved.reason === "group_ambiguous"
                  ? `找到多个匹配「${input.group}」的群（${resolved.candidates.map((c) => c.name).join("、")}），未执行，请先向用户确认具体目标群。`
                  : top
                    ? `已加入群里没找到「${input.group}」，最相近的是「${top.name}」，未执行，请先向用户确认。`
                    : `已加入群里没找到「${input.group}」，未执行，请向用户确认群名称。`;
              return {
                status: "needs_confirmation",
                applied: false,
                action: input.action,
                reason: resolved.reason,
                message,
                candidates: resolved.candidates.map(groupCandidateToJson),
                suggestions: resolved.suggestions.map(groupCandidateToJson),
              };
            }
            targetGroupId = resolved.room.id;
            targetGroupLabel = resolved.room.name ?? resolved.room.id;
          }
        }
        if (targetGroupId?.startsWith("club-local-group:")) {
          localGroup ??=
            (yield* before.threads
              .getThreadShell(ThreadId.make(targetGroupId))
              .pipe(Effect.mapError(unavailable))) ?? undefined;
          if (
            localGroup?.club?.kind !== "group" ||
            localGroup.archivedAt ||
            localGroup.deletedAt ||
            localGroup.linkOrigin
          )
            return yield* fail("invalid_request", "群聊不存在或已归档。");
          if (localGroup.club.hubRoomId) {
            targetGroupId = localGroup.club.hubRoomId;
            localGroup = undefined;
          }
        }
      }

      if (personNames.length > 0) {
        const localUsers = (yield* hubRequest(
          { operation: "users", input: { limit: 100, source: "local" } },
          before.agentId,
        ).pipe(
          Effect.flatMap(decodeHubUsers),
          Effect.orElseSucceed(() => ({ users: [] })),
        )).users;
        const resolvedPeople = yield* Effect.forEach(
          personNames,
          (personQuery) =>
            hubRequest(
              { operation: "users", input: { q: personQuery, limit: 50, source: "directory" } },
              before.agentId,
            ).pipe(
              Effect.flatMap(decodeHubUsers),
              Effect.catchTags({ SchemaError: unavailable }),
              Effect.map(({ users }) => ({
                query: personQuery,
                resolved: resolvePersonDirectMessageTarget(personQuery, users, localUsers),
              })),
            ),
          { concurrency: 5 },
        );
        const unresolvedPeople = resolvedPeople.filter(
          (
            entry,
          ): entry is {
            readonly query: string;
            readonly resolved: Extract<
              ReturnType<typeof resolvePersonDirectMessageTarget>,
              { readonly ok: false }
            >;
          } => !entry.resolved.ok,
        );
        if (unresolvedPeople.length > 0) {
          const first = unresolvedPeople[0]!;
          const top = first.resolved.suggestions[0];
          const reason = unresolvedPeople.some(
            (item) => item.resolved.reason === "person_ambiguous",
          )
            ? "person_ambiguous"
            : "person_not_found";
          const message =
            first.resolved.reason === "person_ambiguous"
              ? `找到多位同名同事「${first.query}」（${first.resolved.candidates.map((c) => `${c.name}(${c.account})`).join("、")}），未执行，请先向用户确认具体人员。`
              : top
                ? `未精确匹配到同事「${first.query}」，最相近的是「${top.name}（${top.account}）」，未执行，请先向用户确认。`
                : `未精确匹配到同事「${first.query}」，未执行，请向用户确认准确姓名或账号。`;
          const dedupedSuggestions = new Map<string, PersonCandidate>();
          const dedupedCandidates = new Map<string, PersonCandidate>();
          for (const item of unresolvedPeople) {
            for (const s of item.resolved.suggestions) dedupedSuggestions.set(s.id, s);
            for (const c of item.resolved.candidates) dedupedCandidates.set(c.id, c);
          }
          return {
            status: "needs_confirmation",
            applied: false,
            action: input.action,
            reason,
            message,
            unresolved: unresolvedPeople.map((item) => ({
              query: item.query,
              reason: item.resolved.reason,
              candidates: item.resolved.candidates.map(personCandidateToJson),
              suggestions: item.resolved.suggestions.map(personCandidateToJson),
            })),
            candidates: [...dedupedCandidates.values()].map(personCandidateToJson),
            suggestions: [...dedupedSuggestions.values()].map(personCandidateToJson),
          };
        }
        for (const item of resolvedPeople) {
          if (item.resolved.ok) {
            personIds.push(item.resolved.user.id);
            personDisplayLabels.push(`${item.resolved.user.name}（${item.resolved.user.account}）`);
          }
        }
      }

      const settings = yield* Settings.ServerSettingsService;
      const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (agentNames.length > 0) {
        const unresolvedAgents = [];
        for (const agentQuery of agentNames) {
          const matched = resolveLocalOwnedAgent(clubAgents, agentQuery);
          if (!matched.ok) {
            unresolvedAgents.push(matched);
            continue;
          }
          agentIds.push(matched.id);
          agentDisplayLabels.push(matched.agent.name);
        }
        if (unresolvedAgents.length > 0) {
          const first = unresolvedAgents[0]!;
          const top = first.suggestions[0];
          const reason = unresolvedAgents.some((item) => item.reason === "agent_ambiguous")
            ? "agent_ambiguous"
            : "agent_not_found";
          const message =
            first.reason === "agent_ambiguous"
              ? `找到多位同名自有 Agent「${first.query}」，未执行，请先向用户确认具体 Agent。`
              : top
                ? `未找到自有 Agent「${first.query}」，最相近的是「${top.name}」，未执行，请先向用户确认。`
                : `未找到自有 Agent「${first.query}」，未执行，请向用户确认 Agent 名字。`;
          return {
            status: "needs_confirmation",
            applied: false,
            action: input.action,
            reason,
            message,
            unresolved: unresolvedAgents,
            candidates: first.candidates,
            suggestions: first.suggestions,
          };
        }
      }

      const localMembers =
        agentIds.length > 0 && agentIds.every((id) => Object.hasOwn(clubAgents, id));
      if (
        localGroup?.club?.kind === "group" &&
        (personIds.length || (agentIds.length && !localMembers))
      ) {
        if (!(yield* before.threads.isClubOwnerInput(before.caller.id, before.runId)))
          return yield* fail("capability_denied", "请由本人在群资料中邀请成员。");
        const previous = localGroup.club;
        const requestId = localGroupRequestId(localGroup.id);
        const created = yield* hubRequest(
          {
            operation: "create_room",
            input: {
              kind: "group",
              visibility: "private",
              name: localGroup.title,
              localGroup: true,
              members: roomMembers(personIds, [...previous.memberAgentIds, ...agentIds]),
              requestId,
            },
          },
          before.agentId,
        ).pipe(Effect.flatMap(decodeHubRoomResult), Effect.catchTags({ SchemaError: unavailable }));
        yield* before.threads
          .dispatch({
            type: "thread.metadata.update",
            threadId: localGroup.id,
            commandId: CommandId.make("bind-group:" + created.room.id),
            club: { ...previous, hubRoomId: created.room.id },
            expectedGroupMembers: previous.memberAgentIds,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { status: "ok", groupId: created.room.id, name: created.room.name };
      }
      if (localGroup && !localMembers) return yield* fail("invalid_request", "请选择群成员。");
      if (
        localGroup ||
        (input.action === "create" &&
          input.visibility === "private" &&
          !personIds.length &&
          localMembers &&
          (!(yield* Desktop.DesktopBrowserChannel).available ||
            (yield* hubRequest({ operation: "has_session" }, before.agentId)) === false))
      ) {
        if (!(yield* before.threads.isClubOwnerInput(before.caller.id, before.runId))) {
          const trigger = yield* readTrigger(before);
          const denied = "请由本人直接发起群聊操作。";
          if (
            trigger.triggerMessage?.context?.clubMemoryInput?.ownerScopeId !==
            ClubMemories.LOCAL_CLUB_OWNER
          )
            return yield* fail("capability_denied", denied);
          yield* requireDirectTrigger(before, denied, trigger);
        }
        const previous = localGroup?.club?.kind === "group" ? localGroup.club : undefined;
        const memberAgentIds = [...new Set([...(previous?.memberAgentIds ?? []), ...agentIds])];
        const agentId = previous?.agentId ?? memberAgentIds[0]!;
        const club = { kind: "group" as const, agentId, memberAgentIds };
        const key = yield* requestIdFor(before.scope.requestNamespace, [
          "local-group",
          input.action === "create" && input.clientRequestId ? input.clientRequestId : before.runId,
          localGroup?.id ?? (input.action === "create" ? input.name : null),
          ...memberAgentIds,
        ]);
        const threadId = localGroup?.id ?? ThreadId.make("club-local-group:" + key);
        const commandId = CommandId.make("club-group:" + key);
        if (input.action === "create") {
          const agent = clubAgents[agentId]!;
          if (!agent.modelSelection)
            return yield* fail("invalid_request", "请先配置主 Agent 的运行程序。");
          const project = yield* resolveAgentTargetProject(agent);
          if (!project.ok) return yield* fail("invalid_request", "主 Agent 的项目不可用。");
          yield* before.threads
            .dispatch({
              type: "thread.create",
              commandId,
              threadId,
              club,
              createdBy: "agent",
              creationSource: "mcp",
              projectId: project.projectId,
              title: input.name,
              modelSelection: agent.modelSelection,
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
            })
            .pipe(Effect.mapError(dispatchFailure));
        } else if (previous && memberAgentIds.length !== previous.memberAgentIds.length) {
          yield* before.threads
            .dispatch({
              type: "thread.metadata.update",
              threadId,
              commandId,
              club,
              expectedGroupMembers: previous.memberAgentIds,
            })
            .pipe(Effect.mapError(dispatchFailure));
        }
        const saved = yield* before.threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(unavailable));
        if (
          saved?.club?.kind !== "group" ||
          saved.archivedAt ||
          saved.deletedAt ||
          !agentIds.every(
            (id) => saved.club?.kind === "group" && saved.club.memberAgentIds.includes(id),
          )
        )
          return yield* fail("orchestration_error", "未能确认群成员。");
        return {
          status: "ok",
          groupId: threadId,
          name: saved.title,
          memberAgentIds: [...saved.club.memberAgentIds],
          link: threadLinkFor(before.scope, threadId, saved.title),
        };
      }
      const members = roomMembers(personIds, agentIds);
      if (input.action === "create") {
        const {
          action: _action,
          clientRequestId,
          personIds: _p,
          agentIds: _a,
          personNames: _pn,
          agentNames: _an,
          ...room
        } = input;
        const requestId = yield* requestIdFor(before.scope.requestNamespace, [
          "create-room",
          clientRequestId ?? before.runId,
          clientRequestId ? null : encodeJson({ ...room, members }),
        ]);
        const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
        if (!isOwner) {
          const queued = yield* enqueueClubConfirmation(before, {
            title: `创建${room.visibility === "public" ? "公开" : "私有"}群「${room.name}」？`,
            detail: [room.description, memberSummary(personDisplayLabels, agentDisplayLabels)]
              .filter(Boolean)
              .join("\n"),
            idempotencyKey: requestId,
            payload: {
              kind: "group_create",
              agentId: before.agentId,
              name: room.name,
              ...(room.description === undefined ? {} : { description: room.description }),
              visibility: room.visibility,
              members,
              requestId,
            },
          });
          return {
            status: "pending",
            confirmId: queued.confirmId,
            ...(queued.deliveredToThreadId === undefined
              ? {}
              : { deliveredToThreadId: queued.deliveredToThreadId }),
            note: ASYNC_CONFIRM_NOTE,
          };
        }
        return yield* hubRequest(
          { operation: "create_room", input: { kind: "group", ...room, members, requestId } },
          before.agentId,
        );
      }

      if (members.length === 0) {
        return yield* fail("invalid_request", "请提供要加入的人员或自有 Agent 的 ID 或名称。");
      }
      const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
      if (!isOwner) {
        const idempotencyKey = yield* requestIdFor(before.runId, [
          "add-members",
          targetGroupId!,
          encodeJson(members),
        ]);
        const queued = yield* enqueueClubConfirmation(before, {
          title: "添加群成员？",
          detail: `群：${targetGroupLabel}\n${memberSummary(personDisplayLabels, agentDisplayLabels)}`,
          idempotencyKey,
          payload: {
            kind: "group_add_members",
            agentId: before.agentId,
            roomId: targetGroupId!,
            groupLabel: targetGroupLabel ?? targetGroupId!,
            members,
          },
        });
        return {
          status: "pending",
          confirmId: queued.confirmId,
          ...(queued.deliveredToThreadId === undefined
            ? {}
            : { deliveredToThreadId: queued.deliveredToThreadId }),
          note: ASYNC_CONFIRM_NOTE,
        };
      }
      return yield* hubRequest(
        { operation: "add_members", roomId: targetGroupId!, members },
        before.agentId,
      );
    }),
  ),
  club_send_message: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      const hubSession = McpToolAccess.isClubHubSession(before.caller);

      if (
        input.target === "dm" &&
        (input.taskNumber !== undefined ||
          input.threadId !== undefined ||
          input.personId !== undefined ||
          (input.targetKind !== undefined && input.targetKind !== "own_agent"))
      ) {
        return yield* fail("invalid_request", "指定私聊时请只传自有 Agent 的名字或 ID。");
      }
      if (input.target !== "group") {
        const hasTaskOrThreadTarget =
          input.taskNumber !== undefined || input.threadId !== undefined;
        if (hubSession) {
          if (
            hasTaskOrThreadTarget ||
            input.target === "dm" ||
            input.target === "person" ||
            input.personId !== undefined ||
            input.targetKind === "person" ||
            input.targetKind === "own_agent"
          ) {
            return yield* fail(
              "capability_denied",
              "Hub 群聊与群任务会话不开放私聊同事或操作本机自有会话，仅支持在 Owner 触发时向他人 Agent（other_agent）发起审批私聊。",
            );
          }
          yield* requireDirectTrigger(
            before,
            "仅允许在 Agent Owner 本人直接触发时向他人 Agent 发起私聊询问。",
          );
        }

        const rejectTaskDmWithoutExplicitTarget = (isSelf: boolean) =>
          fail(
            "invalid_request",
            isSelf
              ? '当前已在你自己的任务会话内，请直接在本任务中处理并输出结果，不要把问题或需求转回自己的私聊；若确需主动向主私聊汇报，请显式传 target="dm"。'
              : '当前任务内与同伴协作请直接公开点名或使用 club_message_agent（公开派活用 dispatch；仅 3 位及以上 Agent 的任务中需对第三方隔离上下文的局部细节沟通才用 send）；若确需发消息到对方主私聊，请显式传 target="dm"。',
          );

        const settings = yield* Settings.ServerSettingsService;
        const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        const { threads } = before;

        // 1) 直达本机个人任务或指定 threadId（原 club_agent_send 任务跟进/纠偏路径）
        const hasActorTarget =
          input.to !== undefined ||
          input.person !== undefined ||
          input.targetId !== undefined ||
          input.personId !== undefined;
        if (hasTaskOrThreadTarget && hasActorTarget) {
          return yield* fail(
            "invalid_request",
            "不能同时指定目标对象（to/targetId）与任务/线程（taskNumber/threadId），请只传其中一种。",
          );
        }
        if (input.taskNumber !== undefined && input.threadId !== undefined) {
          return yield* fail("invalid_request", "不能同时传入 taskNumber 和 threadId。");
        }
        if (hasTaskOrThreadTarget) {
          if (input.attachments && input.attachments.length > 0) {
            return yield* fail(
              "invalid_request",
              "本机自有 Agent 或任务通道暂不支持 attachments 附件参数；请直接传递文件路径或改发 Hub 群聊/私聊同事。",
            );
          }
          let targetShell: OrchestrationV2ThreadShell | null = null;
          if (input.taskNumber !== undefined) {
            const { activeThreads, readShell } = yield* readTaskShells(before, {
              location: "active",
              clubTasks: { numbers: [input.taskNumber] },
            });
            const candidates = activeThreads.filter(
              (thread) => thread.taskNumber === input.taskNumber && thread.archivedAt === null,
            );
            for (const candidate of candidates) {
              if (
                yield* matchesLocalClubOwnedTask(
                  before.caller,
                  candidate,
                  clubAgents,
                  readShell,
                ).pipe(Effect.mapError(unavailable))
              ) {
                targetShell = candidate;
                break;
              }
            }
            if (targetShell === null) {
              return yield* fail(
                "thread_not_found",
                `未找到可跟进的本机${formatClubTaskDisplayCode("local", input.taskNumber) ?? `#${input.taskNumber}`}。`,
              );
            }
          } else {
            const candidate = yield* threads
              .getThreadShell(input.threadId!)
              .pipe(Effect.mapError(unavailable));
            if (candidate === null || candidate.id === before.caller.id) {
              return yield* fail("thread_not_found", "未找到可发送消息的本机 Club 会话或任务。");
            }
            const allowedTask = yield* matchesLocalClubOwnedTask(
              before.caller,
              candidate,
              clubAgents,
              threads.getThreadShell,
            ).pipe(Effect.mapError(unavailable));
            const allowedDm =
              !allowedTask &&
              (yield* isLocalClubOwnDirectMessage(
                before.caller,
                candidate,
                clubAgents,
                threads.getThreadShell,
              ).pipe(Effect.mapError(unavailable)));
            if (!allowedTask && !allowedDm) {
              return yield* fail("thread_not_found", "当前会话无法向该目标发送消息。");
            }
            targetShell = candidate;
          }

          if (targetShell.club?.kind === "task" && targetShell.settledOverride === "settled") {
            return yield* fail("invalid_request", "任务已完成，无法继续发送消息。");
          }
          const targetAgentId = targetShell.club?.agentId;
          if (!targetAgentId) {
            return yield* fail("thread_not_found", "目标会话未绑定本机自有 Agent。");
          }
          if (
            before.caller.club?.kind === "task" &&
            targetShell.club?.kind === "dm" &&
            input.target !== "dm"
          ) {
            return yield* rejectTaskDmWithoutExplicitTarget(targetAgentId === before.agentId);
          }
          const orchestrator = yield* Orchestrator.OrchestratorMcpService;
          const sent = yield* orchestrator.sendToThread(before.scope, {
            threadId: targetShell.id,
            message: input.text,
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(input.clientRequestId === undefined
              ? {}
              : { clientRequestId: input.clientRequestId }),
          });
          const targetKind =
            targetShell.club?.kind === "task" ? ("task" as const) : ("dm" as const);
          return {
            status: "sent" as const,
            target: targetKind === "task" ? ("local_task" as const) : ("own_agent" as const),
            threadId: sent.threadId,
            targetKind,
            targetAgentId,
            targetAgentName: clubAgents[targetAgentId]?.name ?? targetAgentId,
            targetTitle: targetShell.title,
            ...(targetShell.taskNumber === undefined ? {} : { taskNumber: targetShell.taskNumber }),
            messageId: sent.messageId,
            runId: sent.runId,
            runStatus: sent.status,
            delivery: sent.delivery,
            link: sent.link ?? threadLinkFor(before.scope, sent.threadId, targetShell.title),
          };
        }

        // 2) 统一寻址个体：同事 + 本机自有 Agent + 他人 Agent（Hub 会话仅限 other_agent）
        const actorQuery = input.to ?? input.person;
        const explicitId = input.targetId ?? input.personId;
        const explicitKind: UnifiedActorKind | undefined = hubSession
          ? "other_agent"
          : input.target === "dm"
            ? "own_agent"
            : (input.targetKind ?? (input.personId !== undefined ? "person" : undefined));

        if (explicitId === undefined && !actorQuery) {
          return yield* fail(
            "invalid_request",
            "发消息需要提供 to（姓名/账号/Agent名）、targetId、taskNumber 或 threadId。",
          );
        }

        // 非用户直接驱动的轮次严禁访问 Hub 外发（但允许本机自有 Agent 之间内部回传）。
        const explicitExternal =
          input.target === "person" || explicitKind === "person" || explicitKind === "other_agent";
        if (explicitExternal) {
          yield* requireDirectTrigger(before, "仅允许在用户本人直接要求时代为私聊他人。");
        }
        const nonDirectDenial =
          explicitExternal || explicitKind === "own_agent"
            ? undefined
            : yield* requireDirectTrigger(before, "仅允许在用户本人直接要求时代为私聊他人。").pipe(
                Effect.as(undefined),
                Effect.catch((error) => Effect.succeed(error)),
              );

        const unified = yield* resolveUnifiedActorForClub({
          agentId: before.agentId,
          callerKind: before.caller.club?.kind,
          clubAgents,
          query: actorQuery,
          explicitKind,
          explicitId,
          skipHub: explicitKind === "own_agent" || nonDirectDenial !== undefined,
        });
        if (!unified.ok) {
          if (nonDirectDenial !== undefined) {
            return yield* nonDirectDenial;
          }
          if (
            unified.reason === "target_not_found" &&
            before.caller.club?.kind === "dm" &&
            actorQuery !== undefined &&
            clubAgents[before.agentId]?.name.trim().toLowerCase() ===
              actorQuery.trim().toLowerCase()
          ) {
            return yield* fail("invalid_request", "不能给自己当前所在的私聊发消息。");
          }
          const compatTarget =
            input.target === "person" || input.target === "dm" ? input.target : ("actor" as const);
          const compatReason =
            input.target === "person" &&
            unified.candidates.every((item) => item.targetKind === "person")
              ? unified.reason === "target_ambiguous"
                ? ("person_ambiguous" as const)
                : ("person_not_found" as const)
              : unified.reason;
          return {
            status: "needs_confirmation" as const,
            sent: false as const,
            target: compatTarget,
            reason: compatReason,
            message: unified.message,
            suggestions: unified.suggestions,
            candidates: unified.candidates,
          };
        }

        // 个人任务内不再暗中把 club_send_message(to="另一位自有 Agent") 劫持进私下传话；
        // 任务内协作统一走公开点名 / club_message_agent，确需发往对方主私聊请显式传 target="dm"。
        if (unified.match.targetKind === "own_agent") {
          if (input.attachments && input.attachments.length > 0) {
            return yield* fail(
              "invalid_request",
              "本机自有 Agent 或任务通道暂不支持 attachments 附件参数；请直接传递文件路径或改发 Hub 群聊/私聊同事。",
            );
          }
          const { agentId: matchedId, agent: matchedAgent } = unified.match;
          if (before.caller.club?.kind === "task" && input.target !== "dm") {
            return yield* rejectTaskDmWithoutExplicitTarget(matchedId === before.agentId);
          }
          if (matchedId === before.agentId && before.caller.club?.kind === "dm") {
            return yield* fail("invalid_request", "不能给自己当前所在的私聊发消息。");
          }
          const targetShell = yield* resolveTargetDm(matchedId, threads);
          if (
            targetShell === null ||
            !(yield* isLocalClubOwnDirectMessage(
              before.caller,
              targetShell,
              clubAgents,
              threads.getThreadShell,
            ).pipe(Effect.mapError(unavailable)))
          ) {
            return yield* fail(
              "thread_not_found",
              `无法向「${matchedAgent.name}」的私聊发送消息。`,
            );
          }
          const orchestrator = yield* Orchestrator.OrchestratorMcpService;
          const sent = yield* orchestrator.sendToThread(before.scope, {
            threadId: targetShell.id,
            message: input.text,
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(input.clientRequestId === undefined
              ? {}
              : { clientRequestId: input.clientRequestId }),
          });
          return {
            status: "sent" as const,
            target: "own_agent" as const,
            threadId: sent.threadId,
            targetKind: "dm" as const,
            targetAgentId: matchedId,
            targetAgentName: matchedAgent.name,
            targetTitle: targetShell.title,
            messageId: sent.messageId,
            runId: sent.runId,
            runStatus: sent.status,
            delivery: sent.delivery,
            link: sent.link ?? threadLinkFor(before.scope, sent.threadId, targetShell.title),
          };
        }

        // 2B) 命中他人 Agent → 跨 Owner 单轮问答（1 问 1 答、0 追问；对方 Owner 在私聊审批「批准本次」后自动带回）
        if (unified.match.targetKind === "other_agent") {
          yield* requireDirectTrigger(before, "仅允许在用户本人直接要求时向他人 Agent 发起询问。");
          if (input.attachments && input.attachments.length > 0) {
            return yield* fail(
              "invalid_request",
              "向他人 Agent 发起单轮询问暂不支持 attachments 附件参数。",
            );
          }
          const { agent: targetAgent, ownerName } = unified.match;
          if (!targetAgent.mentionable) {
            return yield* fail(
              "capability_denied",
              `「${targetAgent.name}」尚未开放跨 Owner 协同，无法发起询问。`,
            );
          }
          const outreach = yield* ClubOutreach.ClubOutreach;
          // Hub 契约要求 goal <= 2000 字、openingText <= 4000 字。
          if (input.text.length > 4_000) {
            return yield* fail(
              "invalid_request",
              "向他人 Agent 单轮询问的正文不能超过 4000 字，请精简后重试。",
            );
          }
          // Hub 群聊/群任务线程不承接外派回报唤醒，统一锚到发起 Agent 与 Owner 的主私聊线程，确保追踪与私密汇报闭环。
          const originDmThreadId =
            before.caller.club?.kind === "dm" ||
            (before.caller.club?.kind === "task" && !hubSession)
              ? before.caller.id
              : yield* resolveOriginDmThreadId(before.agentId);
          const started = yield* outreach
            .start({
              agentId: before.agentId,
              dmThreadId: originDmThreadId,
              targetKind: "other_agent",
              targetUserId: targetAgent.ownerUserId,
              targetAgentId: targetAgent.id,
              targetName: targetAgent.name,
              mode: "once",
              goal: input.text.slice(0, 2_000),
              openingText: input.text,
              maxTurns: 1,
              ttlMs: 30 * 60_000,
            })
            .pipe(Effect.mapError((error) => fail("orchestration_error", error.message)));
          return {
            status: "pending_approval" as const,
            target: "other_agent" as const,
            outreachId: started.id,
            targetAgentId: targetAgent.id,
            targetAgentName: targetAgent.name,
            ...(ownerName ? { targetOwnerName: ownerName } : {}),
            note: `已向${ownerName ? `${ownerName}的 ` : ""}「${targetAgent.name}」发起单轮询问，等待对方 Owner 在私聊中批准本次；答复后会静默回传。`,
          };
        }

        // 2C) 命中同事 → 原 dm_human 单向转达
        yield* requireDirectTrigger(before, "仅允许在用户本人直接要求时代为私聊他人。");
        const prepared = yield* prepareClubSendAttachments(before, {
          text: input.text,
          attachments: input.attachments,
          hubSession,
        });
        const personId = unified.match.user.id;
        const resolvedPerson =
          explicitId === undefined
            ? {
                id: unified.match.user.id,
                name: unified.match.user.name,
                account: unified.match.user.account,
              }
            : undefined;
        const clientMsgId = yield* requestIdFor(before.scope.requestNamespace, [
          "send-dm",
          input.clientRequestId ?? before.runId,
          input.clientRequestId
            ? null
            : encodeJson([
                personId,
                prepared.text,
                ...(prepared.attachments.length > 0
                  ? [prepared.attachments.map((file) => file.path)]
                  : []),
              ]),
        ]);
        const { room } = yield* hubRequest(
          { operation: "create_room", input: { kind: "dm_human", peerUserId: personId } },
          before.agentId,
        ).pipe(Effect.flatMap(decodeHubRoomResult), Effect.catchTags({ SchemaError: unavailable }));
        if (!(yield* McpToolAccess.isCurrentClubWrite(before))) {
          return yield* fail("parent_not_active", "发起操作的会话运行已变更，请重试。");
        }
        const sent = yield* hubRequest(
          {
            operation: "send_message",
            roomId: room.id,
            input: { clientMsgId, msgType: "text", body: { text: prepared.text } },
            ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
          },
          before.agentId,
        ).pipe(
          Effect.flatMap(decodeHubSendMessage),
          Effect.catchTags({ SchemaError: unavailable }),
        );
        return {
          status: "sent" as const,
          target: "person" as const,
          ...sent,
          ...(resolvedPerson ? { resolvedPerson } : {}),
        };
      }

      const {
        groupId: explicitGroupId,
        group: groupNameQuery,
        text,
        mentionNames = [],
        mentionUserIds = [],
        mentionAgentIds = [],
        replyToSeq,
        clientRequestId,
      } = input;

      // Hub 派发的 Agent 再 @ Agent 会互相触发，形成循环。
      if (hubSession && mentionAgentIds.length > 0) {
        return yield* fail("capability_denied", "Hub 群会话里发群消息不能 @ Agent。");
      }
      yield* requireDirectTrigger(
        before,
        "仅允许在用户直接发起的私聊、任务对话或本人触发的群会话中向群聊发消息。",
      );
      if (explicitGroupId === undefined && !groupNameQuery) {
        return yield* fail(
          "invalid_request",
          "发消息需要提供 groupId 或群名称/群任务编号（group）。",
        );
      }

      let resolvedGroupId = explicitGroupId;
      let resolvedGroup: { readonly id: string; readonly name: string } | undefined;
      let groupMembers: ReadonlyArray<HubRoomDirectoryMember> | undefined;
      let parentGroupMembers: ReadonlyArray<HubRoomDirectoryMember> | undefined;
      let groupDirectory: typeof HubRoomDirectoryResult.Type | undefined;
      let targetRoomKind: "group" | "task" | undefined;
      let targetParentRoomId: string | null = null;

      if (resolvedGroupId === undefined) {
        const resolved = yield* resolveJoinedGroupOrTaskTarget(groupNameQuery!, before.agentId, {
          includeMembers: mentionNames.length > 0,
          requireParentGroup: true,
          action: "send",
        });
        if (!resolved.ok) {
          return {
            status: "needs_confirmation" as const,
            sent: false as const,
            target: "group" as const,
            reason: resolved.reason,
            message: resolved.message,
            suggestions: resolved.suggestions,
            candidates: resolved.candidates,
          };
        }
        resolvedGroupId = resolved.room.id;
        resolvedGroup = {
          id: resolved.room.id,
          name: resolved.room.name ?? resolved.room.id,
        };
        groupMembers = resolved.room.members;
        parentGroupMembers = resolved.parentMembers;
        targetRoomKind = resolved.room.kind === "task" ? "task" : "group";
        targetParentRoomId = resolved.room.parentRoomId;
      } else {
        if (!(yield* McpToolAccess.isCurrentClubWrite(before))) {
          return yield* fail("parent_not_active", "发起操作的会话运行已变更，请重试。");
        }
        groupDirectory = yield* readGroupMessageDirectory(resolvedGroupId, before.agentId);
        targetRoomKind = groupDirectory.room.kind === "task" ? "task" : "group";
        targetParentRoomId = groupDirectory.room.parentRoomId;
      }

      if (hubSession && targetRoomKind === "task") {
        return yield* fail(
          "capability_denied",
          "Hub 群会话里不能代发消息到群任务，避免触发链式循环。",
        );
      }

      const resolvedUserIds = [...mentionUserIds];
      const resolvedAgentIds = [...mentionAgentIds];
      const resolvedMentions: Array<{
        readonly actorKind: "user" | "agent";
        readonly actorId: string;
        readonly name: string;
      }> = [];

      if (mentionNames.length > 0) {
        if (groupMembers === undefined) {
          const directory =
            groupDirectory ?? (yield* readGroupMessageDirectory(resolvedGroupId, before.agentId));
          resolvedGroup = {
            id: directory.room.id,
            name: directory.room.name ?? directory.room.id,
          };
          groupMembers = directory.members;
          targetRoomKind = directory.room.kind === "task" ? "task" : "group";
          targetParentRoomId = directory.room.parentRoomId;
        }

        const resolveMentionsIn = (members: ReadonlyArray<HubRoomDirectoryMember>) =>
          mentionNames.map((rawName) => resolveGroupMentionTarget(rawName, members));

        let matches = resolveMentionsIn(groupMembers);
        if (
          targetRoomKind === "task" &&
          targetParentRoomId !== null &&
          matches.some((match) => !match.ok)
        ) {
          if (parentGroupMembers !== undefined) {
            groupMembers = mergeDirectoryMembers(groupMembers, parentGroupMembers);
            matches = resolveMentionsIn(groupMembers);
          } else {
            const parentDirectory = yield* hubRequest(
              { operation: "room", roomId: targetParentRoomId },
              before.agentId,
            ).pipe(
              Effect.flatMap(decodeHubRoom),
              Effect.orElseSucceed(() => undefined),
            );
            if (parentDirectory?.joined) {
              groupMembers = mergeDirectoryMembers(groupMembers, parentDirectory.members);
              matches = resolveMentionsIn(groupMembers);
            }
          }
        }

        const unresolved: Array<{
          readonly query: string;
          readonly reason: "mention_not_found" | "mention_ambiguous";
          readonly candidates: ReadonlyArray<MentionCandidate>;
          readonly suggestions: ReadonlyArray<MentionCandidate>;
        }> = [];
        for (const match of matches) {
          if (!match.ok) {
            unresolved.push({
              query: match.query,
              reason: match.reason,
              candidates: match.candidates,
              suggestions: match.suggestions,
            });
            continue;
          }
          if (match.member.actorKind === "user") {
            resolvedUserIds.push(match.member.actorId);
          } else {
            resolvedAgentIds.push(match.member.actorId);
          }
          resolvedMentions.push({
            actorKind: match.member.actorKind,
            actorId: match.member.actorId,
            name: match.member.actor.name,
          });
        }

        if (unresolved.length > 0) {
          const first = unresolved[0]!;
          const reason = unresolved.some((item) => item.reason === "mention_ambiguous")
            ? ("mention_ambiguous" as const)
            : ("mention_not_found" as const);
          const groupLabel = resolvedGroup ? `群「${resolvedGroup.name}」` : "该群";
          const top = first.suggestions[0];
          const message =
            first.reason === "mention_ambiguous"
              ? `${groupLabel}里「${first.query}」命中多位成员（${first.candidates.map((c) => c.name).join("、")}），未发送，请先向用户确认要 @ 哪一位。`
              : top
                ? `${groupLabel}里没找到「${first.query}」，最相近的是「${top.name}」，未发送，请先向用户确认是否要 @${top.name}。`
                : `${groupLabel}里没找到「${first.query}」，未发送，请参考群成员列表向用户确认。`;
          const memberList: Array<MentionCandidate> = groupMembers
            .filter(
              (
                member,
              ): member is HubRoomDirectoryMember & {
                readonly actor: NonNullable<HubRoomDirectoryMember["actor"]>;
              } => member.actor !== null,
            )
            .slice(0, 50)
            .map((member) => ({
              actorKind: member.actorKind,
              actorId: member.actorId,
              name: member.actor.name,
              ...("account" in member.actor && member.actor.account
                ? { account: member.actor.account }
                : {}),
            }));
          const dedupedSuggestions = new Map<string, MentionCandidate>();
          for (const item of unresolved) {
            for (const suggestion of item.suggestions) {
              const key = `${suggestion.actorKind}:${suggestion.actorId}`;
              if (!dedupedSuggestions.has(key)) dedupedSuggestions.set(key, suggestion);
            }
          }
          const dedupedCandidates = new Map<string, MentionCandidate>();
          for (const item of unresolved) {
            for (const candidate of item.candidates) {
              const key = `${candidate.actorKind}:${candidate.actorId}`;
              if (!dedupedCandidates.has(key)) dedupedCandidates.set(key, candidate);
            }
          }
          return {
            status: "needs_confirmation" as const,
            sent: false as const,
            target: "group" as const,
            reason,
            message,
            ...(resolvedGroup ? { resolvedGroup } : {}),
            unresolved,
            suggestions: [...dedupedSuggestions.values()],
            candidates: [...dedupedCandidates.values()],
            groupMembers: memberList,
          };
        }
      }

      if (hubSession && resolvedAgentIds.length > 0) {
        return yield* fail("capability_denied", "Hub 群会话里发群消息不能 @ Agent。");
      }

      const prepared = yield* prepareClubSendAttachments(before, {
        text,
        attachments: input.attachments,
        hubSession,
      });

      const mentions = roomMembers(resolvedUserIds, resolvedAgentIds);
      const clientMsgId = yield* requestIdFor(before.scope.requestNamespace, [
        "send-group-message",
        clientRequestId ?? before.runId,
        clientRequestId
          ? null
          : encodeJson([
              resolvedGroupId,
              prepared.text,
              replyToSeq ?? null,
              mentions,
              ...(prepared.attachments.length > 0
                ? [prepared.attachments.map((file) => file.path)]
                : []),
            ]),
      ]);
      if (!(yield* McpToolAccess.isCurrentClubWrite(before))) {
        return yield* fail("parent_not_active", "发起操作的会话运行已变更，请重试。");
      }
      const sent = yield* hubRequest(
        {
          operation: "send_message",
          roomId: resolvedGroupId,
          input: {
            clientMsgId,
            msgType: "text",
            body: { text: prepared.text },
            ...(replyToSeq === undefined ? {} : { replyToSeq }),
            ...(mentions.length === 0 ? {} : { mentions }),
          },
          ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
        },
        before.agentId,
      ).pipe(Effect.flatMap(decodeHubSendMessage), Effect.catchTags({ SchemaError: unavailable }));
      return {
        status: "sent" as const,
        target: "group" as const,
        ...sent,
        ...(resolvedGroup ? { resolvedGroup } : {}),
        ...(resolvedMentions.length > 0 ? { resolvedMentions } : {}),
      };
    }),
  ),
  club_group_read_messages: McpToolAccess.readsAsClubCaller(
    ({ groupId: explicitGroupId, group: groupNameQuery, beforeSeq, limit }, { agentId, caller }) =>
      Effect.gen(function* () {
        let resolvedGroupId = explicitGroupId;
        if (resolvedGroupId === undefined) {
          if (!groupNameQuery) {
            return yield* fail(
              "invalid_request",
              "读取群消息需要提供 groupId 或已加入群名称/群任务编号（group）。",
            );
          }
          const resolved = yield* resolveJoinedGroupOrTaskTarget(groupNameQuery, agentId, {
            action: "read",
          });
          if (!resolved.ok) {
            // Hub 会话不得把其他私密群的候选/建议列表泄露给外部触发者。
            if (McpToolAccess.isClubHubSession(caller)) {
              return yield* fail("capability_denied", "Hub 群会话只能读取当前群及其群任务的消息。");
            }
            return {
              status: "needs_confirmation",
              reason: resolved.reason,
              message: resolved.message,
              candidates: resolved.candidates.map(groupCandidateToJson),
              suggestions: resolved.suggestions.map(groupCandidateToJson),
            };
          }
          resolvedGroupId = resolved.room.id;
        }
        // Hub 会话可能由任意群成员触发，只能读当前群及其群任务，不能借 Owner 身份读别的房间。
        if (McpToolAccess.isClubHubSession(caller)) {
          const current = currentHubRoomId(caller);
          const parentOf = (roomId: string) =>
            hubRequest({ operation: "room", roomId }, agentId).pipe(
              Effect.flatMap(decodeHubRoom),
              Effect.catchTags({ SchemaError: unavailable }),
              Effect.map(({ room }) => room.parentRoomId),
            );
          let allowed = current !== undefined && resolvedGroupId === current;
          if (!allowed && current !== undefined) {
            const [targetParent, currentParent] = yield* Effect.all(
              [parentOf(resolvedGroupId), parentOf(current)],
              { concurrency: 2 },
            );
            allowed = targetParent === current || currentParent === resolvedGroupId;
          }
          if (!allowed)
            return yield* fail("capability_denied", "Hub 群会话只能读取当前群及其群任务的消息。");
        }
        return yield* hubRequest(
          {
            operation: "messages",
            roomId: resolvedGroupId,
            ...(beforeSeq === undefined ? {} : { before: beforeSeq }),
            ...(limit === undefined ? {} : { limit }),
          },
          agentId,
        );
      }),
  ),
  club_task_create: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      const { scope, runId } = before;
      const hubSession = McpToolAccess.isClubHubSession(before.caller);
      if (hubSession && input.location !== "group") {
        return yield* fail("invalid_request", "Hub 群会话只能用 location=group 建群任务。");
      }
      if (input.location === "group") {
        const { title, groupId, assigneeAgentId, prompt, clientRequestId } = input;
        const sameGroup =
          before.caller.club?.kind === "room" && before.caller.club.hubRoomId === groupId;
        let sourceSeq = input.sourceSeq;
        if (sourceSeq === undefined && sameGroup) {
          const { triggerMessage } = yield* readTrigger(before);
          sourceSeq = triggerMessage?.context?.clubMemoryInput?.hubMessageSeq;
        }
        const requestId = yield* requestIdFor(scope.requestNamespace, [
          "create-group-task",
          clientRequestId ?? runId,
          clientRequestId
            ? null
            : encodeJson([groupId, assigneeAgentId, title, prompt ?? null, sourceSeq ?? null]),
        ]);
        // 群会话里按已获授权的群请求建任务：Hub 校验发起人授权，免去 Owner 二次确认。
        const onBehalfOfSource =
          sourceSeq !== undefined && assigneeAgentId === before.agentId && sameGroup;
        if (!onBehalfOfSource) {
          const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
          if (!isOwner) {
            const queued = yield* enqueueClubConfirmation(before, {
              title: `创建群任务「${title}」？`,
              detail: [
                `群：${groupId}`,
                `负责 Agent：${assigneeAgentId}`,
                prompt,
                sourceSeq === undefined ? undefined : `引用群消息 #${sourceSeq}`,
              ]
                .filter(Boolean)
                .join("\n"),
              idempotencyKey: requestId,
              payload: {
                kind: "group_task_create",
                agentId: before.agentId,
                parentRoomId: groupId,
                assigneeAgentId,
                name: title,
                ...(prompt === undefined ? {} : { body: prompt }),
                ...(sourceSeq === undefined ? {} : { sourceSeq }),
                requestId,
              },
            });
            return {
              status: "pending" as const,
              confirmId: queued.confirmId,
              ...(queued.deliveredToThreadId === undefined
                ? {}
                : { deliveredToThreadId: queued.deliveredToThreadId }),
              note: ASYNC_CONFIRM_NOTE,
            };
          }
        }
        const created = yield* hubRequest(
          {
            operation: "create_room",
            input: {
              kind: "task",
              parentRoomId: groupId,
              assigneeAgentId,
              name: title,
              ...(prompt === undefined ? {} : { body: prompt }),
              ...(sourceSeq === undefined ? {} : { sourceSeq }),
              ...(onBehalfOfSource ? { onBehalfOfSource } : {}),
              requestId,
            },
          },
          before.agentId,
        ).pipe(Effect.flatMap(decodeHubRoomResult), Effect.catchTags({ SchemaError: unavailable }));
        if (!hubSession)
          yield* recordExternalTask(before.threads, before.caller.id, runId, created);
        const taskCode = formatClubHubTaskDisplayCode(created.room);
        return { ...created, ...(taskCode ? { taskCode } : {}) };
      }
      const callerScope = yield* dmTaskScope(before);
      const settingsService = yield* Settings.ServerSettingsService;
      const settings = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
      const { clubAgents } = settings;

      let targetAgentId = before.agentId;
      if (input.agent !== undefined) {
        const matched = resolveLocalOwnedAgent(clubAgents, input.agent);
        if (!matched.ok) {
          return yield* fail(
            "invalid_request",
            matched.reason === "agent_ambiguous"
              ? `找到多位同名本机自有 Agent「${input.agent}」，请改传准确 ID。`
              : `本机找不到名为「${input.agent}」的自有 Agent。`,
          );
        }
        targetAgentId = matched.id;
      }

      const isCrossAgentCreate = targetAgentId !== before.agentId;
      const triggerRecords = yield* readTrigger(before).pipe(Effect.orElseSucceed(() => undefined));
      const triggerMessage = triggerRecords?.triggerMessage;
      const latestMessage =
        triggerRecords?.messages.findLast(
          (msg) => msg.role === "user" && msg.createdBy === "user" && msg.runId === before.runId,
        ) ?? triggerMessage;
      const hasProjectChoice =
        input.projectId !== undefined || Boolean(input.relatedProjectIds?.length);
      if (hasProjectChoice)
        yield* requireDirectTrigger(
          before,
          "只有本人明确要求的个人任务才能指定项目。",
          triggerRecords,
        );
      const requestedZoomProjectId =
        (before.caller.club?.kind === "dm" || before.caller.club?.kind === "group") &&
        isDirectUserTriggerMessage(latestMessage) &&
        !triggerMessage?.context?.guest
          ? latestMessage?.context?.clubZoomProjectId
          : undefined;
      const folders = yield* Effect.serviceOption(ManagedProjectFolders);
      const projectService = yield* Projects.ProjectService;
      const resolveTarget = Effect.fn("ClubMcp.resolveTaskProject")(function* (
        id: ClubDmTaskScope["projectId"],
      ) {
        if (Option.isSome(folders) && (yield* folders.value.isScratchProject(id))) return undefined;
        const project = yield* projectService.getById(id).pipe(Effect.mapError(unavailable));
        return Option.isSome(project) && !project.value.archivedAt ? project.value.id : undefined;
      });
      const requestedId = input.projectId ?? requestedZoomProjectId;
      const selectedProjectId =
        requestedId === undefined ? undefined : yield* resolveTarget(requestedId);
      if (input.projectId !== undefined && !selectedProjectId)
        return yield* fail("invalid_request", "目标项目不可用，请核对本机项目目录。");
      if (
        selectedProjectId !== undefined &&
        !isCrossAgentCreate &&
        selectedProjectId !== callerScope.projectId &&
        !resolveProjectProviderInstanceEnabled(
          settings,
          selectedProjectId,
          before.caller.modelSelection.instanceId,
        )
      )
        return yield* fail("invalid_request", "请在目标项目启用当前运行程序。");
      let taskScope: ClubDmTaskScope =
        selectedProjectId === undefined
          ? callerScope
          : { ...callerScope, projectId: selectedProjectId };
      let crossAgentTarget:
        | {
            readonly agentId: string;
            readonly sourceThreadId: ThreadId;
            readonly projectId: ClubDmTaskScope["projectId"];
            readonly modelSelection: NonNullable<ClubAgent["modelSelection"]>;
            readonly branch: string | null;
            readonly worktreePath: string | null;
            readonly zoomSourceThreadId?: ThreadId;
            readonly crossAgentSource: ReturnType<typeof buildClubCrossAgentSource>;
          }
        | undefined;

      if (isCrossAgentCreate) {
        if (
          latestMessage?.context?.guest !== undefined ||
          triggerMessage?.context?.guest !== undefined
        ) {
          return yield* fail("capability_denied", "访客消息不能为其他自有 Agent 创建任务。");
        }
        const callerHopCount = Math.max(
          clubAgentHopCount(latestMessage?.context),
          clubAgentHopCount(triggerMessage?.context),
        );
        if (callerHopCount >= MAX_CLUB_CROSS_AGENT_HOPS) {
          return yield* fail(
            "invalid_request",
            "跨 Agent 自动调度已达最大跳数上限，请直接向 Owner 汇报当前进展。",
          );
        }
        const targetAgent = clubAgents[targetAgentId];
        if (!targetAgent || targetAgent.modelSelection === null) {
          return yield* fail(
            "invalid_request",
            `「${targetAgent?.name ?? targetAgentId}」尚未配置运行程序，无法直接建任务。`,
          );
        }
        const targetDm = yield* resolveTargetDm(targetAgentId, before.threads);
        if (targetDm === null || targetDm.archivedAt !== null || targetDm.deletedAt !== null) {
          return yield* fail(
            "invalid_request",
            `无法找到或打开「${targetAgent.name}」的本机私聊，请先在桌面完成该 Agent 的设置。`,
          );
        }
        const targetModelSelection = resolveClubAgentModelSelection(
          targetAgent.modelSelection,
          targetDm.modelSelection,
        );
        const targetProjectId = selectedProjectId ?? targetDm.projectId;
        const switchedTargetProject = targetProjectId !== targetDm.projectId;
        if (
          !resolveProjectProviderInstanceEnabled(
            settings,
            targetProjectId,
            targetModelSelection.instanceId,
          )
        ) {
          return yield* fail(
            "invalid_request",
            `请在目标项目启用「${targetAgent.name}」的运行程序。`,
          );
        }
        taskScope = {
          sourceThreadId: targetDm.id,
          projectId: targetProjectId,
          agentId: targetAgentId,
        };
        crossAgentTarget = {
          ...(selectedProjectId !== undefined ? { zoomSourceThreadId: before.caller.id } : {}),
          agentId: targetAgentId,
          sourceThreadId: targetDm.id,
          projectId: targetProjectId,
          modelSelection: targetModelSelection,
          branch: switchedTargetProject ? null : targetDm.branch,
          worktreePath: switchedTargetProject ? null : targetDm.worktreePath,
          crossAgentSource: buildClubCrossAgentSource({
            caller: before.caller,
            callerAgentId: before.agentId,
            callerAgentName: clubAgents[before.agentId]?.name ?? before.agentId,
            targetAgentId,
            hopCount: callerHopCount + 1,
          }),
        };
      }

      const relatedProjectIds = [...new Set(input.relatedProjectIds ?? [])]
        .filter((id) => id !== taskScope.projectId)
        .sort();
      if (relatedProjectIds.length) {
        if (input.targetMachine)
          return yield* fail("invalid_request", "多仓任务需要在项目所在机器创建。");
        if (!(yield* resolveTarget(taskScope.projectId)))
          return yield* fail("invalid_request", "多仓任务需要指定有效主项目。");
        for (const id of relatedProjectIds)
          if (!(yield* resolveTarget(id)))
            return yield* fail("invalid_request", "关联项目不可用，请核对本机项目目录。");
      }
      const start = input.start ?? true;
      const companionIds = new Set<string>();
      const requestedParticipants = input.participants?.length ? input.participants : undefined;
      if (requestedParticipants !== undefined) {
        if (!start)
          return yield* fail(
            "invalid_request",
            "稍后处理的任务暂不启动协作分工，请省略 participants 或将 start 设为 true。",
          );
        if (!input.prompt)
          return yield* fail("invalid_request", "请用 prompt 写清首份目标和各自分工。");
        for (const target of requestedParticipants) {
          const companion = resolveClubCompanion(clubAgents, targetAgentId, target);
          if (companion === undefined)
            return yield* fail(
              "invalid_request",
              `「${target}」不是可用的协作 Agent，请提供另一位已配置运行程序的自有 Agent ID 或唯一完整名字。`,
            );
          if (
            !resolveProjectProviderInstanceEnabled(
              settings,
              taskScope.projectId,
              companion.modelSelection.instanceId,
            )
          )
            return yield* fail("invalid_request", `请在当前项目启用「${target}」的运行程序。`);
          companionIds.add(companion.id);
        }
      }
      const companions = [...companionIds].sort();
      const authorized =
        isCrossAgentCreate || taskScope.projectId !== callerScope.projectId
          ? {
              ...taskScope,
              authorize: yield* authorizeClubRun(before, callerScope),
            }
          : yield* authorizeDmTask(before, taskScope);
      const dmClientRequestId =
        input.clientRequestId ??
        (yield* requestIdFor(runId, [
          "dm",
          ...(isCrossAgentCreate ? [`agent:${targetAgentId}`] : []),
          ...(selectedProjectId !== undefined && selectedProjectId !== callerScope.projectId
            ? [`project:${selectedProjectId}`]
            : []),
          ...relatedProjectIds.map((id) => "related:" + id),
          input.title,
          input.prompt ?? null,
          ...(start ? [] : ["deferred"]),
          ...(input.targetMachine ? [`target:${input.targetMachine}`] : []),
          ...(input.localOnly ? ["localOnly"] : []),
          ...companions,
        ]));

      // 同目标去重在服务端完成，Agent 无需先 club_task_query；本请求重试建出的线程不算重复。
      if (input.allowDuplicate !== true) {
        const candidates = yield* findDuplicateDmTasks(
          before,
          taskScope,
          input.title,
          Orchestrator.stableThreadId({ scope, requestKey: dmClientRequestId, index: 0 }),
        );
        if (candidates.length > 0)
          return { status: "duplicate" as const, candidates, note: DUPLICATE_TASK_NOTE };
      }

      // 多机负载均衡调度（本 Agent 立即启动的单 Agent 任务参与分流；跨自有 Agent 建任务、协同多 Agent 或「稍后」暂留本机）。
      const loadBalancerOption = yield* Effect.serviceOption(ClubLoadBalancer.ClubLoadBalancer);
      if (
        !isCrossAgentCreate &&
        start &&
        companions.length === 0 &&
        relatedProjectIds.length === 0 &&
        Option.isSome(loadBalancerOption)
      ) {
        const ownerScopeId = triggerMessage?.context?.clubMemoryInput?.ownerScopeId;

        const lbDecision = yield* loadBalancerOption.value.evaluateAndDispatchDmTask({
          caller: before.caller,
          callerAgentId: before.agentId,
          callerProjectId: taskScope.projectId,
          callerModelSelection: before.caller.modelSelection,
          ...(ownerScopeId === undefined ? {} : { ownerScopeId }),
          title: input.title,
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
          start,
          ...(input.targetMachine === undefined ? {} : { targetMachine: input.targetMachine }),
          ...(input.localOnly === undefined ? {} : { localOnly: input.localOnly }),
          requestId: dmClientRequestId,
        });

        if (lbDecision.kind === "remote_launched") {
          return {
            threads: [lbDecision.thread],
            scheduledEnvironmentId: lbDecision.environmentId,
            scheduledEnvironmentLabel: lbDecision.environmentLabel,
            loadBalancingNotice: lbDecision.notice,
          };
        }

        if (lbDecision.kind === "needs_clone_confirm") {
          const queued = yield* enqueueClubConfirmation(before, {
            title: lbDecision.title,
            detail: lbDecision.detail,
            idempotencyKey: `club-lb-clone:${dmClientRequestId}`,
            payload: lbDecision.payload,
            actions: ClubConfirmRequests.confirmActionsForPayload(lbDecision.payload, "pending"),
            ttl: Duration.days(365),
          });
          return {
            status: "pending" as const,
            confirmId: queued.confirmId,
            ...(queued.deliveredToThreadId === undefined
              ? {}
              : { deliveredToThreadId: queued.deliveredToThreadId }),
            note: ASYNC_CONFIRM_NOTE,
          };
        }
      }

      const orchestrator = yield* Orchestrator.OrchestratorMcpService;
      const createOptions =
        start && crossAgentTarget === undefined
          ? undefined
          : {
              ...(start ? {} : { startRun: false }),
              ...(crossAgentTarget === undefined ? {} : { clubTarget: crossAgentTarget }),
            };
      const receipt = yield* orchestrator
        .createThreads(
          scope,
          {
            threads: [{ title: input.title, ...(input.prompt ? { prompt: input.prompt } : {}) }],
            clientRequestId: dmClientRequestId,
          },
          companions.length > 0 ? companions : undefined,
          createOptions,
        )
        .pipe(
          Effect.provideService(
            ClubDmTaskDispatchScope,
            relatedProjectIds.length ? { ...authorized, relatedProjectIds } : authorized,
          ),
        );
      const threads = yield* ThreadManagement.ThreadManagementService;
      return {
        threads: yield* Effect.forEach(receipt.threads, (created) =>
          threads.getThreadShell(created.threadId).pipe(
            Effect.map((thread) =>
              thread?.taskNumber === undefined
                ? created
                : { ...created, taskNumber: thread.taskNumber },
            ),
            Effect.orElseSucceed(() => created),
          ),
        ),
      };
    }),
  ),
  club_task_query: McpToolAccess.readsAsClubCaller(
    ({ taskNumber, query, tags, kind = "all", segment, group, limit, projectId }, callerContext) =>
      Effect.gen(function* () {
        const { scope, caller, agentId } = callerContext;
        yield* requireTaskQueryRun(caller, scope);
        const resultLimit = limit ?? taskQueryLimit;
        const nowMs = yield* Clock.currentTimeMillis;
        const settings = yield* Settings.ServerSettingsService;
        const configuration = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        const { clubAgents } = configuration;
        const ownedAgentIds = new Set(Object.keys(clubAgents));
        const hubSession = McpToolAccess.isClubHubSession(caller);
        const desktop = yield* Desktop.DesktopBrowserChannel;

        const trimmedQuery = query?.trim() || undefined;
        const explicitCode: ParsedClubTaskCodeQuery | null =
          taskNumber !== undefined
            ? null
            : trimmedQuery !== undefined
              ? parseTaskQueryCode(trimmedQuery)
              : null;
        const bareTaskNumber =
          taskNumber === undefined && explicitCode === null && trimmedQuery !== undefined
            ? parseBareClubTaskNumber(trimmedQuery)
            : null;
        if (projectId && (hubSession || kind === "group")) return { tasks: [] };
        const needHub = !projectId && kind !== "dm" && explicitCode?.kind !== "dm";
        const activeOnly = segment === "following" || segment === "later";
        const scopedToGroup = group !== undefined && group.trim().length > 0;

        const matchTasksByExactNumber = (
          items: ReadonlyArray<ClubQueryTaskItem>,
          targetNumber: number,
          keywordFilter?: string,
        ) =>
          items
            .map((task) => ({
              task,
              score: scoreExactTaskNumberMatch(task, targetNumber, { kind, scopedToGroup }),
            }))
            .filter(
              ({ task, score }) =>
                score > 0 &&
                (keywordFilter === undefined || matchesClubTaskKeyword(task, keywordFilter)),
            )
            .toSorted(
              (left, right) =>
                right.score - left.score || right.task.updatedAtMs - left.task.updatedAtMs,
            )
            .slice(0, resultLimit)
            .map(({ task }) => serializeClubQueryTaskItem(task));

        const matchTasksByCode = (
          items: ReadonlyArray<ClubQueryTaskItem>,
          parsed: ParsedClubTaskCodeQuery,
        ) =>
          items
            .map((task) => ({ task, score: scoreClubTaskCodeMatch(task, parsed) }))
            .filter(({ score }) => score > 0)
            .toSorted(
              (left, right) =>
                right.score - left.score || right.task.updatedAtMs - left.task.updatedAtMs,
            )
            .slice(0, resultLimit)
            .map(({ task }) => serializeClubQueryTaskItem(task));

        // Hub 群会话可能由群内任意成员触发：严禁读取 Owner 本机私聊任务或其他群任务，仅返回当前群及其群任务。
        if (hubSession) {
          if (!needHub) return { tasks: [] };
          const currentRoomId = currentHubRoomId(caller);
          if (currentRoomId === undefined) return { tasks: [] };
          const hubIndex = yield* readHubTaskIndex(desktop, agentId);
          if (hubIndex === undefined) return { tasks: [] };
          const roomById = new Map(hubIndex.rooms.map((room) => [room.id, room] as const));
          const currentRoom = roomById.get(currentRoomId);
          const allowedGroupId =
            currentRoom?.kind === "task"
              ? (currentRoom.parentRoomId ?? currentRoomId)
              : currentRoomId;
          const pendingApprovalRoomIds = new Set(hubIndex.pendingApprovalTaskRoomIds);
          const preparedFilter = prepareClubTaskFilter({
            ...(segment === undefined ? {} : { segment }),
            ...(group === undefined ? {} : { groupFilter: group }),
            ...(tags === undefined ? {} : { tags }),
          });
          const scopedHubTasks = hubIndex.rooms
            .filter(
              (room) =>
                room.kind === "task" &&
                (room.id === currentRoomId ||
                  (room.parentRoomId !== null && room.parentRoomId === allowedGroupId)),
            )
            .map((room) =>
              buildHubTaskItem({
                room,
                parentGroup: room.parentRoomId ? roomById.get(room.parentRoomId) : undefined,
                currentUserId: hubIndex.currentUserId,
                ownedAgentIds,
                pendingApprovalRoomIds,
                clubAgents,
              }),
            )
            .filter((task) => matchesPreparedClubTaskFilter(task, preparedFilter));
          if (taskNumber !== undefined) {
            return {
              tasks: matchTasksByExactNumber(scopedHubTasks, taskNumber, trimmedQuery),
            };
          }
          if (explicitCode !== null) {
            return {
              tasks: matchTasksByCode(scopedHubTasks, explicitCode),
            };
          }
          if (trimmedQuery === undefined) {
            return {
              tasks: scopedHubTasks
                .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs)
                .slice(0, resultLimit)
                .map(serializeClubQueryTaskItem),
            };
          }
          const exactId = scopedHubTasks.filter((task) => task.roomId === trimmedQuery);
          if (exactId.length > 0) {
            return { tasks: exactId.slice(0, resultLimit).map(serializeClubQueryTaskItem) };
          }
          if (bareTaskNumber !== null) {
            const bareMatches = matchTasksByCode(scopedHubTasks, {
              kind: "ambiguous_number",
              taskNumber: bareTaskNumber,
            });
            if (bareMatches.length > 0) {
              return { tasks: bareMatches };
            }
          }
          return {
            tasks: scopedHubTasks
              .filter((task) => matchesClubTaskKeyword(task, trimmedQuery))
              .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs)
              .slice(0, resultLimit)
              .map(serializeClubQueryTaskItem),
          };
        }

        const narrowTaskNumber =
          taskNumber !== undefined
            ? taskNumber
            : explicitCode !== null
              ? explicitCode.kind === "group_key"
                ? undefined
                : explicitCode.taskNumber
              : (bareTaskNumber ?? undefined);
        const fullSnapshotOptions = activeOnly ? { location: "active" as const } : {};
        const initialSnapshotOptions =
          narrowTaskNumber === undefined
            ? fullSnapshotOptions
            : {
                ...fullSnapshotOptions,
                clubTasks: { numbers: [narrowTaskNumber], includeLocalHubTasks: needHub },
              };

        const [initialSnapshot, hubIndex] = yield* Effect.all(
          [
            readTaskShells(callerContext, initialSnapshotOptions),
            needHub ? readHubTaskIndex(desktop, agentId) : Effect.undefined,
          ],
          { concurrency: 2 },
        );

        const preparedFilter = prepareClubTaskFilter({
          ...(segment === undefined ? {} : { segment }),
          ...(group === undefined ? {} : { groupFilter: group }),
          ...(tags === undefined ? {} : { tags }),
        });
        const selection = clubAgents[agentId]?.modelSelection;
        const callerEligible =
          Object.hasOwn(clubAgents, agentId) &&
          isLocalClubThreadEligible(caller) &&
          (caller.club?.kind === "dm" ||
            caller.club?.kind === "group" ||
            caller.club?.kind === "task");

        const buildFilteredItems = Effect.fn("ClubMcp.buildFilteredTaskItems")(function* ({
          allThreads,
          readShell,
        }: typeof initialSnapshot) {
          const taskScope = yield* findClubDmTaskScope(caller, agentId, readShell, clubAgents).pipe(
            Effect.mapError(unavailable),
          );
          const callerHasOwnScope = callerEligible && taskScope !== undefined;
          const dmOriginMemo = new Map<ThreadId, boolean>();
          const hasLocalDmOrigin = (sourceThreadId: ThreadId | undefined) => {
            if (sourceThreadId === undefined) return Effect.succeed(false);
            const cached = dmOriginMemo.get(sourceThreadId);
            if (cached !== undefined) return Effect.succeed(cached);
            return readShell(sourceThreadId).pipe(
              Effect.mapError(unavailable),
              Effect.map((source) => {
                const ok = isLocalClubDmOrigin(source, agentId, clubAgents);
                dmOriginMemo.set(sourceThreadId, ok);
                return ok;
              }),
            );
          };

          const candidates = allThreads.filter((thread) => thread.id !== caller.id);
          const peerIds = new Set<ThreadId>();
          const canFollowUpIds = new Set<ThreadId>();
          const localHubThreadByRoomId = new Map<string, OrchestrationV2ThreadShell>();
          const localDmShells: OrchestrationV2ThreadShell[] = [];

          for (const thread of candidates) {
            const hubRoomId = extractClubHubTaskRoomId(thread);
            if (hubRoomId !== null) {
              const threadAgentId = thread.club?.agentId;
              if (
                thread.deletedAt === null &&
                thread.linkOrigin === undefined &&
                thread.lineage.relationshipToParent !== "subagent" &&
                thread.lineage.sideChat !== true &&
                threadAgentId !== undefined &&
                (threadAgentId === agentId || ownedAgentIds.has(threadAgentId))
              ) {
                const existing = localHubThreadByRoomId.get(hubRoomId);
                if (
                  existing === undefined ||
                  DateTime.toEpochMillis(thread.updatedAt) >
                    DateTime.toEpochMillis(existing.updatedAt)
                ) {
                  localHubThreadByRoomId.set(hubRoomId, thread);
                }
              }
              continue;
            }
            const targetId = thread.club?.agentId;
            const isOwnAgentTask = matchesClubAgentTask(thread, agentId);
            const eligibleLocalTask =
              callerHasOwnScope &&
              targetId !== undefined &&
              Object.hasOwn(clubAgents, targetId) &&
              matchesClubAgentTask(thread, targetId) &&
              thread.delegatedFrom == null &&
              !thread.id.startsWith("club-hub:") &&
              !(thread.club?.kind === "task" && thread.club.hubRoomId !== undefined);
            let isPeer = false;
            let canFollowUp = false;
            if (eligibleLocalTask) {
              const validOrigin = yield* hasLocalDmOrigin(
                thread.club?.kind === "task" ? thread.club.sourceThreadId : undefined,
              );
              if (validOrigin) {
                if (targetId !== agentId) isPeer = true;
                if (thread.archivedAt === null) canFollowUp = true;
              }
            }
            if (isPeer) peerIds.add(thread.id);
            if (isOwnAgentTask || isPeer) {
              localDmShells.push(thread);
              if (canFollowUp) canFollowUpIds.add(thread.id);
            }
          }
          localDmShells.sort(
            (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
          );

          const selectedTasks = projectId
            ? localDmShells.filter(
                (t) =>
                  t.projectId === projectId ||
                  (t.club?.kind === "task" && t.club.relatedProjectIds?.includes(projectId)),
              )
            : localDmShells;
          const ids = new Set(
            selectedTasks.flatMap((t) => [
              t.projectId,
              ...(t.club?.kind === "task" ? (t.club.relatedProjectIds ?? []) : []),
            ]),
          );
          const shells =
            kind === "group" || !ids.size
              ? []
              : yield* (yield* Projects.ProjectService)
                  .listShells({ projectIds: [...ids] })
                  .pipe(Effect.orElseSucceed(() => []));
          const projects = new Map(
            shells.map(({ id, title, workspaceRoot }) => [id, { id, title, workspaceRoot }]),
          );
          const dmItems: ClubQueryTaskItem[] =
            kind === "group"
              ? []
              : selectedTasks.map((thread) =>
                  buildLocalDmTaskItem({
                    projects,
                    thread,
                    nowMs,
                    canFollowUp:
                      thread.settledOverride !== "settled" && canFollowUpIds.has(thread.id),
                    canJoin:
                      thread.settledOverride !== "settled" &&
                      peerIds.has(thread.id) &&
                      canReachPeerProject(caller, thread) &&
                      thread.archivedAt === null &&
                      selection != null &&
                      resolveProjectProviderInstanceEnabled(
                        configuration,
                        thread.projectId,
                        selection.instanceId,
                      ),
                    isPeer: peerIds.has(thread.id),
                    agentId,
                    clubAgents,
                    link: threadLinkFor(scope, thread.id, thread.title),
                  }),
                );

          const groupItems: ClubQueryTaskItem[] = [];
          if (needHub) {
            const seenRoomIds = new Set<string>();
            if (hubIndex !== undefined) {
              const roomById = new Map(hubIndex.rooms.map((room) => [room.id, room] as const));
              const pendingApprovalRoomIds = new Set(hubIndex.pendingApprovalTaskRoomIds);
              for (const room of hubIndex.rooms) {
                if (room.kind !== "task") continue;
                seenRoomIds.add(room.id);
                const localThread = localHubThreadByRoomId.get(room.id);
                groupItems.push(
                  buildHubTaskItem({
                    room,
                    parentGroup: room.parentRoomId ? roomById.get(room.parentRoomId) : undefined,
                    localThread,
                    currentUserId: hubIndex.currentUserId,
                    ownedAgentIds,
                    pendingApprovalRoomIds,
                    clubAgents,
                    ...(localThread === undefined
                      ? {}
                      : {
                          link: threadLinkFor(
                            scope,
                            localThread.id,
                            room.name ?? localThread.title,
                          ),
                        }),
                  }),
                );
              }
            }
            for (const [roomId, localThread] of localHubThreadByRoomId) {
              if (seenRoomIds.has(roomId)) continue;
              groupItems.push(
                buildOrphanLocalHubTaskItem({
                  thread: localThread,
                  roomId,
                  nowMs,
                  agentId,
                  clubAgents,
                  link: threadLinkFor(scope, localThread.id, localThread.title),
                }),
              );
            }
          }

          const filtered = [...dmItems, ...groupItems]
            .filter((task) => matchesPreparedClubTaskFilter(task, preparedFilter))
            .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);
          return { filtered, peerIds };
        });

        let { filtered, peerIds } = yield* buildFilteredItems(initialSnapshot);

        if (taskNumber !== undefined) {
          return {
            tasks: matchTasksByExactNumber(filtered, taskNumber, trimmedQuery),
          };
        }

        if (explicitCode !== null) {
          return {
            tasks: matchTasksByCode(filtered, explicitCode),
          };
        }

        if (trimmedQuery === undefined) {
          return {
            tasks: filtered.slice(0, resultLimit).map(serializeClubQueryTaskItem),
          };
        }

        if (bareTaskNumber !== null) {
          const bareMatches = matchTasksByCode(filtered, {
            kind: "ambiguous_number",
            taskNumber: bareTaskNumber,
          });
          if (bareMatches.length > 0) {
            return { tasks: bareMatches };
          }
          // 纯数字未命中任何任务编号（如检索 Issue 编号 "2961"），回退全量 Club 快照做关键词与全文检索。
          const fullSnapshot = yield* readTaskShells(callerContext, fullSnapshotOptions);
          ({ filtered, peerIds } = yield* buildFilteredItems(fullSnapshot));
        }

        if (filtered.length === 0) {
          return { tasks: [] };
        }

        const exactIdMatches = filtered.filter(
          (task) => task.roomId === trimmedQuery || task.threadId === trimmedQuery,
        );
        if (exactIdMatches.length > 0) {
          return {
            tasks: exactIdMatches.slice(0, resultLimit).map(serializeClubQueryTaskItem),
          };
        }

        const dmByThreadId = new Map<ThreadId, ClubQueryTaskItem>();
        for (const item of filtered) {
          if (item.threadId !== undefined) dmByThreadId.set(item.threadId, item);
        }
        const search = yield* ThreadSearch.ThreadSearch;
        const snippetByThreadId = new Map<ThreadId, string | undefined>();
        const matchedThreadIds = new Set<ThreadId>();
        const ownedThreadIds = [...dmByThreadId.values()]
          .filter((item) => item.threadId !== undefined && !peerIds.has(item.threadId))
          .map((item) => item.threadId!);
        const peerThreadIds = [...dmByThreadId.values()]
          .filter((item) => item.threadId !== undefined && peerIds.has(item.threadId))
          .map((item) => item.threadId!);
        const searchBatches = (
          [
            [ownedThreadIds, false],
            [peerThreadIds, true],
          ] as const
        ).filter(([allowedThreadIds]) => allowedThreadIds.length > 0);
        if (searchBatches.length > 0) {
          const batchResults = yield* Effect.forEach(
            searchBatches,
            ([allowedThreadIds, publicClubOnly]) =>
              search
                .searchThreads({ query: trimmedQuery, allowedThreadIds, publicClubOnly, limit: 50 })
                .pipe(Effect.mapError(unavailable)),
            { concurrency: 2 },
          );
          for (const found of batchResults) {
            for (const match of found.matches) {
              matchedThreadIds.add(match.threadId);
              snippetByThreadId.set(match.threadId, match.snippet);
            }
          }
        }

        return {
          tasks: filtered
            .filter((task) => {
              if (task.kind === "dm") {
                return task.threadId !== undefined && matchedThreadIds.has(task.threadId);
              }
              return (
                (task.threadId !== undefined && matchedThreadIds.has(task.threadId)) ||
                matchesClubTaskKeyword(task, trimmedQuery)
              );
            })
            .slice(0, resultLimit)
            .map((task) => {
              const snippet =
                task.threadId !== undefined
                  ? (snippetByThreadId.get(task.threadId) ?? task.snippet)
                  : task.snippet;
              return serializeClubQueryTaskItem(
                snippet === undefined ? task : { ...task, snippet },
              );
            }),
        };
      }),
  ),
  club_task_track: McpToolAccess.readsAsClubCaller((input, callerContext) =>
    Effect.gen(function* () {
      const trackingService = yield* ClubTaskTracking.ClubTaskTracking;
      const formatTask = (
        scope: McpInvocationContext["Service"],
        item: ClubTaskTracking.ClubTaskStatusEvaluation,
      ) => ({
        threadId: item.threadId,
        ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
        title: item.title,
        state: item.state,
        ...(item.outcome === undefined ? {} : { outcome: item.outcome }),
        ...(item.detail === undefined ? {} : { detail: item.detail }),
        link: threadLinkFor(scope, item.threadId, item.title),
      });

      const externalStatus = (status: ClubTaskTracking.ClubTaskTrackingStatus) =>
        status === "waking" || status === "revoking" ? ("active" as const) : status;

      if (input.action === "list") {
        const { caller, agentId, scope } = callerContext;
        yield* requireTaskQueryRun(caller, scope);
        if (
          McpToolAccess.isClubHubSession(caller) ||
          (caller.club?.kind !== "dm" && caller.club?.kind !== "task")
        ) {
          return yield* fail("invalid_request", "仅限在 Agent 私聊或个人任务中查看任务跟踪。");
        }
        const entries = yield* trackingService
          .listTrackings({
            dmThreadId: caller.id,
            agentId,
            ...(input.includeHistory === undefined ? {} : { includeHistory: input.includeHistory }),
          })
          .pipe(Effect.mapError(unavailable));
        return {
          trackings: entries.map(({ tracking, tasks }) => ({
            trackingId: tracking.trackingId,
            status: externalStatus(tracking.status),
            note: tracking.note,
            createdAt: tracking.createdAt,
            wokenAt: tracking.wokenAt,
            cancelledAt: tracking.cancelledAt,
            tasks: tasks.map((item) => formatTask(scope, item)),
          })),
        };
      }

      const before = yield* requireActive;
      const { caller, agentId, scope } = before;
      if (
        McpToolAccess.isClubHubSession(caller) ||
        (caller.club?.kind !== "dm" && caller.club?.kind !== "task")
      ) {
        return yield* fail("invalid_request", "仅限在 Agent 私聊或个人任务中登记或取消任务跟踪。");
      }

      if (input.action === "cancel") {
        const result = yield* trackingService
          .cancelTracking({ dmThreadId: caller.id, trackingId: input.trackingId })
          .pipe(Effect.mapError(unavailable));
        if (result === null) {
          return yield* fail("thread_not_found", "找不到这条任务跟踪记录。");
        }
        return result;
      }

      const requestedIds = input.threadIds ?? [];
      const requestedNumbers = input.taskNumbers ?? [];
      if (requestedIds.length === 0 && requestedNumbers.length === 0) {
        return yield* fail(
          "invalid_request",
          "请至少提供一个要跟踪的任务 threadId 或 taskNumber。",
        );
      }

      const { allThreads, readShell } = yield* readTaskShells(before, {
        clubTasks: { numbers: requestedNumbers, threadIds: requestedIds },
      });
      const settings = yield* Settings.ServerSettingsService;
      const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const desktop = yield* Desktop.DesktopBrowserChannel;
      const readIndex = yield* Effect.cached(readHubTaskIndex(desktop, agentId));
      const accessible = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (const candidate of allThreads) {
        if (candidate.id === caller.id || candidate.deletedAt !== null) continue;
        if (
          !requestedIds.includes(candidate.id) &&
          (candidate.taskNumber === undefined ||
            !requestedNumbers.includes(candidate.taskNumber) ||
            extractClubHubTaskRoomId(candidate) !== null)
        )
          continue;
        if (
          matchesClubAgentTask(candidate, agentId) ||
          (yield* canObserveClubTaskPeer(caller, candidate, clubAgents, readShell, readIndex).pipe(
            Effect.mapError(unavailable),
          ))
        ) {
          accessible.set(candidate.id, candidate);
        }
      }

      const resolvedIds: Array<ThreadId> = [];
      for (const threadId of requestedIds) {
        if (!accessible.has(threadId)) {
          return yield* fail("thread_not_found", `找不到可跟踪的任务 ${threadId}。`);
        }
        resolvedIds.push(threadId);
      }
      for (const num of requestedNumbers) {
        const match = [...accessible.values()].find(
          (thread) => thread.taskNumber === num && extractClubHubTaskRoomId(thread) === null,
        );
        if (match === undefined) {
          return yield* fail(
            "thread_not_found",
            `找不到可跟踪的${formatClubTaskDisplayCode("local", num) ?? `#${num}`}。`,
          );
        }
        resolvedIds.push(match.id);
      }

      const created = yield* trackingService
        .createTracking({
          dmThreadId: caller.id,
          agentId,
          taskThreadIds: resolvedIds,
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.clientRequestId === undefined
            ? {}
            : { clientRequestId: input.clientRequestId }),
        })
        .pipe(Effect.mapError(unavailable));

      if (created.status === "already_terminal") {
        return {
          status: "already_terminal" as const,
          tasks: created.tasks.map((item) => formatTask(scope, item)),
        };
      }
      return {
        status: "tracking" as const,
        tracking: {
          trackingId: created.tracking.trackingId,
          status: externalStatus(created.tracking.status),
          note: created.tracking.note,
          createdAt: created.tracking.createdAt,
          wokenAt: created.tracking.wokenAt,
          cancelledAt: created.tracking.cancelledAt,
          tasks: created.tasks.map((item) => formatTask(scope, item)),
        },
      };
    }),
  ),
  club_task_join: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      const { caller, agentId, runId, scope, threads } = before;
      let targetThreadId = input.threadId;
      if (targetThreadId === undefined) {
        if (input.taskNumber === undefined) {
          return yield* fail("invalid_request", "请提供要加入的任务 threadId 或 taskNumber。");
        }
        const projectThreads = yield* threads
          .listProjectThreads({ projectId: caller.projectId, includeSubagents: false })
          .pipe(Effect.mapError(unavailable));
        let matched = projectThreads.find(
          (thread) => thread.taskNumber === input.taskNumber && thread.archivedAt === null,
        );
        if (!matched && caller.club?.kind === "dm") {
          const snapshot = yield* threads.getShellSnapshot().pipe(Effect.mapError(unavailable));
          matched = snapshot.threads.find(
            (t) =>
              t.taskNumber === input.taskNumber &&
              t.archivedAt === null &&
              t.club?.kind === "task" &&
              t.club.zoomSourceThreadId === caller.id,
          );
        }
        if (matched === undefined) {
          return yield* fail("thread_not_found", "当前 Agent 无法加入该任务。");
        }
        targetThreadId = matched.id;
      }
      const resolvedThreadId = targetThreadId;
      const settings = yield* Settings.ServerSettingsService;
      const allowed = Effect.gen(function* () {
        if (!(yield* McpToolAccess.isCurrentClubWrite(before))) return false;
        const current = yield* threads.getThreadShell(caller.id);
        const target = yield* threads.getThreadShell(resolvedThreadId);
        const { clubAgents } = yield* settings.getSettings;
        return (
          current !== null &&
          target !== null &&
          target.archivedAt === null &&
          target.settledOverride !== "settled" &&
          (yield* isLocalClubTaskPeer(current, target, clubAgents, threads.getThreadShell, {
            requireSameProject: true,
          }))
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (!(yield* allowed)) return yield* fail("thread_not_found", "当前 Agent 无法加入该任务。");
      const requestId = yield* requestIdFor(runId, [
        "club_task_join",
        resolvedThreadId,
        input.clientRequestId ?? input.message,
      ]);
      const commandId = CommandId.make(`club-task-join:${requestId}`);
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          messageId: MessageId.make(commandId),
          threadId: resolvedThreadId,
          text: input.message,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
          clubRecipients: [agentId],
        })
        .pipe(
          Effect.provideService(ClubAgentMessageInput, {
            action: "join",
            commandId,
            threadId: caller.id,
            agentId,
            runId,
            authorize: allowed,
          }),
          Effect.mapError(dispatchFailure),
        );
      return { threadId: resolvedThreadId, link: threadLinkFor(scope, resolvedThreadId) };
    }),
  ),
  club_task_finish: McpToolAccess.actsAsClubCaller(
    ({ action, taskNumber, taskNumbers, groupTaskId }) =>
      Effect.gen(function* () {
        const before = yield* requireActive;
        const { caller, runId } = before;
        const hubSession = McpToolAccess.isClubHubSession(caller);
        if (groupTaskId !== undefined && !(hubSession && groupTaskId === currentHubRoomId(caller)))
          return yield* finishGroupTask(before, action, groupTaskId, taskNumber);
        if (hubSession) return yield* finishHubTask(before, action, taskNumber);

        const requestedNumbers: Array<number> = [];
        for (const num of [
          ...(taskNumber === undefined ? [] : [taskNumber]),
          ...(taskNumbers ?? []),
        ]) {
          if (!requestedNumbers.includes(num)) requestedNumbers.push(num);
        }

        const threads = yield* ThreadManagement.ThreadManagementService;
        const settings = yield* Settings.ServerSettingsService;
        const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));

        const describeState = (
          shell: Pick<OrchestrationV2ThreadShell, "archivedAt" | "settledOverride"> & {
            readonly activeRunId?: OrchestrationV2ThreadShell["activeRunId"];
          },
        ) =>
          shell.archivedAt !== null
            ? "已归档"
            : shell.settledOverride === "settled"
              ? "已完成"
              : shell.activeRunId != null
                ? "执行中"
                : "待处理";

        type ResolvedTarget = {
          readonly shell: Pick<
            OrchestrationV2ThreadShell,
            "id" | "projectId" | "title" | "club" | "taskNumber" | "settledOverride" | "archivedAt"
          > & {
            readonly activeRunId?: OrchestrationV2ThreadShell["activeRunId"];
          };
          readonly self: boolean;
          readonly peer: boolean;
          readonly ownerAgentId?: string;
          readonly ownerAgentName?: string;
        };

        const resolvedTargets: Array<ResolvedTarget> = [];
        let scope: ClubDmTaskScope | undefined;

        if (requestedNumbers.length === 0) {
          if (caller.club?.kind !== "task") {
            return yield* fail("thread_not_found", "请指定当前 Agent 有权办理的任务编号。");
          }
          const ownerId = caller.club.agentId;
          resolvedTargets.push({
            shell: caller,
            self: true,
            peer: false,
            ...(ownerId === undefined
              ? {}
              : { ownerAgentId: ownerId, ownerAgentName: clubAgents[ownerId]?.name ?? ownerId }),
          });
        } else {
          const allSelf =
            requestedNumbers.length === 1 &&
            caller.club?.kind === "task" &&
            caller.taskNumber === requestedNumbers[0];
          if (allSelf) {
            const ownerId = caller.club.agentId;
            resolvedTargets.push({
              shell: caller,
              self: true,
              peer: false,
              ...(ownerId === undefined
                ? {}
                : { ownerAgentId: ownerId, ownerAgentName: clubAgents[ownerId]?.name ?? ownerId }),
            });
          } else {
            scope = yield* dmTaskScope(before);
            const { activeThreads, readShell } = yield* readTaskShells(before, {
              location: "active",
              clubTasks: { numbers: requestedNumbers },
            });

            for (const num of requestedNumbers) {
              if (caller.club?.kind === "task" && caller.taskNumber === num) {
                const ownerId = caller.club.agentId;
                resolvedTargets.push({
                  shell: caller,
                  self: true,
                  peer: false,
                  ...(ownerId === undefined
                    ? {}
                    : {
                        ownerAgentId: ownerId,
                        ownerAgentName: clubAgents[ownerId]?.name ?? ownerId,
                      }),
                });
                continue;
              }
              const candidates = activeThreads
                .filter((thread) => thread.taskNumber === num)
                .toSorted(
                  (left, right) =>
                    Number(right.projectId === scope!.projectId) -
                    Number(left.projectId === scope!.projectId),
                );
              let matched: ResolvedTarget | undefined;
              for (const candidate of candidates) {
                if (
                  yield* matchesLocalClubDmTask(candidate, scope, clubAgents, readShell).pipe(
                    Effect.mapError(unavailable),
                  )
                ) {
                  const ownerId = candidate.club?.agentId;
                  matched = {
                    shell: candidate,
                    self: false,
                    peer: false,
                    ...(ownerId === undefined
                      ? {}
                      : {
                          ownerAgentId: ownerId,
                          ownerAgentName: clubAgents[ownerId]?.name ?? ownerId,
                        }),
                  };
                  break;
                }
              }
              if (matched === undefined) {
                for (const candidate of candidates) {
                  const shell = yield* readShell(candidate.id).pipe(Effect.mapError(unavailable));
                  if (
                    shell !== null &&
                    shell.archivedAt === null &&
                    (yield* isLocalClubTaskPeer(caller, shell, clubAgents, readShell, {
                      requireSameProject: true,
                    }).pipe(Effect.mapError(unavailable)))
                  ) {
                    const ownerId = shell.club?.agentId;
                    matched = {
                      shell,
                      self: false,
                      peer: true,
                      ...(ownerId === undefined
                        ? {}
                        : {
                            ownerAgentId: ownerId,
                            ownerAgentName: clubAgents[ownerId]?.name ?? ownerId,
                          }),
                    };
                    break;
                  }
                }
              }
              if (matched === undefined) {
                return yield* fail(
                  "thread_not_found",
                  requestedNumbers.length > 1
                    ? `请指定当前 Agent 有权办理的任务编号（未找到${formatClubTaskDisplayCode("local", num) ?? `#${num}`}）。`
                    : "请指定当前 Agent 有权办理的任务编号。",
                );
              }
              resolvedTargets.push(matched);
            }
          }
        }

        const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
        const needsConfirmation =
          !isOwner && (action === "close" || resolvedTargets.some((item) => item.peer));

        const authorize = yield* authorizeClubRun(before, scope);
        if (!(yield* authorize)) {
          return yield* fail("parent_not_active", "发起操作的会话已变更，请重试。");
        }

        if (needsConfirmation) {
          const items: ReadonlyArray<ClubConfirmRequests.ClubConfirmLocalTaskFinishItem> =
            resolvedTargets.map(({ shell, peer, ownerAgentId, ownerAgentName }) => ({
              threadId: shell.id,
              projectId: shell.projectId,
              ...(shell.taskNumber === undefined ? {} : { taskNumber: shell.taskNumber }),
              title: shell.title,
              ...(ownerAgentId === undefined ? {} : { ownerAgentId }),
              ...(ownerAgentName === undefined ? {} : { ownerAgentName }),
              peer,
              alreadyCompleted: shell.settledOverride === "settled",
              currentStateLabel: describeState(shell),
            }));
          const presentation = ClubConfirmRequests.formatLocalTaskFinishPresentation(action, items);
          const idempotencyKey = yield* requestIdFor(runId, [
            "finish-local",
            action,
            items.map((item) => item.threadId).join(","),
          ]);
          const queued = yield* enqueueClubConfirmation(before, {
            title: presentation.title,
            detail: presentation.detail,
            idempotencyKey,
            payload: {
              kind: "task_finish_local",
              action,
              callerAgentId: before.agentId,
              callerThreadId: caller.id,
              callerRuntimeMode: caller.runtimeMode,
              callerInteractionMode: caller.interactionMode,
              items,
            },
            batchItems: presentation.batchItems,
          });
          const numbers = items
            .map((item) => item.taskNumber)
            .filter((value): value is number => value !== undefined);
          return {
            ...(items.length === 1 && items[0]?.taskNumber !== undefined
              ? { taskNumber: items[0].taskNumber }
              : {}),
            ...(numbers.length > 1 ? { taskNumbers: numbers } : {}),
            status: "pending" as const,
            confirmId: queued.confirmId,
            ...(queued.deliveredToThreadId === undefined
              ? {}
              : { deliveredToThreadId: queued.deliveredToThreadId }),
            ...(queued.merged ? { merged: true } : {}),
            note: ASYNC_CONFIRM_NOTE,
            ...(items.length > 1
              ? {
                  results: items.map((item) => ({
                    threadId: item.threadId,
                    ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
                    title: item.title,
                    status: "pending" as const,
                  })),
                }
              : {}),
          };
        }

        // 免确认直执路径（本人直发，或完成自己名下任务）。
        const limit = { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode };
        if (resolvedTargets.length === 1 && resolvedTargets[0]!.self) {
          const target = resolvedTargets[0]!.shell;
          const command = {
            type: action === "complete" ? ("thread.settle" as const) : ("thread.archive" as const),
            threadId: target.id,
            commandId: CommandId.make(yield* requestIdFor(runId, ["finish", target.id, action])),
          };
          yield* threads
            .clubTaskCommandAfterRun(command, target, runId)
            .pipe(Effect.provideService(DispatchModeLimit, limit));
          return {
            ...(target.taskNumber === undefined ? {} : { taskNumber: target.taskNumber }),
            status: "pending" as const,
          };
        }

        const results: Array<{
          readonly threadId: ThreadId;
          readonly taskNumber?: number;
          readonly title: string;
          readonly status: "completed" | "closed" | "skipped" | "pending";
        }> = [];

        for (const entry of resolvedTargets) {
          const target = entry.shell;
          if (entry.peer) {
            const [currentCaller, currentTarget, latestSettings] = yield* Effect.all([
              threads.getThreadShell(caller.id).pipe(Effect.mapError(unavailable)),
              threads.getThreadShell(target.id).pipe(Effect.mapError(unavailable)),
              settings.getSettings.pipe(Effect.mapError(unavailable)),
            ]);
            if (
              currentCaller === null ||
              currentTarget === null ||
              currentTarget.archivedAt !== null ||
              currentTarget.club?.agentId !== target.club?.agentId ||
              !(yield* isLocalClubTaskPeer(
                currentCaller,
                currentTarget,
                latestSettings.clubAgents,
                threads.getThreadShell,
                { requireSameProject: true },
              ).pipe(Effect.mapError(unavailable)))
            ) {
              return yield* fail("thread_not_found", "任务或权限已变更，请核对后重试。");
            }
          }
          const alreadyCompleted = target.settledOverride === "settled";
          const alreadyArchived = target.archivedAt !== null;
          if (
            resolvedTargets.length > 1 &&
            ((action === "complete" && (alreadyCompleted || alreadyArchived)) ||
              (action === "close" && alreadyArchived))
          ) {
            results.push({
              threadId: target.id,
              ...(target.taskNumber === undefined ? {} : { taskNumber: target.taskNumber }),
              title: target.title,
              status: "skipped",
            });
            continue;
          }
          const command = {
            type: action === "complete" ? ("thread.settle" as const) : ("thread.archive" as const),
            threadId: target.id,
            commandId: CommandId.make(yield* requestIdFor(runId, ["finish", target.id, action])),
          };
          if (entry.self) {
            yield* threads
              .clubTaskCommandAfterRun(command, target, runId)
              .pipe(Effect.provideService(DispatchModeLimit, limit));
            results.push({
              threadId: target.id,
              ...(target.taskNumber === undefined ? {} : { taskNumber: target.taskNumber }),
              title: target.title,
              status: "pending",
            });
            continue;
          }
          yield* threads
            .clubTaskCommand(command, target)
            .pipe(
              Effect.provideService(DispatchModeLimit, limit),
              Effect.mapError(dispatchFailure),
            );
          results.push({
            threadId: target.id,
            ...(target.taskNumber === undefined ? {} : { taskNumber: target.taskNumber }),
            title: target.title,
            status: action === "complete" || alreadyCompleted ? "completed" : "closed",
          });
        }

        if (resolvedTargets.length === 1) {
          const single = results[0]!;
          const target = resolvedTargets[0]!.shell;
          return {
            ...(target.taskNumber === undefined ? {} : { taskNumber: target.taskNumber }),
            status:
              single.status === "skipped"
                ? action === "complete"
                  ? ("completed" as const)
                  : ("closed" as const)
                : single.status,
          };
        }
        const numbers = resolvedTargets
          .map(({ shell }) => shell.taskNumber)
          .filter((value): value is number => value !== undefined);
        return {
          ...(numbers.length > 0 ? { taskNumbers: numbers } : {}),
          status: results.some((r) => r.status === "pending")
            ? ("pending" as const)
            : action === "complete"
              ? ("completed" as const)
              : ("closed" as const),
          results,
        };
      }),
  ),
  club_task_handoff: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const { clientRequestId, handoffNote, autoStart } = input;
      const before = yield* requireActive;
      if (
        McpToolAccess.isClubHubSession(before.caller) ||
        (before.caller.club?.kind !== "dm" && before.caller.club?.kind !== "task")
      ) {
        return yield* fail("capability_denied", "仅限在本机 Agent 私聊或个人任务会话发起交接。");
      }
      const targetRaw = input.targetAgent ?? input.targetAgentId;
      if (!targetRaw) {
        return yield* fail("invalid_request", "请提供接收任务的自有 Agent 名字或 ID。");
      }
      const settings = yield* Settings.ServerSettingsService;
      const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const matchedTarget = resolveLocalOwnedAgent(clubAgents, targetRaw);
      if (!matchedTarget.ok) {
        return yield* fail("invalid_request", "未找到接收任务的自有 Agent。");
      }
      const targetAgentId = matchedTarget.id;
      const target = matchedTarget.agent;
      const threads = yield* ThreadManagement.ThreadManagementService;
      let task: OrchestrationV2ThreadShell | null = null;
      if (input.taskId !== undefined) {
        task = yield* threads.getThreadShell(input.taskId).pipe(Effect.mapError(unavailable));
      } else if (input.taskNumber !== undefined) {
        const { activeThreads, readShell } = yield* readTaskShells(before, {
          location: "active",
          clubTasks: { numbers: [input.taskNumber] },
        });
        const candidates = activeThreads
          .filter(
            (thread) =>
              thread.taskNumber === input.taskNumber &&
              thread.club?.kind === "task" &&
              thread.archivedAt === null,
          )
          .toSorted(
            (left, right) =>
              Number(right.projectId === before.caller.projectId) -
              Number(left.projectId === before.caller.projectId),
          );
        for (const candidate of candidates) {
          if (
            yield* matchesLocalClubOwnedTask(before.caller, candidate, clubAgents, readShell).pipe(
              Effect.mapError(unavailable),
            )
          ) {
            task = candidate;
            break;
          }
        }
      } else {
        return yield* fail("invalid_request", "请提供要交接的任务 taskNumber 或 taskId。");
      }
      if (
        task?.club?.kind !== "task" ||
        task.club.agentId === undefined ||
        task.club.sourceThreadId === undefined ||
        task.linkOrigin !== undefined ||
        task.deletedAt !== null ||
        task.archivedAt !== null ||
        !(yield* matchesLocalClubOwnedTask(
          before.caller,
          task,
          clubAgents,
          threads.getThreadShell,
        ).pipe(Effect.mapError(unavailable)))
      ) {
        return yield* fail("task_not_found", "未找到当前 Owner 名下可交接的本机个人任务。");
      }
      const fromAgentId = task.club.agentId;
      if (targetAgentId === fromAgentId) {
        return yield* fail("invalid_request", "请选择另外一个接收 Agent。");
      }
      const taskId = task.id;
      if (task.activeRunId !== null || taskId === before.caller.id) {
        return yield* fail(
          "invalid_request",
          "请在任务停止执行后再发起交接，不能交接当前运行中的任务自身。",
        );
      }
      const sourceAgent = clubAgents[fromAgentId];
      const requestId = yield* requestIdFor(before.scope.requestNamespace, [
        "handoff-dm",
        clientRequestId ?? before.runId,
        taskId,
        targetAgentId,
      ]);
      const shouldStart = autoStart ?? handoffNote !== undefined;
      const isOwner = yield* before.threads.isClubOwnerInput(before.caller.id, before.runId);
      if (!isOwner) {
        const queued = yield* enqueueClubConfirmation(before, {
          title: `把任务交接给「${target.name}」？`,
          detail: handoffNote ? `${task.title}\n\n交接说明：${handoffNote}` : task.title,
          idempotencyKey: requestId,
          payload: {
            kind: "task_handoff",
            taskId,
            ...(task.taskNumber === undefined ? {} : { taskNumber: task.taskNumber }),
            taskTitle: task.title,
            fromAgentId,
            toAgentId: targetAgentId,
            sourceThreadId: task.club.sourceThreadId,
            ...(handoffNote === undefined ? {} : { handoffNote }),
            autoStart: shouldStart,
            requestId,
            callerRuntimeMode: before.caller.runtimeMode,
            callerInteractionMode: before.caller.interactionMode,
          },
        });
        return {
          status: "pending" as const,
          confirmId: queued.confirmId,
          ...(queued.deliveredToThreadId === undefined
            ? {}
            : { deliveredToThreadId: queued.deliveredToThreadId }),
          note: ASYNC_CONFIRM_NOTE,
          threadId: taskId,
          ...(task.taskNumber === undefined ? {} : { taskNumber: task.taskNumber }),
          title: task.title,
          previousAgentId: fromAgentId,
          agentId: targetAgentId,
          link: threadLinkFor(before.scope, taskId, task.title),
        };
      }
      const desktop = yield* Desktop.DesktopBrowserChannel;
      const result = yield* desktop.requestClubAction({
        kind: "handoff_dm_task",
        agentId: fromAgentId,
        targetAgentId,
      });
      if (result.status !== "approved") return yield* desktopUnavailable();
      const callerContext = yield* Effect.context<
        McpInvocationContext | ThreadManagement.ThreadManagementService
      >();
      const targetDm = yield* findClubDirectMessage(targetAgentId).pipe(
        Effect.map(({ existing }) => existing),
        Effect.orElseSucceed(() => undefined),
      );
      const targetModelSelection =
        target.modelSelection === null
          ? undefined
          : resolveClubAgentModelSelection(target.modelSelection, targetDm?.modelSelection);
      const changed = yield* handoffClubTaskThread(threads.dispatch, {
        commandId: CommandId.make(`club-mcp:handoff:${requestId}`),
        threadId: taskId,
        fromAgentId,
        toAgentId: targetAgentId,
        sourceThreadId: task.club.sourceThreadId,
        ...(targetModelSelection === undefined ? {} : { modelSelection: targetModelSelection }),
        authorize: requireActive.pipe(
          Effect.map((live) => live.runId === before.runId && live.agentId === before.agentId),
          Effect.orElseSucceed(() => false),
          Effect.provide(callerContext),
        ),
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "OrchestratorClubAgentBindingError"
            ? fail("invalid_request", error.message)
            : unavailable(),
        ),
      );
      if (!changed) return yield* fail("orchestration_error", "未读回交接结果，请查看当前负责人。");
      const trackingService = yield* ClubTaskTracking.ClubTaskTracking;
      const cleaned = yield* trackingService.cleanupTrackingsForHandoff({
        taskThreadId: taskId,
        fromAgentId,
      });
      const cleanedTrackings = cleaned.cancelledCount + cleaned.trimmedCount;
      let started = false;
      if (shouldStart) {
        const startCommandId = CommandId.make(`club-mcp:handoff-start:${requestId}`);
        const fromLabel = sourceAgent?.name ?? fromAgentId;
        const toLabel = target?.name ?? targetAgentId;
        const prompt = handoffNote
          ? `任务已由 ${fromLabel} 交接给 ${toLabel} 继续负责。\n\n交接说明：\n${handoffNote}`
          : `任务已由 ${fromLabel} 交接给 ${toLabel} 继续负责，请结合任务历史继续推进。`;
        const dispatchResult = yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: startCommandId,
            messageId: MessageId.make(startCommandId),
            threadId: taskId,
            text: prompt,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: before.caller.runtimeMode,
              interactionMode: before.caller.interactionMode,
            }),
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        started = dispatchResult;
      }
      return {
        status: "completed" as const,
        ...changed,
        threadId: taskId,
        ...(task.taskNumber === undefined ? {} : { taskNumber: task.taskNumber }),
        previousAgentId: fromAgentId,
        ...(shouldStart ? { started } : {}),
        ...(cleanedTrackings > 0 ? { cleanedTrackings } : {}),
        link: threadLinkFor(before.scope, taskId, changed.title),
      };
    }),
  ),
  club_dm_open: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      let targetAgentId = input.agentId ?? before.agentId;
      if (input.agentId === undefined && input.agent !== undefined) {
        const settings = yield* Settings.ServerSettingsService;
        const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        const matched = resolveLocalOwnedAgent(clubAgents, input.agent);
        if (!matched.ok) {
          return yield* fail(
            "invalid_request",
            matched.reason === "agent_ambiguous"
              ? `找到多位同名本机 Agent「${input.agent}」，请改传 agentId。`
              : `本机找不到名为「${input.agent}」的 Agent。`,
          );
        }
        targetAgentId = matched.id;
      }
      if (targetAgentId !== before.agentId) {
        const desktop = yield* Desktop.DesktopBrowserChannel;
        const result = yield* desktop.requestClubAction({
          kind: "open_dm",
          agentId: before.agentId,
          targetAgentId,
        });
        if (result.status !== "approved") return yield* desktopUnavailable();
      }
      const live = yield* requireActive;
      if (live.runId !== before.runId || live.agentId !== before.agentId) {
        return yield* fail("parent_not_active", "发起私聊的 Agent 运行已变更，请重试。");
      }
      const result = yield* openClubDirectMessage(targetAgentId);
      return { ...result, link: threadLinkFor(live.scope, result.threadId, result.title) };
    }),
  ),
  club_memory_read: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const { agentId, runId, scope } = yield* requireActive;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const memories = yield* ClubMemories.ClubMemories;
      const records = yield* threads
        .getThreadRecords(scope.thread!.threadId, ["runs", "messages"], {
          runIds: [runId],
          messageRoles: ["user"],
        })
        .pipe(Effect.mapError(unavailable));
      const run = records.runs.find(({ id }) => id === runId);
      const source = records.messages.find(({ id }) => id === run?.userMessageId);
      const provenance = source?.context?.clubMemoryInput;
      const ownerId = memories.ownerScope();
      const hub = McpToolAccess.isClubHubSession(records.thread);
      const memory =
        input.scope === "agent"
          ? memories.agent(agentId)
          : input.scope === "room" && hub && provenance?.notebookRoomId
            ? memories.fetchNotebook(provenance.notebookRoomId)
            : input.scope === "owner" && ownerId && provenance?.ownerScopeId === ownerId
              ? memories.read("owner", ownerId)
              : undefined;
      if (memory === undefined) return yield* fail("capability_denied", "当前对话无法访问这份记忆");
      const { content } = yield* memory.pipe(
        Effect.mapError((error) =>
          fail(error.code === "forbidden" ? "capability_denied" : "invalid_request", error.message),
        ),
      );
      const result = readClubMemorySection(content, input.section, input.offset ?? 0);
      if (result === null)
        return yield* fail("invalid_request", "找不到唯一的小节，或读取位置无效");
      return result;
    }),
  ),
  club_outreach: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      const isOwnDm =
        before.caller.club?.kind === "dm" && !McpToolAccess.isClubHubSession(before.caller);
      const outreach = yield* ClubOutreach.ClubOutreach;
      const toFailure = (error: ClubOutreach.ClubOutreachError) =>
        fail("orchestration_error", error.message);

      if (input.action === "start") {
        yield* requireDirectTrigger(before, "仅允许在 Owner 本人直接要求时发起外派。");
        if (
          !isOwnDm &&
          (input.personId !== undefined ||
            input.targetKind === "person" ||
            input.targetKind === "own_agent")
        ) {
          return yield* fail(
            "capability_denied",
            "群聊或任务会话仅支持向他人 Agent（other_agent）发起跨 Owner 外派，私聊同事或自有 Agent 请回到私聊发起。",
          );
        }
        const settings = yield* Settings.ServerSettingsService;
        const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));

        const actorQuery = input.to ?? input.person;
        const explicitId = input.targetId ?? input.personId;
        const explicitKind: UnifiedActorKind | undefined = !isOwnDm
          ? "other_agent"
          : (input.targetKind ?? (input.personId !== undefined ? "person" : undefined));

        const unified = yield* resolveUnifiedActorForClub({
          agentId: before.agentId,
          callerKind: before.caller.club?.kind,
          clubAgents,
          query: actorQuery,
          explicitKind,
          explicitId,
          resolvePersonProfile: true,
        });
        const maybeOwnAgentCandidate =
          explicitKind === "own_agent" ||
          (unified.ok && unified.match.targetKind === "own_agent") ||
          (!unified.ok &&
            [...unified.candidates, ...unified.suggestions].some(
              (item) => item.targetKind === "own_agent",
            ));
        const precheckRuntime = maybeOwnAgentCandidate
          ? undefined
          : yield* outreach.agentRuntime(before.agentId);
        if (!maybeOwnAgentCandidate && !precheckRuntime) {
          return yield* fail(
            "capability_denied",
            `当前机器或运行程序暂不支持跨 Owner 外派：需要 macOS，且当前 Agent 的运行程序（支持 ${OUTREACH_SUPPORTED_RUNTIME_NAMES.join("、")}）已通过外派沙箱自检。`,
          );
        }
        if (!unified.ok) {
          const compatReason =
            input.to === undefined &&
            input.person !== undefined &&
            unified.candidates.every((item) => item.targetKind === "person")
              ? unified.reason === "target_ambiguous"
                ? ("person_ambiguous" as const)
                : ("person_not_found" as const)
              : unified.reason;
          return {
            status: "needs_confirmation" as const,
            reason: compatReason,
            message: unified.message,
            suggestions: unified.suggestions,
            candidates: unified.candidates,
          };
        }

        const isOwnAgent = unified.match.targetKind === "own_agent";
        if (unified.match.targetKind === "own_agent" && unified.match.agentId === before.agentId) {
          return yield* fail("invalid_request", "不能向自己发起外派讨论。");
        }
        if (unified.match.targetKind === "other_agent" && !unified.match.agent.mentionable) {
          return yield* fail(
            "capability_denied",
            `「${unified.match.agent.name}」尚未开放跨 Owner 协同，无法发起外派。`,
          );
        }

        // 同 Owner 自有 Agent 外派不依赖 macOS 无工具沙箱；跨 Owner（同事 / 他人 Agent）仍需发起方外派沙箱自检。
        const runtime = isOwnAgent
          ? undefined
          : (precheckRuntime ?? (yield* outreach.agentRuntime(before.agentId)));
        if (!isOwnAgent && !runtime) {
          return yield* fail(
            "capability_denied",
            `当前机器或运行程序暂不支持跨 Owner 外派：需要 macOS，且当前 Agent 的运行程序（支持 ${OUTREACH_SUPPORTED_RUNTIME_NAMES.join("、")}）已通过外派沙箱自检。`,
          );
        }

        const effortOption = runtime?.recipe.lowEffort[0];
        const effortOptionId = effortOption?.id;
        const lowEffort = typeof effortOption?.value === "string" ? effortOption.value : undefined;
        const snapshot = runtime ? yield* runtime.instance.snapshot.getSnapshot : undefined;

        const targetUserId =
          unified.match.targetKind === "person"
            ? unified.match.user.id
            : unified.match.targetKind === "own_agent"
              ? unified.match.agentId
              : unified.match.agent.ownerUserId;
        const targetAgentId =
          unified.match.targetKind === "own_agent"
            ? unified.match.agentId
            : unified.match.targetKind === "other_agent"
              ? unified.match.agent.id
              : undefined;
        const targetName =
          unified.match.targetKind === "person"
            ? unified.match.user.name
            : unified.match.agent.name;
        const targetAccount =
          unified.match.targetKind === "person" ? unified.match.user.account : undefined;
        const targetOwnerName =
          unified.match.targetKind === "other_agent" ? unified.match.ownerName : undefined;
        const currentModel = runtime?.modelSelection.model ?? before.caller.modelSelection.model;
        const instanceId = runtime?.instance.instanceId ?? before.caller.modelSelection.instanceId;

        const targetCandidates = unified.candidates.map((item) => ({
          targetKind: item.targetKind,
          userId: item.targetKind === "other_agent" ? (item.ownerUserId ?? item.id) : item.id,
          ...(item.targetKind === "person" ? {} : { agentId: item.id }),
          name: item.name,
          ...(item.account ? { account: item.account } : {}),
          ...(item.ownerName ? { ownerName: item.ownerName } : {}),
        }));
        const form = buildOutreachForm({
          targetKind: unified.match.targetKind,
          targetUserId,
          ...(targetAgentId ? { targetAgentId } : {}),
          ...(targetOwnerName ? { targetOwnerName } : {}),
          targetName,
          ...(targetAccount ? { targetAccount } : {}),
          ...(targetCandidates.length > 0 ? { targetCandidates } : {}),
          goal: input.goal,
          openingText: input.openingText,
          maxTurns: input.maxTurns,
          ttlMinutes: input.ttlMinutes,
          models: snapshot
            ? outreachModelChoices(snapshot.models ?? [], effortOptionId ?? "")
            : [{ id: currentModel, label: currentModel }],
          currentModel,
          lowEffort,
        });

        yield* authorizeClubRun(before).pipe(Effect.asVoid);
        const targetKey = targetAgentId ?? targetUserId;
        const idempotencyKey = yield* requestIdFor(before.runId, [
          "outreach-start",
          input.clientRequestId ?? null,
          input.clientRequestId
            ? null
            : encodeJson([unified.match.targetKind, targetKey, input.goal, input.openingText]),
        ]);
        const originDmThreadId = isOwnDm
          ? before.caller.id
          : yield* resolveOriginDmThreadId(before.agentId);
        const queued = yield* enqueueClubConfirmation(before, {
          title: `派我去和 ${targetName} 沟通？`,
          detail: input.goal,
          idempotencyKey,
          payload: {
            kind: "outreach_start",
            agentId: before.agentId,
            dmThreadId: originDmThreadId,
            instanceId,
            ...(effortOptionId === undefined ? {} : { effortOptionId }),
            ...(lowEffort === undefined ? {} : { lowEffort }),
            form,
          },
        });
        return {
          status: "pending" as const,
          confirmId: queued.confirmId,
          ...(queued.deliveredToThreadId === undefined
            ? {}
            : { deliveredToThreadId: queued.deliveredToThreadId }),
          note: "已弹出外派确认卡，Owner 可在卡片上修改对象、目标、开场白、轮次、时限和模型；确认后才会发出。请简短告诉 Owner 去确认卡核对，不要复述整张卡。",
        };
      }

      const verb = input.action === "update" ? "调整" : "结束";
      yield* requireDirectTrigger(before, `仅允许在 Owner 本人直接要求时${verb}外派私聊。`);
      if (
        input.action === "update" &&
        input.goal === undefined &&
        input.maxTurns === undefined &&
        input.ttlMinutes === undefined
      ) {
        return yield* fail(
          "invalid_request",
          "请至少提供一个要调整的项（goal、maxTurns 或 ttlMinutes）。",
        );
      }

      const open = (yield* outreach.list.pipe(Effect.catch(toFailure))).filter(
        (item) =>
          item.agentId === before.agentId &&
          (isOwnDm ||
            (item.targetKind === "agent" &&
              item.ownerUserId !== "local-owner" &&
              !item.id.startsWith("local-"))) &&
          (item.state === "active" ||
            (input.action === "stop" && item.state === "pending_approval")),
      );
      const chosen =
        input.outreachId === undefined
          ? open.length === 1
            ? open[0]
            : undefined
          : open.find((item) => item.id === input.outreachId);
      if (!chosen) {
        const listed = yield* Effect.forEach(open, (item) =>
          before.threads.getThreadShell(ClubOutreach.clubOutreachThreadId(item.id)).pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((task) => ({
              outreachId: item.id,
              target:
                (task?.club?.kind === "task" ? task.club.outreach?.targetName : undefined) ??
                item.targetUserId,
              goal: item.goal,
              usedTurns: item.usedTurns,
              maxTurns: item.maxTurns,
              expiresAt: item.expiresAt,
            })),
          ),
        );
        return {
          status: "needs_confirmation" as const,
          message:
            open.length === 0
              ? "你当前没有进行中的外派私聊。"
              : input.outreachId === undefined
                ? `有多场进行中的外派私聊，请先问 Owner 要${verb}哪一场，再带上 outreachId 重试。`
                : "没有找到这场进行中的外派私聊，请从列表里选择。",
          outreaches: listed,
        };
      }

      yield* authorizeClubRun(before).pipe(Effect.asVoid);
      if (input.action === "update") {
        const ttlMs = input.ttlMinutes !== undefined ? input.ttlMinutes * 60_000 : undefined;
        const updated = yield* outreach
          .update(chosen.id, {
            ...(input.goal !== undefined ? { goal: input.goal } : {}),
            ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
            ...(ttlMs !== undefined ? { ttlMs } : {}),
          })
          .pipe(Effect.catch(toFailure));
        return {
          status: "updated" as const,
          outreachId: updated.id,
          goal: updated.goal,
          usedTurns: updated.usedTurns,
          maxTurns: updated.maxTurns,
          expiresAt: updated.expiresAt,
        };
      }

      const terminated = yield* outreach.terminate(chosen.id).pipe(Effect.catch(toFailure));
      return { status: "terminated" as const, outreachId: terminated.id };
    }),
  ),
  club_custody: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const before = yield* requireActive;
      if (before.caller.club?.kind !== "dm" || McpToolAccess.isClubHubSession(before.caller)) {
        return yield* fail("capability_denied", "托管值守只能在 Owner 与自己 Agent 的私聊里操作。");
      }
      const outreach = yield* ClubOutreach.ClubOutreach;
      const toFailure = (error: ClubOutreach.ClubOutreachError) =>
        fail("orchestration_error", error.message);

      if (input.action === "status") {
        const current = yield* outreach.readCustody.pipe(Effect.catch(toFailure));
        if (!current || !current.active) {
          return { status: "inactive" as const };
        }
        return {
          status: "active" as const,
          agentId: current.agentId,
          agentName: current.agentName,
          greeting: current.greeting,
          expiresAt: current.expiresAt,
          activeSessionCount: current.activeSessionCount,
        };
      }

      if (input.action === "stop") {
        yield* requireDirectTrigger(before, "仅允许在 Owner 本人直接要求时结束托管值守。");
        yield* authorizeClubRun(before).pipe(Effect.asVoid);
        yield* outreach.stopCustody.pipe(Effect.catch(toFailure));
        return { status: "stopped" as const };
      }

      yield* requireDirectTrigger(before, "仅允许在 Owner 本人直接要求时开启托管值守。");
      const runtime = yield* outreach.agentRuntime(before.agentId);
      if (!runtime) {
        return yield* fail("orchestration_error", "当前管家所在运行程序暂不支持托管值守沙箱。");
      }
      const settings = yield* Settings.ServerSettingsService;
      const { clubAgents } = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const agentName = clubAgents[before.agentId]?.name ?? "管家";
      const durationMinutes = input.durationMinutes ?? 120;
      const defaultGreeting =
        durationMinutes === 0
          ? "当前暂时忙碌，急事请留重点，我先帮你记下并转达。"
          : durationMinutes >= 60 && durationMinutes % 60 === 0
            ? `正在忙碌，预计 ${durationMinutes / 60} 小时后回来，急事请留重点。`
            : `正在忙碌，预计 ${durationMinutes} 分钟后回来，急事请留重点。`;
      const greeting = input.greeting?.trim() || defaultGreeting;
      const form = {
        agentId: before.agentId,
        agentName,
        greeting,
        durationMinutes,
        durationOptions: [60, 120, 0],
      };
      const idempotencyKey = yield* requestIdFor(before.runId, [
        "custody-start",
        input.clientRequestId ?? null,
        input.clientRequestId ? null : encodeJson([before.agentId, durationMinutes, greeting]),
      ]);
      const queued = yield* enqueueClubConfirmation(before, {
        title: "托管值守",
        detail: greeting,
        idempotencyKey,
        payload: {
          kind: "custody_start",
          agentId: before.agentId,
          dmThreadId: before.caller.id,
          form,
        },
      });
      return {
        status: "pending" as const,
        confirmId: queued.confirmId,
        ...(queued.deliveredToThreadId === undefined
          ? {}
          : { deliveredToThreadId: queued.deliveredToThreadId }),
        note: "已弹出托管值守确认卡，Owner 确认时长和对外说明后立即生效。不要复述整张卡。",
      };
    }),
  ),
  club_memory_learn: McpToolAccess.actsAsClubCaller((input) =>
    Effect.gen(function* () {
      const { scope } = yield* requireActive;
      const learnRequests = yield* ClubLearnRequests.ClubLearnRequests;
      return yield* learnRequests.propose(scope, input);
    }),
  ),
});

const formatUnifiedCandidateLabel = (candidate: UnifiedActorCandidate): string => {
  if (candidate.targetKind === "own_agent") return `${candidate.name}（我的 Agent）`;
  if (candidate.targetKind === "other_agent") {
    return candidate.ownerName
      ? `${candidate.name}（${candidate.ownerName}的 Agent）`
      : `${candidate.name}（他人 Agent）`;
  }
  return candidate.account ? `${candidate.name}（${candidate.account}）` : candidate.name;
};

/** 统一跨「自有 Agent / 同事 / 他人 Agent」寻址（Hub 不可用时仍保留本机自有 Agent 寻址）。 */
const resolveUnifiedActorForClub = Effect.fn("ClubMcp.resolveUnifiedActorForClub")(
  function* (args: {
    readonly agentId: string;
    readonly callerKind: string | undefined;
    readonly clubAgents: Readonly<Record<string, ClubAgent>>;
    readonly query?: string | undefined;
    readonly explicitKind?: UnifiedActorKind | undefined;
    readonly explicitId?: string | undefined;
    readonly resolvePersonProfile?: boolean;
    readonly skipHub?: boolean | undefined;
  }) {
    const {
      agentId,
      callerKind,
      clubAgents,
      query,
      explicitKind,
      explicitId,
      skipHub = false,
    } = args;
    const excludeOwnAgentId = callerKind === "dm" ? agentId : undefined;

    if (explicitId !== undefined) {
      if (
        explicitKind === "own_agent" ||
        (explicitKind === undefined && Object.hasOwn(clubAgents, explicitId))
      ) {
        const own = Object.hasOwn(clubAgents, explicitId) ? clubAgents[explicitId] : undefined;
        if (own) {
          return {
            ok: true as const,
            match: {
              targetKind: "own_agent" as const,
              agentId: explicitId,
              agent: own,
            } satisfies UnifiedActorMatch,
            candidates: [] as ReadonlyArray<UnifiedActorCandidate>,
          };
        }
        if (explicitKind === "own_agent") {
          return {
            ok: false as const,
            reason: "target_not_found" as const,
            message: `本机找不到 ID 为「${explicitId}」的自有 Agent。`,
            candidates: [] as ReadonlyArray<UnifiedActorCandidate>,
            suggestions: [] as ReadonlyArray<UnifiedActorCandidate>,
          };
        }
      }
      if (explicitKind === "other_agent") {
        const agentsRes = yield* hubRequest(
          { operation: "agents", input: { ...(query ? { q: query } : {}), limit: 100 } },
          agentId,
        ).pipe(
          Effect.flatMap(decodeHubAgents),
          Effect.orElseSucceed(() => ({ agents: [] })),
        );
        const localUsersRes = yield* hubRequest(
          { operation: "users", input: { limit: 100, source: "local" } },
          agentId,
        ).pipe(
          Effect.flatMap(decodeHubUsers),
          Effect.orElseSucceed(() => ({ users: [] })),
        );
        const found = agentsRes.agents.find(
          (item) => item.id === explicitId && !Object.hasOwn(clubAgents, item.id),
        );
        if (!found) {
          return {
            ok: false as const,
            reason: "target_not_found" as const,
            message: `未找到目标 Agent（${explicitId}）。`,
            candidates: [] as ReadonlyArray<UnifiedActorCandidate>,
            suggestions: [] as ReadonlyArray<UnifiedActorCandidate>,
          };
        }
        const ownerName = localUsersRes.users.find((u) => u.id === found.ownerUserId)?.name;
        return {
          ok: true as const,
          match: {
            targetKind: "other_agent" as const,
            agent: found,
            ...(ownerName ? { ownerName } : {}),
          } satisfies UnifiedActorMatch,
          candidates: [] as ReadonlyArray<UnifiedActorCandidate>,
        };
      }
      // 直发只需要 ID。外派确认卡的姓名和账号必须来自该 ID 对应的资料。
      const users = (q: string, limit: number) =>
        hubRequest({ operation: "users", input: { q, limit, source: "directory" } }, agentId).pipe(
          Effect.flatMap(decodeHubUsers),
          Effect.map((result) => result.users),
          Effect.orElseSucceed(() => []),
        );
      const profile =
        args.resolvePersonProfile && !skipHub
          ? (yield* users(explicitId, 1)).find((user) => user.id === explicitId)
          : undefined;
      // 旧调用在重名选择后还会带上原查询。只按已核实的姓名补齐可切换的候选。
      const siblings =
        profile && query !== undefined && query === profile.name
          ? yield* users(profile.name, 50)
          : [];
      return {
        ok: true as const,
        match: {
          targetKind: "person" as const,
          user: profile ?? {
            id: explicitId,
            name: explicitId,
            account: "",
          },
        } as const,
        candidates: siblings
          .filter((user) => user.id !== explicitId && user.name === profile?.name)
          .map<UnifiedActorCandidate>((user) => ({
            targetKind: "person" as const,
            id: user.id,
            name: user.name,
            account: user.account,
          })),
      };
    }

    const trimmedQuery = query?.trim() ?? "";
    if (!trimmedQuery) {
      return {
        ok: false as const,
        reason: "target_not_found" as const,
        message: "请提供目标名称、账号或 ID。",
        candidates: [] as ReadonlyArray<UnifiedActorCandidate>,
        suggestions: [] as ReadonlyArray<UnifiedActorCandidate>,
      };
    }

    const [directoryResult, localResult, directoryAgentsResult] = skipHub
      ? [{ users: [] }, { users: [] }, { agents: [] }]
      : yield* Effect.all(
          [
            hubRequest(
              { operation: "users", input: { q: trimmedQuery, limit: 50, source: "directory" } },
              agentId,
            ).pipe(
              Effect.flatMap(decodeHubUsers),
              Effect.orElseSucceed(() => ({ users: [] })),
            ),
            hubRequest(
              { operation: "users", input: { limit: 100, source: "local" } },
              agentId,
            ).pipe(
              Effect.flatMap(decodeHubUsers),
              Effect.orElseSucceed(() => ({ users: [] })),
            ),
            hubRequest(
              { operation: "agents", input: { q: trimmedQuery, limit: 50 } },
              agentId,
            ).pipe(
              Effect.flatMap(decodeHubAgents),
              Effect.orElseSucceed(() => ({ agents: [] })),
            ),
          ],
          { concurrency: 3 },
        );

    // 同时补查一次全量可见 Agent（仅当带「XX的YY」限定词且按全串搜不到时兜底）。
    const allAgents =
      !skipHub && directoryAgentsResult.agents.length === 0 && trimmedQuery.includes("的")
        ? (yield* hubRequest({ operation: "agents", input: { limit: 100 } }, agentId).pipe(
            Effect.flatMap(decodeHubAgents),
            Effect.orElseSucceed(() => ({ agents: [] })),
          )).agents
        : directoryAgentsResult.agents;

    const memoriesOpt = yield* Effect.serviceOption(ClubMemories.ClubMemories);
    const selfOwnerUserId = Option.isSome(memoriesOpt) ? memoriesOpt.value.ownerScope() : undefined;

    const resolved = resolveUnifiedActorTarget({
      query: trimmedQuery,
      ownAgents: clubAgents,
      excludeOwnAgentId,
      ...(selfOwnerUserId ? { selfOwnerUserId } : {}),
      ...(explicitKind ? { explicitKind } : {}),
      directoryUsers: directoryResult.users,
      localUsers: localResult.users,
      directoryAgents: allAgents,
    });

    if (resolved.ok) {
      return {
        ok: true as const,
        match: resolved.match,
        candidates: [] as ReadonlyArray<UnifiedActorCandidate>,
      };
    }

    const top = resolved.suggestions[0];
    const message =
      resolved.reason === "target_ambiguous"
        ? `找到多个叫「${trimmedQuery}」的对象（${resolved.candidates.map(formatUnifiedCandidateLabel).join("、")}），未发送，请先向用户确认具体要联系哪一位。`
        : top
          ? `未精确匹配到「${trimmedQuery}」，最相近的是「${formatUnifiedCandidateLabel(top)}」，未发送，请先向用户确认后再发。`
          : `未找到「${trimmedQuery}」，未发送，请向用户确认准确名称或账号。`;
    return {
      ok: false as const,
      reason: resolved.reason,
      message,
      candidates: resolved.candidates,
      suggestions: resolved.suggestions,
    };
  },
);

const requestIdFor = (sourceId: string, parts: ReadonlyArray<string | null>) =>
  clubRequestId(sourceId, parts).pipe(Effect.mapError(unavailable));
