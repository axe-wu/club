import { formatClubHubTaskDisplayCode } from "@t3tools/shared/clubTaskCode";
/**
 * Club 代办操作异步持久化确认卡：
 * 非 Owner 直发的敏感操作在服务端持久化待执行动作载荷并立即返回 pending，
 * 卡片脱离单次 MCP 调用存活、跨重启可恢复，并同步归口投递到发起/协调私聊；
 * Owner 在桌面、网页或移动端任一端确认后，由服务端直接幂等执行并同步更新所有关联卡片。
 */
// @effect-diagnostics nodeBuiltinImport:off -- 幂等键使用固定长度摘要。
import * as NodeCrypto from "node:crypto";
import {
  ClubConfirmRequestError,
  HubRoomResult,
  CommandId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type ClubAgent,
  type ClubConfirmRequestAnswerInput,
  type HubAddMemberInput,
  type OrchestrationV2ClubConfirmRequestAction,
  type OrchestrationV2ClubConfirmRequestBatchItem,
  type OrchestrationV2ClubConfirmRequestStatus,
  type OrchestrationV2ClubConfirmRequestSurface,
  type OrchestrationV2ClubCustodyForm,
  type OrchestrationV2ClubOutreachForm,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveClubAgentModelSelection } from "./ClubAgentMessage.ts";
import { findClubDirectMessage, makeCardDmOpener } from "./ClubDirectMessages.ts";
import {
  findClubDmTaskScope,
  recordExternalTask,
  isLocalClubTaskPeer,
  matchesLocalClubDmTask,
} from "./ClubDmTaskScope.ts";
import { handoffClubTaskThread } from "./ClubTaskHandoff.ts";
import * as ClubTaskTracking from "./ClubTaskTracking.ts";
import * as ClubLoadBalancer from "./ClubLoadBalancer.ts";
import * as ClubOutreach from "./outreach/ClubOutreach.ts";
import {
  applyOutreachValues,
  formatOutreachDurationZh,
  outreachFormModelSelection,
  outreachFormTtlMinutes,
} from "./outreach/OutreachForm.ts";

const DEFAULT_CONFIRM_TTL = Duration.hours(24);

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";

export interface ClubConfirmLocalTaskFinishItem {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly taskNumber?: number;
  readonly title: string;
  readonly ownerAgentId?: string;
  readonly ownerAgentName?: string;
  readonly peer: boolean;
  readonly alreadyCompleted: boolean;
  readonly currentStateLabel: string;
}

export type ClubConfirmActionPayload =
  | {
      readonly kind: "task_finish_local";
      readonly action: "complete" | "close";
      readonly callerAgentId: string;
      readonly callerThreadId: ThreadId;
      readonly callerRuntimeMode: RuntimeMode;
      readonly callerInteractionMode: ProviderInteractionMode;
      readonly items: ReadonlyArray<ClubConfirmLocalTaskFinishItem>;
    }
  | {
      readonly kind: "task_finish_group";
      readonly action: "complete" | "close";
      readonly agentId: string;
      readonly roomId: string;
      readonly taskNumber?: number;
      readonly title: string;
    }
  | {
      readonly kind: "task_handoff";
      readonly taskId: ThreadId;
      readonly taskNumber?: number;
      readonly taskTitle: string;
      readonly fromAgentId: string;
      readonly toAgentId: string;
      readonly sourceThreadId: ThreadId;
      readonly handoffNote?: string;
      readonly autoStart: boolean;
      readonly requestId: string;
      readonly callerRuntimeMode: RuntimeMode;
      readonly callerInteractionMode: ProviderInteractionMode;
    }
  | {
      readonly kind: "group_create";
      readonly agentId: string;
      readonly name: string;
      readonly description?: string;
      readonly visibility: "private" | "public";
      readonly members: ReadonlyArray<HubAddMemberInput>;
      readonly requestId: string;
    }
  | {
      readonly kind: "group_add_members";
      readonly agentId: string;
      readonly roomId: string;
      readonly groupLabel: string;
      readonly members: ReadonlyArray<HubAddMemberInput>;
    }
  | {
      readonly kind: "group_task_create";
      readonly agentId: string;
      readonly parentRoomId: string;
      readonly assigneeAgentId: string;
      readonly name: string;
      readonly body?: string;
      readonly sourceSeq?: number;
      readonly requestId: string;
    }
  | {
      readonly kind: "outreach_start";
      readonly agentId: string;
      readonly dmThreadId: ThreadId;
      readonly instanceId: string;
      /** The runtime's effort option id, such as `effort` or `reasoningEffort`. */
      readonly effortOptionId?: string;
      readonly lowEffort?: string;
      readonly form: OrchestrationV2ClubOutreachForm;
    }
  | {
      readonly kind: "custody_start";
      readonly agentId: string;
      readonly dmThreadId: ThreadId;
      readonly form: OrchestrationV2ClubCustodyForm;
    }
  | ClubLoadBalancer.ClubLoadBalanceClonePayload;

const outreachFormForPayload = (payload: ClubConfirmActionPayload | undefined) =>
  payload?.kind === "outreach_start" ? payload.form : undefined;

const custodyFormForPayload = (payload: ClubConfirmActionPayload | undefined) =>
  payload?.kind === "custody_start" ? payload.form : undefined;

export function confirmActionsForPayload(
  payload: ClubConfirmActionPayload | undefined,
  status: OrchestrationV2ClubConfirmRequestStatus,
): ReadonlyArray<OrchestrationV2ClubConfirmRequestAction> | undefined {
  if (payload?.kind !== "load_balance_clone_and_run") return undefined;
  if (status === "pending") {
    return [
      {
        id: "clone_and_run_remote",
        label: `克隆并在 ${payload.targetEnvironmentLabel} 运行`,
        variant: "primary",
      },
      {
        id: "run_local",
        label: "仍在本机运行",
        variant: "secondary",
      },
      {
        id: "lock_project_local",
        label: "此项目始终跑本机",
        variant: "muted",
      },
    ];
  }
  if (status === "failed") {
    return [
      {
        id: "run_local",
        label: "改在本机运行",
        variant: "primary",
      },
      {
        id: "lock_project_local",
        label: "此项目始终跑本机",
        variant: "muted",
      },
    ];
  }
  return undefined;
}

export interface ClubConfirmSourceMeta {
  readonly sourceThreadId: ThreadId;
  readonly sourceThreadTitle?: string;
  readonly sourceTaskNumber?: number;
  readonly sourceAgentId?: string;
  readonly sourceAgentName?: string;
}

export interface ClubConfirmEnqueueInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly agentId: string;
  readonly title: string;
  readonly detail: string;
  readonly idempotencyKey: string;
  readonly payload: ClubConfirmActionPayload;
  readonly batchItems?: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem>;
  readonly actions?: ReadonlyArray<OrchestrationV2ClubConfirmRequestAction>;
  readonly ttl?: Duration.Input;
}

export interface ClubConfirmEnqueueResult {
  readonly confirmId: string;
  readonly turnItemId: TurnItemId;
  readonly status: OrchestrationV2ClubConfirmRequestStatus;
  readonly deliveredToThreadId?: ThreadId;
  readonly merged?: boolean;
  readonly expiresAt: DateTime.Utc;
}

export interface ClubConfirmRequestsOptions {
  readonly defaultTtl?: Duration.Input;
}

export class ClubConfirmRequests extends Context.Service<
  ClubConfirmRequests,
  {
    /** 持久化待确认动作并发出异步确认卡，立即返回 pending（不阻塞 MCP 调用）。 */
    readonly enqueue: (
      input: ClubConfirmEnqueueInput,
    ) => Effect.Effect<ClubConfirmEnqueueResult, OrchestratorMcpFailure>;
    /** Owner 在桌面、网页或移动端点击确认/拒绝后，服务端直接执行并同步所有关联卡片。 */
    readonly answer: (
      input: ClubConfirmRequestAnswerInput & {
        readonly answeredFrom: OrchestrationV2ClubConfirmRequestSurface;
        readonly ownerAuthorized?: boolean;
      },
    ) => Effect.Effect<void, ClubConfirmRequestError>;
  }
>()("t3/club/ClubConfirmRequests") {}

