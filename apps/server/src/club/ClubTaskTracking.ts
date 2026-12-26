// @effect-diagnostics nodeBuiltinImport:off -- 幂等键使用固定长度摘要。
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  ProviderRequestKind,
  ScheduledTaskId,
  ThreadId,
  type ClubTaskWatcherItem,
  type ClubTaskWatchersCancelInput,
  type ClubTaskWatchersListInput,
  type ClubTaskWatchersListResult,
  type OrchestrationMessageContext,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { formatClubTaskDisplayCode } from "@t3tools/shared/clubTaskCode";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  backgroundWorkHoldsCompletion,
  isServerWatchTask,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadWorkflowRunsOf } from "../sourceControl/threadWorkflowRuns.ts";
import { clubParticipantThreadId } from "./ClubAgentMessage.ts";
import { DesktopBrowserChannel } from "../preview/DesktopBrowserChannel.ts";
import {
  canObserveClubTaskPeer,
  readHubTaskIndex,
  matchesClubAgentTask,
} from "./ClubDmTaskScope.ts";
import { ClubInternalWakeInput } from "./ClubTaskLifecycle.ts";
import { selectFinalReply } from "./clubFinalReply.ts";
import { isHardUsageLimitFailure } from "./clubUsageLimitGovernance.ts";

export { ClubInternalWakeInput };

const DEFAULT_QUIESCENT_DEBOUNCE = Duration.seconds(5);
const DEFAULT_WAKE_RETRY_DELAY = Duration.seconds(2);
const MAX_WAKE_RETRY_DELAY_MS = 60_000;
const WATCH_SUMMARY_MAX_CHARS = 1800;
// 任务跟踪唤醒直接带上各任务的最终回复摘要，省去模型逐个 t3_thread_read 的轮次。
const TRACKING_SUMMARY_MAX_CHARS = 600;
// 跨 Agent 任务只带公开最终回复的更短摘要。
const TRACKING_PEER_SUMMARY_MAX_CHARS = 300;
const WATCH_SCAN_FLOOR_KEY = "watch_scan_floor_at";

const ACTIVE_THREAD_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const ACTIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;

const isApprovalRequest = Schema.is(ProviderRequestKind);
const approvalActions: Record<ProviderRequestKind, string> = {
  command: "执行命令",
  "file-read": "读取文件",
  "file-change": "修改文件",
  "mcp-elicitation": "工具请求",
  permission: "请求权限",
};

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

function trimSnippet(text: string, maxChars: number): string {
  const normalized = text.trim().replace(/\n{3,}/g, "\n\n");
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

function parseClubParticipantSourceThreadId(threadId: ThreadId): ThreadId | null {
  if (!threadId.startsWith("club-participant:")) return null;
  const rest = threadId.slice("club-participant:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  try {
    return ThreadId.make(decodeURIComponent(rest.slice(0, sep)));
  } catch {
    return null;
  }
}

function deterministicWakeIds(dmThreadId: ThreadId, wakeKey: string) {
  const digest = shortHash(`${dmThreadId}:${wakeKey}`);
  return {
    commandId: CommandId.make(`club-dm-wake:${digest}`),
    messageId: MessageId.make(`club-dm-wake:${digest}`),
  };
}

export type ClubTaskTerminalOutcome = "completed" | "needs_human" | "failed" | "stopped" | "closed";

export interface ClubTaskViewer {
  readonly dmThreadId: ThreadId;
  readonly agentId: string;
}

export type ClubTaskVisibility = "owner" | "peer" | "inaccessible";

export interface ClubTaskStatusEvaluation {
  readonly threadId: ThreadId;
  readonly taskNumber?: number;
  readonly title: string;
  readonly state: "active" | "terminal";
  readonly outcome?: ClubTaskTerminalOutcome;
  readonly detail?: string;
}

export type ClubTaskTrackingStatus = "active" | "waking" | "revoking" | "woken" | "cancelled";

export type ClubTaskTrackingCancelReason =
  | "manual"
  | "dm_unavailable"
  | "agent_usage_limit"
  | "handoff_cleanup";

export interface ClubTaskTrackingRecord {
  readonly trackingId: string;
  readonly dmThreadId: ThreadId;
  readonly agentId: string;
  readonly taskThreadIds: ReadonlyArray<ThreadId>;
  readonly note: string | null;
  readonly status: ClubTaskTrackingStatus;
  readonly wakeGeneration: number;
  readonly wakeMessageId: MessageId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly wokenAt: string | null;
  readonly cancelledAt: string | null;
  readonly cancelReason?: ClubTaskTrackingCancelReason | null;
}

export class ClubTaskTrackingError extends Schema.TaggedError<ClubTaskTrackingError>()(
  "ClubTaskTrackingError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Club task tracking failed (${this.operation})`;
  }
}

interface TrackingRow {
  readonly tracking_id: string;
  readonly dm_thread_id: string;
  readonly agent_id: string;
  readonly task_thread_ids_json: string;
  readonly note: string | null;
  readonly status: string;
  readonly wake_generation: number;
  readonly wake_message_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly woken_at: string | null;
  readonly cancelled_at: string | null;
  readonly cancel_reason?: string | null;
}

type WatchWakeStatus = "idle" | "pending" | "waking" | "revoking" | "woken";

interface WatchWakeRow {
  readonly watch_thread_id: string;
  readonly dm_thread_id: string;
  readonly scheduled_task_id: string;
  readonly dedupe_key: string;
  readonly status: string;
  readonly wake_generation: number;
  readonly wake_message_id: string | null;
  readonly updated_at: string;
}

interface WatchWakeRecord {
  readonly watchThreadId: ThreadId;
  readonly dmThreadId: ThreadId;
  readonly scheduledTaskId: ScheduledTaskId;
  readonly dedupeKey: string;
  readonly status: WatchWakeStatus;
  readonly wakeGeneration: number;
  readonly wakeMessageId: MessageId | null;
  readonly updatedAt: string;
}

const decodeThreadIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ThreadId)));
const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ThreadId)));

function parseCancelReason(value: string | null | undefined): ClubTaskTrackingCancelReason | null {
  switch (value) {
    case "manual":
    case "dm_unavailable":
    case "agent_usage_limit":
    case "handoff_cleanup":
      return value;
    default:
      return null;
  }
}

