import { extractClubHubTaskRoomId } from "@t3tools/shared/clubHubTask";
import type { DesktopBrowserChannel } from "../preview/DesktopBrowserChannel.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { formatClubHubTaskCode } from "@t3tools/shared/clubTaskCode";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import {
  HubTaskIndexResult,
  type HubRoom,
  type RunId,
  type EnvironmentId,
  type OrchestratorMcpCreatedThread,
  type ClubAgent,
  CommandId,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";

export interface ClubDmTaskScope {
  readonly sourceThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly agentId: string;
}

type ClubThread = Pick<
  OrchestrationV2AppThread,
  "club" | "linkOrigin" | "lineage" | "archivedAt" | "deletedAt" | "projectId"
>;

export const isLocalClubDmOrigin = (
  source: OrchestrationV2ThreadShell | null,
  agentId: string,
  agents?: Readonly<Record<string, ClubAgent>>,
) =>
  (source?.club?.kind === "dm" || source?.club?.kind === "group") &&
  source.club.agentId !== undefined &&
  (agents !== undefined
    ? Object.hasOwn(agents, source.club.agentId)
    : source.club.agentId === agentId) &&
  source.archivedAt === null &&
  source.deletedAt === null &&
  source.linkOrigin === undefined &&
  !source.id.startsWith("club-hub:");

export const matchesClubDmTaskIdentity = (
  thread: Pick<ClubThread, "club" | "projectId">,
  scope: ClubDmTaskScope,
) =>
  thread.club?.kind === "task" &&
  thread.club.sourceThreadId === scope.sourceThreadId &&
  thread.club.agentId === scope.agentId &&
  thread.projectId === scope.projectId;

export const matchesClubAgentTask = (thread: ClubThread, agentId: string) =>
  thread.club?.kind === "task" &&
  thread.club.agentId === agentId &&
  thread.deletedAt === null &&
  thread.linkOrigin === undefined &&
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.lineage.sideChat !== true;

export const matchesClubDmTask = (thread: ClubThread, scope: ClubDmTaskScope) =>
  matchesClubDmTaskIdentity(thread, scope) &&
  matchesClubAgentTask(thread, scope.agentId) &&
  thread.archivedAt === null;

type ThreadShellReader<E = unknown> = (
  threadId: ThreadId,
) => Effect.Effect<OrchestrationV2ThreadShell | null, E>;

type ClubScopeThread = Pick<
  OrchestrationV2AppThread,
  | "id"
  | "projectId"
  | "club"
  | "linkOrigin"
  | "deletedAt"
  | "archivedAt"
  | "delegatedFrom"
  | "lineage"
>;

export const findClubDmTaskScope = Effect.fn("ClubDmTaskScope.find")(function* <E>(
  caller: Pick<OrchestrationV2AppThread, "id" | "projectId" | "club">,
  agentId: string,
  getThreadShell: ThreadShellReader<E>,
  agents?: Readonly<Record<string, ClubAgent>>,
) {
  if (caller.club?.kind === "dm" || caller.club?.kind === "group") {
    return {
      sourceThreadId: caller.id,
      projectId: caller.projectId,
      agentId,
    } satisfies ClubDmTaskScope;
  }
  const sourceThreadId =
    caller.club?.kind === "task" &&
    caller.club.hubRoomId === undefined &&
    !caller.id.startsWith("club-hub:")
      ? caller.club.sourceThreadId
      : undefined;
  if (sourceThreadId !== undefined) {
    const source = yield* getThreadShell(sourceThreadId);
    if (isLocalClubDmOrigin(source, agentId, agents)) {
      return { sourceThreadId, projectId: caller.projectId, agentId } satisfies ClubDmTaskScope;
    }
  }
  return undefined;
});

const normalizeTaskTitle = (title: string) => title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

/** 同目标任务判定：标题归一化后相同，或较短一方（至少 4 个字符）完整包含于另一方。 */
export const clubTaskTitlesMatch = (left: string, right: string) => {
  const a = normalizeTaskTitle(left);
  const b = normalizeTaskTitle(right);
  if (a.length === 0 || b.length === 0) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 4 && longer.includes(shorter);
};