interface ConfirmRequestRow {
  readonly confirm_id: string;
  readonly source_thread_id: string;
  readonly source_run_id: string;
  readonly source_agent_id: string;
  readonly action_kind: string;
  readonly idempotency_key: string;
  readonly title: string;
  readonly detail: string;
  readonly payload_json: string;
  readonly batch_items_json: string | null;
  readonly source_meta_json: string | null;
  readonly status: string;
  readonly answered_from: string | null;
  readonly result_summary: string | null;
  readonly failure: string | null;
  readonly expires_at: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ConfirmCardRow {
  readonly turn_item_id: string;
  readonly confirm_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly node_id: string | null;
  readonly is_primary: number;
}

const decodeCreatedRoom = Schema.decodeUnknownOption(HubRoomResult);
const decodeThreadIdArray = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ThreadId)));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export function formatLocalTaskFinishPresentation(
  action: "complete" | "close",
  items: ReadonlyArray<ClubConfirmLocalTaskFinishItem>,
): {
  readonly title: string;
  readonly detail: string;
  readonly batchItems: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem>;
} {
  const batchItems: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem> = items.map(
    (item) => ({
      threadId: item.threadId,
      ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
      title: item.title,
      ...(item.ownerAgentName === undefined ? {} : { agentName: item.ownerAgentName }),
      currentState: item.currentStateLabel,
      resultStatus: "pending" as const,
    }),
  );
  if (items.length === 1) {
    const single = items[0]!;
    const taskLabel = `任务 ${single.taskNumber === undefined ? single.title : `#${single.taskNumber}`}`;
    const detail =
      single.ownerAgentName === undefined
        ? `${taskLabel}（${single.currentStateLabel}）`
        : `${taskLabel}（负责 Agent：${single.ownerAgentName} · ${single.currentStateLabel}）`;
    const title =
      action === "close"
        ? `${single.alreadyCompleted ? "归档" : "废弃"}任务「${single.title}」？`
        : `验收任务「${single.title}」？`;
    return { title, detail, batchItems };
  }
  const title = `批量${action === "close" ? "废弃/归档" : "验收"} ${items.length} 个任务？`;
  const detail = items
    .map((item) => {
      const prefix = item.taskNumber === undefined ? "•" : `#${item.taskNumber}`;
      const owner = item.ownerAgentName ? ` · ${item.ownerAgentName}` : "";
      return `${prefix} ${item.title}（${item.currentStateLabel}${owner}）`;
    })
    .join("\n");
  return { title, detail, batchItems };
}

function parseJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return decodeUnknownJson(raw) as T;
  } catch {
    return undefined;
  }
}

function toStatus(value: string): OrchestrationV2ClubConfirmRequestStatus {
  switch (value) {
    case "pending":
    case "executing":
    case "approved":
    case "executed":
    case "failed":
    case "declined":
    case "expired":
    case "cancelled":
      return value;
    default:
      return "cancelled";
  }
}