function rowToRecord(row: TrackingRow): ClubTaskTrackingRecord {
  const status: ClubTaskTrackingStatus =
    row.status === "waking" ||
    row.status === "revoking" ||
    row.status === "woken" ||
    row.status === "cancelled"
      ? row.status
      : "active";
  return {
    trackingId: row.tracking_id,
    dmThreadId: ThreadId.make(row.dm_thread_id),
    agentId: row.agent_id,
    taskThreadIds: decodeThreadIds(row.task_thread_ids_json),
    note: row.note,
    status,
    wakeGeneration: row.wake_generation ?? 0,
    wakeMessageId: row.wake_message_id === null ? null : MessageId.make(row.wake_message_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    wokenAt: row.woken_at,
    cancelledAt: row.cancelled_at,
    cancelReason: parseCancelReason(row.cancel_reason),
  };
}

function formatScheduledTaskSummary(schedule: ScheduledTask["schedule"]): string {
  switch (schedule.type) {
    case "interval": {
      const mins = Math.round(schedule.everyMs / 60_000);
      if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
      return `每 ${Math.max(1, mins)} 分钟`;
    }
    case "fixed_time":
      return `定时 ${schedule.timeOfDay}`;
    case "once":
      return "单次定时";
    case "webhook":
      return "Webhook 触发";
  }
}

function rowToWatchRecord(row: WatchWakeRow): WatchWakeRecord {
  const status: WatchWakeStatus =
    row.status === "pending" ||
    row.status === "waking" ||
    row.status === "revoking" ||
    row.status === "woken"
      ? row.status
      : "idle";
  return {
    watchThreadId: ThreadId.make(row.watch_thread_id),
    dmThreadId: ThreadId.make(row.dm_thread_id),
    scheduledTaskId: ScheduledTaskId.make(row.scheduled_task_id),
    dedupeKey: row.dedupe_key,
    status,
    wakeGeneration: row.wake_generation ?? 0,
    wakeMessageId: row.wake_message_id === null ? null : MessageId.make(row.wake_message_id),
    updatedAt: row.updated_at,
  };
}

function outcomeLabel(outcome: ClubTaskTerminalOutcome | undefined): string {
  switch (outcome) {
    case "completed":
      return "已完成";
    case "needs_human":
      return "待人工介入";
    case "failed":
      return "执行失败";
    case "stopped":
      return "已中断停止";
    case "closed":
      return "已关闭/归档";
    default:
      return "进行中";
  }
}

export interface ClubTaskTrackingOptions {
  readonly quiescentDebounce?: Duration.Input;
  readonly wakeRetryDelay?: Duration.Input;
}

export interface ClubTaskTrackingShape {
  readonly evaluateTask: (
    taskThreadId: ThreadId,
    viewer?: ClubTaskViewer,
  ) => Effect.Effect<ClubTaskStatusEvaluation>;
  readonly createTracking: (input: {
    readonly dmThreadId: ThreadId;
    readonly agentId: string;
    readonly taskThreadIds: ReadonlyArray<ThreadId>;
    readonly note?: string | undefined;
    readonly clientRequestId?: string | undefined;
  }) => Effect.Effect<
    | {
        readonly status: "tracking";
        readonly tracking: ClubTaskTrackingRecord;
        readonly tasks: ReadonlyArray<ClubTaskStatusEvaluation>;
      }
    | {
        readonly status: "already_terminal";
        readonly tasks: ReadonlyArray<ClubTaskStatusEvaluation>;
      },
    ClubTaskTrackingError
  >;
  readonly listTrackings: (input: {
    readonly dmThreadId: ThreadId;
    readonly agentId?: string | undefined;
    readonly includeHistory?: boolean | undefined;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly tracking: ClubTaskTrackingRecord;
      readonly tasks: ReadonlyArray<ClubTaskStatusEvaluation>;
    }>,
    ClubTaskTrackingError
  >;
  readonly cancelTracking: (input: {
    readonly dmThreadId: ThreadId;
    readonly trackingId: string;
  }) => Effect.Effect<
    {
      readonly trackingId: string;
      readonly status: "cancelled";
      readonly wasActive: boolean;
    } | null,
    ClubTaskTrackingError
  >;
  readonly cleanupTrackingsForHandoff: (input: {
    readonly taskThreadId: ThreadId;
    readonly fromAgentId: string;
  }) => Effect.Effect<{
    readonly cancelledCount: number;
    readonly trimmedCount: number;
  }>;
  readonly enforceAgentUsageLimit: (input: {
    readonly agentId: string;
    readonly resetAt?: string | null;
  }) => Effect.Effect<{
    readonly cancelledTrackings: number;
    readonly pausedWatches: number;
    readonly unwatchedPrs: number;
    readonly unwatchedWorkflowRuns: number;
  }>;
  readonly listTaskWatchers: (
    input: ClubTaskWatchersListInput,
  ) => Effect.Effect<ClubTaskWatchersListResult, ClubTaskTrackingError>;
  readonly subscribeTaskWatchers: (
    input: ClubTaskWatchersListInput,
  ) => Stream.Stream<ClubTaskWatchersListResult, ClubTaskTrackingError>;
  readonly cancelTaskWatcher: (
    input: ClubTaskWatchersCancelInput,
  ) => Effect.Effect<{ readonly ok: boolean }, ClubTaskTrackingError>;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drainEvents: Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export class ClubTaskTracking extends Context.Service<ClubTaskTracking, ClubTaskTrackingShape>()(
  "t3/club/ClubTaskTracking",
) {}

export const make = Effect.fn("ClubTaskTracking.make")(function* (
  options?: ClubTaskTrackingOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const desktop = Option.getOrUndefined(yield* Effect.serviceOption(DesktopBrowserChannel));
  const scheduledTasksOption = yield* Effect.serviceOption(ScheduledTaskService);
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const watchersChanged = yield* PubSub.unbounded<void>();
  const notifyWatchersChanged = PubSub.publish(watchersChanged, undefined).pipe(Effect.asVoid);
  const quiescentDebounce = Duration.fromInputUnsafe(
    options?.quiescentDebounce ?? DEFAULT_QUIESCENT_DEBOUNCE,
  );
  const wakeRetryBaseMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.wakeRetryDelay ?? DEFAULT_WAKE_RETRY_DELAY),
  );

  const lock = yield* KeyedLock.make<string>();
  const eventTasks = yield* FiberSet.make<void, never>();
  const timerTasks = yield* FiberSet.make<void, never>();
  const pendingTimers = new Map<string, Fiber.Fiber<void, never>>();
  // 内存索引：仅用于事件流快速过滤，真实状态以 SQLite 为准。
  const trackedTaskIds = new Set<ThreadId>();
  const trackedDmIds = new Set<ThreadId>();
  const nonWatchThreadIds = new Set<ThreadId>();
  const NON_WATCH_CACHE_LIMIT = 10_000;
  const rememberNonWatchThread = (threadId: ThreadId) => {
    if (nonWatchThreadIds.size >= NON_WATCH_CACHE_LIMIT) nonWatchThreadIds.clear();
    nonWatchThreadIds.add(threadId);
  };

  const cancelTimer = Effect.fnUntraced(function* (key: string) {
    const fiber = pendingTimers.get(key);
    if (fiber === undefined) return;
    pendingTimers.delete(key);
    yield* Fiber.interrupt(fiber);
  });

  const scheduleTimer = Effect.fnUntraced(function* (
    key: string,
    delay: Duration.Duration,
    action: Effect.Effect<void>,
    logLabel: string,
  ) {
    yield* cancelTimer(key);
    let fiberRef: Fiber.Fiber<void, never> | undefined;
    const timer = Effect.sleep(delay).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (fiberRef !== undefined && pendingTimers.get(key) === fiberRef) {
            pendingTimers.delete(key);
          }
        }),
      ),
      Effect.andThen(action),
      Effect.catchCause((cause) => Effect.logWarning(logLabel, { key, cause })),
    );
    const fiber = yield* FiberSet.run(timerTasks)(timer);
    fiberRef = fiber;
    pendingTimers.set(key, fiber);
  });

  const retryDelayForAttempt = (attempt: number) =>
    Duration.millis(
      Math.min(MAX_WAKE_RETRY_DELAY_MS, wakeRetryBaseMs * 2 ** Math.min(Math.max(0, attempt), 5)),
    );

  let indexGeneration = 0;

  const rememberRecord = (record: ClubTaskTrackingRecord) => {
    if (record.status === "cancelled") return;
    indexGeneration += 1;
    trackedDmIds.add(record.dmThreadId);
    for (const taskId of record.taskThreadIds) {
      trackedTaskIds.add(taskId);
    }
  };

  const refreshMemoryIndex = Effect.fn("ClubTaskTracking.refreshMemoryIndex")(function* () {
    const startGen = indexGeneration;
    const rows = yield* sql<TrackingRow>`
      SELECT * FROM club_task_trackings WHERE status IN ('active', 'waking', 'revoking', 'woken')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => [] as ReadonlyArray<TrackingRow>),
    );
    // Only clear when no concurrent rememberRecord() ran during the async SQL read;
    // otherwise merge additively so newly registered trackings are never silently erased.
    if (indexGeneration === startGen) {
      trackedTaskIds.clear();
      trackedDmIds.clear();
    }
    for (const row of rows) {
      rememberRecord(rowToRecord(row));
    }
  });

  const readShell = (id: ThreadId) =>
    projections.getThreadShell(id).pipe(
      Effect.match({
        onFailure: () => ({ ok: false as const }),
        onSuccess: (shell) => ({ ok: true as const, shell }),
      }),
    );

  const getShellOrNull = (id: ThreadId) =>
    projections.getThreadShell(id).pipe(Effect.orElseSucceed(() => null));

  const isTrackableOwnerSession = (shell: OrchestrationV2ThreadShell | null) =>
    shell !== null &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    shell.linkOrigin === undefined &&
    !shell.id.startsWith("club-hub:") &&
    (shell.club?.kind === "dm" ||
      (shell.club?.kind === "task" && shell.club.hubRoomId === undefined));

  const checkDmAvailability = Effect.fn("ClubTaskTracking.checkDmAvailability")(function* (
    dmThreadId: ThreadId,
  ) {
    const res = yield* readShell(dmThreadId);
    if (!res.ok) return "transient_error" as const;
    if (!isTrackableOwnerSession(res.shell)) {
      return "permanent_unavailable" as const;
    }
    return "available" as const;
  });

  const resolveTaskVisibility = Effect.fn("ClubTaskTracking.resolveTaskVisibility")(function* (
    primary: OrchestrationV2ThreadShell,
    viewer: ClubTaskViewer | undefined,
  ) {
    if (viewer === undefined) return "owner" as const;
    if (matchesClubAgentTask(primary, viewer.agentId)) return "owner" as const;
    const dmRes = yield* readShell(viewer.dmThreadId);
    if (!dmRes.ok) return "transient_error" as const;
    if (!isTrackableOwnerSession(dmRes.shell)) return "inaccessible" as const;
    const settingsRes = yield* settings.getSettings.pipe(
      Effect.match({
        onFailure: () => ({ ok: false as const }),
        onSuccess: (value) => ({ ok: true as const, clubAgents: value.clubAgents }),
      }),
    );
    if (!settingsRes.ok) return "transient_error" as const;
    const isPeer = yield* canObserveClubTaskPeer(
      dmRes.shell!,
      primary,
      settingsRes.clubAgents,
      getShellOrNull,
      readHubTaskIndex(desktop, viewer.agentId),
    ).pipe(Effect.orElseSucceed(() => false));
    if (isPeer === undefined) return "transient_error" as const;
    return isPeer ? ("peer" as const) : ("inaccessible" as const);
  });

  const findPendingHumanRequest = Effect.fn("ClubTaskTracking.findPendingHumanRequest")(function* (
    member: OrchestrationV2ThreadShell,
    includeDetail: boolean,
  ) {
    const records = yield* projections
      .getThreadRecords(member.id, ["runs", "runtimeRequests", "turnItems"], {
        runStatuses: [...ACTIVE_RUN_STATUSES],
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["secret_request"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return null;
    const liveRunIds = new Set(records.runs.map((run) => run.id));

    for (const req of records.runtimeRequests) {
      if (req.status !== "pending") continue;
      if (isApprovalRequest(req.kind)) {
        if (!includeDetail) {
          return { key: `runtime-request:${member.id}:${req.id}`, detail: undefined };
        }
        const { turnItems } = yield* projections
          .getThreadRecords(member.id, ["turnItems"], {
            turnItemNodeIds: [req.nodeId],
            turnItemTypes: ["approval_request"],
          })
          .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
        const approval = turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === req.id,
        );
        const detail =
          approval?.type === "approval_request"
            ? trimSnippet(approval.prompt || approval.reason || "", 120)
            : "";
        return {
          key: `runtime-request:${member.id}:${req.id}`,
          detail: `待审批（${approvalActions[req.kind]}）${detail ? `：${detail}` : ""}`,
        };
      }
      if (req.kind === "user_input") {
        if (!includeDetail) {
          return { key: `runtime-request:${member.id}:${req.id}`, detail: undefined };
        }
        const { turnItems } = yield* projections
          .getThreadRecords(member.id, ["turnItems"], {
            turnItemNodeIds: [req.nodeId],
            turnItemTypes: ["user_input_request"],
          })
          .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
        const question = turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === req.id,
        );
        const detail =
          question?.type === "user_input_request"
            ? trimSnippet(
                question.questions
                  .map((q) => q.question)
                  .filter(Boolean)
                  .join(" / "),
                120,
              )
            : "";
        return {
          key: `runtime-request:${member.id}:${req.id}`,
          detail: `待用户回答${detail ? `：${detail}` : ""}`,
        };
      }
      if (req.kind === "auth_refresh") {
        return {
          key: `runtime-request:${member.id}:${req.id}`,
          detail: includeDetail ? "需重新登录完成身份验证" : undefined,
        };
      }
    }

    for (const item of records.turnItems) {
      if (
        item.type === "secret_request" &&
        item.secretStatus === "pending" &&
        item.runId !== null &&
        liveRunIds.has(item.runId)
      ) {
        if (!includeDetail) {
          return { key: `secret-request:${member.id}:${item.id}`, detail: undefined };
        }
        const detail = trimSnippet(`${item.label}${item.reason ? `：${item.reason}` : ""}`, 120);
        return {
          key: `secret-request:${member.id}:${item.id}`,
          detail: `待输入凭据${detail ? `：${detail}` : ""}`,
        };
      }
    }

    return null;
  });

  const detailed = (
    shell: OrchestrationV2ThreadShell | null,
    evaluation: ClubTaskStatusEvaluation,
    visibility: ClubTaskVisibility,
    humanRequestKey?: string,
    transientReadError = false,
  ) => ({ shell, evaluation, visibility, humanRequestKey, transientReadError });

  const evaluateThreadDetailed = Effect.fn("ClubTaskTracking.evaluateThreadDetailed")(function* (
    threadId: ThreadId,
    viewer?: ClubTaskViewer,
  ) {
    const primaryRes = yield* readShell(threadId);
    if (!primaryRes.ok) {
      return detailed(
        null,
        { threadId, title: String(threadId), state: "active" },
        "owner",
        undefined,
        true,
      );
    }
    const primary = primaryRes.shell;
    if (primary === null || primary.deletedAt !== null || primary.archivedAt !== null) {
      const canSeeTitle =
        viewer === undefined ||
        (primary !== null &&
          (primary.club?.agentId === viewer.agentId || primary.club?.kind === "watch"));
      return detailed(
        primary,
        {
          threadId,
          ...(canSeeTitle && primary?.taskNumber !== undefined
            ? { taskNumber: primary.taskNumber }
            : {}),
          title: canSeeTitle && primary !== null ? primary.title : String(threadId),
          state: "terminal",
          outcome: "closed",
          ...(canSeeTitle
            ? {
                detail:
                  primary === null || primary.deletedAt !== null ? "任务已删除" : "任务已归档",
              }
            : {}),
        },
        canSeeTitle ? "owner" : "inaccessible",
      );
    }

    const visibility = yield* resolveTaskVisibility(primary, viewer);
    if (visibility === "transient_error") {
      return detailed(
        primary,
        {
          threadId: primary.id,
          title: String(primary.id),
          state: "active",
        },
        "owner",
        undefined,
        true,
      );
    }
    if (visibility === "inaccessible") {
      return detailed(
        primary,
        {
          threadId,
          title: String(threadId),
          state: "terminal",
          outcome: "closed",
        },
        "inaccessible",
      );
    }

    const base = {
      threadId: primary.id,
      ...(primary.taskNumber !== undefined ? { taskNumber: primary.taskNumber } : {}),
      title: primary.title,
    };

    let participantAgentIds: ReadonlyArray<string> = [];
    if (primary.club?.kind === "task") {
      const participantsRes = yield* projections.getClubParticipantIds(primary.id).pipe(
        Effect.match({
          onFailure: () => ({ ok: false as const }),
          onSuccess: (ids) => ({ ok: true as const, ids }),
        }),
      );
      if (!participantsRes.ok) {
        return detailed(primary, { ...base, state: "active" }, visibility, undefined, true);
      }
      participantAgentIds = participantsRes.ids;
    }
    const participants: Array<OrchestrationV2ThreadShell> = [];
    for (const agentId of participantAgentIds) {
      const participantRes = yield* readShell(clubParticipantThreadId(primary.id, agentId));
      if (!participantRes.ok) {
        return detailed(primary, { ...base, state: "active" }, visibility, undefined, true);
      }
      const participant = participantRes.shell;
      if (
        participant !== null &&
        participant.deletedAt === null &&
        participant.archivedAt === null
      ) {
        participants.push(participant);
      }
    }
    const members = [primary, ...participants];

    // 1. 待人工介入（审批 / user_input / auth_refresh / secret_request）优先判定为阶段性终态。
    for (const member of members) {
      const memberOwnedByViewer =
        visibility === "owner" &&
        (viewer === undefined ||
          member.id === primary.id ||
          member.club?.agentId === viewer.agentId);
      const pendingHuman = yield* findPendingHumanRequest(member, memberOwnedByViewer);
      if (pendingHuman !== null) {
        const redactedDetail =
          visibility === "peer"
            ? undefined
            : memberOwnedByViewer
              ? pendingHuman.detail
              : "协作 Agent 待人工介入";
        return detailed(
          primary,
          {
            ...base,
            state: "terminal",
            outcome: "needs_human",
            ...(redactedDetail !== undefined ? { detail: redactedDetail } : {}),
          },
          visibility,
          pendingHuman.key,
        );
      }
    }

    // 2. 存在未投递协作消息（club-reply.deliver）则仍处于进行中。
    if (primary.club?.kind === "task") {
      const pendingDeliveriesRes = yield* effectOutbox.hasPendingClubDeliveries(primary.id).pipe(
        Effect.match({
          onFailure: () => ({ ok: false as const }),
          onSuccess: (pending) => ({ ok: true as const, pending }),
        }),
      );
      if (!pendingDeliveriesRes.ok) {
        return detailed(primary, { ...base, state: "active" }, visibility, undefined, true);
      }
      if (pendingDeliveriesRes.pending) {
        return detailed(primary, { ...base, state: "active" }, visibility);
      }
    }

    // 3. 主责或任一协作者活跃，或仍有后台任务 / PR watch 未结束，则处于进行中。
    for (const member of members) {
      if (ACTIVE_THREAD_STATUSES.has(member.status) || member.activityRunStatus != null) {
        return detailed(primary, { ...base, state: "active" }, visibility);
      }
      const activeRunsRes = yield* projections
        .getThreadRecords(member.id, ["runs"], {
          runStatuses: [...ACTIVE_RUN_STATUSES],
          includeOpenDelegatedCompletionRuns: true,
        })
        .pipe(
          Effect.match({
            onFailure: () => ({ ok: false as const }),
            onSuccess: ({ runs }) => ({
              ok: true as const,
              hasActive: runs.some(
                (run) =>
                  ACTIVE_THREAD_STATUSES.has(run.status) ||
                  (run.delegatedCompletion?.disposition === "open" &&
                    run.delegatedCompletion.delivery != null),
              ),
            }),
          }),
        );
      if (!activeRunsRes.ok) {
        return detailed(primary, { ...base, state: "active" }, visibility, undefined, true);
      }
      if (activeRunsRes.hasActive) {
        return detailed(primary, { ...base, state: "active" }, visibility);
      }
      const pendingTasks = member.pendingBackgroundTasks ?? [];
      if (
        backgroundWorkHoldsCompletion(pendingTasks) ||
        pendingTasks.some(isServerWatchTask) ||
        monitorHoldsWakeCompletion(member) ||
        (member.pullRequests?.some((pr) => pr.watch !== undefined) ?? false) ||
        (member.workflowRuns?.length ?? 0) > 0
      ) {
        return detailed(primary, { ...base, state: "active" }, visibility);
      }
    }

    // 4. 全员空闲后区分失败 / 中断停止 / 真正完成。
    if (primary.status === "failed") {
      return detailed(
        primary,
        {
          ...base,
          state: "terminal",
          outcome: "failed",
          ...(visibility === "owner" && primary.lastError
            ? { detail: trimSnippet(primary.lastError, 180) }
            : {}),
        },
        visibility,
      );
    }

    const primaryCompletedMs =
      primary.latestRunCompletedAt !== null && primary.latestRunCompletedAt !== undefined
        ? DateTime.toEpochMillis(primary.latestRunCompletedAt)
        : 0;
    for (const participant of participants) {
      if (participant.status !== "failed") continue;
      const participantAtMs = DateTime.toEpochMillis(
        participant.latestRunCompletedAt ?? participant.updatedAt,
      );
      if (participantAtMs >= primaryCompletedMs) {
        return detailed(
          primary,
          {
            ...base,
            state: "terminal",
            outcome: "failed",
            ...(visibility === "owner" ? { detail: "协作 Agent 执行失败" } : {}),
          },
          visibility,
        );
      }
    }

    if (
      primary.status === "interrupted" ||
      primary.status === "cancelled" ||
      primary.latestRunStopRequested === true
    ) {
      return detailed(
        primary,
        {
          ...base,
          state: "terminal",
          outcome: "stopped",
          ...(visibility === "owner" ? { detail: "任务已中断停止" } : {}),
        },
        visibility,
      );
    }

    return detailed(
      primary,
      {
        ...base,
        state: "terminal",
        outcome: "completed",
      },
      visibility,
    );
  });

  const evaluateTask: ClubTaskTrackingShape["evaluateTask"] = Effect.fn(
    "ClubTaskTracking.evaluateTask",
  )((taskThreadId, viewer) =>
    evaluateThreadDetailed(taskThreadId, viewer).pipe(Effect.map(({ evaluation }) => evaluation)),
  );

  const finalReplyText = Effect.fn("ClubTaskTracking.finalReplyText")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const records = yield* projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: ["assistant_message"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    return records === null ? "" : selectFinalReply(records.turnItems);
  });

  const inspectDmWakeState = Effect.fn("ClubTaskTracking.inspectDmWakeState")(function* (
    dmThreadId: ThreadId,
    wakeMessageId: MessageId,
  ) {
    const res = yield* projections
      .getThreadRecords(dmThreadId, ["runs", "messages"], { messageIds: [wakeMessageId] })
      .pipe(
        Effect.match({
          onFailure: () => ({ ok: false as const }),
          onSuccess: (records) => ({ ok: true as const, records }),
        }),
      );
    if (!res.ok) return { kind: "unavailable" as const };
    const run = res.records.runs.find((candidate) => candidate.userMessageId === wakeMessageId);
    if (run !== undefined) {
      if (run.status === "queued") return { kind: "queued" as const, runId: run.id };
      if (run.status === "cancelled" && run.startedAt === null) {
        return { kind: "cancelled_before_start" as const };
      }
      return { kind: "started_or_done" as const };
    }
    if (res.records.messages.some((message) => message.id === wakeMessageId)) {
      return { kind: "started_or_done" as const };
    }
    return { kind: "missing" as const };
  });

  const dispatchSilentDmWake = Effect.fn("ClubTaskTracking.dispatchSilentDmWake")(
    function* (input: {
      readonly dmThreadId: ThreadId;
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly wakeMeta: NonNullable<OrchestrationMessageContext["clubInternalWake"]>;
    }) {
      const dmStatus = yield* checkDmAvailability(input.dmThreadId);
      if (dmStatus === "permanent_unavailable") {
        return { kind: "permanent_unavailable" as const };
      }
      if (dmStatus === "transient_error") {
        return { kind: "transient_error" as const };
      }
      return yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: input.commandId,
          threadId: input.dmThreadId,
          messageId: input.messageId,
          text: input.text,
          attachments: [],
          context: {
            version: 1,
            records: [],
            clubInternalWake: input.wakeMeta,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.provideService(ClubInternalWakeInput, {
            commandId: input.commandId,
            threadId: input.dmThreadId,
          }),
          Effect.as({ kind: "dispatched" as const, messageId: input.messageId }),
          Effect.catch((error) =>
            Effect.logWarning("私聊静默唤醒派发失败，将按退避策略重试", {
              dmThreadId: input.dmThreadId,
              commandId: input.commandId,
              error,
            }).pipe(Effect.as({ kind: "transient_error" as const })),
          ),
        );
    },
  );

  const cancelQueuedRunWithAuth = Effect.fn("ClubTaskTracking.cancelQueuedRunWithAuth")(function* (
    dmThreadId: ThreadId,
    runId: RunId,
  ) {
    const commandId = CommandId.make(`club-dm-wake-cancel:${shortHash(`${dmThreadId}:${runId}`)}`);
    return yield* orchestrator
      .dispatch({
        type: "queued-run.cancel",
        commandId,
        threadId: dmThreadId,
        runId,
      })
      .pipe(
        Effect.provideService(ClubInternalWakeInput, { commandId, threadId: dmThreadId }),
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("撤销已入队的私聊唤醒失败", {
            dmThreadId,
            runId,
            error,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  const loadTrackingRow = (trackingId: string) =>
    sql<TrackingRow>`
      SELECT * FROM club_task_trackings WHERE tracking_id = ${trackingId} LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => (rows[0] === undefined ? null : rowToRecord(rows[0]))),
      Effect.mapError((cause) => new ClubTaskTrackingError({ operation: "load", cause })),
    );

  const loadTrackingsForTask = (taskThreadId: ThreadId) =>
    sql<TrackingRow>`
      SELECT * FROM club_task_trackings
      WHERE status IN ('active', 'waking', 'revoking', 'woken')
        AND EXISTS (
          SELECT 1 FROM json_each(task_thread_ids_json) WHERE value = ${taskThreadId}
        )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(rowToRecord)),
      Effect.orElseSucceed(() => [] as ReadonlyArray<ClubTaskTrackingRecord>),
    );

  const loadWatchRow = (watchThreadId: ThreadId) =>
    sql<WatchWakeRow>`
      SELECT * FROM club_watch_wakes WHERE watch_thread_id = ${watchThreadId} LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => (rows[0] === undefined ? null : rowToWatchRecord(rows[0]))),
      Effect.orElseSucceed(() => null),
    );

  // 内部锁内辅助函数，外层 Effect.fn 已创建 span。
  const scheduleTrackingCheckLocked: (trackingId: string) => Effect.Effect<void> =
    Effect.fnUntraced(function* (trackingId: string) {
      const record = yield* loadTrackingRow(trackingId).pipe(Effect.orElseSucceed(() => null));
      if (record === null || (record.status !== "active" && record.status !== "waking")) {
        yield* cancelTimer(`track:${trackingId}`);
        return;
      }
      const viewer: ClubTaskViewer = { dmThreadId: record.dmThreadId, agentId: record.agentId };
      const details = yield* Effect.forEach(record.taskThreadIds, (taskId) =>
        evaluateThreadDetailed(taskId, viewer),
      );
      if (details.some((item) => item.transientReadError)) {
        yield* scheduleTimer(
          `track:${trackingId}`,
          retryDelayForAttempt(0),
          scheduleTrackingCheck(trackingId),
          "任务跟踪读取失败重试异常",
        );
        return;
      }
      if (details.some((item) => item.evaluation.state !== "terminal")) {
        yield* cancelTimer(`track:${trackingId}`);
        if (record.status === "waking") {
          yield* reconcileRevokedTrackingLocked(record, 0);
        }
        return;
      }
      yield* scheduleTimer(
        `track:${trackingId}`,
        quiescentDebounce,
        fireTrackingWake(trackingId, 0),
        "任务跟踪防抖唤醒失败",
      );
    });

  const scheduleTrackingCheck: (trackingId: string) => Effect.Effect<void> = Effect.fn(
    "ClubTaskTracking.scheduleTrackingCheck",
  )(function* (trackingId: string) {
    yield* lock.withLock(`track:${trackingId}`, scheduleTrackingCheckLocked(trackingId));
  });

  // 内部锁内辅助函数，外层 Effect.fn 已创建 span。
  const reconcileRevokedTrackingLocked: (
    latest: ClubTaskTrackingRecord,
    attempt: number,
  ) => Effect.Effect<void> = Effect.fnUntraced(function* (
    latest: ClubTaskTrackingRecord,
    attempt: number,
  ) {
    if (latest.status !== "waking" && latest.status !== "woken" && latest.status !== "revoking") {
      return;
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    if (latest.wakeMessageId === null) {
      yield* sql`
        UPDATE club_task_trackings
        SET status = 'active', wake_message_id = NULL, woken_at = NULL, updated_at = ${now}
        WHERE tracking_id = ${latest.trackingId} AND status IN ('waking', 'woken', 'revoking')
      `.pipe(Effect.ignore);
      rememberRecord({ ...latest, status: "active", wakeMessageId: null, wokenAt: null });
      yield* scheduleTrackingCheckLocked(latest.trackingId);
      return;
    }

    // 先落盘 revoking 意图再撤销排队唤醒，防止撤销后崩溃丢失撤回状态。
    if (latest.status !== "revoking") {
      const persisted = yield* sql`
        UPDATE club_task_trackings
        SET status = 'revoking', updated_at = ${now}
        WHERE tracking_id = ${latest.trackingId} AND status IN ('waking', 'woken')
      `.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!persisted) {
        yield* scheduleTimer(
          `track:${latest.trackingId}`,
          retryDelayForAttempt(attempt),
          reconcileRevokedTrackingById(latest.trackingId, attempt + 1),
          "任务跟踪撤回状态落盘重试失败",
        );
        return;
      }
    }

    const wakeState = yield* inspectDmWakeState(latest.dmThreadId, latest.wakeMessageId);
    if (wakeState.kind === "unavailable") {
      yield* scheduleTimer(
        `track:${latest.trackingId}`,
        retryDelayForAttempt(attempt),
        reconcileRevokedTrackingById(latest.trackingId, attempt + 1),
        "任务跟踪撤回状态核对重试失败",
      );
      return;
    }
    if (wakeState.kind === "queued") {
      const cancelled = yield* cancelQueuedRunWithAuth(latest.dmThreadId, wakeState.runId);
      if (!cancelled) {
        yield* scheduleTimer(
          `track:${latest.trackingId}`,
          retryDelayForAttempt(attempt),
          reconcileRevokedTrackingById(latest.trackingId, attempt + 1),
          "任务跟踪撤回排队唤醒重试失败",
        );
        return;
      }
    }
    if (wakeState.kind === "started_or_done") {
      const markedWoken = yield* sql`
        UPDATE club_task_trackings
        SET status = 'woken', woken_at = COALESCE(woken_at, ${now}), updated_at = ${now}
        WHERE tracking_id = ${latest.trackingId} AND status = 'revoking'
      `.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!markedWoken) {
        yield* scheduleTimer(
          `track:${latest.trackingId}`,
          retryDelayForAttempt(attempt),
          reconcileRevokedTrackingById(latest.trackingId, attempt + 1),
          "任务跟踪回写 woken 重试失败",
        );
      } else {
        yield* notifyWatchersChanged;
      }
      return;
    }

    // queued 已撤回、开跑前已取消或从未落地 -> 恢复为 active，并立即重评以防任务已再次到达终态。
    const reverted = yield* sql`
      UPDATE club_task_trackings
      SET status = 'active', wake_message_id = NULL, woken_at = NULL, updated_at = ${now}
      WHERE tracking_id = ${latest.trackingId} AND status = 'revoking'
    `.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!reverted) {
      yield* scheduleTimer(
        `track:${latest.trackingId}`,
        retryDelayForAttempt(attempt),
        reconcileRevokedTrackingById(latest.trackingId, attempt + 1),
        "任务跟踪恢复 active 重试失败",
      );
      return;
    }
    rememberRecord({ ...latest, status: "active", wakeMessageId: null, wokenAt: null });
    yield* notifyWatchersChanged;
    yield* scheduleTrackingCheckLocked(latest.trackingId);
  });

  const reconcileRevokedTrackingById: (
    trackingId: string,
    attempt?: number,
  ) => Effect.Effect<void> = Effect.fn("ClubTaskTracking.reconcileRevokedTracking")(function* (
    trackingId: string,
    attempt = 0,
  ) {
    yield* lock.withLock(
      `track:${trackingId}`,
      Effect.gen(function* () {
        const latest = yield* loadTrackingRow(trackingId).pipe(Effect.orElseSucceed(() => null));
        if (latest === null) return;
        yield* reconcileRevokedTrackingLocked(latest, attempt);
      }),
    );
  });

  const fireTrackingWake: (trackingId: string, attempt?: number) => Effect.Effect<void> = Effect.fn(
    "ClubTaskTracking.fireTrackingWake",
  )(function* (trackingId: string, attempt = 0) {
    yield* lock.withLock(
      `track:${trackingId}`,
      Effect.gen(function* () {
        const record = yield* loadTrackingRow(trackingId).pipe(Effect.orElseSucceed(() => null));
        if (record === null) return;
        if (record.status === "revoking") {
          yield* reconcileRevokedTrackingLocked(record, attempt);
          return;
        }
        if (record.status !== "active" && record.status !== "waking") return;

        const viewer: ClubTaskViewer = { dmThreadId: record.dmThreadId, agentId: record.agentId };
        const details = yield* Effect.forEach(record.taskThreadIds, (taskId) =>
          evaluateThreadDetailed(taskId, viewer),
        );
        if (details.some((item) => item.transientReadError)) {
          yield* scheduleTimer(
            `track:${trackingId}`,
            retryDelayForAttempt(attempt),
            fireTrackingWake(trackingId, attempt + 1),
            "任务跟踪唤醒读取重试失败",
          );
          return;
        }
        if (details.some((item) => item.evaluation.state !== "terminal")) {
          if (record.status === "waking") {
            yield* reconcileRevokedTrackingLocked(record, 0);
          }
          return;
        }

        const now = DateTime.formatIso(yield* DateTime.now);
        const dmStatus = yield* checkDmAvailability(record.dmThreadId);
        if (dmStatus === "permanent_unavailable") {
          yield* sql`
            UPDATE club_task_trackings
            SET status = 'cancelled', cancel_reason = 'dm_unavailable', cancelled_at = ${now}, updated_at = ${now}
            WHERE tracking_id = ${trackingId} AND status IN ('active', 'waking')
          `.pipe(Effect.ignore);
          yield* refreshMemoryIndex();
          yield* notifyWatchersChanged;
          return;
        }
        if (dmStatus === "transient_error") {
          yield* scheduleTimer(
            `track:${trackingId}`,
            retryDelayForAttempt(attempt),
            fireTrackingWake(trackingId, attempt + 1),
            "任务跟踪 DM 状态重试失败",
          );
          return;
        }

        let generation = record.wakeGeneration;
        let wakeIds: { readonly commandId: CommandId; readonly messageId: MessageId };
        let needPersistWaking = true;

        if (record.status === "waking" && record.wakeMessageId !== null) {
          const wakeState = yield* inspectDmWakeState(record.dmThreadId, record.wakeMessageId);
          if (wakeState.kind === "unavailable") {
            yield* scheduleTimer(
              `track:${trackingId}`,
              retryDelayForAttempt(attempt),
              fireTrackingWake(trackingId, attempt + 1),
              "任务跟踪对账重试失败",
            );
            return;
          }
          if (wakeState.kind === "queued" || wakeState.kind === "started_or_done") {
            yield* sql`
              UPDATE club_task_trackings
              SET status = 'woken', woken_at = COALESCE(woken_at, ${now}), updated_at = ${now}
              WHERE tracking_id = ${trackingId} AND status = 'waking'
            `.pipe(Effect.ignore);
            yield* notifyWatchersChanged;
            return;
          }
          if (wakeState.kind === "missing") {
            needPersistWaking = false;
            wakeIds = deterministicWakeIds(
              record.dmThreadId,
              `track:${trackingId}:gen:${generation}`,
            );
          } else {
            // 先前唤醒在开跑前已取消：推进 generation 换新幂等键，避免命中旧 commandId 回执。
            generation = record.wakeGeneration + 1;
            wakeIds = deterministicWakeIds(
              record.dmThreadId,
              `track:${trackingId}:gen:${generation}`,
            );
          }
        } else {
          generation = record.wakeGeneration + 1;
          wakeIds = deterministicWakeIds(
            record.dmThreadId,
            `track:${trackingId}:gen:${generation}`,
          );
        }

        if (needPersistWaking) {
          const persisted = yield* sql`
            UPDATE club_task_trackings
            SET status = 'waking', wake_generation = ${generation}, wake_message_id = ${wakeIds.messageId}, updated_at = ${now}
            WHERE tracking_id = ${trackingId} AND status IN ('active', 'waking')
          `.pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("持久化任务跟踪唤醒状态失败，稍后重试", {
                trackingId,
                error,
              }).pipe(Effect.as(false)),
            ),
          );
          if (!persisted) {
            yield* scheduleTimer(
              `track:${trackingId}`,
              retryDelayForAttempt(attempt),
              fireTrackingWake(trackingId, attempt + 1),
              "任务跟踪唤醒重试失败",
            );
            return;
          }
        }

        const hasOwned = details.some((item) => item.visibility === "owner");
        const { clubAgents } = yield* settings.getSettings.pipe(
          Effect.orElseSucceed(() => ({ clubAgents: {} as Record<string, { name: string }> })),
        );
        const lines = yield* Effect.forEach(
          details,
          Effect.fnUntraced(function* ({ evaluation: item, visibility, shell }) {
            if (visibility === "inaccessible") {
              return `- threadId: ${item.threadId}：已不在当前可见范围`;
            }
            const displayCode =
              item.taskNumber !== undefined
                ? (formatClubTaskDisplayCode("local", item.taskNumber) ?? `#${item.taskNumber}`)
                : null;
            const ref = displayCode !== null ? `${displayCode} ${item.title}` : item.title;
            const detail = visibility === "owner" && item.detail ? `（${item.detail}）` : "";
            const currentOwnerName =
              shell?.club?.agentId && Object.hasOwn(clubAgents, shell.club.agentId)
                ? clubAgents[shell.club.agentId]?.name
                : undefined;
            const scopeHint =
              visibility === "peer"
                ? currentOwnerName
                  ? `（当前由 ${currentOwnerName} 负责，仅可读取公开消息）`
                  : "（跨 Agent 任务，仅可读取公开消息）"
                : "";
            const runId = shell?.latestRunId ?? null;
            const reply =
              item.outcome === "completed" && runId !== null
                ? trimSnippet(
                    yield* finalReplyText(item.threadId, runId),
                    visibility === "owner"
                      ? TRACKING_SUMMARY_MAX_CHARS
                      : TRACKING_PEER_SUMMARY_MAX_CHARS,
                  )
                : "";
            const summary = reply ? `\n  最终回复摘要：${reply.replace(/\n/g, "\n  ")}` : "";
            return `- ${ref}（threadId: ${item.threadId}）：${outcomeLabel(item.outcome)}${detail}${scopeHint}${summary}`;
          }),
        );
        const readHint = hasOwned
          ? "可用 t3_thread_read 读取公开进展；仅对自己主责的任务可用 t3_pending_request 查看待答问题"
          : "仅可用 t3_thread_read 读取公开进展";
        const prompt = [
          "[系统内部唤醒·任务跟踪完成]",
          `你此前按用户要求登记跟踪的以下任务已全部到达终态。请根据下列状态与结果摘要，用一条自然、简洁的回复统一向用户汇报（不要提及本条内部唤醒，也不要重复之前已汇报过的内容）；摘要不足以说明时再按权限查阅（${readHint}）：`,
          ...lines,
          ...(record.note ? [`登记跟踪时的关注重点：${record.note}`] : []),
        ].join("\n");

        const result = yield* dispatchSilentDmWake({
          dmThreadId: record.dmThreadId,
          commandId: wakeIds.commandId,
          messageId: wakeIds.messageId,
          text: prompt,
          wakeMeta: { kind: "task_tracking", trackingId },
        });
        if (result.kind === "permanent_unavailable") {
          yield* sql`
            UPDATE club_task_trackings
            SET status = 'cancelled', cancel_reason = 'dm_unavailable', cancelled_at = ${now}, updated_at = ${now}
            WHERE tracking_id = ${trackingId} AND status IN ('active', 'waking')
          `.pipe(Effect.ignore);
          yield* refreshMemoryIndex();
          yield* notifyWatchersChanged;
          return;
        }
        if (result.kind === "transient_error") {
          yield* scheduleTimer(
            `track:${trackingId}`,
            retryDelayForAttempt(attempt),
            fireTrackingWake(trackingId, attempt + 1),
            "任务跟踪唤醒重试失败",
          );
          return;
        }

        const doneAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE club_task_trackings
          SET status = 'woken', wake_message_id = ${result.messageId}, woken_at = ${doneAt}, updated_at = ${doneAt}
          WHERE tracking_id = ${trackingId} AND status = 'waking'
        `.pipe(
          Effect.catch((error) =>
            Effect.logWarning("任务跟踪唤醒已派发但状态落盘失败，重启将按幂等 ID 对账", {
              trackingId,
              messageId: result.messageId,
              error,
            }),
          ),
        );
        yield* notifyWatchersChanged;
      }),
    );
  });

  const revokeTaskTerminalState = Effect.fn("ClubTaskTracking.revokeTaskTerminalState")(function* (
    taskThreadId: ThreadId,
  ) {
    const records = yield* loadTrackingsForTask(taskThreadId);
    for (const record of records) {
      yield* lock.withLock(
        `track:${record.trackingId}`,
        Effect.gen(function* () {
          yield* cancelTimer(`track:${record.trackingId}`);
          const latest = yield* loadTrackingRow(record.trackingId).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (latest === null) return;
          if (latest.status === "active") {
            // 若仅解除了多张待人工卡中的一张，立即重评整组以免遗漏剩余卡点。
            yield* scheduleTrackingCheckLocked(latest.trackingId);
            return;
          }
          yield* reconcileRevokedTrackingLocked(latest, 0);
        }),
      );
    }
  });

  const computeWatchWakePayload = Effect.fn("ClubTaskTracking.computeWatchWakePayload")(function* (
    watchThreadId: ThreadId,
  ) {
    const { shell, evaluation, humanRequestKey, transientReadError } =
      yield* evaluateThreadDetailed(watchThreadId);
    if (transientReadError) return { kind: "transient_error" as const };
    if (
      shell === null ||
      shell.club?.kind !== "watch" ||
      shell.club.sourceThreadId === undefined ||
      evaluation.state !== "terminal" ||
      evaluation.outcome === "closed" ||
      evaluation.outcome === "stopped"
    ) {
      return { kind: "not_terminal" as const };
    }
    const dmThreadId = shell.club.sourceThreadId;
    const scheduledTaskId: ScheduledTaskId = shell.club.scheduledTaskId;
    const runId = shell.latestRunId;

    if (evaluation.outcome === "needs_human") {
      return {
        kind: "terminal" as const,
        shell,
        dmThreadId,
        scheduledTaskId,
        outcome: evaluation.outcome,
        dedupeKey: humanRequestKey ?? `watch:${watchThreadId}:human:${runId ?? "none"}`,
        summaryBody: evaluation.detail ?? "需要人工介入处理。",
      };
    }
    if (evaluation.outcome === "failed") {
      if (runId === null) return { kind: "not_terminal" as const };
      return {
        kind: "terminal" as const,
        shell,
        dmThreadId,
        scheduledTaskId,
        outcome: evaluation.outcome,
        dedupeKey: `watch:${watchThreadId}:failed:${runId}`,
        summaryBody: evaluation.detail ?? "执行失败，请打开查看详情。",
      };
    }
    if (evaluation.outcome === "completed") {
      if (runId === null) return { kind: "not_terminal" as const };
      const reply = yield* finalReplyText(watchThreadId, runId);
      if (!reply) return { kind: "not_terminal" as const };
      return {
        kind: "terminal" as const,
        shell,
        dmThreadId,
        scheduledTaskId,
        outcome: evaluation.outcome,
        dedupeKey: `watch:${watchThreadId}:completed:${runId}`,
        summaryBody: trimSnippet(reply, WATCH_SUMMARY_MAX_CHARS),
      };
    }
    return { kind: "not_terminal" as const };
  });

  // 内部锁内辅助函数，外层 Effect.fn 已创建 span。
  const revokeQueuedWatchIfNeededLocked: (
    existing: WatchWakeRecord,
    retryAction: Effect.Effect<void>,
    attempt: number,
  ) => Effect.Effect<"proceed" | "handled"> = Effect.fnUntraced(function* (
    existing: WatchWakeRecord,
    retryAction: Effect.Effect<void>,
    attempt: number,
  ) {
    if (
      (existing.status !== "waking" && existing.status !== "woken") ||
      existing.wakeMessageId === null
    ) {
      return "proceed" as const;
    }
    const oldState = yield* inspectDmWakeState(existing.dmThreadId, existing.wakeMessageId);
    if (oldState.kind === "unavailable") {
      yield* scheduleTimer(
        `watch:${existing.watchThreadId}`,
        retryDelayForAttempt(attempt),
        retryAction,
        "定时盯办旧唤醒状态重试失败",
      );
      return "handled" as const;
    }
    if (oldState.kind === "queued") {
      yield* reconcileRevokedWatchLocked(existing, 0);
      return "handled" as const;
    }
    return "proceed" as const;
  });

  // 内部锁内辅助函数，外层 Effect.fn 已创建 span。
  const scheduleWatchCheckLocked: (watchThreadId: ThreadId) => Effect.Effect<void> =
    Effect.fnUntraced(function* (watchThreadId: ThreadId) {
      const key = `watch:${watchThreadId}`;
      const existing = yield* loadWatchRow(watchThreadId);
      if (existing?.status === "revoking") {
        yield* reconcileRevokedWatchLocked(existing, 0);
        return;
      }
      const computed = yield* computeWatchWakePayload(watchThreadId);
      if (computed.kind === "transient_error") {
        yield* scheduleTimer(
          key,
          retryDelayForAttempt(0),
          scheduleWatchCheck(watchThreadId),
          "定时盯办读取失败重试异常",
        );
        return;
      }
      if (computed.kind === "not_terminal") {
        yield* cancelTimer(key);
        if (existing !== null) {
          if (existing.status === "pending" || existing.status === "waking") {
            yield* reconcileRevokedWatchLocked(existing, 0);
          } else if (existing.status === "woken") {
            yield* revokeQueuedWatchIfNeededLocked(existing, scheduleWatchCheck(watchThreadId), 0);
          }
        }
        return;
      }
      if (existing?.status === "woken" && existing.dedupeKey === computed.dedupeKey) {
        yield* cancelTimer(key);
        return;
      }
      if (existing !== null && existing.dedupeKey !== computed.dedupeKey) {
        const gate = yield* revokeQueuedWatchIfNeededLocked(
          existing,
          scheduleWatchCheck(watchThreadId),
          0,
        );
        if (gate === "handled") return;
      }
      if (existing?.status !== "waking" || existing.dedupeKey !== computed.dedupeKey) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO club_watch_wakes (
            watch_thread_id, dm_thread_id, scheduled_task_id, dedupe_key,
            status, wake_generation, wake_message_id, updated_at
          ) VALUES (
            ${watchThreadId}, ${computed.dmThreadId}, ${computed.scheduledTaskId}, ${computed.dedupeKey},
            'pending', ${existing?.wakeGeneration ?? 0}, NULL, ${now}
          )
          ON CONFLICT(watch_thread_id) DO UPDATE SET
            dm_thread_id = excluded.dm_thread_id,
            scheduled_task_id = excluded.scheduled_task_id,
            dedupe_key = excluded.dedupe_key,
            status = 'pending',
            wake_message_id = NULL,
            updated_at = excluded.updated_at
        `.pipe(Effect.ignore);
      }
      yield* scheduleTimer(
        key,
        quiescentDebounce,
        fireWatchWake(watchThreadId, 0),
        "定时盯办防抖唤醒失败",
      );
    });

  const scheduleWatchCheck: (watchThreadId: ThreadId) => Effect.Effect<void> = Effect.fn(
    "ClubTaskTracking.scheduleWatchCheck",
  )(function* (watchThreadId: ThreadId) {
    yield* lock.withLock(`watch:${watchThreadId}`, scheduleWatchCheckLocked(watchThreadId));
  });

  // 内部锁内辅助函数，外层 Effect.fn 已创建 span。
  const reconcileRevokedWatchLocked: (
    row: WatchWakeRecord,
    attempt: number,
  ) => Effect.Effect<void> = Effect.fnUntraced(function* (row: WatchWakeRecord, attempt: number) {
    if (row.status === "idle") return;
    const now = DateTime.formatIso(yield* DateTime.now);
    if (row.status === "pending" || row.wakeMessageId === null) {
      yield* sql`
        UPDATE club_watch_wakes
        SET status = 'idle', dedupe_key = '', wake_message_id = NULL, updated_at = ${now}
        WHERE watch_thread_id = ${row.watchThreadId}
      `.pipe(Effect.ignore);
      yield* scheduleWatchCheckLocked(row.watchThreadId);
      return;
    }

    if (row.status !== "revoking") {
      const persisted = yield* sql`
        UPDATE club_watch_wakes
        SET status = 'revoking', updated_at = ${now}
        WHERE watch_thread_id = ${row.watchThreadId} AND status IN ('waking', 'woken')
      `.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!persisted) {
        yield* scheduleTimer(
          `watch:${row.watchThreadId}`,
          retryDelayForAttempt(attempt),
          reconcileRevokedWatchById(row.watchThreadId, attempt + 1),
          "定时盯办撤回状态落盘重试失败",
        );
        return;
      }
    }

    const wakeState = yield* inspectDmWakeState(row.dmThreadId, row.wakeMessageId);
    if (wakeState.kind === "unavailable") {
      yield* scheduleTimer(
        `watch:${row.watchThreadId}`,
        retryDelayForAttempt(attempt),
        reconcileRevokedWatchById(row.watchThreadId, attempt + 1),
        "定时盯办撤回状态核对重试失败",
      );
      return;
    }
    if (wakeState.kind === "queued") {
      const cancelled = yield* cancelQueuedRunWithAuth(row.dmThreadId, wakeState.runId);
      if (!cancelled) {
        yield* scheduleTimer(
          `watch:${row.watchThreadId}`,
          retryDelayForAttempt(attempt),
          reconcileRevokedWatchById(row.watchThreadId, attempt + 1),
          "定时盯办撤回排队唤醒重试失败",
        );
        return;
      }
    }
    if (wakeState.kind === "started_or_done") {
      const markedWoken = yield* sql`
        UPDATE club_watch_wakes
        SET status = 'woken', updated_at = ${now}
        WHERE watch_thread_id = ${row.watchThreadId} AND status = 'revoking'
      `.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!markedWoken) {
        yield* scheduleTimer(
          `watch:${row.watchThreadId}`,
          retryDelayForAttempt(attempt),
          reconcileRevokedWatchById(row.watchThreadId, attempt + 1),
          "定时盯办回写 woken 重试失败",
        );
      }
      return;
    }

    const reset = yield* sql`
      UPDATE club_watch_wakes
      SET status = 'idle', dedupe_key = '', wake_message_id = NULL, updated_at = ${now}
      WHERE watch_thread_id = ${row.watchThreadId} AND status = 'revoking'
    `.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!reset) {
      yield* scheduleTimer(
        `watch:${row.watchThreadId}`,
        retryDelayForAttempt(attempt),
        reconcileRevokedWatchById(row.watchThreadId, attempt + 1),
        "定时盯办恢复 idle 重试失败",
      );
      return;
    }
    yield* scheduleWatchCheckLocked(row.watchThreadId);
  });

  const reconcileRevokedWatchById: (
    watchThreadId: ThreadId,
    attempt?: number,
  ) => Effect.Effect<void> = Effect.fn("ClubTaskTracking.reconcileRevokedWatch")(function* (
    watchThreadId: ThreadId,
    attempt = 0,
  ) {
    yield* lock.withLock(
      `watch:${watchThreadId}`,
      Effect.gen(function* () {
        const existing = yield* loadWatchRow(watchThreadId);
        if (existing === null) return;
        yield* reconcileRevokedWatchLocked(existing, attempt);
      }),
    );
  });

  const fireWatchWake: (watchThreadId: ThreadId, attempt?: number) => Effect.Effect<void> =
    Effect.fn("ClubTaskTracking.fireWatchWake")(function* (watchThreadId: ThreadId, attempt = 0) {
      yield* lock.withLock(
        `watch:${watchThreadId}`,
        Effect.gen(function* () {
          const existing = yield* loadWatchRow(watchThreadId);
          if (existing?.status === "revoking") {
            yield* reconcileRevokedWatchLocked(existing, attempt);
            return;
          }
          const computed = yield* computeWatchWakePayload(watchThreadId);
          if (computed.kind === "transient_error") {
            yield* scheduleTimer(
              `watch:${watchThreadId}`,
              retryDelayForAttempt(attempt),
              fireWatchWake(watchThreadId, attempt + 1),
              "定时盯办唤醒读取重试失败",
            );
            return;
          }
          if (computed.kind === "not_terminal") {
            if (existing !== null) {
              if (existing.status === "pending" || existing.status === "waking") {
                yield* reconcileRevokedWatchLocked(existing, 0);
              } else if (existing.status === "woken") {
                yield* revokeQueuedWatchIfNeededLocked(
                  existing,
                  fireWatchWake(watchThreadId, attempt + 1),
                  attempt,
                );
              }
            }
            return;
          }
          if (existing?.status === "woken" && existing.dedupeKey === computed.dedupeKey) {
            return;
          }
          if (existing !== null && existing.dedupeKey !== computed.dedupeKey) {
            const gate = yield* revokeQueuedWatchIfNeededLocked(
              existing,
              fireWatchWake(watchThreadId, attempt + 1),
              attempt,
            );
            if (gate === "handled") return;
          }

          const now = DateTime.formatIso(yield* DateTime.now);
          const dmStatus = yield* checkDmAvailability(computed.dmThreadId);
          if (dmStatus === "permanent_unavailable") {
            if (existing !== null) {
              yield* sql`
                UPDATE club_watch_wakes
                SET status = 'idle', dedupe_key = '', wake_message_id = NULL, updated_at = ${now}
                WHERE watch_thread_id = ${watchThreadId}
              `.pipe(Effect.ignore);
            }
            return;
          }
          if (dmStatus === "transient_error") {
            yield* scheduleTimer(
              `watch:${watchThreadId}`,
              retryDelayForAttempt(attempt),
              fireWatchWake(watchThreadId, attempt + 1),
              "定时盯办 DM 状态重试失败",
            );
            return;
          }

          let generation = existing?.wakeGeneration ?? 0;
          let wakeIds: { readonly commandId: CommandId; readonly messageId: MessageId };
          let needPersistWaking = true;

          if (
            existing?.status === "waking" &&
            existing.dedupeKey === computed.dedupeKey &&
            existing.wakeMessageId !== null
          ) {
            const wakeState = yield* inspectDmWakeState(
              computed.dmThreadId,
              existing.wakeMessageId,
            );
            if (wakeState.kind === "unavailable") {
              yield* scheduleTimer(
                `watch:${watchThreadId}`,
                retryDelayForAttempt(attempt),
                fireWatchWake(watchThreadId, attempt + 1),
                "定时盯办对账重试失败",
              );
              return;
            }
            if (wakeState.kind === "queued" || wakeState.kind === "started_or_done") {
              yield* sql`
                UPDATE club_watch_wakes
                SET status = 'woken', updated_at = ${now}
                WHERE watch_thread_id = ${watchThreadId} AND status = 'waking'
              `.pipe(Effect.ignore);
              return;
            }
            if (wakeState.kind === "missing") {
              needPersistWaking = false;
              wakeIds = deterministicWakeIds(
                computed.dmThreadId,
                `watch:${watchThreadId}:gen:${generation}`,
              );
            } else {
              generation += 1;
              wakeIds = deterministicWakeIds(
                computed.dmThreadId,
                `watch:${watchThreadId}:gen:${generation}`,
              );
            }
          } else {
            generation += 1;
            wakeIds = deterministicWakeIds(
              computed.dmThreadId,
              `watch:${watchThreadId}:gen:${generation}`,
            );
          }

          if (needPersistWaking) {
            const persisted = yield* sql`
              INSERT INTO club_watch_wakes (
                watch_thread_id, dm_thread_id, scheduled_task_id, dedupe_key,
                status, wake_generation, wake_message_id, updated_at
              ) VALUES (
                ${watchThreadId}, ${computed.dmThreadId}, ${computed.scheduledTaskId}, ${computed.dedupeKey},
                'waking', ${generation}, ${wakeIds.messageId}, ${now}
              )
              ON CONFLICT(watch_thread_id) DO UPDATE SET
                dm_thread_id = excluded.dm_thread_id,
                scheduled_task_id = excluded.scheduled_task_id,
                dedupe_key = excluded.dedupe_key,
                status = 'waking',
                wake_generation = excluded.wake_generation,
                wake_message_id = excluded.wake_message_id,
                updated_at = excluded.updated_at
            `.pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("持久化定时盯办唤醒状态失败，稍后重试", {
                  watchThreadId,
                  error,
                }).pipe(Effect.as(false)),
              ),
            );
            if (!persisted) {
              yield* scheduleTimer(
                `watch:${watchThreadId}`,
                retryDelayForAttempt(attempt),
                fireWatchWake(watchThreadId, attempt + 1),
                "定时盯办唤醒重试失败",
              );
              return;
            }
          }

          const prompt = [
            "[系统内部唤醒·定时盯办结果]",
            `定时盯办「${computed.shell.title}」（watchThreadId: ${watchThreadId}）本次执行已到达终态，请直接整理成简洁自然的中文回复向用户播报（不要提及本条内部唤醒；如需补充细节可用 t3_thread_read 查看该盯办线程）：`,
            `状态：${outcomeLabel(computed.outcome)}`,
            "结果摘要：",
            computed.summaryBody,
          ].join("\n");

          const result = yield* dispatchSilentDmWake({
            dmThreadId: computed.dmThreadId,
            commandId: wakeIds.commandId,
            messageId: wakeIds.messageId,
            text: prompt,
            wakeMeta: { kind: "watch", scheduledTaskId: computed.scheduledTaskId },
          });
          if (result.kind === "permanent_unavailable") {
            yield* sql`
              UPDATE club_watch_wakes
              SET status = 'idle', dedupe_key = '', wake_message_id = NULL, updated_at = ${now}
              WHERE watch_thread_id = ${watchThreadId}
            `.pipe(Effect.ignore);
            return;
          }
          if (result.kind === "transient_error") {
            yield* scheduleTimer(
              `watch:${watchThreadId}`,
              retryDelayForAttempt(attempt),
              fireWatchWake(watchThreadId, attempt + 1),
              "定时盯办唤醒重试失败",
            );
            return;
          }

          const doneAt = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            UPDATE club_watch_wakes
            SET status = 'woken', wake_message_id = ${result.messageId}, updated_at = ${doneAt}
            WHERE watch_thread_id = ${watchThreadId} AND status = 'waking'
          `.pipe(
            Effect.catch((error) =>
              Effect.logWarning("定时盯办唤醒已派发但状态落盘失败，重启将按幂等 ID 对账", {
                watchThreadId,
                messageId: result.messageId,
                error,
              }),
            ),
          );
        }),
      );
    });

  const revokeWatchTerminalState = Effect.fn("ClubTaskTracking.revokeWatchTerminalState")(
    function* (watchThreadId: ThreadId) {
      yield* lock.withLock(
        `watch:${watchThreadId}`,
        Effect.gen(function* () {
          yield* cancelTimer(`watch:${watchThreadId}`);
          const existing = yield* loadWatchRow(watchThreadId);
          if (existing === null || existing.status === "idle") {
            yield* scheduleWatchCheckLocked(watchThreadId);
            return;
          }
          yield* reconcileRevokedWatchLocked(existing, 0);
        }),
      );
    },
  );

  const cancelTrackingsForDm = Effect.fn("ClubTaskTracking.cancelTrackingsForDm")(function* (
    dmThreadId: ThreadId,
  ) {
    const rows = yield* sql<TrackingRow>`
      SELECT * FROM club_task_trackings
      WHERE dm_thread_id = ${dmThreadId} AND status IN ('active', 'waking', 'revoking')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => [] as ReadonlyArray<TrackingRow>),
    );
    const now = DateTime.formatIso(yield* DateTime.now);
    for (const row of rows) {
      yield* cancelTimer(`track:${row.tracking_id}`);
    }
    if (rows.length > 0) {
      yield* sql`
        UPDATE club_task_trackings
        SET status = 'cancelled', cancel_reason = 'dm_unavailable', cancelled_at = ${now}, updated_at = ${now}
        WHERE dm_thread_id = ${dmThreadId} AND status IN ('active', 'waking', 'revoking')
      `.pipe(Effect.ignore);
      yield* refreshMemoryIndex();
      yield* notifyWatchersChanged;
    }
  });

  const cancelPendingWakeLocked = Effect.fn("ClubTaskTracking.cancelPendingWakeLocked")(function* (
    record: ClubTaskTrackingRecord,
  ) {
    if (record.status === "active") {
      return "cancelled_or_none" as const;
    }
    if (
      (record.status === "waking" || record.status === "revoking" || record.status === "woken") &&
      record.wakeMessageId !== null
    ) {
      const wakeState = yield* inspectDmWakeState(record.dmThreadId, record.wakeMessageId);
      if (wakeState.kind === "started_or_done") {
        return "already_delivered" as const;
      }
      if (wakeState.kind === "queued") {
        const cancelled = yield* cancelQueuedRunWithAuth(record.dmThreadId, wakeState.runId);
        return cancelled ? ("cancelled_or_none" as const) : ("already_delivered" as const);
      }
      if (wakeState.kind === "unavailable" && record.status === "woken") {
        return "already_delivered" as const;
      }
      return "cancelled_or_none" as const;
    }
    if (record.status === "woken") {
      return "already_delivered" as const;
    }
    return "cancelled_or_none" as const;
  });

  const hasActiveDuplicateTracking = Effect.fn("ClubTaskTracking.hasActiveDuplicateTracking")(
    function* (
      dmThreadId: ThreadId,
      remainingIds: ReadonlyArray<ThreadId>,
      excludeTrackingId: string,
    ) {
      const encoded = encodeThreadIds(remainingIds);
      const rows = yield* sql<{ readonly tracking_id: string }>`
        SELECT tracking_id FROM club_task_trackings
        WHERE dm_thread_id = ${dmThreadId}
          AND task_thread_ids_json = ${encoded}
          AND tracking_id != ${excludeTrackingId}
          AND status IN ('active', 'waking', 'revoking')
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly tracking_id: string }>),
      );
      return rows.length > 0;
    },
  );

  const unwatchThreadPullRequest = Effect.fn("ClubTaskTracking.unwatchThreadPullRequest")(
    function* (
      threadId: ThreadId,
      pr: { readonly host: string; readonly repository: string; readonly number: number },
      prefix: string,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const digest = shortHash(
        `${prefix}:${threadId}:${pr.host}:${pr.repository}:${pr.number}:${now}`,
      );
      return yield* orchestrator
        .dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${prefix}:${digest}`),
          threadId,
          host: pr.host,
          repository: pr.repository,
          number: pr.number,
          watching: false,
        })
        .pipe(
          Effect.as(true),
          Effect.tapError((cause) =>
            Effect.logWarning("取消 PR 监听失败", {
              threadId,
              host: pr.host,
              repository: pr.repository,
              number: pr.number,
              cause,
            }),
          ),
          Effect.orElseSucceed(() => false),
        );
    },
  );

  const unwatchThreadWorkflowRun = Effect.fn("ClubTaskTracking.unwatchThreadWorkflowRun")(
    function* (
      threadId: ThreadId,
      run: { readonly host: string; readonly repository: string; readonly runId: number },
      prefix: string,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const digest = shortHash(
        `${prefix}:${threadId}:${run.host}:${run.repository}:${run.runId}:${now}`,
      );
      return yield* orchestrator
        .dispatch({
          type: "thread.workflow-run.watch",
          commandId: CommandId.make(`${prefix}:${digest}`),
          threadId,
          host: run.host,
          repository: run.repository,
          runId: run.runId,
          watching: false,
        })
        .pipe(
          Effect.as(true),
          Effect.tapError((cause) =>
            Effect.logWarning("取消流水线监听失败", {
              threadId,
              host: run.host,
              repository: run.repository,
              runId: run.runId,
              cause,
            }),
          ),
          Effect.orElseSucceed(() => false),
        );
    },
  );

  const enforceAgentUsageLimit: ClubTaskTrackingShape["enforceAgentUsageLimit"] = Effect.fn(
    "ClubTaskTracking.enforceAgentUsageLimit",
  )(function* ({ agentId, resetAt }) {
    return yield* lock.withLock(
      `usage-limit:${agentId}`,
      Effect.gen(function* () {
        const trackingRows = yield* sql<TrackingRow>`
          SELECT * FROM club_task_trackings
          WHERE agent_id = ${agentId} AND status IN ('active', 'waking', 'revoking', 'woken')
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => [] as ReadonlyArray<TrackingRow>),
        );
        let cancelledTrackings = 0;
        const now = DateTime.formatIso(yield* DateTime.now);
        for (const row of trackingRows) {
          yield* lock.withLock(
            `track:${row.tracking_id}`,
            Effect.gen(function* () {
              const existing = yield* loadTrackingRow(row.tracking_id).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (
                existing === null ||
                existing.agentId !== agentId ||
                existing.status === "cancelled"
              ) {
                return;
              }
              yield* cancelTimer(`track:${existing.trackingId}`);
              const wakeResult = yield* cancelPendingWakeLocked(existing);
              if (wakeResult === "already_delivered") {
                return;
              }
              const updated = yield* sql<{ readonly tracking_id: string }>`
                UPDATE club_task_trackings
                SET status = 'cancelled',
                    cancel_reason = 'agent_usage_limit',
                    cancelled_at = ${now},
                    updated_at = ${now}
                WHERE tracking_id = ${existing.trackingId} AND status != 'cancelled'
                RETURNING tracking_id
              `.pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("额度耗尽取消任务跟踪失败", {
                    trackingId: existing.trackingId,
                    cause,
                  }),
                ),
                Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly tracking_id: string }>),
              );
              if (updated.length > 0) {
                cancelledTrackings += 1;
              }
            }),
          );
        }

        let pausedWatches = 0;
        if (Option.isSome(scheduledTasksOption)) {
          const paused = yield* scheduledTasksOption.value
            .pauseClubAgentTasks(agentId, "agent_usage_limit")
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("额度耗尽暂停 Agent 定时盯办失败", { agentId, cause }),
              ),
              Effect.orElseSucceed(() => [] as ReadonlyArray<ScheduledTask>),
            );
          pausedWatches = paused.length;
        }

        let unwatchedPrs = 0;
        let unwatchedWorkflowRuns = 0;
        const snapshot = yield* projections.readShellSnapshot().pipe(
          Effect.flatten,
          Effect.tapError((cause) =>
            Effect.logWarning("额度耗尽读取线程快照失败", { agentId, cause }),
          ),
          Effect.orElseSucceed(() => null),
        );
        const agentWatchThreadIds = new Set<ThreadId>();
        for (const thread of snapshot?.threads ?? []) {
          if (
            thread.deletedAt !== null ||
            thread.archivedAt !== null ||
            thread.club?.agentId !== agentId
          ) {
            continue;
          }
          if (thread.club.kind === "watch") {
            agentWatchThreadIds.add(thread.id);
          }
          for (const pr of visibleThreadPullRequests(thread.pullRequests ?? [])) {
            if (pr.watch === undefined) continue;
            const ok = yield* unwatchThreadPullRequest(thread.id, pr, "club-limit-unwatch");
            if (ok) unwatchedPrs += 1;
          }
          for (const run of threadWorkflowRunsOf(thread)) {
            const ok = yield* unwatchThreadWorkflowRun(thread.id, run, "club-limit-unwatch-wf");
            if (ok) unwatchedWorkflowRuns += 1;
          }
        }

        // 同步清理该 Agent 挂起的 watch 唤醒定时器与排队中的 DM 唤醒，避免失败的 watch 线程反手再次唤醒耗尽额度的 Agent。
        if (agentWatchThreadIds.size > 0) {
          const watchRows = yield* sql<WatchWakeRow>`
            SELECT * FROM club_watch_wakes
            WHERE status IN ('pending', 'waking', 'revoking', 'woken')
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.orElseSucceed(() => [] as ReadonlyArray<WatchWakeRow>),
          );
          for (const row of watchRows) {
            const watchRecord = rowToWatchRecord(row);
            if (!agentWatchThreadIds.has(watchRecord.watchThreadId)) continue;
            yield* lock.withLock(
              `watch:${watchRecord.watchThreadId}`,
              Effect.gen(function* () {
                const latest = yield* loadWatchRow(watchRecord.watchThreadId).pipe(
                  Effect.orElseSucceed(() => null),
                );
                if (latest === null || latest.status === "idle") return;
                yield* cancelTimer(`watch:${latest.watchThreadId}`);
                if (
                  (latest.status === "waking" ||
                    latest.status === "revoking" ||
                    latest.status === "woken") &&
                  latest.wakeMessageId !== null
                ) {
                  const wakeState = yield* inspectDmWakeState(
                    latest.dmThreadId,
                    latest.wakeMessageId,
                  );
                  if (wakeState.kind === "queued") {
                    const cancelled = yield* cancelQueuedRunWithAuth(
                      latest.dmThreadId,
                      wakeState.runId,
                    );
                    if (!cancelled) return;
                  } else if (wakeState.kind === "started_or_done" || latest.status === "woken") {
                    return;
                  }
                } else if (latest.status === "woken") {
                  return;
                }
                yield* sql`
                  UPDATE club_watch_wakes
                  SET status = 'idle', wake_message_id = NULL, updated_at = ${now}
                  WHERE watch_thread_id = ${latest.watchThreadId}
                `.pipe(Effect.ignore);
              }),
            );
          }
        }

        if (cancelledTrackings > 0) {
          yield* refreshMemoryIndex();
        }
        if (
          cancelledTrackings > 0 ||
          pausedWatches > 0 ||
          unwatchedPrs > 0 ||
          unwatchedWorkflowRuns > 0
        ) {
          yield* notifyWatchersChanged;
          yield* Effect.logInfo("Agent 额度耗尽，已自动终止/暂停监听任务", {
            agentId,
            resetAt: resetAt ?? null,
            cancelledTrackings,
            pausedWatches,
            unwatchedPrs,
            unwatchedWorkflowRuns,
          });
        }

        return { cancelledTrackings, pausedWatches, unwatchedPrs, unwatchedWorkflowRuns };
      }),
    );
  });

  const maybeEnforceUsageLimitOnRunFailed = Effect.fn(
    "ClubTaskTracking.maybeEnforceUsageLimitOnRunFailed",
  )(function* (threadId: ThreadId, runId: RunId) {
    const shell = yield* getShellOrNull(threadId);
    const agentId = shell?.club?.agentId;
    if (shell === null || !agentId) return { enforced: false, isWatchThread: false };

    const { turnItems } = yield* projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: ["error"],
      })
      .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
    const terminalError = turnItems.findLast(
      (item) => item.type === "error" && item.status === "failed",
    );
    const failure =
      terminalError?.type === "error"
        ? terminalError.failure
        : shell.latestRunId === runId && shell.lastErrorClass === "usage_limit"
          ? {
              class: "usage_limit" as const,
              code: shell.lastErrorCode ?? null,
              resetAt: shell.usageLimitResetAt ?? undefined,
            }
          : null;
    if (failure === null || failure.class !== "usage_limit") {
      return { enforced: false, isWatchThread: shell.club?.kind === "watch" };
    }

    const providers = Option.isSome(providerRegistryOption)
      ? yield* providerRegistryOption.value.getProviders.pipe(Effect.orElseSucceed(() => []))
      : [];
    const provider = providers.find((item) => item.instanceId === shell.providerInstanceId);
    const model = shell.modelSelection?.model;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);

    if (!isHardUsageLimitFailure({ failure, provider, model, nowMs })) {
      return { enforced: false, isWatchThread: shell.club?.kind === "watch" };
    }

    yield* enforceAgentUsageLimit({ agentId, resetAt: failure.resetAt ?? null });
    return { enforced: true, isWatchThread: shell.club?.kind === "watch" };
  });

  const cleanupTrackingsForHandoff: ClubTaskTrackingShape["cleanupTrackingsForHandoff"] = Effect.fn(
    "ClubTaskTracking.cleanupTrackingsForHandoff",
  )(function* ({ taskThreadId, fromAgentId }) {
    const records = yield* loadTrackingsForTask(taskThreadId);
    const owned = records.filter(
      (record) =>
        record.agentId === fromAgentId &&
        (record.status === "active" ||
          record.status === "waking" ||
          record.status === "revoking" ||
          record.status === "woken"),
    );
    let cancelledCount = 0;
    let trimmedCount = 0;
    const toRecheck: Array<string> = [];

    for (const candidate of owned) {
      yield* lock.withLock(
        `track:${candidate.trackingId}`,
        Effect.gen(function* () {
          const existing = yield* loadTrackingRow(candidate.trackingId).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (
            existing === null ||
            existing.agentId !== fromAgentId ||
            existing.status === "cancelled" ||
            !existing.taskThreadIds.includes(taskThreadId)
          ) {
            return;
          }
          yield* cancelTimer(`track:${existing.trackingId}`);
          const wakeResult = yield* cancelPendingWakeLocked(existing);
          if (wakeResult === "already_delivered") {
            return;
          }

          const now = DateTime.formatIso(yield* DateTime.now);
          const remaining = existing.taskThreadIds.filter((id) => id !== taskThreadId);
          const shouldCancel =
            remaining.length === 0 ||
            (yield* hasActiveDuplicateTracking(
              existing.dmThreadId,
              remaining,
              existing.trackingId,
            ));
          if (shouldCancel) {
            const updated = yield* sql<{ readonly tracking_id: string }>`
              UPDATE club_task_trackings
              SET status = 'cancelled',
                  cancel_reason = 'handoff_cleanup',
                  cancelled_at = ${now},
                  updated_at = ${now}
              WHERE tracking_id = ${existing.trackingId} AND status != 'cancelled'
              RETURNING tracking_id
            `.pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly tracking_id: string }>),
            );
            if (updated.length > 0) {
              cancelledCount += 1;
            }
            return;
          }

          const updated = yield* sql<{ readonly tracking_id: string }>`
            UPDATE club_task_trackings
            SET task_thread_ids_json = ${encodeThreadIds(remaining)},
                status = 'active',
                wake_message_id = NULL,
                woken_at = NULL,
                updated_at = ${now}
            WHERE tracking_id = ${existing.trackingId} AND status != 'cancelled'
            RETURNING tracking_id
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly tracking_id: string }>));
          if (updated.length > 0) {
            trimmedCount += 1;
            toRecheck.push(existing.trackingId);
          }
        }),
      );
    }

    if (cancelledCount > 0 || trimmedCount > 0) {
      yield* refreshMemoryIndex();
      yield* notifyWatchersChanged;
      for (const trackingId of toRecheck) {
        yield* FiberSet.run(eventTasks)(scheduleTrackingCheck(trackingId));
      }
    }

    return { cancelledCount, trimmedCount };
  });

  const isIdleCompactionRun = (userMessageId: MessageId | undefined): boolean =>
    userMessageId?.startsWith("idle-compact:") === true;

  const handleThreadChange = Effect.fn("ClubTaskTracking.handleThreadChange")(function* (
    eventThreadId: ThreadId,
    kind: "active" | "check",
    userMessageId?: MessageId,
  ) {
    if (isIdleCompactionRun(userMessageId)) {
      return;
    }
    const rootTaskId = parseClubParticipantSourceThreadId(eventThreadId) ?? eventThreadId;
    if (trackedTaskIds.has(rootTaskId)) {
      if (kind === "active") {
        yield* revokeTaskTerminalState(rootTaskId);
      } else {
        const records = yield* loadTrackingsForTask(rootTaskId);
        for (const record of records) {
          if (record.status === "revoking") {
            yield* reconcileRevokedTrackingById(record.trackingId, 0);
          } else if (record.status === "active" || record.status === "waking") {
            yield* scheduleTrackingCheck(record.trackingId);
          }
        }
      }
      return;
    }

    // 仅针对 DM 定时盯办线程（kind === "watch"）走统一终态+防抖静默唤醒；未登记的普通任务零打扰。
    if (parseClubParticipantSourceThreadId(eventThreadId) !== null) return;
    if (nonWatchThreadIds.has(eventThreadId)) return;
    const shell = yield* getShellOrNull(eventThreadId);
    if (shell === null) {
      if ((yield* loadWatchRow(eventThreadId)) !== null) {
        yield* scheduleWatchCheck(eventThreadId);
      }
      return;
    }
    if (shell.club?.kind !== "watch" || shell.club.sourceThreadId === undefined) {
      rememberNonWatchThread(eventThreadId);
      return;
    }
    if (kind === "active") {
      yield* revokeWatchTerminalState(eventThreadId);
    } else {
      yield* scheduleWatchCheck(eventThreadId);
    }
  });

  const processEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    switch (event.type) {
      case "run.created":
        yield* FiberSet.run(eventTasks)(
          handleThreadChange(event.threadId, "active", event.payload.userMessageId),
        );
        return;
      case "run.updated": {
        if (isIdleCompactionRun(event.payload.userMessageId)) {
          return;
        }
        const status = event.payload.status;
        if (
          ACTIVE_THREAD_STATUSES.has(status) ||
          (event.payload.delegatedCompletion?.disposition === "open" &&
            event.payload.delegatedCompletion.delivery != null)
        ) {
          yield* FiberSet.run(eventTasks)(
            handleThreadChange(event.threadId, "active", event.payload.userMessageId),
          );
          return;
        }
        yield* FiberSet.run(eventTasks)(
          Effect.gen(function* () {
            if (status === "failed") {
              const limitOutcome = yield* maybeEnforceUsageLimitOnRunFailed(
                event.threadId,
                event.payload.id,
              );
              if (limitOutcome.enforced && limitOutcome.isWatchThread) {
                return;
              }
            }
            yield* handleThreadChange(event.threadId, "check", event.payload.userMessageId);
          }),
        );
        return;
      }
      case "subagent.updated":
        yield* FiberSet.run(eventTasks)(
          handleThreadChange(
            event.threadId,
            subagentHoldsCompletion(event.payload) ? "active" : "check",
          ),
        );
        return;
      case "runtime-request.updated": {
        const reqKind = event.payload.kind;
        if (!isApprovalRequest(reqKind) && reqKind !== "user_input" && reqKind !== "auth_refresh") {
          return;
        }
        yield* FiberSet.run(eventTasks)(
          handleThreadChange(
            event.threadId,
            event.payload.status === "pending" ? "check" : "active",
          ),
        );
        return;
      }
      case "turn-item.updated": {
        const item = event.payload;
        if (item.type !== "secret_request") return;
        yield* FiberSet.run(eventTasks)(
          handleThreadChange(event.threadId, item.secretStatus === "pending" ? "check" : "active"),
        );
        return;
      }
      case "provider-thread.updated": {
        const pending = event.payload.pendingBackgroundTasks ?? [];
        const hasPending =
          backgroundWorkHoldsCompletion(pending) || pending.some(isServerWatchTask);
        yield* FiberSet.run(eventTasks)(
          handleThreadChange(event.threadId, hasPending ? "active" : "check"),
        );
        return;
      }
      case "thread.pull-request-link-updated":
        yield* FiberSet.run(eventTasks)(
          Effect.gen(function* () {
            yield* notifyWatchersChanged;
            yield* handleThreadChange(
              event.threadId,
              event.payload.watch !== undefined ? "active" : "check",
            );
          }),
        );
        return;
      case "thread.pull-request-synced":
        yield* FiberSet.run(eventTasks)(
          Effect.gen(function* () {
            yield* notifyWatchersChanged;
            yield* handleThreadChange(
              event.threadId,
              event.payload.pullRequests?.some((pr) => pr.watch !== undefined) ? "active" : "check",
            );
          }),
        );
        return;
      case "thread.workflow-run-synced":
        yield* FiberSet.run(eventTasks)(
          Effect.gen(function* () {
            yield* notifyWatchersChanged;
            yield* handleThreadChange(
              event.threadId,
              (event.payload.workflowRuns?.length ?? 0) > 0 ? "active" : "check",
            );
          }),
        );
        return;
      case "thread.metadata-updated":
        nonWatchThreadIds.delete(event.threadId);
        yield* FiberSet.run(eventTasks)(handleThreadChange(event.threadId, "check"));
        return;
      case "run.background-work-cancelled":
      case "thread.settled":
      case "thread.unsettled":
        yield* FiberSet.run(eventTasks)(handleThreadChange(event.threadId, "check"));
        return;
      case "thread.archived":
      case "thread.deleted":
        nonWatchThreadIds.delete(event.threadId);
        yield* FiberSet.run(eventTasks)(
          Effect.gen(function* () {
            if (trackedDmIds.has(event.threadId)) {
              yield* cancelTrackingsForDm(event.threadId);
            }
            yield* notifyWatchersChanged;
            yield* handleThreadChange(event.threadId, "check");
          }),
        );
        return;
      default:
        return;
    }
  });

  const createTracking: ClubTaskTrackingShape["createTracking"] = Effect.fn(
    "ClubTaskTracking.createTracking",
  )(function* (input) {
    const normalizedTaskIds = [...new Set(input.taskThreadIds)].toSorted();
    const taskIdsJson = encodeThreadIds(normalizedTaskIds);
    const note = input.note?.trim() ? input.note.trim() : null;
    const viewer: ClubTaskViewer = { dmThreadId: input.dmThreadId, agentId: input.agentId };

    const evaluations = yield* Effect.forEach(normalizedTaskIds, (taskId) =>
      evaluateTask(taskId, viewer),
    );
    if (evaluations.every((item) => item.state === "terminal")) {
      return { status: "already_terminal" as const, tasks: evaluations };
    }

    const now = DateTime.formatIso(yield* DateTime.now);
    const trackingId =
      input.clientRequestId !== undefined
        ? `track:${shortHash(`${input.dmThreadId}:${input.clientRequestId}`)}`
        : `track:${shortHash(`${input.dmThreadId}:${taskIdsJson}:${now}:${NodeCrypto.randomUUID()}`)}`;

    const saved = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.clientRequestId !== undefined) {
            const byId = yield* sql<TrackingRow>`
              SELECT * FROM club_task_trackings
              WHERE tracking_id = ${trackingId} AND dm_thread_id = ${input.dmThreadId}
              LIMIT 1
            `;
            if (byId[0] !== undefined) {
              return rowToRecord(byId[0]);
            }
          }
          const existingActive = yield* sql<TrackingRow>`
            SELECT * FROM club_task_trackings
            WHERE dm_thread_id = ${input.dmThreadId}
              AND status IN ('active', 'waking', 'revoking')
              AND task_thread_ids_json = ${taskIdsJson}
            LIMIT 1
          `;
          if (existingActive[0] !== undefined) {
            const existing = rowToRecord(existingActive[0]);
            if (note !== null && note !== existing.note) {
              yield* sql`
                UPDATE club_task_trackings
                SET note = ${note}, updated_at = ${now}
                WHERE tracking_id = ${existing.trackingId}
              `;
              return { ...existing, note, updatedAt: now };
            }
            return existing;
          }
          yield* sql`
            INSERT INTO club_task_trackings (
              tracking_id, dm_thread_id, agent_id, task_thread_ids_json,
              note, status, wake_generation, wake_message_id, created_at, updated_at, woken_at, cancelled_at
            ) VALUES (
              ${trackingId}, ${input.dmThreadId}, ${input.agentId}, ${taskIdsJson},
              ${note}, 'active', 0, NULL, ${now}, ${now}, NULL, NULL
            )
          `;
          return {
            trackingId,
            dmThreadId: input.dmThreadId,
            agentId: input.agentId,
            taskThreadIds: normalizedTaskIds,
            note,
            status: "active" as const,
            wakeGeneration: 0,
            wakeMessageId: null,
            createdAt: now,
            updatedAt: now,
            wokenAt: null,
            cancelledAt: null,
          };
        }),
      )
      .pipe(Effect.mapError((cause) => new ClubTaskTrackingError({ operation: "create", cause })));

    rememberRecord(saved);
    yield* notifyWatchersChanged;
    if (saved.status === "revoking") {
      yield* FiberSet.run(eventTasks)(reconcileRevokedTrackingById(saved.trackingId, 0));
    } else if (saved.status === "active" || saved.status === "waking") {
      yield* FiberSet.run(eventTasks)(scheduleTrackingCheck(saved.trackingId));
    }
    return { status: "tracking" as const, tracking: saved, tasks: evaluations };
  });

  const listTrackings: ClubTaskTrackingShape["listTrackings"] = Effect.fn(
    "ClubTaskTracking.listTrackings",
  )(function* ({ dmThreadId, agentId, includeHistory = false }) {
    const rows = yield* (
      includeHistory
        ? sql<TrackingRow>`
            SELECT * FROM club_task_trackings
            WHERE dm_thread_id = ${dmThreadId}
            ORDER BY created_at DESC
            LIMIT 20
          `
        : sql<TrackingRow>`
            SELECT * FROM club_task_trackings
            WHERE dm_thread_id = ${dmThreadId} AND status IN ('active', 'waking', 'revoking')
            ORDER BY created_at DESC
            LIMIT 20
          `
    ).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new ClubTaskTrackingError({ operation: "list", cause })),
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const tracking = rowToRecord(row);
        const viewer: ClubTaskViewer = {
          dmThreadId: tracking.dmThreadId,
          agentId: agentId ?? tracking.agentId,
        };
        const tasks = yield* Effect.forEach(tracking.taskThreadIds, (taskId) =>
          evaluateTask(taskId, viewer),
        );
        return { tracking, tasks };
      }),
    );
  });

  const cancelTracking: ClubTaskTrackingShape["cancelTracking"] = Effect.fn(
    "ClubTaskTracking.cancelTracking",
  )(function* ({ dmThreadId, trackingId }) {
    return yield* lock.withLock(
      `track:${trackingId}`,
      Effect.gen(function* () {
        const existing = yield* loadTrackingRow(trackingId);
        if (existing === null || existing.dmThreadId !== dmThreadId) {
          return null;
        }
        yield* cancelTimer(`track:${trackingId}`);
        const wasActive =
          existing.status === "active" ||
          existing.status === "waking" ||
          existing.status === "revoking";
        if (
          (existing.status === "waking" ||
            existing.status === "revoking" ||
            existing.status === "woken") &&
          existing.wakeMessageId !== null
        ) {
          const wakeState = yield* inspectDmWakeState(dmThreadId, existing.wakeMessageId);
          if (wakeState.kind === "queued") {
            yield* cancelQueuedRunWithAuth(dmThreadId, wakeState.runId);
          }
        }
        if (existing.status !== "cancelled") {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            UPDATE club_task_trackings
            SET status = 'cancelled', cancel_reason = 'manual', cancelled_at = ${now}, updated_at = ${now}
            WHERE tracking_id = ${trackingId} AND dm_thread_id = ${dmThreadId}
          `.pipe(
            Effect.mapError((cause) => new ClubTaskTrackingError({ operation: "cancel", cause })),
          );
          yield* refreshMemoryIndex();
          yield* notifyWatchersChanged;
        }
        return { trackingId, status: "cancelled" as const, wasActive };
      }),
    );
  });

  const listTaskWatchers: ClubTaskTrackingShape["listTaskWatchers"] = Effect.fn(
    "ClubTaskTracking.listTaskWatchers",
  )(function* (input) {
    if (input.threadId === undefined && input.hubRoomId === undefined) {
      return { watchers: [] };
    }
    const targetThreadIds = new Set<ThreadId>();
    let effectiveHubRoomId = input.hubRoomId;
    const primaryShell =
      input.threadId !== undefined ? yield* getShellOrNull(input.threadId) : null;
    if (input.threadId !== undefined) {
      targetThreadIds.add(input.threadId);
      if (effectiveHubRoomId === undefined && primaryShell?.club?.kind === "task") {
        effectiveHubRoomId = primaryShell.club.hubRoomId;
      }
    }

    const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (primaryShell !== null) {
      shellsById.set(primaryShell.id, primaryShell);
    }
    if (effectiveHubRoomId !== undefined) {
      const snapshot = yield* projections.readShellSnapshot().pipe(
        Effect.flatten,
        Effect.orElseSucceed(() => null),
      );
      if (snapshot !== null) {
        for (const thread of snapshot.threads) {
          shellsById.set(thread.id, thread);
          if (
            thread.deletedAt === null &&
            thread.archivedAt === null &&
            thread.club?.kind === "task" &&
            thread.club.hubRoomId === effectiveHubRoomId
          ) {
            targetThreadIds.add(thread.id);
          }
        }
      }
    }

    const { clubAgents } = yield* settings.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        clubAgents: {} as Record<string, { name: string; avatarUrl: string }>,
      })),
    );
    const resolveAgent = (agentId: string) => {
      const entry = Object.hasOwn(clubAgents, agentId) ? clubAgents[agentId] : undefined;
      return {
        name: entry?.name?.trim() || agentId,
        avatarUrl: entry?.avatarUrl ?? "",
      };
    };

    const watchers: Array<ClubTaskWatcherItem> = [];

    // 1. 一次性任务跟踪（club_task_trackings）
    const activeRows = yield* sql<TrackingRow>`
      SELECT * FROM club_task_trackings
      WHERE status IN ('active', 'waking', 'revoking')
      ORDER BY created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) => new ClubTaskTrackingError({ operation: "listTaskWatchers", cause }),
      ),
    );

    for (const row of activeRows) {
      const record = rowToRecord(row);
      if (!record.taskThreadIds.some((id) => targetThreadIds.has(id))) continue;
      const agent = resolveAgent(record.agentId);
      const sourceShell =
        shellsById.get(record.dmThreadId) ?? (yield* getShellOrNull(record.dmThreadId));
      const sourceKind = sourceShell?.club?.kind === "task" ? ("task" as const) : ("dm" as const);
      const trimmedTitle = sourceShell?.title?.trim() ?? "";
      const sourceLabel =
        sourceKind === "task"
          ? sourceShell?.taskNumber !== undefined
            ? `任务 #${sourceShell.taskNumber}`
            : trimmedTitle || "个人任务"
          : `${agent.name} 私聊`;
      watchers.push({
        id: record.trackingId,
        kind: "task_track",
        watcherAgentId: record.agentId,
        watcherAgentName: agent.name,
        watcherAgentAvatarUrl: agent.avatarUrl,
        sourceSessionKind: sourceKind,
        sourceSessionId: record.dmThreadId,
        sourceLabel,
        note: record.note,
        scheduleSummary: null,
        createdAt: record.createdAt,
        canCancel: true,
      });
    }

    // 2. 定时 / Webhook 盯办（scheduled_tasks）
    if (Option.isSome(scheduledTasksOption)) {
      const scheduled = yield* scheduledTasksOption.value
        .list()
        .pipe(Effect.orElseSucceed(() => ({ tasks: [] as ReadonlyArray<ScheduledTask> })));
      for (const task of scheduled.tasks) {
        if (!task.enabled || task.club === undefined) continue;
        const matchesThread = task.threadId !== null && targetThreadIds.has(task.threadId);
        const matchesRoom =
          effectiveHubRoomId !== undefined &&
          task.club.destination.kind === "room" &&
          task.club.destination.hubRoomId === effectiveHubRoomId;
        if (!matchesThread && !matchesRoom) continue;
        const agent = resolveAgent(task.club.agentId);
        const isRoomDest = task.club.destination.kind === "room";
        watchers.push({
          id: task.id,
          kind: "scheduled_watch",
          watcherAgentId: task.club.agentId,
          watcherAgentName: agent.name,
          watcherAgentAvatarUrl: agent.avatarUrl,
          sourceSessionKind: isRoomDest ? "room" : "dm",
          sourceSessionId: isRoomDest
            ? task.club.destination.hubRoomId
            : task.club.destination.dmThreadId,
          sourceLabel: isRoomDest ? "群聊播报" : `${agent.name} 私聊`,
          note: task.title,
          scheduleSummary: formatScheduledTaskSummary(task.schedule),
          createdAt: task.createdAt,
          canCancel: true,
        });
      }
    }

    // 3. PR 监控（thread.pullRequests[].watch）
    for (const threadId of targetThreadIds) {
      const shell = shellsById.get(threadId) ?? (yield* getShellOrNull(threadId));
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) continue;
      const watcherAgentId = shell.club?.agentId ?? "agent";
      const agent = resolveAgent(watcherAgentId);
      for (const pr of visibleThreadPullRequests(shell.pullRequests ?? [])) {
        if (pr.watch === undefined) continue;
        watchers.push({
          id: `${threadId}|${pr.host}|${pr.repository}|${pr.number}`,
          kind: "pr_watch",
          watcherAgentId,
          watcherAgentName: agent.name,
          watcherAgentAvatarUrl: agent.avatarUrl,
          sourceSessionKind: "task",
          sourceSessionId: threadId,
          sourceLabel: `PR #${pr.number}`,
          note: pr.repository,
          scheduleSummary: null,
          createdAt: pr.watch.startedAt ?? DateTime.formatIso(shell.updatedAt),
          canCancel: true,
        });
      }
      for (const run of threadWorkflowRunsOf(shell)) {
        const label = run.label ?? run.displayTitle ?? run.workflowName ?? `#${run.runId}`;
        watchers.push({
          id: `${threadId}|${run.host}|${run.repository}|${run.runId}`,
          kind: "workflow_run_watch",
          watcherAgentId,
          watcherAgentName: agent.name,
          watcherAgentAvatarUrl: agent.avatarUrl,
          sourceSessionKind: "task",
          sourceSessionId: threadId,
          sourceLabel: label,
          note: run.headBranch ? `${run.repository} · ${run.headBranch}` : run.repository,
          scheduleSummary: null,
          url: run.url,
          createdAt: run.startedAt,
          canCancel: true,
        });
      }
    }

    return { watchers };
  });

  const subscribeTaskWatchers: ClubTaskTrackingShape["subscribeTaskWatchers"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // 先订阅再读初值，避免首次查询期间丢失并发变更。
        const trackingSub = yield* PubSub.subscribe(watchersChanged);
        const trackingStream = Stream.fromSubscription(trackingSub);
        const scheduledStream = Option.isSome(scheduledTasksOption)
          ? scheduledTasksOption.value.subscribeList().pipe(
              Stream.drop(1),
              Stream.as(undefined),
              Stream.catch(() => Stream.empty),
            )
          : Stream.empty;
        return Stream.concat(
          Stream.fromEffect(listTaskWatchers(input)),
          Stream.merge(trackingStream, scheduledStream).pipe(
            Stream.mapEffect(() => listTaskWatchers(input)),
          ),
        );
      }),
    );

  const cancelTaskWatcher: ClubTaskTrackingShape["cancelTaskWatcher"] = Effect.fn(
    "ClubTaskTracking.cancelTaskWatcher",
  )(function* (input) {
    if (input.kind === "task_track") {
      const stripThreadIds = new Set<ThreadId>();
      if (input.taskThreadId !== undefined) {
        stripThreadIds.add(input.taskThreadId);
      }
      if (input.hubRoomId !== undefined) {
        const snapshot = yield* projections.readShellSnapshot().pipe(
          Effect.flatten,
          Effect.orElseSucceed(() => null),
        );
        for (const thread of snapshot?.threads ?? []) {
          if (
            thread.deletedAt === null &&
            thread.club?.kind === "task" &&
            thread.club.hubRoomId === input.hubRoomId
          ) {
            stripThreadIds.add(thread.id);
          }
        }
      }

      const outcome = yield* lock.withLock(
        `track:${input.id}`,
        Effect.gen(function* () {
          const existing = yield* loadTrackingRow(input.id);
          if (existing === null || existing.status === "cancelled") {
            return { ok: false, recheck: false } as const;
          }
          const hasFilter = input.taskThreadId !== undefined || input.hubRoomId !== undefined;
          if (hasFilter && !existing.taskThreadIds.some((id) => stripThreadIds.has(id))) {
            return { ok: false, recheck: false } as const;
          }
          yield* cancelTimer(`track:${input.id}`);
          const wakeResult = yield* cancelPendingWakeLocked(existing);
          if (wakeResult === "already_delivered") {
            return { ok: false, recheck: false } as const;
          }
          const remaining = hasFilter
            ? existing.taskThreadIds.filter((id) => !stripThreadIds.has(id))
            : [];
          const shouldCancel =
            remaining.length === 0 ||
            (yield* hasActiveDuplicateTracking(
              existing.dmThreadId,
              remaining,
              existing.trackingId,
            ));
          const now = DateTime.formatIso(yield* DateTime.now);
          if (shouldCancel) {
            yield* sql`
              UPDATE club_task_trackings
              SET status = 'cancelled', cancel_reason = 'manual', cancelled_at = ${now}, updated_at = ${now}
              WHERE tracking_id = ${input.id} AND status != 'cancelled'
            `.pipe(
              Effect.mapError(
                (cause) => new ClubTaskTrackingError({ operation: "cancelTaskWatcher", cause }),
              ),
            );
            return { ok: true, recheck: false } as const;
          }
          yield* sql`
            UPDATE club_task_trackings
            SET task_thread_ids_json = ${encodeThreadIds(remaining)},
                status = 'active',
                wake_message_id = NULL,
                woken_at = NULL,
                updated_at = ${now}
            WHERE tracking_id = ${input.id} AND status != 'cancelled'
          `.pipe(
            Effect.mapError(
              (cause) => new ClubTaskTrackingError({ operation: "cancelTaskWatcher", cause }),
            ),
          );
          return { ok: true, recheck: true } as const;
        }),
      );
      if (outcome.ok) {
        yield* refreshMemoryIndex();
        yield* notifyWatchersChanged;
        if (outcome.recheck) {
          yield* FiberSet.run(eventTasks)(scheduleTrackingCheck(input.id));
        }
      }
      return { ok: outcome.ok };
    }

    if (input.kind === "scheduled_watch") {
      if (Option.isNone(scheduledTasksOption)) return { ok: false };
      const scheduled = yield* scheduledTasksOption.value
        .list()
        .pipe(Effect.orElseSucceed(() => ({ tasks: [] as ReadonlyArray<ScheduledTask> })));
      const target = scheduled.tasks.find((task) => task.id === input.id);
      if (target === undefined || target.club === undefined || !target.enabled) {
        return { ok: false };
      }
      const ok = yield* scheduledTasksOption.value
        .setEnabled({ id: ScheduledTaskId.make(input.id), enabled: false })
        .pipe(
          Effect.as(true),
          Effect.tapError((cause) =>
            Effect.logWarning("取消定时盯办失败", { id: input.id, cause }),
          ),
          Effect.orElseSucceed(() => false),
        );
      return { ok };
    }

    if (input.kind === "workflow_run_watch") {
      // workflow_run_watch: `${threadId}|${host}|${repository}|${runId}`
      const parts = input.id.split("|");
      if (parts.length !== 4) return { ok: false };
      const [rawThreadId, host, repository, rawRunId] = parts;
      const runId = Number(rawRunId);
      if (!rawThreadId || !host || !repository || !Number.isSafeInteger(runId) || runId <= 0) {
        return { ok: false };
      }
      const targetThreadId = ThreadId.make(rawThreadId);
      const shell = yield* getShellOrNull(targetThreadId);
      const hasWatchedRun =
        shell !== null &&
        shell.deletedAt === null &&
        threadWorkflowRunsOf(shell).some(
          (run) => run.host === host && run.repository === repository && run.runId === runId,
        );
      if (!hasWatchedRun) return { ok: false };
      const ok = yield* unwatchThreadWorkflowRun(
        targetThreadId,
        { host, repository, runId },
        "club-manual-unwatch-wf",
      );
      if (ok) yield* notifyWatchersChanged;
      return { ok };
    }

    // pr_watch: `${threadId}|${host}|${repository}|${number}`
    const parts = input.id.split("|");
    if (parts.length !== 4) return { ok: false };
    const [rawThreadId, host, repository, rawNumber] = parts;
    const prNumber = Number(rawNumber);
    if (!rawThreadId || !host || !repository || !Number.isInteger(prNumber) || prNumber <= 0) {
      return { ok: false };
    }
    const targetThreadId = ThreadId.make(rawThreadId);
    const shell = yield* getShellOrNull(targetThreadId);
    const hasWatchedPr =
      shell !== null &&
      shell.deletedAt === null &&
      visibleThreadPullRequests(shell.pullRequests ?? []).some(
        (pr) =>
          pr.watch !== undefined &&
          pr.host === host &&
          pr.repository === repository &&
          pr.number === prNumber,
      );
    if (!hasWatchedPr) {
      return { ok: false };
    }
    const ok = yield* unwatchThreadPullRequest(
      targetThreadId,
      { host, repository, number: prNumber },
      "club-manual-unwatch",
    );
    if (ok) yield* notifyWatchersChanged;
    return { ok };
  });

  const loadOrInitWatchScanFloor = Effect.fn("ClubTaskTracking.loadOrInitWatchScanFloor")(
    function* () {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const rows = yield* sql<{ readonly value: string }>`
        SELECT value FROM club_task_tracking_meta WHERE key = ${WATCH_SCAN_FLOOR_KEY} LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly value: string }>),
      );
      if (rows[0] !== undefined) {
        const parsed = DateTime.make(rows[0].value);
        if (Option.isSome(parsed)) {
          return { initializedNow: false, floorMs: DateTime.toEpochMillis(parsed.value) };
        }
      }
      yield* sql`
        INSERT OR IGNORE INTO club_task_tracking_meta (key, value)
        VALUES (${WATCH_SCAN_FLOOR_KEY}, ${nowIso})
      `.pipe(Effect.ignore);
      return { initializedNow: true, floorMs: DateTime.toEpochMillis(now) };
    },
  );

  const start: ClubTaskTrackingShape["start"] = Effect.fn("ClubTaskTracking.start")(function* () {
    yield* refreshMemoryIndex();
    const pendingTrackings = yield* sql<TrackingRow>`
      SELECT * FROM club_task_trackings WHERE status IN ('active', 'waking', 'revoking')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => [] as ReadonlyArray<TrackingRow>),
    );
    for (const row of pendingTrackings) {
      if (row.status === "revoking") {
        yield* FiberSet.run(eventTasks)(reconcileRevokedTrackingById(row.tracking_id, 0));
      } else if (row.status === "waking") {
        yield* FiberSet.run(eventTasks)(fireTrackingWake(row.tracking_id, 0));
      } else {
        yield* FiberSet.run(eventTasks)(scheduleTrackingCheck(row.tracking_id));
      }
    }

    const watchFloor = yield* loadOrInitWatchScanFloor();
    const watchRows = yield* sql<WatchWakeRow>`
      SELECT * FROM club_watch_wakes
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => [] as ReadonlyArray<WatchWakeRow>),
    );
    const watchRowsById = new Map<ThreadId, WatchWakeRecord>();
    const scheduledWatchIds = new Set<ThreadId>();
    for (const row of watchRows) {
      const record = rowToWatchRecord(row);
      watchRowsById.set(record.watchThreadId, record);
      if (record.status === "revoking") {
        scheduledWatchIds.add(record.watchThreadId);
        yield* FiberSet.run(eventTasks)(reconcileRevokedWatchById(record.watchThreadId, 0));
      } else if (record.status === "waking") {
        scheduledWatchIds.add(record.watchThreadId);
        yield* FiberSet.run(eventTasks)(fireWatchWake(record.watchThreadId, 0));
      } else if (record.status === "pending") {
        scheduledWatchIds.add(record.watchThreadId);
        yield* FiberSet.run(eventTasks)(scheduleWatchCheck(record.watchThreadId));
      }
    }

    // 首次建表仅记下水位，不回放升级前的历史盯办；后续重启扫描已登记或水位之后更新的 watch 线程。
    if (!watchFloor.initializedNow || watchRowsById.size > 0) {
      const snapshot = yield* projections.readShellSnapshot().pipe(
        Effect.flatten,
        Effect.orElseSucceed(() => null),
      );
      if (snapshot !== null) {
        for (const shell of snapshot.threads) {
          if (
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            shell.club?.kind !== "watch" ||
            shell.club.sourceThreadId === undefined ||
            scheduledWatchIds.has(shell.id)
          ) {
            continue;
          }
          if (
            watchRowsById.has(shell.id) ||
            (!watchFloor.initializedNow &&
              DateTime.toEpochMillis(shell.updatedAt) >= watchFloor.floorMs)
          ) {
            yield* FiberSet.run(eventTasks)(scheduleWatchCheck(shell.id));
          }
        }
      }
    }

    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, processEvent).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Club 任务跟踪事件监听结束", { cause })),
      ),
    );
    yield* forkParked(
      Stream.runForEach(effectOutbox.streamClubDeliverySettled, (conversationId) =>
        FiberSet.run(eventTasks)(handleThreadChange(conversationId, "check")),
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Club 协作投递结算监听结束", { cause })),
      ),
    );
  });

  return ClubTaskTracking.of({
    evaluateTask,
    createTracking,
    listTrackings,
    cancelTracking,
    cleanupTrackingsForHandoff,
    enforceAgentUsageLimit,
    listTaskWatchers,
    subscribeTaskWatchers,
    cancelTaskWatcher,
    start,
    drainEvents: FiberSet.awaitEmpty(eventTasks),
    drain: Effect.gen(function* () {
      yield* FiberSet.awaitEmpty(eventTasks);
      yield* FiberSet.awaitEmpty(timerTasks);
      yield* FiberSet.awaitEmpty(eventTasks);
    }),
  });
});

export const layer = Layer.effect(ClubTaskTracking, make());