/** 本机自有 Agent 的私聊任务：直接源自当前私聊（含切换默认项目前所建），或经本机自有 Agent 私聊交接而来（含跨项目交接）。 */
export const matchesLocalClubDmTask = Effect.fn("ClubDmTaskScope.matchesLocalDmTask")(function* <E>(
  thread: Pick<OrchestrationV2AppThread, "id"> & ClubThread,
  scope: ClubDmTaskScope,
  agents: Readonly<Record<string, ClubAgent>>,
  getThreadShell: ThreadShellReader<E>,
) {
  if (matchesClubDmTask(thread, scope)) return true;
  if (
    !Object.hasOwn(agents, scope.agentId) ||
    !matchesClubAgentTask(thread, scope.agentId) ||
    thread.archivedAt !== null ||
    thread.club?.kind !== "task" ||
    thread.club.hubRoomId !== undefined ||
    thread.club.sourceThreadId === undefined ||
    thread.id.startsWith("club-hub:")
  ) {
    return false;
  }
  const targetSource = yield* getThreadShell(thread.club.sourceThreadId);
  if (!isLocalClubDmOrigin(targetSource, scope.agentId, agents)) {
    return false;
  }
  if (
    thread.club.sourceThreadId === scope.sourceThreadId ||
    targetSource!.club!.agentId !== scope.agentId
  ) {
    return true;
  }
  const scopeSource = yield* getThreadShell(scope.sourceThreadId);
  return (
    isLocalClubDmOrigin(scopeSource, scope.agentId, agents) &&
    scopeSource!.club!.agentId !== scope.agentId
  );
});

/** 同 Owner 本机自有 Agent 之间自动跨会话传话/派活的最大跳数，防无限互发循环。 */
export const MAX_CLUB_CROSS_AGENT_HOPS = 6;

export const clubAgentHopCount = (context: OrchestrationMessageContext | undefined) =>
  context?.clubAgentInput?.hopCount ?? context?.clubCrossAgentSource?.hopCount ?? 0;

export const isLocalClubThreadEligible = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "club" | "linkOrigin" | "deletedAt" | "archivedAt" | "delegatedFrom" | "lineage"
  >,
) =>
  thread.linkOrigin === undefined &&
  thread.deletedAt === null &&
  thread.archivedAt === null &&
  !thread.id.startsWith("club-hub:") &&
  thread.delegatedFrom == null &&
  thread.lineage.sideChat !== true &&
  thread.lineage.relationshipToParent !== "subagent" &&
  !(thread.club?.kind === "task" && thread.club.hubRoomId !== undefined);

/** 调用方是本机同一 Owner 名下的自有 Agent 私聊或个人任务会话（排除 Hub、外链与子代理）。 */
export const isLocalClubOwnCaller = Effect.fn("ClubDmTaskScope.isLocalOwnCaller")(function* <E>(
  caller: ClubScopeThread,
  agents: Readonly<Record<string, ClubAgent>>,
  getThreadShell: ThreadShellReader<E>,
) {
  const callerId = caller.club?.agentId;
  if (
    !callerId ||
    !Object.hasOwn(agents, callerId) ||
    !isLocalClubThreadEligible(caller) ||
    (caller.club?.kind !== "dm" && caller.club?.kind !== "group" && caller.club?.kind !== "task")
  ) {
    return false;
  }
  const callerScope = yield* findClubDmTaskScope(caller, callerId, getThreadShell, agents);
  return callerScope !== undefined;
});

/** 两端均来自此服务的自有 Agent 名册，且任务可追溯到本机私聊。 */
export const canReachPeerProject = (
  caller: Pick<OrchestrationV2ThreadShell, "id" | "club" | "projectId">,
  target: Pick<OrchestrationV2ThreadShell, "club" | "projectId">,
) =>
  caller.projectId === target.projectId ||
  ((caller.club?.kind === "dm" || caller.club?.kind === "group") &&
    target.club?.kind === "task" &&
    target.club.zoomSourceThreadId === caller.id);
export const isLocalClubTaskPeer = Effect.fn("ClubDmTaskScope.localPeer")(function* <E>(
  caller: OrchestrationV2ThreadShell,
  target: OrchestrationV2ThreadShell,
  agents: Readonly<Record<string, ClubAgent>>,
  getThreadShell: ThreadShellReader<E>,
  options?: { readonly requireSameProject?: boolean },
) {
  const callerId = caller.club?.agentId;
  const targetId = target.club?.agentId;
  if (
    !callerId ||
    !targetId ||
    callerId === targetId ||
    !Object.hasOwn(agents, callerId) ||
    !Object.hasOwn(agents, targetId) ||
    (options?.requireSameProject === true && !canReachPeerProject(caller, target)) ||
    !isLocalClubThreadEligible(caller) ||
    !matchesClubAgentTask(target, targetId) ||
    target.delegatedFrom != null ||
    target.id.startsWith("club-hub:") ||
    (target.club?.kind === "task" && target.club.hubRoomId !== undefined)
  )
    return false;
  const callerScope = yield* findClubDmTaskScope(caller, callerId, getThreadShell, agents);
  const targetScope = yield* findClubDmTaskScope(target, targetId, getThreadShell, agents);
  return callerScope !== undefined && targetScope !== undefined;
});