const make = Effect.fn("ClubConfirmRequests.make")(function* (
  options?: ClubConfirmRequestsOptions,
) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const desktopOption = yield* Effect.serviceOption(DesktopBrowserChannel.DesktopBrowserChannel);
  const openCardDm = yield* makeCardDmOpener;
  const loadBalancerOption = yield* Effect.serviceOption(ClubLoadBalancer.ClubLoadBalancer);
  const outreachOption = yield* Effect.serviceOption(ClubOutreach.ClubOutreach);
  const trackingOption = yield* Effect.serviceOption(ClubTaskTracking.ClubTaskTracking);
  const enqueueLocks = yield* KeyedLock.make<string>();
  const answerLocks = yield* KeyedLock.make<string>();
  const defaultTtl = Duration.fromInputUnsafe(options?.defaultTtl ?? DEFAULT_CONFIRM_TTL);

  const readRecords = (threadId: ThreadId) =>
    threadManagement.getThreadRecords(threadId, ["runs", "turnItems"], {
      turnItemTypes: ["club_confirm_request"],
      messageRoles: [],
    });

  const recordCard = (input: {
    readonly commandSuffix: string;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly nodeId: NonNullable<OrchestrationV2TurnItem["nodeId"]> | null;
    readonly turnItemId: TurnItemId;
    readonly title: string;
    readonly detail: string;
    readonly confirmStatus: OrchestrationV2ClubConfirmRequestStatus;
    readonly answeredFrom?: OrchestrationV2ClubConfirmRequestSurface;
    readonly confirmId: string;
    readonly sourceMeta?: ClubConfirmSourceMeta;
    readonly batchItems?: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem>;
    readonly actions?: ReadonlyArray<OrchestrationV2ClubConfirmRequestAction>;
    readonly outreachForm?: OrchestrationV2ClubOutreachForm;
    readonly custodyForm?: OrchestrationV2ClubCustodyForm;
    readonly expiresAt: DateTime.Utc;
    readonly resultSummary?: string;
    readonly failure?: string;
  }) =>
    threadManagement.dispatch({
      type: "club_confirm_request.record",
      commandId: CommandId.make(`club-confirm:${input.turnItemId}:${input.commandSuffix}`),
      threadId: input.threadId,
      runId: input.runId,
      nodeId: input.nodeId,
      turnItemId: input.turnItemId,
      title: input.title,
      detail: input.detail,
      confirmStatus: input.confirmStatus,
      ...(input.answeredFrom === undefined ? {} : { answeredFrom: input.answeredFrom }),
      confirmId: input.confirmId,
      ...(input.sourceMeta === undefined
        ? {}
        : {
            sourceThreadId: input.sourceMeta.sourceThreadId,
            ...(input.sourceMeta.sourceThreadTitle === undefined
              ? {}
              : { sourceThreadTitle: input.sourceMeta.sourceThreadTitle }),
            ...(input.sourceMeta.sourceTaskNumber === undefined
              ? {}
              : { sourceTaskNumber: input.sourceMeta.sourceTaskNumber }),
            ...(input.sourceMeta.sourceAgentId === undefined
              ? {}
              : { sourceAgentId: input.sourceMeta.sourceAgentId }),
            ...(input.sourceMeta.sourceAgentName === undefined
              ? {}
              : { sourceAgentName: input.sourceMeta.sourceAgentName }),
          }),
      ...(input.batchItems === undefined ? {} : { batchItems: input.batchItems }),
      ...(input.actions === undefined ? {} : { actions: input.actions }),
      ...(input.outreachForm === undefined ? {} : { outreachForm: input.outreachForm }),
      ...(input.custodyForm === undefined ? {} : { custodyForm: input.custodyForm }),
      expiresAt: DateTime.formatIso(input.expiresAt),
      ...(input.resultSummary === undefined ? {} : { resultSummary: input.resultSummary }),
      ...(input.failure === undefined ? {} : { failure: input.failure }),
    });

  const syncAllCards = (input: {
    readonly cards: ReadonlyArray<ConfirmCardRow>;
    readonly commandSuffix: string;
    readonly title: string;
    readonly detail: string;
    readonly confirmStatus: OrchestrationV2ClubConfirmRequestStatus;
    readonly answeredFrom?: OrchestrationV2ClubConfirmRequestSurface | undefined;
    readonly confirmId: string;
    readonly sourceMeta?: ClubConfirmSourceMeta | undefined;
    readonly batchItems?: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem> | undefined;
    readonly actions?: ReadonlyArray<OrchestrationV2ClubConfirmRequestAction> | undefined;
    readonly outreachForm?: OrchestrationV2ClubOutreachForm | undefined;
    readonly custodyForm?: OrchestrationV2ClubCustodyForm | undefined;
    readonly expiresAt: DateTime.Utc;
    readonly resultSummary?: string | undefined;
    readonly failure?: string | undefined;
  }) =>
    Effect.forEach(
      input.cards,
      (card) =>
        recordCard({
          commandSuffix: input.commandSuffix,
          threadId: ThreadId.make(card.thread_id),
          runId: card.run_id === null ? null : RunId.make(card.run_id),
          nodeId: card.node_id === null ? null : (card.node_id as never),
          turnItemId: TurnItemId.make(card.turn_item_id),
          title: input.title,
          detail: input.detail,
          confirmStatus: input.confirmStatus,
          ...(input.answeredFrom === undefined ? {} : { answeredFrom: input.answeredFrom }),
          confirmId: input.confirmId,
          ...(input.sourceMeta === undefined ? {} : { sourceMeta: input.sourceMeta }),
          ...(input.batchItems === undefined ? {} : { batchItems: input.batchItems }),
          ...(input.actions === undefined ? {} : { actions: input.actions }),
          ...(input.outreachForm === undefined ? {} : { outreachForm: input.outreachForm }),
          ...(input.custodyForm === undefined ? {} : { custodyForm: input.custodyForm }),
          expiresAt: input.expiresAt,
          ...(input.resultSummary === undefined ? {} : { resultSummary: input.resultSummary }),
          ...(input.failure === undefined ? {} : { failure: input.failure }),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to sync Club confirm card copy", {
              confirmId: input.confirmId,
              threadId: card.thread_id,
              turnItemId: card.turn_item_id,
              error: errorMessage(error),
            }),
          ),
        ),
      { discard: true },
    );

  const findTrackingDmForTask = (taskThreadId: ThreadId) =>
    sql<{ readonly dm_thread_id: string; readonly task_thread_ids_json: string }>`
        SELECT dm_thread_id, task_thread_ids_json
        FROM club_task_trackings
        WHERE status IN ('active', 'waking', 'woken')
        ORDER BY updated_at DESC
        LIMIT 50
      `.pipe(
      Effect.map((rows) => {
        for (const row of rows) {
          try {
            const ids = decodeThreadIdArray(row.task_thread_ids_json);
            if (ids.includes(taskThreadId)) {
              return ThreadId.make(row.dm_thread_id);
            }
          } catch {
            // ignore malformed row
          }
        }
        return undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );

  const resolveAgentDmThreadId = Effect.fn("ClubConfirmRequests.resolveAgentDmThreadId")(function* (
    agentId: string,
  ) {
    const { existing } = yield* findClubDirectMessage(agentId).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
      Effect.orElseSucceed(() => ({ canonical: null, existing: undefined })),
    );
    if (existing) return existing.id;
    if (!openCardDm) {
      return undefined;
    }
    const opened = yield* openCardDm(agentId).pipe(Effect.orElseSucceed(() => undefined));
    return opened?.threadId;
  });

  const resolveValidDmThread = Effect.fn("ClubConfirmRequests.resolveValidDmThread")(function* (
    candidateId: ThreadId | undefined,
  ) {
    if (candidateId === undefined) return undefined;
    const shell = yield* threadManagement
      .getThreadShell(candidateId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell && shell.deletedAt === null && shell.club?.kind === "dm") {
      return shell.id;
    }
    return undefined;
  });

  /** 解析确认卡需要同步投递的目标会话（主卡 + 归口私聊/父任务镜像）。 */
  const resolveMirrorTargets = Effect.fn("ClubConfirmRequests.resolveMirrorTargets")(function* (
    sourceThread: Pick<OrchestrationV2ThreadShell, "id" | "title" | "club" | "taskNumber">,
    agentId: string,
  ) {
    const clubAgents = Option.isSome(settingsOption)
      ? yield* settingsOption.value.getSettings.pipe(
          Effect.map((s) => s.clubAgents),
          Effect.orElseSucceed(() => ({}) as Record<string, { readonly name: string }>),
        )
      : ({} as Record<string, { readonly name: string }>);
    const agentName = Object.hasOwn(clubAgents, agentId) ? clubAgents[agentId]?.name : undefined;
    const club = sourceThread.club;

    if (club?.kind === "dm") {
      return {
        mirrorThreadIds: [],
        sourceMeta: {
          sourceThreadId: sourceThread.id,
          sourceThreadTitle: sourceThread.title,
          sourceAgentId: agentId,
          ...(agentName === undefined ? {} : { sourceAgentName: agentName }),
        },
      };
    }

    const mirrors: Array<ThreadId> = [];
    const pushUnique = (id: ThreadId | undefined) => {
      if (id !== undefined && id !== sourceThread.id && !mirrors.includes(id)) {
        mirrors.push(id);
      }
    };

    let deliveredToThreadId: ThreadId | undefined;
    let displaySourceThread = sourceThread;

    if (club?.kind === "participant") {
      const parentTask = yield* threadManagement
        .getThreadShell(club.sourceThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (parentTask && parentTask.deletedAt === null) {
        displaySourceThread = parentTask;
        pushUnique(parentTask.id);
        // 移交后 parentTask.club.sourceThreadId 仍保留原发起 DM，优先路由到当前负责 Agent 的私聊。
        const parentOwnerDm = parentTask.club?.agentId
          ? yield* resolveAgentDmThreadId(parentTask.club.agentId)
          : undefined;
        const parentSourceDm =
          parentOwnerDm ??
          (parentTask.club?.kind === "task" && parentTask.club.sourceThreadId !== undefined
            ? yield* resolveValidDmThread(parentTask.club.sourceThreadId)
            : undefined);
        const trackingDm =
          parentSourceDm ??
          (yield* findTrackingDmForTask(parentTask.id).pipe(Effect.flatMap(resolveValidDmThread)));
        const fallbackDm = trackingDm ?? (yield* resolveAgentDmThreadId(agentId));
        if (fallbackDm !== undefined) {
          pushUnique(fallbackDm);
          deliveredToThreadId = fallbackDm;
        }
      } else {
        const dm = yield* resolveAgentDmThreadId(agentId);
        if (dm !== undefined) {
          pushUnique(dm);
          deliveredToThreadId = dm;
        }
      }
    } else if (club?.kind === "task" && club.hubRoomId === undefined) {
      // 移交后 club.sourceThreadId 仍保留原发起 DM，确认卡优先路由到当前负责 Agent 的私聊。
      const currentOwnerDm = yield* resolveAgentDmThreadId(agentId);
      const directSourceDm = currentOwnerDm ?? (yield* resolveValidDmThread(club.sourceThreadId));
      const trackingDm =
        directSourceDm ??
        (yield* findTrackingDmForTask(sourceThread.id).pipe(Effect.flatMap(resolveValidDmThread)));
      if (trackingDm !== undefined) {
        pushUnique(trackingDm);
        deliveredToThreadId = trackingDm;
      }
    } else {
      // Hub 群聊/群任务或其他后台会话：归口到对应 Agent 私聊。
      const dm = yield* resolveAgentDmThreadId(agentId);
      if (dm !== undefined) {
        pushUnique(dm);
        deliveredToThreadId = dm;
      }
    }

    const sourceMeta: ClubConfirmSourceMeta = {
      sourceThreadId: displaySourceThread.id,
      sourceThreadTitle: displaySourceThread.title,
      ...(displaySourceThread.taskNumber === undefined
        ? {}
        : { sourceTaskNumber: displaySourceThread.taskNumber }),
      sourceAgentId: agentId,
      ...(agentName === undefined ? {} : { sourceAgentName: agentName }),
    };

    return {
      mirrorThreadIds: mirrors,
      ...(deliveredToThreadId === undefined ? {} : { deliveredToThreadId }),
      sourceMeta,
    };
  });

  const loadCards = (confirmId: string) =>
    sql<ConfirmCardRow>`
        SELECT turn_item_id, confirm_id, thread_id, run_id, node_id, is_primary
        FROM club_confirm_request_cards
        WHERE confirm_id = ${confirmId}
        ORDER BY is_primary DESC, turn_item_id ASC
      `;

  const enqueue: ClubConfirmRequests["Service"]["enqueue"] = Effect.fn(
    "ClubConfirmRequests.enqueue",
  )(function* (input) {
    const failure = (message: string) =>
      new OrchestratorMcpFailure({ code: "orchestration_error", message });

    return yield* enqueueLocks.withLock(
      `${input.threadId}:${input.runId}`,
      Effect.gen(function* () {
        const initial = yield* readRecords(input.threadId).pipe(
          Effect.mapError((cause) => failure(`读取当前会话失败：${errorMessage(cause)}`)),
        );
        const run = initial.runs.find((candidate) => candidate.id === input.runId);
        if (
          run === undefined ||
          run.rootNodeId === null ||
          ThreadManagementService.isTerminalRunStatus(run.status)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "parent_not_active",
            message: "只能在正在执行的会话轮次里弹出确认卡。",
          });
        }

        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        // 1. 幂等键命中直接返回已有确认单，防止重放重复弹卡。
        const existingByKey = yield* sql<ConfirmRequestRow>`
            SELECT * FROM club_confirm_requests
            WHERE idempotency_key = ${input.idempotencyKey}
            LIMIT 1
          `.pipe(
          Effect.map((rows) => rows[0]),
          Effect.mapError((cause) => failure(`查询确认卡失败：${errorMessage(cause)}`)),
        );
        if (existingByKey !== undefined) {
          const cards = yield* loadCards(existingByKey.confirm_id).pipe(
            Effect.mapError((cause) => failure(`查询确认卡映射失败：${errorMessage(cause)}`)),
          );
          const primaryCard = cards.find((c) => c.is_primary === 1) ?? cards[0];
          const mirrorDmCard = cards.find(
            (c) => c.is_primary === 0 && c.thread_id !== existingByKey.source_thread_id,
          );
          return {
            confirmId: existingByKey.confirm_id,
            turnItemId: TurnItemId.make(
              primaryCard?.turn_item_id ?? `club-confirm:${existingByKey.confirm_id}`,
            ),
            status: toStatus(existingByKey.status),
            ...(mirrorDmCard ? { deliveredToThreadId: ThreadId.make(mirrorDmCard.thread_id) } : {}),
            expiresAt: DateTime.makeUnsafe(existingByKey.expires_at),
          };
        }

        // 2. 同轮次同动作类型的本地任务收尾自动合并为一张批量确认卡。
        if (input.payload.kind === "task_finish_local") {
          const incomingFinish = input.payload;
          const sameRunRows = yield* sql<ConfirmRequestRow>`
              SELECT * FROM club_confirm_requests
              WHERE source_thread_id = ${input.threadId}
                AND source_run_id = ${input.runId}
                AND action_kind = 'task_finish_local'
                AND status = 'pending'
              ORDER BY created_at DESC
              LIMIT 10
            `.pipe(
            Effect.mapError((cause) => failure(`查询同轮批量确认卡失败：${errorMessage(cause)}`)),
          );
          const mergeCandidate = sameRunRows.find((row) => {
            const parsed = parseJson<ClubConfirmActionPayload>(row.payload_json);
            return (
              parsed?.kind === "task_finish_local" &&
              parsed.action === incomingFinish.action &&
              DateTime.toEpochMillis(DateTime.makeUnsafe(row.expires_at)) >
                DateTime.toEpochMillis(now)
            );
          });
          if (mergeCandidate !== undefined) {
            const mergedResult = yield* answerLocks.withLock(
              mergeCandidate.confirm_id,
              Effect.gen(function* () {
                const [freshCandidate] = yield* sql<ConfirmRequestRow>`
                  SELECT * FROM club_confirm_requests
                  WHERE confirm_id = ${mergeCandidate.confirm_id}
                    AND status = 'pending'
                  LIMIT 1
                `.pipe(
                  Effect.mapError((cause) =>
                    failure(`读取待合并确认卡失败：${errorMessage(cause)}`),
                  ),
                );
                if (
                  freshCandidate === undefined ||
                  DateTime.toEpochMillis(DateTime.makeUnsafe(freshCandidate.expires_at)) <=
                    DateTime.toEpochMillis(now)
                ) {
                  return undefined;
                }
                const existingPayload = parseJson<
                  Extract<ClubConfirmActionPayload, { readonly kind: "task_finish_local" }>
                >(freshCandidate.payload_json);
                if (
                  existingPayload?.kind !== "task_finish_local" ||
                  existingPayload.action !== incomingFinish.action
                ) {
                  return undefined;
                }
                const mergedByThread = new Map<ThreadId, ClubConfirmLocalTaskFinishItem>();
                for (const item of existingPayload.items) {
                  mergedByThread.set(item.threadId, item);
                }
                for (const item of incomingFinish.items) {
                  mergedByThread.set(item.threadId, item);
                }
                const mergedItems = [...mergedByThread.values()];
                const nextPayload: ClubConfirmActionPayload = {
                  ...existingPayload,
                  items: mergedItems,
                };
                const presentation = formatLocalTaskFinishPresentation(
                  existingPayload.action,
                  mergedItems,
                );
                const expiresAt = DateTime.makeUnsafe(freshCandidate.expires_at);
                const sourceMeta = parseJson<ClubConfirmSourceMeta>(
                  freshCandidate.source_meta_json,
                );
                const updated = yield* sql<{ confirm_id: string }>`
                  UPDATE club_confirm_requests
                  SET title = ${presentation.title},
                      detail = ${presentation.detail},
                      payload_json = ${encodeUnknownJson(nextPayload)},
                      batch_items_json = ${encodeUnknownJson(presentation.batchItems)},
                      updated_at = ${nowIso}
                  WHERE confirm_id = ${freshCandidate.confirm_id}
                    AND status = 'pending'
                  RETURNING confirm_id
                `.pipe(
                  Effect.mapError((cause) => failure(`合并批量确认卡失败：${errorMessage(cause)}`)),
                );
                if (updated.length !== 1) return undefined;
                const cards = yield* loadCards(freshCandidate.confirm_id).pipe(
                  Effect.mapError((cause) => failure(`读取确认卡映射失败：${errorMessage(cause)}`)),
                );
                yield* syncAllCards({
                  cards,
                  commandSuffix: `merge:${shortHash(`${mergedItems.map((i) => i.threadId).join(",")}:${nowIso}`)}`,
                  title: presentation.title,
                  detail: presentation.detail,
                  confirmStatus: "pending",
                  confirmId: freshCandidate.confirm_id,
                  ...(sourceMeta === undefined ? {} : { sourceMeta }),
                  batchItems: presentation.batchItems,
                  expiresAt,
                });
                const primaryCard = cards.find((c) => c.is_primary === 1) ?? cards[0];
                const mirrorDmCard = cards.find(
                  (c) => c.is_primary === 0 && c.thread_id !== freshCandidate.source_thread_id,
                );
                return {
                  confirmId: freshCandidate.confirm_id,
                  turnItemId: TurnItemId.make(
                    primaryCard?.turn_item_id ?? `club-confirm:${freshCandidate.confirm_id}`,
                  ),
                  status: "pending" as const,
                  ...(mirrorDmCard
                    ? { deliveredToThreadId: ThreadId.make(mirrorDmCard.thread_id) }
                    : {}),
                  merged: true,
                  expiresAt,
                };
              }),
            );
            if (mergedResult !== undefined) return mergedResult;
          }
        }

        // 3. 创建新确认单，解析镜像投递目标（归口私聊 / 父任务），落库并派发卡片。
        const ttl = input.ttl === undefined ? defaultTtl : Duration.fromInputUnsafe(input.ttl);
        const expiresAt = DateTime.addDuration(now, ttl);
        const expiresAtIso = DateTime.formatIso(expiresAt);
        const confirmId = yield* random.uuidV4();
        const primaryTurnItemId = TurnItemId.make(`club-confirm:${confirmId}:primary`);
        const { mirrorThreadIds, deliveredToThreadId, sourceMeta } = yield* resolveMirrorTargets(
          initial.thread,
          input.agentId,
        );

        const cardsToCreate: Array<ConfirmCardRow> = [
          {
            turn_item_id: primaryTurnItemId,
            confirm_id: confirmId,
            thread_id: input.threadId,
            run_id: input.runId,
            node_id: run.rootNodeId,
            is_primary: 1,
          },
          ...mirrorThreadIds.map((mirrorThreadId, index) => ({
            turn_item_id: TurnItemId.make(`club-confirm:${confirmId}:mirror:${index}`),
            confirm_id: confirmId,
            thread_id: mirrorThreadId,
            run_id: null,
            node_id: null,
            is_primary: 0,
          })),
        ];

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                  INSERT INTO club_confirm_requests (
                    confirm_id, source_thread_id, source_run_id, source_agent_id,
                    action_kind, idempotency_key, title, detail,
                    payload_json, batch_items_json, source_meta_json,
                    status, expires_at, created_at, updated_at
                  ) VALUES (
                    ${confirmId}, ${input.threadId}, ${input.runId}, ${input.agentId},
                    ${input.payload.kind}, ${input.idempotencyKey}, ${input.title}, ${input.detail},
                    ${encodeUnknownJson(input.payload)},
                    ${input.batchItems === undefined ? null : encodeUnknownJson(input.batchItems)},
                    ${encodeUnknownJson(sourceMeta)},
                    'pending', ${expiresAtIso}, ${nowIso}, ${nowIso}
                  )
                `;
              for (const card of cardsToCreate) {
                yield* sql`
                    INSERT INTO club_confirm_request_cards (
                      turn_item_id, confirm_id, thread_id, run_id, node_id, is_primary
                    ) VALUES (
                      ${card.turn_item_id}, ${card.confirm_id}, ${card.thread_id},
                      ${card.run_id}, ${card.node_id}, ${card.is_primary}
                    )
                  `;
              }
            }),
          )
          .pipe(Effect.mapError((cause) => failure(`持久化确认卡失败：${errorMessage(cause)}`)));

        const pendingActions = input.actions ?? confirmActionsForPayload(input.payload, "pending");
        const outreachForm = outreachFormForPayload(input.payload);
        const custodyForm = custodyFormForPayload(input.payload);

        // 主卡写入失败必须报错；镜像卡容错记日志。
        yield* recordCard({
          commandSuffix: "pending",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: run.rootNodeId,
          turnItemId: primaryTurnItemId,
          title: input.title,
          detail: input.detail,
          confirmStatus: "pending",
          confirmId,
          sourceMeta,
          ...(input.batchItems === undefined ? {} : { batchItems: input.batchItems }),
          ...(pendingActions === undefined ? {} : { actions: pendingActions }),
          ...(outreachForm === undefined ? {} : { outreachForm }),
          ...(custodyForm === undefined ? {} : { custodyForm }),
          expiresAt,
        }).pipe(Effect.mapError((cause) => failure(`弹出确认卡失败：${errorMessage(cause)}`)));

        const mirrorCards = cardsToCreate.filter((card) => card.is_primary === 0);
        if (mirrorCards.length > 0) {
          yield* syncAllCards({
            cards: mirrorCards,
            commandSuffix: "pending",
            title: input.title,
            detail: input.detail,
            confirmStatus: "pending",
            confirmId,
            sourceMeta,
            ...(input.batchItems === undefined ? {} : { batchItems: input.batchItems }),
            ...(pendingActions === undefined ? {} : { actions: pendingActions }),
            ...(outreachForm === undefined ? {} : { outreachForm }),
            ...(custodyForm === undefined ? {} : { custodyForm }),
            expiresAt,
          });
        }

        return {
          confirmId,
          turnItemId: primaryTurnItemId,
          status: "pending" as const,
          ...(deliveredToThreadId === undefined ? {} : { deliveredToThreadId }),
          expiresAt,
        };
      }),
    );
  });

  const executeHubRequest = Effect.fn("ClubConfirmRequests.executeHubRequest")(function* (
    agentId: string,
    request: Extract<
      Parameters<DesktopBrowserChannel.DesktopBrowserChannel["Service"]["requestClubAction"]>[0],
      { readonly kind: "hub" }
    >["request"],
  ) {
    if (Option.isNone(desktopOption)) {
      return yield* Effect.fail("Club 桌面通道不可用，无法执行 Hub 操作。");
    }
    const result = yield* desktopOption.value
      .requestClubAction({ kind: "hub", agentId, request })
      .pipe(Effect.mapError((cause) => `调用 Hub 失败：${errorMessage(cause)}`));
    if (result.status === "hub_result") return result.data;
    if (result.status === "hub_error") {
      return yield* Effect.fail(
        result.message
          ? `Hub 拒绝或执行失败：${result.message}（HTTP ${result.httpStatus}）。`
          : `Hub 拒绝或执行失败（HTTP ${result.httpStatus}）。`,
      );
    }
    return yield* Effect.fail("Club 桌面未返回执行结果，请核对状态后重试。");
  });

  const executePayload = Effect.fn("ClubConfirmRequests.executePayload")(function* (
    row: ConfirmRequestRow,
    payload: ClubConfirmActionPayload,
    actionId?: string,
    outreachForm?: OrchestrationV2ClubOutreachForm,
    custodyForm?: OrchestrationV2ClubCustodyForm,
  ): Effect.fn.Return<{
    readonly ok: boolean;
    readonly resultSummary?: string;
    readonly failure?: string;
    readonly batchItems?: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem>;
    /** The outreach form as sent, carrying the new outreach id for the card. */
    readonly outreachForm?: OrchestrationV2ClubOutreachForm;
    readonly custodyForm?: OrchestrationV2ClubCustodyForm;
  }> {
    switch (payload.kind) {
      case "task_finish_local": {
        const clubAgents = Option.isSome(settingsOption)
          ? yield* settingsOption.value.getSettings.pipe(
              Effect.map((s) => s.clubAgents),
              Effect.orElseSucceed(() => ({})),
            )
          : {};
        const currentCaller = yield* threadManagement
          .getThreadShell(payload.callerThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        const dmScope =
          currentCaller === null
            ? undefined
            : yield* findClubDmTaskScope(
                currentCaller,
                payload.callerAgentId,
                threadManagement.getThreadShell,
                clubAgents,
              ).pipe(Effect.orElseSucceed(() => undefined));

        const limit = {
          runtimeMode: payload.callerRuntimeMode,
          interactionMode: payload.callerInteractionMode,
        };

        const nextBatchItems: Array<OrchestrationV2ClubConfirmRequestBatchItem> = [];
        let executedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        const failureReasons: Array<string> = [];

        for (const item of payload.items) {
          const target = yield* threadManagement
            .getThreadShell(item.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (target === null || target.deletedAt !== null) {
            failedCount += 1;
            const reason = "任务不存在或已删除";
            failureReasons.push(
              `${item.taskNumber === undefined ? item.title : `#${item.taskNumber}`}：${reason}`,
            );
            nextBatchItems.push({
              threadId: item.threadId,
              ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
              title: item.title,
              ...(item.ownerAgentName === undefined ? {} : { agentName: item.ownerAgentName }),
              currentState: item.currentStateLabel,
              resultStatus: "failed",
              resultMessage: reason,
            });
            continue;
          }

          // 幂等跳过已经完成或归档的任务。
          if (
            (payload.action === "complete" &&
              (target.settledOverride === "settled" || target.archivedAt !== null)) ||
            (payload.action === "close" && target.archivedAt !== null)
          ) {
            skippedCount += 1;
            const skipMsg =
              target.archivedAt !== null ? "任务已归档，已跳过" : "任务已完成，已跳过";
            nextBatchItems.push({
              threadId: item.threadId,
              ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
              title: target.title,
              ...(item.ownerAgentName === undefined ? {} : { agentName: item.ownerAgentName }),
              currentState: target.archivedAt !== null ? "已归档" : "已完成",
              resultStatus: "skipped",
              resultMessage: skipMsg,
            });
            continue;
          }

          // 权限复核：确保任务仍归属合法范围，防止确认期间负责人或权限漂移。
          let authorized = false;
          if (target.id === payload.callerThreadId) {
            authorized = true;
          } else if (item.peer) {
            authorized =
              currentCaller !== null &&
              target.archivedAt === null &&
              target.club?.agentId === item.ownerAgentId &&
              (yield* isLocalClubTaskPeer(
                currentCaller,
                target,
                clubAgents,
                threadManagement.getThreadShell,
              ).pipe(Effect.orElseSucceed(() => false)));
          } else if (dmScope !== undefined) {
            authorized = yield* matchesLocalClubDmTask(
              target,
              dmScope,
              clubAgents,
              threadManagement.getThreadShell,
            ).pipe(Effect.orElseSucceed(() => false));
          }

          if (!authorized) {
            failedCount += 1;
            const reason = "任务负责人或权限已变更";
            failureReasons.push(
              `${item.taskNumber === undefined ? target.title : `#${item.taskNumber}`}：${reason}`,
            );
            nextBatchItems.push({
              threadId: item.threadId,
              ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
              title: target.title,
              ...(item.ownerAgentName === undefined ? {} : { agentName: item.ownerAgentName }),
              currentState: item.currentStateLabel,
              resultStatus: "failed",
              resultMessage: reason,
            });
            continue;
          }

          const command = {
            type:
              payload.action === "complete"
                ? ("thread.settle" as const)
                : ("thread.archive" as const),
            threadId: target.id,
            commandId: CommandId.make(
              `club-confirm-exec:${row.confirm_id}:${target.id}:${payload.action}`,
            ),
          };
          const dispatched = yield* threadManagement
            .clubTaskCommand(command, target)
            .pipe(Effect.provideService(DispatchModeLimit, limit), Effect.result);
          if (dispatched._tag === "Failure") {
            failedCount += 1;
            const reason = errorMessage(dispatched.failure);
            failureReasons.push(
              `${item.taskNumber === undefined ? target.title : `#${item.taskNumber}`}：${reason}`,
            );
            nextBatchItems.push({
              threadId: item.threadId,
              ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
              title: target.title,
              ...(item.ownerAgentName === undefined ? {} : { agentName: item.ownerAgentName }),
              currentState: item.currentStateLabel,
              resultStatus: "failed",
              resultMessage: reason,
            });
            continue;
          }
          executedCount += 1;
          nextBatchItems.push({
            threadId: item.threadId,
            ...(item.taskNumber === undefined ? {} : { taskNumber: item.taskNumber }),
            title: target.title,
            ...(item.ownerAgentName === undefined ? {} : { agentName: item.ownerAgentName }),
            currentState: payload.action === "complete" ? "已完成" : "已归档",
            resultStatus: "executed",
            resultMessage: payload.action === "complete" ? "已验收完成" : "已归档",
          });
        }

        const parts: Array<string> = [];
        if (executedCount > 0) {
          parts.push(`${payload.action === "complete" ? "已验收" : "已归档"} ${executedCount} 项`);
        }
        if (skippedCount > 0) parts.push(`跳过 ${skippedCount} 项（已处理）`);
        if (failedCount > 0) parts.push(`失败 ${failedCount} 项`);
        const resultSummary = parts.join("，") || "操作已完成";

        if (failedCount > 0) {
          return {
            ok: false,
            resultSummary,
            failure: failureReasons.join("；"),
            batchItems: nextBatchItems,
          };
        }
        return {
          ok: true,
          resultSummary,
          batchItems: nextBatchItems,
        };
      }

      case "task_finish_group": {
        const outcome = yield* executeHubRequest(payload.agentId, {
          operation: "set_task_status",
          roomId: payload.roomId,
          taskStatus: payload.action === "complete" ? "done" : "closed",
        }).pipe(Effect.result);
        if (outcome._tag === "Failure") {
          return { ok: false, failure: outcome.failure };
        }
        return {
          ok: true,
          resultSummary: `${payload.action === "complete" ? "已验收完成" : "已废弃"}群任务「${payload.title}」`,
        };
      }

      case "task_handoff": {
        const clubAgents: Readonly<Record<string, ClubAgent>> = Option.isSome(settingsOption)
          ? yield* settingsOption.value.getSettings.pipe(
              Effect.map((s) => s.clubAgents),
              Effect.orElseSucceed(() => ({}) as Readonly<Record<string, ClubAgent>>),
            )
          : {};
        const targetAgent = Object.hasOwn(clubAgents, payload.toAgentId)
          ? clubAgents[payload.toAgentId]
          : undefined;
        if (!targetAgent) {
          return { ok: false, failure: "接收任务的自有 Agent 已不存在。" };
        }
        const sourceAgent = Object.hasOwn(clubAgents, payload.fromAgentId)
          ? clubAgents[payload.fromAgentId]
          : undefined;
        const task = yield* threadManagement
          .getThreadShell(payload.taskId)
          .pipe(Effect.orElseSucceed(() => null));
        if (task?.club?.kind !== "task" || task.deletedAt !== null || task.archivedAt !== null) {
          return { ok: false, failure: "目标任务已不存在或已归档。" };
        }
        if (task.club.agentId !== payload.fromAgentId && task.club.agentId !== payload.toAgentId) {
          return { ok: false, failure: "目标任务负责人已变更，取消交接。" };
        }
        if (task.club.agentId === payload.fromAgentId) {
          if (task.activeRunId !== null) {
            return { ok: false, failure: "目标任务正在运行，请停止后再交接。" };
          }
          if (Option.isSome(desktopOption)) {
            const approval = yield* desktopOption.value
              .requestClubAction({
                kind: "handoff_dm_task",
                agentId: payload.fromAgentId,
                targetAgentId: payload.toAgentId,
              })
              .pipe(Effect.orElseSucceed(() => ({ status: "unavailable" as const })));
            if (approval.status !== "approved") {
              return { ok: false, failure: "Club 桌面未确认交接，操作未执行。" };
            }
          }
          const targetDm = yield* findClubDirectMessage(payload.toAgentId).pipe(
            Effect.provideService(
              ThreadManagementService.ThreadManagementService,
              threadManagement,
            ),
            Effect.map(({ existing }) => existing),
            Effect.orElseSucceed(() => undefined),
          );
          const targetModelSelection =
            targetAgent.modelSelection === null
              ? undefined
              : resolveClubAgentModelSelection(
                  targetAgent.modelSelection,
                  targetDm?.modelSelection,
                );
          const changed = yield* handoffClubTaskThread(threadManagement.dispatch, {
            commandId: CommandId.make(`club-confirm-exec:handoff:${payload.requestId}`),
            threadId: payload.taskId,
            fromAgentId: payload.fromAgentId,
            toAgentId: payload.toAgentId,
            sourceThreadId: payload.sourceThreadId,
            ...(targetModelSelection === undefined ? {} : { modelSelection: targetModelSelection }),
            authorize: Effect.succeed(true),
          }).pipe(Effect.result);
          if (changed._tag === "Failure" || changed.success === undefined) {
            return {
              ok: false,
              failure:
                changed._tag === "Failure"
                  ? errorMessage(changed.failure)
                  : "未读回交接结果，请检查当前负责人。",
            };
          }
        }
        const cleaned = Option.isSome(trackingOption)
          ? yield* trackingOption.value.cleanupTrackingsForHandoff({
              taskThreadId: payload.taskId,
              fromAgentId: payload.fromAgentId,
            })
          : { cancelledCount: 0, trimmedCount: 0 };
        const cleanedCount = cleaned.cancelledCount + cleaned.trimmedCount;
        let started = false;
        if (payload.autoStart) {
          const startCommandId = CommandId.make(
            `club-confirm-exec:handoff-start:${payload.requestId}`,
          );
          const fromLabel = sourceAgent?.name ?? payload.fromAgentId;
          const toLabel = targetAgent.name;
          const prompt = payload.handoffNote
            ? `任务已由 ${fromLabel} 交接给 ${toLabel} 继续负责。\n\n交接说明：\n${payload.handoffNote}`
            : `任务已由 ${fromLabel} 交接给 ${toLabel} 继续负责，请结合任务历史继续推进。`;
          started = yield* threadManagement
            .dispatch({
              type: "message.dispatch",
              commandId: startCommandId,
              messageId: MessageId.make(startCommandId),
              threadId: payload.taskId,
              text: prompt,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: payload.callerRuntimeMode,
                interactionMode: payload.callerInteractionMode,
              }),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
        }
        const cleanupSuffix =
          cleanedCount > 0 ? `（已自动清理原负责人 ${cleanedCount} 条跟踪）` : "";
        return {
          ok: true,
          resultSummary: started
            ? `已交接给「${targetAgent.name}」并自动启动执行${cleanupSuffix}`
            : `已交接给「${targetAgent.name}」${cleanupSuffix}`,
        };
      }

      case "group_create": {
        const outcome = yield* executeHubRequest(payload.agentId, {
          operation: "create_room",
          input: {
            kind: "group",
            name: payload.name,
            ...(payload.description === undefined ? {} : { description: payload.description }),
            visibility: payload.visibility,
            members: payload.members,
            requestId: payload.requestId,
          },
        }).pipe(Effect.result);
        if (outcome._tag === "Failure") {
          return { ok: false, failure: outcome.failure };
        }
        return { ok: true, resultSummary: `已创建群「${payload.name}」` };
      }

      case "group_add_members": {
        const outcome = yield* executeHubRequest(payload.agentId, {
          operation: "add_members",
          roomId: payload.roomId,
          members: payload.members,
        }).pipe(Effect.result);
        if (outcome._tag === "Failure") {
          return { ok: false, failure: outcome.failure };
        }
        return {
          ok: true,
          resultSummary: `已向「${payload.groupLabel}」添加 ${payload.members.length} 位成员`,
        };
      }

      case "group_task_create": {
        const outcome = yield* executeHubRequest(payload.agentId, {
          operation: "create_room",
          input: {
            kind: "task",
            parentRoomId: payload.parentRoomId,
            assigneeAgentId: payload.assigneeAgentId,
            name: payload.name,
            ...(payload.body === undefined ? {} : { body: payload.body }),
            ...(payload.sourceSeq === undefined ? {} : { sourceSeq: payload.sourceSeq }),
            requestId: payload.requestId,
          },
        }).pipe(Effect.result);
        if (outcome._tag === "Failure") {
          return { ok: false, failure: outcome.failure };
        }
        const created = decodeCreatedRoom(outcome.success);
        if (Option.isSome(created) && !row.source_thread_id.startsWith("club-hub:"))
          yield* recordExternalTask(
            threadManagement,
            ThreadId.make(row.source_thread_id),
            RunId.make(row.source_run_id),
            created.value,
          );
        const taskCode = Option.isSome(created)
          ? formatClubHubTaskDisplayCode(created.value.room)
          : null;
        return {
          ok: true,
          resultSummary: `已创建群任务${taskCode ? " " + taskCode : ""}「${payload.name}」`,
        };
      }

      case "load_balance_clone_and_run": {
        if (Option.isNone(loadBalancerOption)) {
          return { ok: false, failure: "负载均衡调度服务当前不可用，请重试。" };
        }
        const loadBalancer = loadBalancerOption.value;
        if (actionId === "run_local") {
          return yield* loadBalancer.executeRunLocal(payload);
        }
        if (actionId === "lock_project_local") {
          return yield* loadBalancer.executeLockProjectLocal(payload);
        }
        return yield* loadBalancer.executeCloneAndRunRemote(payload, RunId.make(row.source_run_id));
      }

      case "outreach_start": {
        if (Option.isNone(outreachOption)) {
          return { ok: false, failure: "外派服务当前不可用，请稍后重试。" };
        }
        const form = outreachForm ?? payload.form;
        const ttlMinutes = outreachFormTtlMinutes(form);
        const targetKind = form.targetKind ?? "person";
        const outcome = yield* outreachOption.value
          .start({
            agentId: payload.agentId,
            dmThreadId: payload.dmThreadId,
            targetKind,
            targetUserId: form.targetUserId,
            ...(form.targetAgentId ? { targetAgentId: form.targetAgentId } : {}),
            targetName: form.targetName,
            goal: form.goal,
            openingText: form.openingText,
            maxTurns: form.maxTurns,
            ttlMs: ttlMinutes * 60_000,
            ...(targetKind === "own_agent"
              ? {}
              : {
                  modelSelection: outreachFormModelSelection({
                    instanceId: ProviderInstanceId.make(payload.instanceId),
                    form,
                    effortOptionId: payload.effortOptionId,
                  }),
                }),
          })
          .pipe(Effect.result);
        if (outcome._tag === "Failure") {
          return { ok: false, failure: `发起外派失败：${outcome.failure.message}` };
        }
        const isLocalOwnAgent = targetKind === "own_agent";
        const pendingApproval = outcome.success.state === "pending_approval";
        const summary = pendingApproval
          ? `已提交外派请求给 ${form.targetName}，等待对方 Owner 批准（最多 ${form.maxTurns} 轮，${formatOutreachDurationZh(ttlMinutes)}内）。`
          : `已派出，正在和 ${form.targetName} 沟通（最多 ${form.maxTurns} 轮，${formatOutreachDurationZh(ttlMinutes)}内）。结束后会回来汇报。`;
        return {
          ok: true,
          outreachForm: isLocalOwnAgent
            ? { ...form, localThreadId: ThreadId.make(outcome.success.roomId) }
            : { ...form, outreachId: outcome.success.id },
          resultSummary: summary,
        };
      }

      case "custody_start": {
        if (Option.isNone(outreachOption)) {
          return { ok: false, failure: "托管值守服务当前不可用，请稍后重试。" };
        }
        const form = custodyForm ?? payload.form;
        const outcome = yield* outreachOption.value
          .startCustody({
            agentId: payload.agentId,
            greeting: form.greeting,
            durationMinutes: form.durationMinutes,
          })
          .pipe(Effect.result);
        if (outcome._tag === "Failure") {
          return { ok: false, failure: `开启托管值守失败：${outcome.failure.message}` };
        }
        const durText =
          form.durationMinutes === 0 ? "手动关闭" : formatOutreachDurationZh(form.durationMinutes);
        return {
          ok: true,
          custodyForm: form,
          resultSummary: `已开启托管值守（${durText}），${form.agentName} 将代为接待来访消息。`,
        };
      }
    }
  });

  const answer: ClubConfirmRequests["Service"]["answer"] = Effect.fn("ClubConfirmRequests.answer")(
    function* (input) {
      if (input.ownerAuthorized === false) {
        return yield* new ClubConfirmRequestError({
          code: "forbidden",
          message: "只有 Owner 本人可以处理这项确认操作。",
        });
      }

      const cardLookup = yield* sql<ConfirmCardRow>`
        SELECT turn_item_id, confirm_id, thread_id, run_id, node_id, is_primary
        FROM club_confirm_request_cards
        WHERE turn_item_id = ${input.turnItemId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0]),
        Effect.mapError(
          (cause) =>
            new ClubConfirmRequestError({
              code: "not_found",
              message: `读取确认卡失败：${errorMessage(cause)}`,
            }),
        ),
      );

      if (cardLookup === undefined) {
        // 兼容旧同步确认卡：未落库动作载荷的旧卡已无法继续，给出明确提示。
        const records = yield* readRecords(input.threadId).pipe(
          Effect.mapError(
            (cause) =>
              new ClubConfirmRequestError({
                code: "not_found",
                message: `读取确认卡失败：${errorMessage(cause)}`,
              }),
          ),
        );
        const legacy = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
        if (legacy?.type !== "club_confirm_request" || records.thread.deletedAt !== null) {
          return yield* new ClubConfirmRequestError({
            code: "not_found",
            message: "未找到对应的确认卡。",
          });
        }
        if (legacy.confirmStatus !== "pending") {
          return yield* new ClubConfirmRequestError({
            code: "already_answered",
            message: "这项操作已在其他设备处理过了。",
          });
        }
        return yield* new ClubConfirmRequestError({
          code: "agent_stopped",
          message: "这张旧确认卡已失效，请重新发起操作。",
        });
      }

      if (cardLookup.thread_id !== input.threadId) {
        return yield* new ClubConfirmRequestError({
          code: "not_found",
          message: "未找到对应的确认卡。",
        });
      }

      return yield* answerLocks.withLock(
        cardLookup.confirm_id,
        Effect.gen(function* () {
          const [row] = yield* sql<ConfirmRequestRow>`
            SELECT * FROM club_confirm_requests
            WHERE confirm_id = ${cardLookup.confirm_id}
            LIMIT 1
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ClubConfirmRequestError({
                  code: "not_found",
                  message: `读取确认单失败：${errorMessage(cause)}`,
                }),
            ),
          );
          if (row === undefined) {
            return yield* new ClubConfirmRequestError({
              code: "not_found",
              message: "未找到对应的确认单。",
            });
          }
          const currentStatus = toStatus(row.status);
          const payload = parseJson<ClubConfirmActionPayload>(row.payload_json);
          const isFailedFallback =
            currentStatus === "failed" &&
            payload?.kind === "load_balance_clone_and_run" &&
            input.decision === "approve" &&
            (input.actionId === "run_local" || input.actionId === "lock_project_local");
          if (currentStatus === "expired") {
            return yield* new ClubConfirmRequestError({
              code: "expired",
              message: "确认卡已过期，未执行操作。",
            });
          }
          if (currentStatus !== "pending" && !isFailedFallback) {
            return yield* new ClubConfirmRequestError({
              code: "already_answered",
              message: "这项操作已在其他设备处理过了。",
            });
          }

          const cards = yield* loadCards(row.confirm_id).pipe(
            Effect.mapError(
              (cause) =>
                new ClubConfirmRequestError({
                  code: "record_failed",
                  message: `读取确认卡映射失败：${errorMessage(cause)}`,
                }),
            ),
          );
          const expiresAt = DateTime.makeUnsafe(row.expires_at);
          const sourceMeta = parseJson<ClubConfirmSourceMeta>(row.source_meta_json);
          const batchItems = parseJson<ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem>>(
            row.batch_items_json,
          );
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const cardOutreachForm = outreachFormForPayload(payload);
          const cardCustodyForm = custodyFormForPayload(payload);

          if (
            !isFailedFallback &&
            payload?.kind !== "load_balance_clone_and_run" &&
            DateTime.isGreaterThan(now, expiresAt)
          ) {
            yield* sql`
              UPDATE club_confirm_requests
              SET status = 'expired', updated_at = ${nowIso}
              WHERE confirm_id = ${row.confirm_id} AND status = 'pending'
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ClubConfirmRequestError({
                    code: "record_failed",
                    message: `更新确认卡过期状态失败：${errorMessage(cause)}`,
                  }),
              ),
            );
            yield* syncAllCards({
              cards,
              commandSuffix: "expired",
              title: row.title,
              detail: row.detail,
              confirmStatus: "expired",
              confirmId: row.confirm_id,
              ...(sourceMeta === undefined ? {} : { sourceMeta }),
              ...(batchItems === undefined ? {} : { batchItems }),
              outreachForm: cardOutreachForm,
              custodyForm: cardCustodyForm,
              expiresAt,
            });
            return yield* new ClubConfirmRequestError({
              code: "expired",
              message: "确认卡已过期，未执行操作。",
            });
          }

          if (input.decision === "decline") {
            const updated = yield* sql<{ readonly confirm_id: string }>`
              UPDATE club_confirm_requests
              SET status = 'declined', answered_from = ${input.answeredFrom}, updated_at = ${nowIso}
              WHERE confirm_id = ${row.confirm_id} AND status = 'pending'
              RETURNING confirm_id
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ClubConfirmRequestError({
                    code: "record_failed",
                    message: `更新拒绝状态失败：${errorMessage(cause)}`,
                  }),
              ),
            );
            if (updated.length !== 1) {
              return yield* new ClubConfirmRequestError({
                code: "already_answered",
                message: "这项操作已在其他设备处理过了。",
              });
            }
            yield* syncAllCards({
              cards,
              commandSuffix: "declined",
              title: row.title,
              detail: row.detail,
              confirmStatus: "declined",
              answeredFrom: input.answeredFrom,
              confirmId: row.confirm_id,
              ...(sourceMeta === undefined ? {} : { sourceMeta }),
              ...(batchItems === undefined ? {} : { batchItems }),
              outreachForm: cardOutreachForm,
              custodyForm: cardCustodyForm,
              expiresAt,
            });
            return;
          }

          // 外派表单先校验 Owner 的改动，不合法时卡片保持待确认，Owner 改完可再次确认。
          let outreachForm = cardOutreachForm;
          let custodyForm = cardCustodyForm;
          if (payload?.kind === "outreach_start") {
            const applied = applyOutreachValues(
              payload.form,
              input.outreachValues,
              payload.lowEffort,
            );
            if (!applied.ok) {
              return yield* new ClubConfirmRequestError({
                code: "execution_failed",
                message: applied.message,
              });
            }
            outreachForm = applied.form;
          }
          if (payload?.kind === "custody_start" && input.custodyValues) {
            const nextGreeting = input.custodyValues.greeting?.trim() ?? payload.form.greeting;
            if (!nextGreeting) {
              return yield* new ClubConfirmRequestError({
                code: "execution_failed",
                message: "请填写对外接待说明。",
              });
            }
            custodyForm = {
              ...payload.form,
              greeting: nextGreeting,
              durationMinutes: input.custodyValues.durationMinutes ?? payload.form.durationMinutes,
            };
          }

          // 原子抢占 pending (或 failed 回退) -> executing，保证即使多端并发点击也只执行一次。
          const expectedStatus = isFailedFallback ? "failed" : "pending";
          const claimed = yield* sql<{ readonly confirm_id: string }>`
            UPDATE club_confirm_requests
            SET status = 'executing', answered_from = ${input.answeredFrom}, updated_at = ${nowIso}
            WHERE confirm_id = ${row.confirm_id} AND status = ${expectedStatus}
            RETURNING confirm_id
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ClubConfirmRequestError({
                  code: "record_failed",
                  message: `锁定确认单执行权失败：${errorMessage(cause)}`,
                }),
            ),
          );
          if (claimed.length !== 1) {
            return yield* new ClubConfirmRequestError({
              code: "already_answered",
              message: "这项操作已在其他设备处理过了。",
            });
          }

          const fallbackAttemptTag = shortHash(`${row.confirm_id}:${nowIso}`);
          const executingSuffix = isFailedFallback
            ? `fallback-executing:${input.actionId ?? "local"}:${fallbackAttemptTag}`
            : "executing";
          yield* syncAllCards({
            cards,
            commandSuffix: executingSuffix,
            title: row.title,
            detail: row.detail,
            confirmStatus: "executing",
            answeredFrom: input.answeredFrom,
            confirmId: row.confirm_id,
            ...(sourceMeta === undefined ? {} : { sourceMeta }),
            ...(batchItems === undefined ? {} : { batchItems }),
            outreachForm,
            custodyForm,
            expiresAt,
          });

          const execution =
            payload === undefined
              ? { ok: false, failure: "待执行动作载荷已损坏，无法执行。" }
              : yield* executePayload(row, payload, input.actionId, outreachForm, custodyForm);

          const finishedAtIso = DateTime.formatIso(yield* DateTime.now);
          const finalStatus: OrchestrationV2ClubConfirmRequestStatus = execution.ok
            ? "executed"
            : "failed";
          const finalBatchItems = execution.batchItems ?? batchItems;
          const finalActions = confirmActionsForPayload(payload, finalStatus);
          // 派出成功时表单带上外派 ID，卡片据此显示进度。
          if ("outreachForm" in execution && execution.outreachForm) {
            outreachForm = execution.outreachForm;
          }
          if ("custodyForm" in execution && execution.custodyForm) {
            custodyForm = execution.custodyForm;
          }
          // 保存 Owner 确认时的表单，之后各端重放卡片看到的是实际发出的内容。
          const finalPayload =
            payload?.kind === "outreach_start" && outreachForm !== undefined
              ? { ...payload, form: outreachForm }
              : payload?.kind === "custody_start" && custodyForm !== undefined
                ? { ...payload, form: custodyForm }
                : payload;

          yield* sql`
            UPDATE club_confirm_requests
            SET status = ${finalStatus},
                result_summary = ${execution.resultSummary ?? null},
                failure = ${execution.failure ?? null},
                batch_items_json = ${finalBatchItems === undefined ? null : encodeUnknownJson(finalBatchItems)},
                payload_json = ${finalPayload === undefined ? row.payload_json : encodeUnknownJson(finalPayload)},
                updated_at = ${finishedAtIso}
            WHERE confirm_id = ${row.confirm_id}
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ClubConfirmRequestError({
                  code: "record_failed",
                  message: `保存确认执行结果失败：${errorMessage(cause)}`,
                }),
            ),
          );

          const finalSuffix = isFailedFallback
            ? `fallback-${finalStatus}:${input.actionId ?? "local"}:${fallbackAttemptTag}`
            : finalStatus;
          const resultSummary = execution.resultSummary;
          const failure = execution.failure;
          yield* syncAllCards({
            cards,
            commandSuffix: finalSuffix,
            title: row.title,
            detail: row.detail,
            confirmStatus: finalStatus,
            answeredFrom: input.answeredFrom,
            confirmId: row.confirm_id,
            ...(sourceMeta === undefined ? {} : { sourceMeta }),
            ...(finalBatchItems === undefined ? {} : { batchItems: finalBatchItems }),
            ...(finalActions === undefined ? {} : { actions: finalActions }),
            outreachForm,
            custodyForm,
            expiresAt,
            ...(resultSummary === undefined ? {} : { resultSummary }),
            ...(failure === undefined ? {} : { failure }),
          });

          if (!execution.ok) {
            return yield* new ClubConfirmRequestError({
              code: "execution_failed",
              message: execution.failure ?? "操作执行失败。",
            });
          }
        }),
      );
    },
  );

  return ClubConfirmRequests.of({ enqueue, answer });
});

export const makeLayer = (options?: ClubConfirmRequestsOptions) =>
  Layer.effect(ClubConfirmRequests, make(options));

export const layer = makeLayer();