const decodeHubTaskIndex = Schema.decodeUnknownEffect(HubTaskIndexResult);
export const readHubTaskIndex = Effect.fn("ClubDmTaskScope.readHubTaskIndex")(function* (
  desktop: DesktopBrowserChannel["Service"] | undefined,
  agentId: string | undefined,
) {
  if (!desktop || !agentId) return undefined;
  const result = yield* desktop.requestClubAction(
    { kind: "hub", agentId, request: { operation: "task_index" } },
    { timeout: "3 seconds" },
  );
  return result.status === "hub_result"
    ? yield* decodeHubTaskIndex(result.data).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
});

// 仅用于读取和跟踪。群成员身份不等于任务归属，索引暂不可用时跟踪器应稍后复查。
export const canObserveClubTaskPeer = Effect.fn("ClubDmTaskScope.observePeer")(function* <E>(
  caller: OrchestrationV2ThreadShell,
  target: OrchestrationV2ThreadShell,
  agents: Readonly<Record<string, ClubAgent>>,
  getThreadShell: ThreadShellReader<E>,
  readIndex: Effect.Effect<HubTaskIndexResult | undefined>,
) {
  const roomId = extractClubHubTaskRoomId(target);
  if (roomId === null) return yield* isLocalClubTaskPeer(caller, target, agents, getThreadShell);
  const agentId = target.club?.agentId;
  if (
    !agentId ||
    !Object.hasOwn(agents, agentId) ||
    !matchesClubAgentTask(target, agentId) ||
    target.delegatedFrom != null ||
    target.id !== `club-hub:${roomId}:${agentId}` ||
    !(yield* isLocalClubOwnCaller(caller, agents, getThreadShell))
  )
    return false;
  const index = yield* readIndex;
  if (!index) return undefined;
  return index.rooms.some(
    (room) =>
      room.kind === "task" &&
      room.id === roomId &&
      room.ownerUserId === index.currentUserId &&
      room.assigneeAgentId === agentId,
  );
});

/** 目标是同 Owner 本机任意自有 Agent（自己或同伴）的活跃个人任务，可查看、跟进或纠偏。 */
export const matchesLocalClubOwnedTask = Effect.fn("ClubDmTaskScope.matchesLocalOwnedTask")(
  function* <E>(
    caller: ClubScopeThread,
    target: ClubScopeThread,
    agents: Readonly<Record<string, ClubAgent>>,
    getThreadShell: ThreadShellReader<E>,
  ) {
    if (caller.id === target.id || target.archivedAt !== null) return false;
    const targetId = target.club?.agentId;
    if (
      !targetId ||
      !Object.hasOwn(agents, targetId) ||
      !matchesClubAgentTask(target, targetId) ||
      target.delegatedFrom != null ||
      target.id.startsWith("club-hub:") ||
      (target.club?.kind === "task" && target.club.hubRoomId !== undefined)
    ) {
      return false;
    }
    if (!(yield* isLocalClubOwnCaller(caller, agents, getThreadShell))) return false;
    const targetScope = yield* findClubDmTaskScope(target, targetId, getThreadShell, agents);
    return targetScope !== undefined;
  },
);

/** 目标是同 Owner 本机另一位自有 Agent 的活跃私聊会话（不可发给自己当前所在私聊）。 */
export const isLocalClubOwnDirectMessage = Effect.fn("ClubDmTaskScope.isLocalOwnDm")(function* <E>(
  caller: ClubScopeThread,
  target: ClubScopeThread,
  agents: Readonly<Record<string, ClubAgent>>,
  getThreadShell: ThreadShellReader<E>,
) {
  if (caller.id === target.id) return false;
  const targetId = target.club?.agentId;
  if (
    target.club?.kind !== "dm" ||
    !targetId ||
    !Object.hasOwn(agents, targetId) ||
    !isLocalClubThreadEligible(target)
  ) {
    return false;
  }
  return yield* isLocalClubOwnCaller(caller, agents, getThreadShell);
});

export const buildClubCrossAgentSource = (input: {
  readonly caller: Pick<OrchestrationV2ThreadShell, "id" | "title" | "club" | "taskNumber">;
  readonly callerAgentId: string;
  readonly callerAgentName: string;
  readonly targetAgentId: string;
  readonly hopCount: number;
}): NonNullable<OrchestrationMessageContext["clubCrossAgentSource"]> => ({
  agentId: input.callerAgentId,
  name: input.callerAgentName,
  sourceThreadId: input.caller.id,
  sourceThreadKind: input.caller.club?.kind === "task" ? "task" : "dm",
  ...(input.caller.title.trim() ? { sourceTitle: input.caller.title.trim() } : {}),
  ...(input.caller.taskNumber === undefined ? {} : { sourceTaskNumber: input.caller.taskNumber }),
  hopCount: input.hopCount,
  ...(input.callerAgentId === input.targetAgentId ? { sameAgent: true } : {}),
});

/** 仅由服务端跨 Agent 派发路径提供，防止外部命令伪造 `clubCrossAgentSource` 或 `clubCrossAgentNotice`。 */
export const ClubCrossAgentDispatch = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
    }
  | undefined
>("t3/club/ClubCrossAgentDispatch", { defaultValue: () => undefined });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

export const clubRequestId = Effect.fn("ClubDmTaskScope.requestId")(function* (
  sourceId: string,
  parts: ReadonlyArray<string | null>,
) {
  const crypto = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(encodeJson([sourceId, ...parts]));
  return Hex.encode(yield* crypto.digest(Digest.sha256, bytes));
});

/** 在原生任务锁内复核调用授权和目标范围。 */
export const ClubDmTaskDispatchScope = Context.Reference<
  | (ClubDmTaskScope & {
      readonly relatedProjectIds?: readonly ProjectId[];
      readonly authorize: Effect.Effect<boolean>;
      readonly createdRecord?: {
        readonly parentThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
      };
      readonly initialDispatch?: {
        readonly commandId: CommandId;
        readonly threadId: ThreadId;
        readonly callerThreadId: ThreadId;
      };
    })
  | undefined
>("t3/club/ClubDmTaskDispatchScope", { defaultValue: () => undefined });

export type RemoteTask = OrchestratorMcpCreatedThread & { readonly taskNumber?: number };

// External tasks have no local target projection. Record the successful receipt on
// the initiating run, keyed by destination so a replay cannot append a second card.
export const recordExternalTask = Effect.fn("Club.recordExternalTask")(function* (
  threads: Pick<ThreadManagementServiceShape, "dispatch">,
  parentThreadId: ThreadId,
  parentRunId: RunId,
  result:
    | { readonly room: HubRoom }
    | {
        readonly environmentId: EnvironmentId;
        readonly thread: RemoteTask;
      },
) {
  if ("room" in result && result.room.kind !== "task") return;
  const receipt =
    "room" in result
      ? {
          targetThreadId: ThreadId.make(`hub:${result.room.id}`),
          targetRunId: null,
          targetTitle:
            [formatClubHubTaskCode(result.room), result.room.name].filter(Boolean).join(" ") ||
            result.room.id,
          externalTask: { kind: "group" as const, roomId: result.room.id },
        }
      : {
          targetThreadId: result.thread.threadId,
          targetRunId: result.thread.runId,
          targetTitle: result.thread.title,
          targetModel: result.thread.model,
          targetProviderInstanceId: result.thread.providerInstanceId,
          externalTask: {
            kind: "remote" as const,
            environmentId: result.environmentId,
            ...(result.thread.taskNumber === undefined
              ? {}
              : { taskNumber: result.thread.taskNumber }),
          },
        };
  const destination = "room" in result ? result.room.id : result.environmentId;
  yield* threads
    .dispatch({
      type: "thread.created.record",
      commandId: CommandId.make(
        `club-created:${parentThreadId}:${destination}:${receipt.targetThreadId}`,
      ),
      parentThreadId,
      parentRunId,
      parentNodeId: derive.rootNode({ runId: parentRunId }),
      ...receipt,
    })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to record an already created Club task", {
          parentThreadId,
          error,
        }),
      ),
    );
});
