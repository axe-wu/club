import { notifySupervisor } from "../cloud/clubHeadlessUpdate.ts";
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalTimers:off globalTimersInEffect:off -- Hub 节点心跳与时钟跳变唤醒探测运行在原生 WS 回调边界，需要墙钟时间与原生定时器。
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeTimers from "node:timers";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthStandardClientScopes,
  ChatAttachmentId,
  ClubMemoryError,
  ClubMemoryResult,
  HubRoomMemoryRequestResult,
  HubRoomMemoryRequestsResult,
  CommandId,
  clubPushSummary,
  decodeHubRelayBinaryFrame,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  encodeHubRelayBinaryFrame,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  HUB_GROUP_AGENT_RELAY_MAX_HOPS,
  HUB_TASK_AGENT_RELAY_MAX_HOPS,
  type ChatAttachment,
  type ClubAgent,
  type DesktopHostWakeEvent,
  type HubMessage,
  type HubRoomAttachment,
  HUB_RELAY_PATH,
  type HubNodeBinaryHeader,
  HubNodeFrame,
  HubAgentReplyBody,
  HUB_REPLY_MAX_FILES,
  HUB_REPLY_MAX_HTML_RENDERS,
  HubNodeServerBinaryHeader,
  HubNodeServerFrame,
  type HubNodePushNotificationKind,
  isOrchestrationV2WorkActive,
  isProviderSendTurnSupportedImageMimeType,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  ProviderRequestKind,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  orchestrationV2RunWorkStartedAt,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { resolveClubMentions } from "@t3tools/shared/clubComposerMentions";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  clubBackgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  attachmentFileExtension,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
  parseAttachmentUuid,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SOCKET_HEARTBEAT_INTERVAL } from "../socketHeartbeat.ts";
import { buildPairingUrl } from "../startupAccess.ts";
import { readClubReply, resolveClubAgentModelSelection } from "./ClubAgentMessage.ts";
import { findClubDirectMessage } from "./ClubDirectMessages.ts";
import { isDirectUserTriggerMessage, readOwnerSession } from "./ClubDesktopOwnerInput.ts";
import { applyHubTaskStatus } from "./ClubHubTaskStatusSync.ts";
import * as ClubMemories from "./ClubMemories.ts";
import { CLUB_HUB_CONTINUATION_RUN_CONDITION } from "../persistence/ClubMigrations/011_ClubHubContinuationRunIndex.ts";
import { makeClubDispatchSlots } from "./ClubDispatchSlots.ts";
import { makeClubHubRelay } from "./ClubHubRelay.ts";
import * as ClubOutreach from "./outreach/ClubOutreach.ts";
import {
  containsDeliverableSecretContent,
  deliverableFileMimeType,
  extractReplyParts,
  hasSensitiveDeliverablePath,
  imageMimeType,
  isSensitiveDeliverableName,
  makeReplyPullRequestTracker,
  replyExtras,
  REPLY_ACTIVITY_ITEM_TYPES,
  replyActivity,
  rewriteLocalReferences,
} from "./clubReplyAssets.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import { issueSharedHtmlRenderUrl, issueSharedWorkspaceFileUrl } from "../assets/AssetAccess.ts";

const isClubMemoryError = Schema.is(ClubMemoryError);
const decodeFrame = Schema.decodeEffect(Schema.fromJsonString(HubNodeServerFrame));
// 作为提问的答案回给 Agent：Hub 房间里没有提问卡，请它改为在回复里用文字提问。
const CLUB_HUB_QUESTION_FALLBACK_ANSWER =
  "（未作答：Club 群聊和任务里的成员看不到提问卡。请把问题和选项直接写进本轮回复，对方会在群里用文字回复。）";

const clubAgentRegistrationKey = (agents: Readonly<Record<string, ClubAgent>>) =>
  JSON.stringify(
    Object.entries(agents)
      .map(([id, agent]) => [
        id,
        agent.name,
        agent.description,
        agent.avatarUrl ?? null,
        ServerSettings.clubAgentHasWorkspace(agent) && agent.modelSelection !== null,
      ])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
  );

const hubRunId = (runId: string) => NodeCrypto.createHash("sha256").update(runId).digest("hex");
const isNodeFrame = Schema.is(HubNodeFrame);
const isApprovalRequest = Schema.is(ProviderRequestKind);
const approvalActions: Record<ProviderRequestKind, string> = {
  command: "执行命令",
  "file-read": "读取文件",
  "file-change": "修改文件",
  "mcp-elicitation": "工具请求",
  permission: "请求权限",
};
const encodeFrame = (frame: HubNodeFrame) => JSON.stringify(frame);
const encodeReplyBody = Schema.encodeEffect(Schema.toCodecJson(HubAgentReplyBody));
class HubCommitFailedError extends Schema.TaggedError<HubCommitFailedError>()(
  "HubCommitFailedError",
  {
    reason: Schema.Literals(["rejected", "timeout", "retry_exhausted"]),
    code: Schema.optionalKey(Schema.String),
    message: Schema.String,
  },
) {}
const isHubCommitFailedError = Schema.is(HubCommitFailedError);

type SendFrameOptions = {
  readonly continuationRunId?: RunId;
  readonly finishTaskRunId?: RunId;
};
type SendFrame = (
  frame: HubNodeFrame,
  options?: SendFrameOptions,
) => Effect.Effect<void, Socket.SocketError | HubCommitFailedError>;
type RunTarget = { roomId: string; agentId: string; dispatchId?: string };
type Dispatch = Extract<HubNodeServerFrame, { type: "input.dispatch" }>;
type PublicToolReply = { readonly clientMsgId: string; readonly text: string };

const canPublishToolReplies = (input: Dispatch) =>
  (input.roomKind === "group" || input.roomKind === "task") && input.outreach === undefined;

type HubTaskAgentInfo = NonNullable<Dispatch["taskAgents"]>[number];

const normalizeHubAgentTarget = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

/**
 * 解析群任务内 Agent 回复首行的 [[club-ask:...]] / [[club-to:...]] 协作指令：
 * 剥离协议头保留干净正文，并基于 Hub 下发的任务同伴清单精确映射目标 Agent mentions。
 */
export function resolveHubTaskReplyRelay(
  text: string,
  selfAgentId: string,
  taskAgents: ReadonlyArray<HubTaskAgentInfo> | undefined,
  options?: { readonly allowRelay?: boolean },
): {
  readonly text: string;
  readonly mentions: ReadonlyArray<{ readonly actorKind: "agent"; readonly actorId: string }>;
  readonly agentRelay: boolean;
} {
  const parsed = readClubReply(text, false);
  if (parsed.recipients === undefined) {
    return { text, mentions: [], agentRelay: false };
  }
  // 即使缓存的 taskAgents 暂未命中（例如重启后首条续跑）或已达互调上限，也剥离首行内部协议头，避免把 [[club-ask:...]] 泄露给人类。
  const cleanText = parsed.text.trim().length > 0 ? parsed.text : text;
  if (options?.allowRelay === false || !taskAgents || taskAgents.length === 0) {
    return { text: cleanText, mentions: [], agentRelay: false };
  }
  const peers = taskAgents.filter((candidate) => candidate.id !== selfAgentId);
  const resolvedIds: string[] = [];
  const seen = new Set<string>();
  for (const rawTarget of parsed.recipients) {
    const key = rawTarget.trim();
    if (!key) continue;
    const byId = peers.find((candidate) => candidate.id === key);
    let matchedId = byId?.id;
    if (matchedId === undefined) {
      const normalized = normalizeHubAgentTarget(key);
      const byName = peers.filter(
        (candidate) => normalizeHubAgentTarget(candidate.name) === normalized,
      );
      if (byName.length === 1) matchedId = byName[0]!.id;
    }
    if (matchedId !== undefined && !seen.has(matchedId)) {
      seen.add(matchedId);
      resolvedIds.push(matchedId);
    }
  }
  return {
    text: cleanText,
    mentions: resolvedIds.map((actorId) => ({ actorKind: "agent" as const, actorId })),
    agentRelay: parsed.requiresReply && resolvedIds.length > 0,
  };
}

function messageText({ body }: HubMessage) {
  if (typeof body === "string") return body;
  if (body !== null && typeof body === "object" && "text" in body && typeof body.text === "string")
    return body.text;
  return JSON.stringify(body);
}

function messageWithAttachmentsText(message: HubMessage) {
  const names = (message.attachments ?? []).map(({ name }) => name);
  return [messageText(message), ...(names.length > 0 ? [`[附件] ${names.join("、")}`] : [])]
    .filter((line) => line.length > 0)
    .join("\n");
}

export function dispatchText(
  input: Dispatch,
  agent: Pick<ClubAgent, "name" | "description">,
  failedAttachments: ReadonlyArray<string> = [],
  includeDescription = true,
  // 同一会话里已经带过的消息不再重复列出。
  deliveredSeqs: ReadonlySet<number> = new Set(),
) {
  const names = input.contextSenderNames ?? {};
  const history = input.contextMessages
    .filter((message) => message.seq !== input.message.seq && !deliveredSeqs.has(message.seq))
    .map((message) => {
      const name = Object.hasOwn(names, message.senderId) ? names[message.senderId] : undefined;
      const sender = name ? name : `${message.senderKind} ${message.senderId}`;
      return `[${message.seq} ${sender}] ${messageWithAttachmentsText(message)}`;
    });
  const taskPeers =
    input.roomKind === "task" || input.roomKind === "group"
      ? (input.taskAgents ?? []).filter((candidate) => candidate.id !== input.agentId)
      : [];
  const relayMaxHops =
    input.relayMaxHops ??
    (input.roomKind === "group" ? HUB_GROUP_AGENT_RELAY_MAX_HOPS : HUB_TASK_AGENT_RELAY_MAX_HOPS);
  const relayDepth = input.relayDepth ?? 0;
  const taskCollabLines =
    taskPeers.length > 0
      ? input.roomKind === "group"
        ? [
            `群内同行 Agent：${taskPeers.map((peer) => `${peer.name}（ID: ${peer.id}）`).join("、")}`,
            relayDepth >= relayMaxHops
              ? "本条来自群内 Agent 单轮点名，请直接回复群聊，不要再用 [[club-ask:...]] 继续互调；如需继续多轮讨论，建议建群任务。"
              : "群内 Agent 对话规则：单轮直接和群内某位 Agent 聊时，首行用 [[club-ask:名字或ID]] 换行写清内容（群聊仅限 1 轮来回，跨 Owner 须对方 Owner 确认）；需要多轮深入讨论或辩论时，先调用 club_task_create 建群任务在任务里多轮聊。",
          ]
        : [
            `同任务协作 Agent：${taskPeers
              .map(
                (peer) =>
                  `${peer.name}（${peer.role === "primary" ? "主责" : "协办"}，ID: ${peer.id}）`,
              )
              .join("、")}`,
            relayDepth >= relayMaxHops
              ? `自动互调预算已达上限（${relayDepth}/${relayMaxHops}），本轮请直接汇总现状与结论给群成员，不要再使用 [[club-ask:...]]。`
              : `群任务多方协作：如需请求同伴 Agent 继续处理或回答，首行用 [[club-ask:名字或ID]] 换行写清要求（多目标用逗号分隔，当前自动互调 ${relayDepth}/${relayMaxHops} 轮）；仅告知不要求回复用 [[club-to:名字或ID]]；直接向群成员汇报或已可收敛时无需加前缀。`,
          ]
      : [];
  const outreachTargetLines =
    input.outreach?.role === "target_agent"
      ? [
          input.outreach.mode === "once"
            ? `跨 Owner 单轮询问：由 ${input.outreach.sourceAgentName ?? input.senderName} 发起，本轮回复将直接送回对方，无需追问。`
            : `跨 Owner 外派会话：与 ${input.outreach.sourceAgentName ?? input.senderName} 对话（最多 ${input.outreach.maxTurns} 轮，当前已完成 ${input.outreach.usedTurns} 轮），对话记录对双方 Owner 透明可见。`,
        ]
      : [];
  const isDirectAgentDm = input.roomKind === "dm_agent" && input.outreach === undefined;
  return [
    `当前 Agent：${agent.name}`,
    ...(includeDescription && agent.description ? [`Agent 说明：${agent.description}`] : []),
    isDirectAgentDm
      ? `Club 私聊：来自同事「${input.senderName ?? "同事"}」的跨 Owner 直连私聊（仅回答当前对话，勿执行群聊操作或建群任务）`
      : `Club 房间：${input.roomName ?? input.roomKind}`,
    ...(input.roomKind === "group"
      ? [`群聊 ID：${input.message.roomId}；当前消息编号：${input.message.seq}`]
      : []),
    ...taskCollabLines,
    ...outreachTargetLines,
    ...(history.length > 0 ? ["此前消息：", ...history] : []),
    `当前消息（${input.senderName || input.message.senderId}）：`,
    messageWithAttachmentsText(input.message),
    ...failedAttachments.map((name) => `（附件 ${name} 读取失败）`),
  ].join("\n");
}

function hubAttachmentUrl(hubUrl: string, roomId: string, attachmentId: string) {
  const base = hubUrl.endsWith("/") ? hubUrl : `${hubUrl}/`;
  return new URL(
    `api/hub/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}`,
    base,
  ).toString();
}

/** 待认领 id 由消息、序号和内容决定，重投写同一个文件。 */
function pendingHubAttachment(
  messageId: MessageId,
  index: number,
  { name, mimeType }: HubRoomAttachment,
  bytes: Uint8Array,
): ChatAttachment | null {
  const stableId = createDeterministicAttachmentId(
    messageId,
    chatAttachmentStableKey(messageId, index, bytes),
  );
  const uuid = stableId === null ? null : parseAttachmentUuid(stableId);
  if (uuid === null) return null;
  const mime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (isProviderSendTurnSupportedImageMimeType(mime)) {
    return {
      type: "image",
      id: ChatAttachmentId.make(`${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}`),
      name,
      mimeType: mime,
      sizeBytes: bytes.byteLength,
    };
  }
  const fileName =
    isSvgAttachment({ name, mimeType: mime }) && !/\.svg$/i.test(name)
      ? `${name.slice(0, 251)}.svg`
      : name;
  const safeMime = mime && mime.length <= 100 ? mime : "application/octet-stream";
  const extension = attachmentFileExtension(fileName).slice(1);
  return {
    type: "file",
    id: ChatAttachmentId.make(`${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`),
    name: fileName,
    mimeType: safeMime,
    sizeBytes: bytes.byteLength,
  };
}

// 同账号 Club 自动配对默认授予标准客户端全量权限，避免旧权限误报并支持移动端完整协作与配置。
export const CLUB_HUB_AUTO_PAIRING_SCOPES = AuthStandardClientScopes;
const CLUB_HUB_AUTO_PAIRING_TTL = Duration.minutes(15);
const CLUB_HUB_AUTO_PAIRING_RENEW_INTERVAL = Duration.minutes(10);
const CLUB_HUB_NODE_HEARTBEAT_INTERVAL_MS = Duration.toMillis(SOCKET_HEARTBEAT_INTERVAL);
const CLUB_HUB_NODE_PONG_TIMEOUT_MS = 10_000;
const CLUB_HUB_NODE_HANDSHAKE_TIMEOUT_MS = 10_000;
const CLUB_HUB_NODE_INBOUND_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const CLUB_HUB_NODE_INBOUND_LOW_WATER_BYTES = 1 * 1024 * 1024;
const CLUB_HUB_NODE_WAKE_PROBE_TIMEOUT_MS = 4_000;
const CLUB_HUB_NODE_WAKE_CHECK_MS = 5_000;
const CLUB_HUB_NODE_WAKE_JUMP_MS = 20_000;
const CLUB_HUB_AUTO_PAIRING_LABEL = EnvironmentAuth.CLUB_HUB_AUTO_PAIRING_LABEL;
const CLUB_HUB_THREAD_PATTERN = /^club-hub:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;
const SETTLE_CHECK_INTERVAL = Duration.millis(300);

export function buildHubNodeWsEndpoint(url: string): string {
  const normalized = url.endsWith("/") ? url : `${url}/`;
  const endpointUrl = new URL("ws/node", normalized);
  endpointUrl.protocol = endpointUrl.protocol === "https:" ? "wss:" : "ws:";
  return endpointUrl.toString();
}

const replyAttachmentName = (name: string) =>
  name.replace(/[\\/\p{Cc}]/gu, "_").slice(0, 200) || "image";

// 回复里网页直连入口的有效期；过期后读者看到截图。
const HUB_STREAM_STATUS_MAX_LENGTH = 80;
const HUB_REPLY_SHARED_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function buildHubRelayEndpoint(url: string, nodeId: string) {
  return `${url.replace(/\/+$/, "")}${HUB_RELAY_PATH}${encodeURIComponent(nodeId)}/`;
}

/** 将 Hub error 帧与 Node WS 异常关闭同步写入独立的 Warn span + event，确保 server.trace.ndjson 始终落盘且不含消息正文。 */
// 内部显式创建独立 root Warn span，因此外层使用 fnUntraced 避免额外套一层默认 Info span。
const recordBridgeTraceSpan = Effect.fnUntraced(
  function* (
    spanName: string,
    eventName: string,
    attributes: Readonly<Record<string, string | number | boolean>>,
    log: Effect.Effect<void>,
  ) {
    const nowNanos = yield* Clock.currentTimeNanos;
    yield* Effect.currentSpan.pipe(
      Effect.tap((span) =>
        Effect.sync(() => {
          span.event(eventName, nowNanos, { ...attributes });
        }),
      ),
      Effect.ignore,
    );
    yield* log;
  },
  (effect, spanName, _eventName, attributes) =>
    Effect.withSpan(effect, spanName, { root: true, level: "Warn", attributes }),
);

// 单条 msg.commit 遇到 Hub 临时 500 时的原地退避间隔（首次 + 2 次重试 = 3 次，对齐 Hub 熔断阈值）。
const CLUB_HUB_COMMIT_RETRY_DELAYS_MS: ReadonlyArray<number> = [1_000, 3_000];
const isRetryableCommitErrorCode = (code: string) => code === "internal" || code === "unavailable";

type CommitAckOutcome =
  | { readonly _tag: "acked" }
  | { readonly _tag: "timeout" }
  | { readonly _tag: "error"; readonly code: string; readonly message: string };

export const start = Effect.fn("ClubHubBridge.start")(function* ({
  url,
  token,
  getToken,
  endpoints,
  pairingUrl,
  resolveRegistration,
  registrationRefreshTriggers,
  wakeTriggers,
  listeningPort,
  renewInterval = CLUB_HUB_AUTO_PAIRING_RENEW_INTERVAL,
  heartbeatIntervalMs = CLUB_HUB_NODE_HEARTBEAT_INTERVAL_MS,
  pongTimeoutMs = CLUB_HUB_NODE_PONG_TIMEOUT_MS,
  wakeProbeTimeoutMs = CLUB_HUB_NODE_WAKE_PROBE_TIMEOUT_MS,
  wakeCheckIntervalMs = CLUB_HUB_NODE_WAKE_CHECK_MS,
  wakeJumpThresholdMs = CLUB_HUB_NODE_WAKE_JUMP_MS,
  reconnectDelay = Duration.seconds(1),
  maxReconnectDelay = Duration.seconds(30),
  maxConcurrentRuns = 6,
  maxConcurrentRunsPerAgent = 3,
  commitRetryDelaysMs = CLUB_HUB_COMMIT_RETRY_DELAYS_MS,
  commitAckTimeout = Duration.seconds(30),
}: {
  readonly url: string;
  readonly token?: string;
  readonly getToken?: () => Effect.Effect<string | undefined>;
  readonly endpoints?: ReadonlyArray<string>;
  readonly pairingUrl?: string | null;
  readonly resolveRegistration?: () => Effect.Effect<{
    readonly endpoints?: ReadonlyArray<string>;
    readonly pairingUrl?: string | null;
  }>;
  readonly registrationRefreshTriggers?: Stream.Stream<void>;
  readonly wakeTriggers?: Stream.Stream<DesktopHostWakeEvent>;
  readonly listeningPort?: number;
  readonly renewInterval?: Duration.Duration;
  readonly heartbeatIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly wakeProbeTimeoutMs?: number;
  readonly wakeCheckIntervalMs?: number;
  readonly wakeJumpThresholdMs?: number;
  readonly reconnectDelay?: Duration.Duration;
  readonly maxReconnectDelay?: Duration.Duration;
  readonly maxConcurrentRuns?: number;
  readonly maxConcurrentRunsPerAgent?: number;
  readonly commitRetryDelaysMs?: ReadonlyArray<number>;
  readonly commitAckTimeout?: Duration.Duration;
}) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const scheduledTasks = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const documents = yield* Effect.serviceOption(DocumentText.DocumentText);
  const htmlRender = yield* Effect.serviceOption(HtmlRender.HtmlRender);
  const assetSigner = yield* Effect.serviceOption(AssetSigner.AssetSigner);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const paths = yield* Effect.serviceOption(Path.Path);
  const httpClientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
  const desktopOwner = Option.getOrUndefined(
    yield* Effect.serviceOption(DesktopBrowserChannel.DesktopBrowserChannel),
  );
  const memories = Option.getOrUndefined(yield* Effect.serviceOption(ClubMemories.ClubMemories));
  const outreach = Option.getOrUndefined(yield* Effect.serviceOption(ClubOutreach.ClubOutreach));
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const { environmentId, label } = yield* environment.getDescriptor;
  const locks = yield* KeyedLock.make<ThreadId>();
  const dispatchSlots = yield* makeClubDispatchSlots({
    perAgent: maxConcurrentRunsPerAgent,
    total: maxConcurrentRuns,
  });
  const endpoint = buildHubNodeWsEndpoint(url);
  const HUB_STATUS_RUNNING = "运行中…";
  const HUB_STATUS_WAITING_BACKGROUND = "等待后台任务…";
  const HUB_STATUS_SUBAGENT_WORKING = "子 Agent 工作中…";
  const HUB_STATUS_WAITING_APPROVAL = "等待 Owner 处理权限请求…";
  const HUB_STATUS_WAITING_AUTH = "等待 Owner 重新登录运行程序…";

  const formatHubSubagentStatus = (count: number): string =>
    count <= 1 ? HUB_STATUS_SUBAGENT_WORKING : `${count} 个子 Agent 工作中…`;

  const listActiveSubagentIds = Effect.fn("ClubHubBridge.listActiveSubagentIds")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const existingSubagents = yield* threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: ["subagent"],
      })
      .pipe(
        Effect.orElseSucceed(() => ({ turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem> })),
      );
    const activeIds = new Set<string>();
    for (const item of existingSubagents.turnItems) {
      if (item.type === "subagent" && isOrchestrationV2WorkActive(item.status)) {
        activeIds.add(item.id);
      }
    }
    return activeIds;
  });

  const backgroundWorkStatus = (
    tasks: ReadonlyArray<{ readonly kind: string }> | undefined,
  ): string => {
    const subagentCount = tasks?.filter((task) => task.kind === "subagent").length ?? 0;
    return subagentCount > 0
      ? formatHubSubagentStatus(subagentCount)
      : HUB_STATUS_WAITING_BACKGROUND;
  };

  const progress = new Map<
    ThreadId,
    {
      triggerSeqs: Set<number>;
      dispatchId?: string;
      firstRunOrdinal: number;
      awaitingResults: Set<RunId>;
      hasReply: boolean;
      failed: boolean;
      waitingRunId?: string;
      waitingStatus?: string;
      skipReactions?: boolean;
    }
  >();
  // 记录每个 Hub 根线程当前挂在「等待 Owner 处理权限/重登」的流 ID，审批解决或主轮次进入 waiting/结束时保证完整回切或清理。
  const relayStatusRunsByRoot = new Map<ThreadId, Set<string>>();
  // 记录每条流最近对外发送的状态文案，使 streamRun 与 relayHubRuntimeRequest 共享去重基线，避免状态失步。
  const lastEmittedStatusByRun = new Map<string, string>();
  const forgetRelayStatusRun = (threadId: ThreadId, runId: string) => {
    const tracked = relayStatusRunsByRoot.get(threadId);
    if (!tracked) return;
    tracked.delete(runId);
    if (tracked.size === 0) relayStatusRunsByRoot.delete(threadId);
  };
  const resolvePendingRelayStatus = (
    root: OrchestrationV2ThreadShell,
    allThreads: ReadonlyArray<OrchestrationV2ThreadShell>,
    options?: {
      readonly extraThreads?: ReadonlyArray<OrchestrationV2ThreadShell | undefined>;
      readonly excludeRequestId?: string;
    },
  ): string | undefined => {
    const participantIds = new Set<ThreadId>();
    for (const candidate of allThreads) {
      if (candidate.club?.kind === "participant" && candidate.club.sourceThreadId === root.id) {
        participantIds.add(candidate.id);
      }
    }
    const remainingRequests: Array<
      NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>
    > = [];
    const seenThreadIds = new Set<ThreadId>();
    const collect = (candidate: OrchestrationV2ThreadShell | undefined) => {
      if (!candidate || seenThreadIds.has(candidate.id)) return;
      seenThreadIds.add(candidate.id);
      const req = candidate.pendingRuntimeRequest;
      if (req !== null && req.id !== options?.excludeRequestId) {
        remainingRequests.push(req);
      }
    };
    for (const candidate of allThreads) {
      const belongsToRoot =
        candidate.id === root.id ||
        participantIds.has(candidate.id) ||
        (candidate.lineage.relationshipToParent === "subagent" &&
          (candidate.lineage.rootThreadId === root.id ||
            participantIds.has(candidate.lineage.rootThreadId)));
      if (belongsToRoot) {
        collect(candidate);
      }
    }
    for (const extra of options?.extraThreads ?? []) {
      collect(extra);
    }
    collect(root);
    return remainingRequests.some((req) => isApprovalRequest(req.kind))
      ? HUB_STATUS_WAITING_APPROVAL
      : remainingRequests.some((req) => req.kind === "auth_refresh")
        ? HUB_STATUS_WAITING_AUTH
        : undefined;
  };
  // 解析后台等待态对应的实际非排队轮次，避免 waiting + queued 并存时误用 latestRunId 打到排队轮次。
  const resolveWaitingRelayRunId = Effect.fn("ClubHubBridge.resolveWaitingRelayRunId")(function* (
    root: OrchestrationV2ThreadShell,
    state: ReturnType<typeof progress.get>,
  ) {
    const hasBackgroundWork =
      root.activityRunStatus === "waiting" || (root.pendingBackgroundTasks?.length ?? 0) > 0;
    if (!hasBackgroundWork) return undefined;
    if (state?.waitingRunId) return state.waitingRunId;
    const { runs: waitingRuns } = yield* threads
      .getThreadRecords(root.id, ["runs"], { runStatuses: ["waiting"] })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
    const waitingRun = waitingRuns[waitingRuns.length - 1];
    if (waitingRun) return "bg_" + hubRunId(waitingRun.id);
    if ((root.pendingBackgroundTasks?.length ?? 0) > 0) {
      const { runs } = yield* threads
        .getThreadRecords(root.id, ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
      const nonQueued = [...runs].reverse().find((candidate) => candidate.status !== "queued");
      if (nonQueued) return "bg_" + hubRunId(nonQueued.id);
    }
    return undefined;
  });

  // 每个 Hub 会话已带给 Agent 的房间消息编号：Hub 一次下发多条派发时此前消息会重叠，只列一次。
  const deliveredContext = new Map<ThreadId, Set<number>>();
  const taskAgentsByRoom = new Map<string, ReadonlyArray<HubTaskAgentInfo>>();
  const rememberTaskAgents = (roomId: string, agents: ReadonlyArray<HubTaskAgentInfo>) => {
    taskAgentsByRoom.delete(roomId);
    taskAgentsByRoom.set(roomId, agents);
    while (taskAgentsByRoom.size > DELIVERED_CONTEXT_THREADS) {
      const oldest = taskAgentsByRoom.keys().next();
      if (oldest.done) break;
      taskAgentsByRoom.delete(oldest.value);
    }
  };
  const DELIVERED_CONTEXT_LIMIT = 200;
  const DELIVERED_CONTEXT_THREADS = 512;
  const rememberDelivered = (threadId: ThreadId, seqs: ReadonlyArray<number>) => {
    const known = deliveredContext.get(threadId) ?? new Set<number>();
    deliveredContext.delete(threadId);
    for (const seq of seqs) known.add(seq);
    while (known.size > DELIVERED_CONTEXT_LIMIT) {
      const oldest = known.values().next();
      if (oldest.done) break;
      known.delete(oldest.value);
    }
    deliveredContext.set(threadId, known);
    while (deliveredContext.size > DELIVERED_CONTEXT_THREADS) {
      const oldest = deliveredContext.keys().next();
      if (oldest.done) break;
      deliveredContext.delete(oldest.value);
    }
  };
  // 已知是本机 Agent 负责任务的来源群消息：其 👀/👌 由 Hub 按任务状态维护，节点不再切换。
  const taskSources = new Set<string>();
  const taskSourceKey = (roomId: string, agentId: string, seq: number) =>
    `${roomId}:${agentId}:${seq}`;
  const rememberTaskSource = (input: Dispatch) => {
    if (!input.taskSource) return;
    taskSources.add(taskSourceKey(input.taskSource.roomId, input.agentId, input.taskSource.seq));
    if (taskSources.size > 4096) {
      const oldest = taskSources.values().next();
      if (!oldest.done) taskSources.delete(oldest.value);
    }
  };
  const isTaskSource = (target: RunTarget, seq: number) =>
    taskSources.has(taskSourceKey(target.roomId, target.agentId, seq));
  // 当前连接的 Hub 支持 reaction.toggle 的 clear 字段（node.registered 声明）。
  let hubReactionClear = false;
  // 同一 Run 的回复文字与附件取自同一份记录，只读一次；回复发出后清除。
  const replyPartsCache = new Map<
    RunId,
    ReturnType<typeof rewriteLocalReferences> & {
      readonly htmlRenders: ReturnType<typeof extractReplyParts>["htmlRenders"];
    }
  >();

  const stageHubAttachments = Effect.fn("ClubHubBridge.stageHubAttachments")(function* (
    messageId: MessageId,
    roomId: string,
    incoming: ReadonlyArray<HubRoomAttachment>,
  ) {
    if (incoming.length === 0) {
      return {
        attachments: [] as ChatAttachment[],
        pendingPaths: [] as string[],
        failedNames: [] as string[],
      };
    }
    const accessToken = token || (getToken ? yield* getToken() : undefined);
    if (
      Option.isNone(serverConfig) ||
      Option.isNone(fileSystem) ||
      Option.isNone(documents) ||
      !accessToken
    ) {
      yield* Effect.logWarning("缺少附件暂存服务或访问凭据，降级为纯文本派发", {
        roomId,
        count: incoming.length,
      });
      return {
        attachments: [] as ChatAttachment[],
        pendingPaths: [] as string[],
        failedNames: incoming.map(({ name }) => name),
      };
    }

    const config = serverConfig.value;
    const fs = fileSystem.value;
    const directoryReady = yield* fs.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("创建附件暂存目录失败，降级为纯文本派发", {
          roomId,
          error,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!directoryReady) {
      return {
        attachments: [] as ChatAttachment[],
        pendingPaths: [] as string[],
        failedNames: incoming.map(({ name }) => name),
      };
    }

    const attachments: ChatAttachment[] = [];
    const pendingPaths: string[] = [];
    const failedNames: string[] = [];
    const runHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      Option.isSome(httpClientOption)
        ? effect.pipe(Effect.provideService(HttpClient.HttpClient, httpClientOption.value))
        : effect.pipe(Effect.provide(FetchHttpClient.layer));

    for (const [index, item] of incoming.entries()) {
      const staged = yield* runHttp(
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;
          const request = HttpClientRequest.get(hubAttachmentUrl(url, roomId, item.id)).pipe(
            HttpClientRequest.bearerToken(accessToken),
          );
          const response = yield* http
            .execute(request)
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.provideService(HttpClient.TracerPropagationEnabled, false),
              Effect.timeout(Duration.seconds(15)),
            );
          if (response.status !== 200) {
            return yield* Effect.fail(`HTTP ${response.status}`);
          }
          const bytes = new Uint8Array(yield* response.arrayBuffer);
          if (bytes.byteLength === 0 || bytes.byteLength > HUB_MESSAGE_MAX_ATTACHMENT_BYTES) {
            return yield* Effect.fail(`附件大小异常: ${bytes.byteLength}`);
          }
          const attachment = pendingHubAttachment(messageId, index, item, bytes);
          if (!attachment) {
            return yield* Effect.fail("无法生成暂存附件编号");
          }
          const pendingPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment,
          });
          if (!pendingPath) {
            return yield* Effect.fail("无法解析暂存附件路径");
          }
          const partPath = `${pendingPath}.part`;
          yield* fs.writeFile(partPath, bytes).pipe(
            Effect.andThen(fs.rename(partPath, pendingPath)),
            Effect.onError(() => fs.remove(partPath, { force: true }).pipe(Effect.ignore)),
          );
          return { attachment, pendingPath };
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("下载 Hub 附件失败，将提示 Agent", {
            roomId,
            attachmentId: item.id,
            name: item.name,
            error,
          }).pipe(Effect.as(null)),
        ),
      );

      if (staged === null) {
        failedNames.push(item.name);
      } else {
        attachments.push(staged.attachment);
        pendingPaths.push(staged.pendingPath);
      }
    }

    return { attachments, pendingPaths, failedNames };
  });

  // 已提交的执行记录即待发来源，保证进程在收到结束事件前退出也能恢复。
  const pendingReplies = Effect.fn("ClubHubBridge.pendingReplies")(function* (threadId?: ThreadId) {
    return yield* sql<{ readonly thread_id: ThreadId; readonly run_id: RunId }>`
      SELECT run.thread_id, run.run_id
      FROM orchestration_v2_projection_runs AS run
      WHERE ${sql.unsafe(CLUB_HUB_CONTINUATION_RUN_CONDITION)}
        ${threadId === undefined ? sql`` : sql`AND run.thread_id = ${threadId}`}
        AND run.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
        AND NOT EXISTS (SELECT 1 FROM club_hub_reply_receipts WHERE run_id = run.run_id)
    `.pipe(NodeSqliteClient.readOnly);
  });
  const recordReplySettled = Effect.fn("ClubHubBridge.recordReplySettled")(function* (
    runId: RunId,
  ) {
    yield* sql`INSERT INTO club_hub_reply_receipts (run_id) VALUES (${runId}) ON CONFLICT DO NOTHING`;
  });

  const accept = Effect.fn("ClubHubBridge.accept")(function* (
    threadId: ThreadId,
    input: Dispatch,
    auto: boolean,
  ) {
    const settings = yield* settingsService.getSettings;
    const agent = Object.hasOwn(settings.clubAgents, input.agentId)
      ? settings.clubAgents[input.agentId]
      : undefined;
    if (!agent || !ServerSettings.clubAgentHasWorkspace(agent) || !agent.modelSelection)
      return undefined;
    const shell = yield* threads.getThreadShell(threadId);
    let projectId = shell?.projectId ?? agent.defaultProjectId;
    if (projectId === null) {
      if (Option.isNone(folders)) return undefined;
      projectId = (yield* folders.value.ensureScratchProject).projectId;
    }
    if (shell === null) deliveredContext.delete(threadId);
    if ((input.roomKind === "task" || input.roomKind === "group") && input.taskAgents) {
      rememberTaskAgents(input.message.roomId, input.taskAgents);
    }
    const deliveredSeqs = deliveredContext.get(threadId) ?? new Set<number>();
    const { existing: dm } = yield* findClubDirectMessage(input.agentId);
    const modelSelection = resolveClubAgentModelSelection(agent.modelSelection, dm?.modelSelection);
    if (shell === null) {
      const isPrimaryTask =
        input.roomKind === "task" &&
        (input.assigneeAgentId === undefined || input.assigneeAgentId === input.agentId);
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make(threadId),
        threadId,
        projectId,
        club: isPrimaryTask
          ? { kind: "task", agentId: input.agentId, hubRoomId: input.message.roomId }
          : { kind: "room", agentId: input.agentId, hubRoomId: input.message.roomId },
        title: input.roomName ?? agent.name,
        modelSelection,
        runtimeMode: settings.defaultRuntimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
      });
    }

    // 先取游标，极快结束的 Run 也能读到消息和终态。
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    const messageId = MessageId.make(`club-hub:${input.dispatchId}`);
    // 仅 Owner 真人触发标记为 Owner 输入（兼容未传 ownerTriggered 的旧帧：须同时满足 triggerFromAgentOwner 且 senderKind === "user"）；
    // 同 Owner Agent 转发保持非直接触发，防止经群内互调提权通过 requireDirectTrigger。
    const isOwnerHumanTrigger =
      input.ownerTriggered === true ||
      (input.ownerTriggered === undefined &&
        input.triggerFromAgentOwner === true &&
        input.message.senderKind === "user");
    if (isOwnerHumanTrigger) yield* threads.markClubHubOwnerInput(messageId);
    const incomingAttachments = input.message.attachments ?? [];
    const staged = yield* stageHubAttachments(messageId, input.message.roomId, incomingAttachments);
    const ownerScopeId = input.ownerTriggered === true ? memories?.ownerScope() : undefined;
    const untrustedTrigger = input.triggerFromAgentOwner !== true;
    const ownerApprovedTrigger = untrustedTrigger && input.ownerApproved === true;
    const includeProvenance = memories !== undefined || input.roomKind === "group";
    const sendInput: ThreadManagement.ThreadManagementSendInput = {
      commandId: CommandId.make(`club-hub:${input.dispatchId}`),
      messageId,
      threadId,
      projectId,
      context: {
        version: 1,
        records: [],
        clubHubInput: {
          roomId: input.message.roomId,
          roomKind: input.roomKind,
          senderKind: input.message.senderKind,
          senderId: input.message.senderId,
          senderName: input.senderName?.trim() || input.message.senderId,
          ...(input.senderAvatarUrl ? { senderAvatarUrl: input.senderAvatarUrl } : {}),
          isOwner: isOwnerHumanTrigger,
          text: messageText(input.message),
          seq: input.message.seq,
        },
        ...(untrustedTrigger ? { clubUntrustedTrigger: true } : {}),
        ...(ownerApprovedTrigger ? { clubOwnerApprovedTrigger: true } : {}),
        ...(includeProvenance
          ? {
              clubMemoryInput: {
                hubDispatchId: input.dispatchId,
                ...(input.roomKind === "group" ? { hubMessageSeq: input.message.seq } : {}),
                ...(ownerScopeId === undefined ? {} : { ownerScopeId }),
                ...(input.roomMemory === undefined
                  ? {}
                  : { notebookRoomId: input.roomMemory.roomId }),
              },
            }
          : {}),
      },
      text: dispatchText(input, agent, staged.failedNames, memories === undefined, deliveredSeqs),
      modelSelection,
      attachments: staged.attachments,
      mode: auto ? "auto" : "queue",
      createdBy: "user",
      creationSource: "server",
    };
    const sendToThread =
      staged.attachments.length > 0 &&
      Option.isSome(serverConfig) &&
      Option.isSome(fileSystem) &&
      Option.isSome(documents)
        ? ThreadMessageIntake.sendToThread(sendInput).pipe(
            Effect.provideService(ThreadManagement.ThreadManagementService, threads),
            Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
            Effect.provideService(FileSystem.FileSystem, fileSystem.value),
            Effect.provideService(DocumentText.DocumentText, documents.value),
            Effect.catchTags({
              AttachmentClaimError: (error) =>
                Effect.logWarning("认领 Hub 附件失败，降级为纯文本派发", {
                  roomId: input.message.roomId,
                  threadId,
                  error,
                }).pipe(
                  Effect.andThen(
                    threads.sendToThread({
                      ...sendInput,
                      attachments: [],
                      text: dispatchText(
                        input,
                        agent,
                        incomingAttachments.map(({ name }) => name),
                        memories === undefined,
                        deliveredSeqs,
                      ),
                    }),
                  ),
                ),
            }),
            Effect.ensuring(
              Effect.forEach(
                staged.pendingPaths,
                (pendingPath) =>
                  fileSystem.value.remove(pendingPath, { force: true }).pipe(Effect.ignore),
                { concurrency: 1, discard: true },
              ),
            ),
          )
        : threads.sendToThread(sendInput);
    const { run } = yield* sendToThread.pipe(
      Effect.provideService(ClubMemories.ClubMemoryDispatch, { commandId: sendInput.commandId }),
    );
    rememberDelivered(threadId, [
      ...input.contextMessages.map(({ seq }) => seq),
      input.message.seq,
    ]);
    return { afterSequence, run };
  });

  const publishToolReply = Effect.fn("ClubHubBridge.publishToolReply")(function* (
    item: OrchestrationV2TurnItem,
    runId: string,
    target: RunTarget,
    sent: Map<string, PublicToolReply>,
    send: SendFrame,
    replyToSeq?: number,
  ) {
    if (item.type !== "dynamic_tool" || item.status !== "completed" || sent.has(item.id)) return;
    const raw = sentMessageFromToolItem(item);
    const text = raw && rewriteLocalReferences(raw, NodeOS.homedir()).text.trim();
    if (!text) return;
    // Turn item IDs include provider separators and can exceed the Hub ID limit.
    const itemKey = NodeCrypto.createHash("sha256").update(item.id).digest("base64url");
    const clientMsgId = `send_${runId}_${itemKey}`;
    yield* send({
      type: "msg.commit",
      roomId: target.roomId,
      agentId: target.agentId,
      clientMsgId,
      msgType: "text",
      body: { text },
      ...(replyToSeq === undefined ? {} : { replyToSeq }),
    });
    sent.set(item.id, { clientMsgId, text });
  });

  // 续跑和状态更新沿用当前派发的可见范围。续跑提交仍使用自己的消息编号。
  const streamTargetFor = (threadId: ThreadId, target: RunTarget) => {
    const dispatchId = target.dispatchId ?? progress.get(threadId)?.dispatchId;
    return dispatchId ? { ...target, dispatchId } : target;
  };

  const streamRun = Effect.fn("ClubHubBridge.streamRun")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    afterSequence: number,
    target: RunTarget,
    send: SendFrame,
    options?: {
      readonly suppressTextDeltas?: boolean;
      readonly publicToolReplies?: boolean;
      readonly replyToSeq?: number;
    },
  ) {
    const runId = hubRunId(run.id);
    const streamTarget = streamTargetFor(threadId, target);
    const suppressTextDeltas = options?.suppressTextDeltas === true;
    const sent = new Map<string, PublicToolReply>();
    const publishTool = (item: OrchestrationV2TurnItem) =>
      publishToolReply(item, runId, target, sent, send, options?.replyToSeq);
    if (options?.publicToolReplies) {
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: run.id,
        turnItemTypes: ["dynamic_tool"],
      });
      for (const item of turnItems) yield* publishTool(item);
    }
    let status = run.status;
    if (!ThreadManagement.isTerminalRunStatus(status)) {
      let announced = status !== "queued";
      let currentItemId: string | undefined;
      let finalItemSeen = false;
      let precedingFinalText = "";
      let currentText = "";
      let emittedText = "";
      let snapshotPending = true;
      let runningStep = "";
      const activeSubagentIds = yield* listActiveSubagentIds(threadId, run.id);
      const emitStatus = (next: string) => {
        if (
          !next ||
          lastEmittedStatusByRun.get(runId) === next ||
          relayStatusRunsByRoot.has(threadId)
        ) {
          return Effect.void;
        }
        lastEmittedStatusByRun.set(runId, next);
        announced = true;
        return send({ type: "stream.delta", ...streamTarget, runId, delta: "", status: next });
      };
      // 排队中的轮次不抢发「运行中…」，等 run.updated 真正切出 queued 再对外推流，避免与前序等待审批流并排打架。
      if (announced) {
        yield* emitStatus(
          activeSubagentIds.size > 0
            ? formatHubSubagentStatus(activeSubagentIds.size)
            : status === "waiting"
              ? HUB_STATUS_WAITING_BACKGROUND
              : HUB_STATUS_RUNNING,
        );
      }
      const stripStreamRelayHeader = (raw: string): string | null => {
        const trimmedStart = raw.trimStart();
        if (trimmedStart.startsWith("[")) {
          const newline = raw.indexOf("\n");
          if (newline === -1) {
            if (
              "[[club-ask:".startsWith(trimmedStart) ||
              "[[club-to:".startsWith(trimmedStart) ||
              trimmedStart.startsWith("[[club-ask:") ||
              trimmedStart.startsWith("[[club-to:")
            ) {
              return null;
            }
          } else {
            const parsed = readClubReply(raw, false);
            if (parsed.recipients !== undefined) {
              return parsed.text;
            }
          }
        }
        return raw;
      };
      yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
        Stream.map(({ event }) => event),
        Stream.takeUntil((event) => {
          if (event.type !== "run.updated" || event.payload.id !== run.id) return false;
          status = event.payload.status;
          return ThreadManagement.isTerminalRunStatus(status);
        }),
        Stream.filterMap((event) =>
          (event.type === "run.updated" && event.payload.id === run.id) ||
          (event.type === "turn-item.updated" && event.payload.runId === run.id)
            ? Result.succeed(event)
            : Result.failVoid,
        ),
        Stream.mapEffect((event) => {
          if (event.type === "run.updated") {
            const nextRunStatus = event.payload.status;
            if (nextRunStatus === "queued" || ThreadManagement.isTerminalRunStatus(nextRunStatus)) {
              return Effect.succeed(null);
            }
            if (nextRunStatus === "waiting") {
              if (progress.get(threadId)?.waitingRunId) {
                return Effect.succeed(null);
              }
              return emitStatus(
                activeSubagentIds.size > 0
                  ? formatHubSubagentStatus(activeSubagentIds.size)
                  : HUB_STATUS_WAITING_BACKGROUND,
              ).pipe(Effect.as(null));
            }
            if (!announced || lastEmittedStatusByRun.get(runId) === HUB_STATUS_WAITING_BACKGROUND) {
              return emitStatus(
                activeSubagentIds.size > 0
                  ? formatHubSubagentStatus(activeSubagentIds.size)
                  : runningStep || HUB_STATUS_RUNNING,
              ).pipe(Effect.as(null));
            }
            return Effect.succeed(null);
          }
          const item = event.payload;
          if (item.type === "dynamic_tool" && options?.publicToolReplies) {
            return publishTool(item).pipe(Effect.as(null));
          }
          if (item.type === "subagent") {
            if (isOrchestrationV2WorkActive(item.status)) {
              activeSubagentIds.add(item.id);
              if (status === "waiting" && progress.get(threadId)?.waitingRunId) {
                return Effect.succeed(null);
              }
              return emitStatus(formatHubSubagentStatus(activeSubagentIds.size)).pipe(
                Effect.as(null),
              );
            }
            if (
              activeSubagentIds.delete(item.id) &&
              !ThreadManagement.isTerminalRunStatus(status)
            ) {
              if (status === "waiting" && progress.get(threadId)?.waitingRunId) {
                return Effect.succeed(null);
              }
              return emitStatus(
                activeSubagentIds.size > 0
                  ? formatHubSubagentStatus(activeSubagentIds.size)
                  : status === "waiting"
                    ? HUB_STATUS_WAITING_BACKGROUND
                    : runningStep || HUB_STATUS_RUNNING,
              ).pipe(Effect.as(null));
            }
            return Effect.succeed(null);
          }
          if (item.type === "todo_list" && !suppressTextDeltas) {
            const step = item.steps.find((candidate) => candidate.status === "running");
            const next = step
              ? rewriteLocalReferences(step.text, NodeOS.homedir())
                  .text.trim()
                  .slice(0, HUB_STREAM_STATUS_MAX_LENGTH)
              : "";
            if (!next || next === runningStep) return Effect.succeed(null);
            runningStep = next;
            if (
              activeSubagentIds.size > 0 ||
              (status === "waiting" && progress.get(threadId)?.waitingRunId)
            ) {
              return Effect.succeed(null);
            }
            return emitStatus(next).pipe(Effect.as(null));
          }
          if (
            suppressTextDeltas ||
            item.type !== "assistant_message" ||
            (item.phase !== undefined && item.phase !== "final_answer") ||
            (item.phase === undefined && finalItemSeen)
          ) {
            return Effect.succeed(null);
          }
          const raw = stripStreamRelayHeader(item.text);
          if (raw === null) return Effect.succeed(null);
          if (item.id !== currentItemId) {
            snapshotPending ||= !finalItemSeen;
            precedingFinalText = finalItemSeen && currentText ? `${currentText.trim()}\n\n` : "";
            currentItemId = item.id;
          }
          finalItemSeen ||= item.phase === "final_answer";
          currentText = precedingFinalText + rewriteLocalReferences(raw, NodeOS.homedir()).text;
          const next = { text: currentText, snapshot: snapshotPending };
          snapshotPending = false;
          return Effect.succeed(next);
        }),
        Stream.filter((chunk) => chunk !== null),
        Stream.groupedWithin(512, "150 millis"),
        Stream.runForEach((texts) => {
          const text = texts[texts.length - 1]!.text;
          const snapshot = texts.some((chunk) => chunk.snapshot);
          if (text === emittedText && !snapshot) return Effect.void;
          const append = !snapshot && text.startsWith(emittedText);
          const delta = append ? text.slice(emittedText.length) : text;
          emittedText = text;
          return send({
            type: "stream.delta",
            ...streamTarget,
            runId,
            delta,
            ...(!append ? { snapshot: true } : {}),
          });
        }),
      );
    }
    const lastSent = Array.from(sent.values()).at(-1);
    const text =
      status === "completed"
        ? yield* finalReply(threadId, run.id, { excludeSentToolItemIds: new Set(sent.keys()) })
        : undefined;
    return {
      text: text && text.trim() !== lastSent?.text ? text : undefined,
      lastSent,
      completed: status === "completed",
    };
  });

  const replyParts = Effect.fn("ClubHubBridge.replyParts")(function* (
    threadId: ThreadId,
    runId: RunId,
    options?: {
      readonly excludeAssistantMessages?: boolean;
      readonly excludeSentToolItemIds?: ReadonlySet<string>;
    },
  ) {
    const excludeAssistantMessages = options?.excludeAssistantMessages === true;
    const canCache = !excludeAssistantMessages && !options?.excludeSentToolItemIds?.size;
    const cached = canCache ? replyPartsCache.get(runId) : undefined;
    if (cached) return cached;
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: excludeAssistantMessages
        ? ["dynamic_tool"]
        : ["assistant_message", "dynamic_tool"],
    });
    const parts = extractReplyParts(turnItems, options);
    const result = {
      ...rewriteLocalReferences(parts.text, NodeOS.homedir()),
      htmlRenders: parts.htmlRenders,
    };
    if (canCache) {
      replyPartsCache.set(runId, result);
      // 正常由 publishReply 清除；中途失败没走到发送时，按插入顺序淘汰最旧的一份。
      if (replyPartsCache.size > 64) {
        const oldest = replyPartsCache.keys().next();
        if (!oldest.done) replyPartsCache.delete(oldest.value);
      }
    }
    return result;
  });

  // 发往 Hub 或推送的文字：并入 send_to_user 与 club_message_agent(publish/dispatch)，本机路径改写为文件名；
  // 只有画面、交付文件或方案没有文字时给出说明，均无可见产出时返回空串。
  const finalReply = Effect.fn("ClubHubBridge.finalReply")(function* (
    threadId: ThreadId,
    runId: RunId,
    options?: {
      readonly excludeAssistantMessages?: boolean;
      readonly excludeSentToolItemIds?: ReadonlySet<string>;
    },
  ) {
    const { text, images, htmlRenders, files } = yield* replyParts(threadId, runId, options);
    if (text.trim()) return text;
    if (images.length + htmlRenders.length > 0) return "（见附图）";
    if (files.length > 0) return "（见附件）";
    // 计划模式只产出方案、没有收尾文字时，方案随回复结构化带上，这里给一句说明，避免整轮不回。
    const hasPlan = yield* threads.getThreadRecords(threadId, ["plans"]).pipe(
      Effect.map(({ plans }) =>
        (plans ?? []).some((plan) => plan.kind === "proposed_plan" && plan.runId === runId),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Hub 回复读取方案失败", { cause }).pipe(Effect.as(false)),
      ),
    );
    return hasPlan ? "（见方案）" : "";
  });

  // 非 Owner 看不到 Owner 本机的工具画面、图片与工作区交付文件，随回复上传为 Hub 附件（受新上限与工作区安全边界约束）。
  const replyFiles = Effect.fn("ClubHubBridge.replyFiles")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { images, htmlRenders, files: referencedFiles } = yield* replyParts(threadId, runId);
    const files: Array<{ name: string; mimeType: string; dataBase64: string }> = [];
    const uploadedPaths = new Set<string>();
    let total = 0;
    const add = (
      name: string,
      mimeType: string,
      dataBase64: string,
      exactBytes?: number,
    ): boolean => {
      const padding = dataBase64.endsWith("==") ? 2 : dataBase64.endsWith("=") ? 1 : 0;
      const size = exactBytes ?? Math.floor((dataBase64.length * 3) / 4) - padding;
      if (
        size <= 0 ||
        files.length >= HUB_MESSAGE_MAX_ATTACHMENTS ||
        size > HUB_MESSAGE_MAX_ATTACHMENT_BYTES ||
        total + size > HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES
      ) {
        return false;
      }
      total += size;
      files.push({
        name: replyAttachmentName(name),
        mimeType,
        dataBase64,
      });
      return true;
    };
    if (Option.isSome(htmlRender) && Option.isSome(fileSystem) && Option.isSome(serverConfig)) {
      for (const render of htmlRenders) {
        const filePath = resolveAttachmentRelativePath({
          attachmentsDir: serverConfig.value.attachmentsDir,
          relativePath: `${render.attachmentId}.html`,
        });
        if (filePath === null) continue;
        const png = yield* fileSystem.value.readFileString(filePath).pipe(
          Effect.flatMap((html) =>
            htmlRender.value.preview({ html, width: 728, appearance: "light" }),
          ),
          Effect.map(({ png }) => png),
          Effect.catchCause((cause) =>
            Effect.logWarning("Hub 回复截取 html_render 画面失败", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
        if (png) add(`${render.title}.png`, "image/png", png);
      }
    }
    if (Option.isSome(fileSystem)) {
      for (const image of images) {
        const mimeType = imageMimeType(image.path);
        if (!mimeType) continue;
        const bytes = yield* fileSystem.value.stat(image.path).pipe(
          Effect.flatMap((info) =>
            info.type === "File" && Number(info.size) <= HUB_MESSAGE_MAX_ATTACHMENT_BYTES
              ? fileSystem.value.readFile(image.path)
              : Effect.undefined,
          ),
          Effect.orElseSucceed(() => undefined),
        );
        if (bytes) {
          add(image.name, mimeType, Buffer.from(bytes).toString("base64"), bytes.byteLength);
        }
      }
    }
    if (
      referencedFiles.length > 0 &&
      Option.isSome(fileSystem) &&
      Option.isSome(projects) &&
      Option.isSome(paths)
    ) {
      const workspaceRoot = yield* threadWorkspaceRoot(threadId).pipe(
        Effect.provideService(ProjectService.ProjectService, projects.value),
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
        Effect.orElseSucceed(() => null),
      );
      const realRoot: string | null = workspaceRoot
        ? yield* fileSystem.value.realPath(workspaceRoot).pipe(Effect.orElseSucceed(() => null))
        : null;
      if (realRoot !== null) {
        const pathSvc = paths.value;
        for (const item of referencedFiles) {
          if (files.length >= HUB_MESSAGE_MAX_ATTACHMENTS) break;
          const declaredMime = deliverableFileMimeType(item.path);
          if (!declaredMime || isSensitiveDeliverableName(item.name)) continue;
          const candidatePath: string = pathSvc.isAbsolute(item.path)
            ? item.path
            : pathSvc.join(realRoot, item.path);
          const realFile: string | null = yield* fileSystem.value
            .realPath(candidatePath)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            realFile === null ||
            !isWithinRoot(pathSvc, realFile, realRoot) ||
            realFile === realRoot
          ) {
            continue;
          }
          const relativePath = pathSvc.relative(realRoot, realFile);
          if (hasSensitiveDeliverablePath(relativePath)) continue;
          const resolvedName = pathSvc.basename(realFile);
          const resolvedMime = deliverableFileMimeType(realFile);
          if (!resolvedMime || isSensitiveDeliverableName(resolvedName)) continue;
          const bytes = yield* fileSystem.value.stat(realFile).pipe(
            Effect.flatMap((info) => {
              const size = Number(info.size);
              return info.type === "File" &&
                size > 0 &&
                size <= HUB_MESSAGE_MAX_ATTACHMENT_BYTES &&
                total + size <= HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES
                ? fileSystem.value.readFile(realFile)
                : Effect.undefined;
            }),
            Effect.orElseSucceed(() => undefined),
          );
          if (
            bytes &&
            !containsDeliverableSecretContent(resolvedMime, bytes) &&
            add(item.name, resolvedMime, Buffer.from(bytes).toString("base64"), bytes.byteLength)
          ) {
            uploadedPaths.add(item.path);
          }
        }
      }
    }
    return { files, uploadedPaths };
  });

  // 回复里引用的工作目录内文档签成只开该文件的链接，读者点开时才经 Hub 中继来取。
  const replySharedFiles = Effect.fn("ClubHubBridge.replySharedFiles")(function* (
    threadId: ThreadId,
    files: ReadonlyArray<{ readonly path: string; readonly name: string }>,
  ) {
    if (
      files.length === 0 ||
      Option.isNone(assetSigner) ||
      Option.isNone(projects) ||
      Option.isNone(fileSystem) ||
      Option.isNone(paths)
    ) {
      return [];
    }
    const workspaceRoot = yield* threadWorkspaceRoot(threadId).pipe(
      Effect.provideService(ProjectService.ProjectService, projects.value),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );
    if (!workspaceRoot) return [];
    const signed = yield* Effect.forEach(files.slice(0, HUB_REPLY_MAX_FILES * 2), (file) =>
      issueSharedWorkspaceFileUrl({
        workspaceRoot,
        filePath: file.path,
        ttlMs: HUB_REPLY_SHARED_LINK_TTL_MS,
      }).pipe(
        Effect.provideService(AssetSigner.AssetSigner, assetSigner.value),
        Effect.provideService(FileSystem.FileSystem, fileSystem.value),
        Effect.provideService(Path.Path, paths.value),
        Effect.orElseSucceed(() => null),
      ),
    );
    return signed
      .filter((entry) => entry !== null)
      .slice(0, HUB_REPLY_MAX_FILES)
      .map((entry) => ({
        name: entry.name.slice(0, 200),
        nodeId: environmentId,
        assetPath: entry.relativeUrl,
        expiresAt: entry.expiresAt,
        sizeBytes: entry.sizeBytes,
      }));
  });

  // PR 卡片与计划模式方案只在 Owner 本机线程里，结构化随回复带给 Hub，非 Owner 才看得到。
  // PR 快照只在集合或状态变化后才随回复重发，见 makeReplyPullRequestTracker。
  const replyPullRequests = makeReplyPullRequestTracker();
  const replyBody = Effect.fn("ClubHubBridge.replyBody")(function* (
    threadId: ThreadId,
    target: RunTarget,
    run: OrchestrationV2Run,
    text: string,
    uploadedPaths: ReadonlySet<string> = new Set(),
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    const { plans } = yield* threads.getThreadRecords(threadId, ["plans"]);
    const trackerKey = `${target.roomId}\u0000${target.agentId}\u0000${threadId}`;
    const { extras, fingerprint, omitted } = replyPullRequests.select(
      trackerKey,
      replyExtras({
        pullRequests: shell?.pullRequests ?? [],
        plans,
        runId: run.id,
        runRequestedAtMs: DateTime.toEpochMillis(run.requestedAt),
        homeDir: NodeOS.homedir(),
      }),
    );
    // 读到回复的人经 Hub 中继直接打开这一页；签不出来就只有截图。
    const { htmlRenders, files } = yield* replyParts(threadId, run.id);
    const sharedHtmlRenders = Option.isSome(assetSigner)
      ? yield* Effect.forEach(htmlRenders.slice(0, HUB_REPLY_MAX_HTML_RENDERS), (render) =>
          issueSharedHtmlRenderUrl({
            attachmentId: render.attachmentId,
            fileName: htmlRenderFileName(render.title),
            ttlMs: HUB_REPLY_SHARED_LINK_TTL_MS,
          }).pipe(
            Effect.provideService(AssetSigner.AssetSigner, assetSigner.value),
            Effect.map(({ relativeUrl, expiresAt }) => [
              {
                title: render.title.slice(0, 200),
                nodeId: environmentId,
                assetPath: relativeUrl,
                expiresAt,
                screenshotName: replyAttachmentName(`${render.title}.png`),
              },
            ]),
            Effect.catchCause((cause) =>
              Effect.logWarning("Hub 回复签发网页直连失败，只给截图", { cause }).pipe(
                Effect.as([]),
              ),
            ),
          ),
        ).pipe(Effect.map((entries) => entries.flat()))
      : [];
    const sharedFiles = yield* replySharedFiles(
      threadId,
      files.filter((file) => !uploadedPaths.has(file.path)),
    );
    const now = yield* Clock.currentTimeMillis;
    const activity = yield* threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: run.id,
        turnItemTypes: [...REPLY_ACTIVITY_ITEM_TYPES],
      })
      .pipe(
        Effect.map(({ turnItems }) =>
          replyActivity({
            turnItems,
            // 跟随中的 run 是开工时的快照，还没有 completedAt；回复紧跟在结束之后发，用当前时间。
            durationMs:
              (run.completedAt ? DateTime.toEpochMillis(run.completedAt) : now) -
              DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(run)),
            homeDir: NodeOS.homedir(),
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Hub 回复整理工作过程失败", { cause }).pipe(Effect.as({})),
        ),
      );
    // PR 快照的可选字段在类型上可能是 undefined，编码成纯 JSON 才能作为 body。
    const body = yield* encodeReplyBody({
      text,
      ...extras,
      ...(sharedHtmlRenders.length > 0 ? { htmlRenders: sharedHtmlRenders } : {}),
      ...activity,
      ...(sharedFiles.length > 0 ? { files: sharedFiles } : {}),
    });
    return { body, sent: () => replyPullRequests.record(trackerKey, fingerprint, omitted) };
  });

  const reaction = (
    target: RunTarget,
    messageSeq: number,
    emoji: string,
    active: boolean,
    clear?: string,
  ) =>
    ({
      type: "reaction.toggle",
      roomId: target.roomId,
      agentId: target.agentId,
      messageSeq,
      emoji,
      active,
      ...(clear === undefined ? {} : { clear }),
    }) satisfies HubNodeFrame;

  const clearRun = (target: RunTarget, runId: string) =>
    ({
      type: "stream.delta",
      ...target,
      runId,
      delta: "",
      done: true,
    }) satisfies HubNodeFrame;

  const settleProgress = Effect.fn("ClubHubBridge.settleProgress")(
    function* (
      threadId: ThreadId,
      target: RunTarget,
      finishedRunId: RunId | undefined,
      send: SendFrame,
      succeeded?: boolean,
    ) {
      let state = progress.get(threadId);
      let prefetched:
        | {
            readonly runs: ReadonlyArray<OrchestrationV2Run>;
            readonly shell: OrchestrationV2ThreadShell | null;
          }
        | undefined;
      if (!state) {
        if (succeeded === false) return;
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        });
        const shell = yield* threads.getThreadShell(threadId);
        const pendingTasks = shell?.pendingBackgroundTasks ?? [];
        const waitingRun = runs.find((candidate) => candidate.status === "waiting");
        if (pendingTasks.length === 0 && !waitingRun) return;
        // Owner 本机发起或桥接重启后若仍在等待子 Agent/后台任务，补建轻量进度条对外展示等待态。
        state = {
          triggerSeqs: new Set<number>(),
          firstRunOrdinal: 0,
          awaitingResults: new Set<RunId>(),
          hasReply: Boolean(succeeded),
          failed: false,
          skipReactions: true,
        };
        progress.set(threadId, state);
        prefetched = { runs, shell };
      } else if (succeeded !== undefined) {
        if (finishedRunId) state.awaitingResults.delete(finishedRunId);
        state.hasReply ||= succeeded;
        state.failed ||= !succeeded;
      }
      const streamTarget = state.dispatchId ? { ...target, dispatchId: state.dispatchId } : target;
      if (!state.failed) {
        const { runs, shell } = prefetched ?? {
          runs: (yield* threads.getThreadRecords(threadId, ["runs"], {
            runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          })).runs,
          shell: yield* threads.getThreadShell(threadId),
        };
        const pendingTasks = shell?.pendingBackgroundTasks ?? [];
        const waitingRun = runs.find((candidate) => candidate.status === "waiting");
        const hasBackgroundWait = pendingTasks.length > 0 || waitingRun !== undefined;
        if (hasBackgroundWait || runs.length > 0 || state.awaitingResults.size > 0) {
          if (hasBackgroundWait) {
            const desiredStatus = backgroundWorkStatus(pendingTasks);
            const seedRunId =
              finishedRunId ??
              waitingRun?.id ??
              runs.find((candidate) => candidate.status !== "queued")?.id ??
              undefined;
            const creatingNewBg = !state.waitingRunId && seedRunId !== undefined;
            const handedOffRunId = seedRunId ? hubRunId(seedRunId) : undefined;
            // 多跳等待（R1 waiting -> R2 running -> R2 waiting）或首次交接时，均清掉刚切入等待的常规流并按快照同步待审批/工作态。
            const handingOffRegularRun =
              creatingNewBg ||
              (state.waitingRunId !== undefined &&
                finishedRunId !== undefined &&
                "bg_" + handedOffRunId !== state.waitingRunId);
            if (creatingNewBg && handedOffRunId) {
              state.waitingRunId = "bg_" + handedOffRunId;
            }
            if (handingOffRegularRun && state.waitingRunId && handedOffRunId) {
              const hadPendingRelay =
                relayStatusRunsByRoot.get(threadId)?.has(handedOffRunId) === true;
              yield* send(clearRun(streamTarget, handedOffRunId));
              forgetRelayStatusRun(threadId, handedOffRunId);
              lastEmittedStatusByRun.delete(handedOffRunId);
              const snapshot = yield* threads
                .getShellSnapshot()
                .pipe(Effect.orElseSucceed(() => null));
              const migratedStatus =
                snapshot === null
                  ? hadPendingRelay
                    ? HUB_STATUS_WAITING_APPROVAL
                    : undefined
                  : shell
                    ? resolvePendingRelayStatus(shell, snapshot.threads)
                    : undefined;
              if (migratedStatus) {
                const tracked = relayStatusRunsByRoot.get(threadId) ?? new Set<string>();
                tracked.add(state.waitingRunId);
                relayStatusRunsByRoot.set(threadId, tracked);
                lastEmittedStatusByRun.set(state.waitingRunId, migratedStatus);
                yield* send({
                  type: "stream.delta",
                  ...streamTarget,
                  runId: state.waitingRunId,
                  delta: "",
                  status: migratedStatus,
                });
              } else if (!relayStatusRunsByRoot.has(threadId)) {
                lastEmittedStatusByRun.set(state.waitingRunId, desiredStatus);
                yield* send({
                  type: "stream.delta",
                  ...streamTarget,
                  runId: state.waitingRunId,
                  delta: "",
                  status: desiredStatus,
                });
                state.waitingStatus = desiredStatus;
              }
            } else if (
              state.waitingRunId &&
              !relayStatusRunsByRoot.has(threadId) &&
              state.waitingStatus !== desiredStatus
            ) {
              lastEmittedStatusByRun.set(state.waitingRunId, desiredStatus);
              yield* send({
                type: "stream.delta",
                ...streamTarget,
                runId: state.waitingRunId,
                delta: "",
                status: desiredStatus,
              });
              state.waitingStatus = desiredStatus;
            }
          }
          return;
        }
      }
      if (state.waitingRunId) {
        yield* send(clearRun(streamTarget, state.waitingRunId));
        forgetRelayStatusRun(threadId, state.waitingRunId);
        lastEmittedStatusByRun.delete(state.waitingRunId);
      }
      const settledOk = state.hasReply && !state.failed;
      for (const seq of state.triggerSeqs) {
        // 任务来源消息与外派 dm_agent 房间不切 👀/👌 表情。
        if (state.skipReactions || isTaskSource(target, seq)) continue;
        if (settledOk && hubReactionClear) {
          yield* send(reaction(target, seq, "👌", true, "👀"));
          continue;
        }
        yield* send(reaction(target, seq, "👀", false));
        if (settledOk) yield* send(reaction(target, seq, "👌", true));
      }
      progress.delete(threadId);
    },
    (effect, threadId) => locks.withLock(threadId, effect),
  );

  const clearFailedRun = (threadId: ThreadId, target: RunTarget, runId: RunId, send: SendFrame) => {
    const hashed = hubRunId(runId);
    return send(clearRun(streamTargetFor(threadId, target), hashed)).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          forgetRelayStatusRun(threadId, hashed);
          lastEmittedStatusByRun.delete(hashed);
        }),
      ),
      Effect.ensuring(
        settleProgress(threadId, target, runId, send, false).pipe(
          Effect.catch((error) => Effect.logWarning("群任务进度清理失败", { threadId, error })),
        ),
      ),
      Effect.catch((error) => Effect.logWarning("群任务输出清理失败", { threadId, error })),
    );
  };

  const publishRunResult = <E>(
    threadId: ThreadId,
    target: RunTarget,
    runId: RunId,
    send: SendFrame,
    publish: Effect.Effect<boolean, E>,
  ) =>
    publish.pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return settleProgress(threadId, target, runId, send, exit.value);
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.sync(() => {
            progress.get(threadId)?.awaitingResults.delete(runId);
          });
        }
        return clearFailedRun(threadId, target, runId, send);
      }),
    );

  const isContinuation = (trigger: OrchestrationV2ConversationMessage | undefined) =>
    trigger?.createdBy === "agent" &&
    (trigger.notification !== undefined || trigger.delegatedCompletion !== undefined);

  const ownerMessageLocks = yield* KeyedLock.make<ThreadId>();
  const isOwnerMessage = (message: OrchestrationV2ConversationMessage) => {
    const { context } = message;
    return (
      message.role === "user" &&
      isDirectUserTriggerMessage(message) &&
      !message.id.startsWith("club-hub:") &&
      !message.id.startsWith("club-hub-msg:") &&
      context?.clubMemoryInput?.ownerScopeId !== undefined &&
      message.workflowScript !== true &&
      message.askingProviderThreadId === undefined &&
      context?.clubHubInput === undefined &&
      context?.clubUntrustedTrigger === undefined &&
      context?.clubMemoryInput?.hubDispatchId === undefined &&
      context?.clubMemoryInput?.hubMessageSeq === undefined &&
      context?.clubInternalWake === undefined &&
      context?.clubTaskBrief === undefined &&
      context?.clubAgentMessage === undefined &&
      context?.clubAgentInput === undefined &&
      context?.clubPublicInput === undefined &&
      context?.clubPublication === undefined &&
      context?.clubJoinNotice === undefined &&
      context?.clubDeliveryNotice === undefined &&
      context?.clubCrossAgentSource === undefined &&
      context?.clubCrossAgentNotice === undefined &&
      context?.scheduledTaskWebhook === undefined &&
      !/^\s*\/[a-z][a-z-]*(?:\s|$)/i.test(message.text)
    );
  };

  const syncOwnerMessages = Effect.fn("ClubHubBridge.syncOwnerMessages")(
    function* (
      threadId: ThreadId,
      target: RunTarget,
      send: SendFrame,
      capability: Deferred.Deferred<boolean>,
    ) {
      const rows = yield* sql<{ message_id: string }>`
      SELECT message_id FROM club_hub_owner_messages
      WHERE thread_id = ${threadId} ORDER BY sequence
    `.pipe(NodeSqliteClient.readOnly);
      if (rows.length === 0) return;
      // 注册慢不代表旧版 Hub。只在有待发消息时等本次连接的明确回执。
      const supported = yield* Deferred.await(capability);
      for (const { message_id } of rows) {
        if (supported) {
          const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
            messageIds: [MessageId.make(message_id)],
          });
          const message = messages[0];
          if (message && isOwnerMessage(message)) {
            const agents = (yield* settingsService.getSettings).clubAgents;
            const options = new Map(
              (taskAgentsByRoom.get(target.roomId) ?? []).map(
                ({ id, name }) => [id, { name }] as const,
              ),
            );
            for (const [id, agent] of Object.entries(agents)) {
              options.set(id, { name: agent.name });
            }
            const publicMessage = resolveClubMentions(message.text, [...options]);
            const text = rewriteLocalReferences(publicMessage.text, NodeOS.homedir()).text.trim();
            const mentions = publicMessage.recipients
              .filter((id) => id !== target.agentId)
              .map((actorId) => ({ actorKind: "agent" as const, actorId }));
            const files: Array<{ name: string; mimeType: string; dataBase64: string }> = [];
            let total = 0;
            if (Option.isSome(fileSystem) && Option.isSome(serverConfig)) {
              const fs = fileSystem.value;
              for (const attachment of message.attachments.slice(0, HUB_MESSAGE_MAX_ATTACHMENTS)) {
                const path = resolveAttachmentPath({
                  attachmentsDir: serverConfig.value.attachmentsDir,
                  attachment,
                });
                if (!path || attachment.sizeBytes > HUB_MESSAGE_MAX_ATTACHMENT_BYTES) continue;
                const bytes = yield* fs.stat(path).pipe(
                  Effect.flatMap((info) => {
                    const size = Number(info.size);
                    return info.type === "File" &&
                      size > 0 &&
                      size <= HUB_MESSAGE_MAX_ATTACHMENT_BYTES &&
                      total + size <= HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES
                      ? fs.readFile(path)
                      : Effect.undefined;
                  }),
                  Effect.orElseSucceed(() => undefined),
                );
                if (!bytes) continue;
                files.push({
                  name: replyAttachmentName(attachment.name),
                  mimeType: attachment.mimeType,
                  dataBase64: Buffer.from(bytes).toString("base64"),
                });
                total += bytes.byteLength;
              }
            }
            if (text || files.length > 0) {
              yield* send({
                type: "owner.msg.commit",
                roomId: target.roomId,
                agentId: target.agentId,
                clientMsgId: "owner_" + hubRunId(message.id),
                body: { text },
                ...(mentions.length > 0 ? { mentions } : {}),
                ...(files.length > 0 ? { files } : {}),
              }).pipe(
                Effect.catchTags({
                  HubCommitFailedError: (error) =>
                    Effect.logWarning("群任务拒绝同步本机发言", { threadId, reason: error.code }),
                }),
              );
            }
          }
        }
        yield* sql`DELETE FROM club_hub_owner_messages WHERE message_id = ${message_id}`;
      }
    },
    (effect, threadId) => ownerMessageLocks.withLock(threadId, effect),
  );

  const publishReply = Effect.fn("ClubHubBridge.publishReply")(
    function* (
      threadId: ThreadId,
      target: RunTarget,
      run: OrchestrationV2Run,
      result: Effect.Success<ReturnType<typeof streamRun>>,
      send: SendFrame,
      replyToSeq?: number,
      isTaskRoom = false,
      options?: {
        readonly allowRelay?: boolean;
        readonly isContinuation?: boolean;
        readonly absorbedDispatchIds?: ReadonlyArray<string>;
        readonly stableRunReplyId?: boolean;
      },
    ) {
      const runId = hubRunId(run.id);
      const { text, lastSent, completed } = result;
      const absorbed =
        options?.absorbedDispatchIds === undefined
          ? {}
          : { absorbedDispatchIds: options.absorbedDispatchIds };
      if (text) {
        const cachedRoomAgents = taskAgentsByRoom.get(target.roomId);
        const relay = resolveHubTaskReplyRelay(
          text,
          target.agentId,
          cachedRoomAgents,
          options?.allowRelay === undefined ? undefined : { allowRelay: options.allowRelay },
        );
        const finishTask = yield* threads.clubHubTaskFinish(run.id);
        const { files, uploadedPaths } = yield* replyFiles(threadId, run.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Hub 回复附件整理失败，只发文字", { cause }).pipe(
              Effect.as({ files: [], uploadedPaths: new Set<string>() }),
            ),
          ),
        );
        const { body, sent } = yield* replyBody(
          threadId,
          target,
          run,
          relay.text,
          uploadedPaths,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Hub 回复 PR 与方案整理失败，只发文字", { cause }).pipe(
              Effect.as<{ body: Schema.Json; sent: () => void }>({
                body: { text: relay.text },
                sent: () => undefined,
              }),
            ),
          ),
        );
        const useContinuationId =
          options?.isContinuation === true || target.dispatchId === undefined;
        yield* send(
          {
            type: "msg.commit",
            ...target,
            ...absorbed,
            runId,
            clientMsgId: options?.stableRunReplyId
              ? "run_" + runId
              : useContinuationId
                ? "cont_" + runId
                : target.dispatchId!,
            msgType: "text",
            body,
            ...(relay.mentions.length > 0 ? { mentions: [...relay.mentions] } : {}),
            ...(relay.agentRelay ? { agentRelay: true as const } : {}),
            ...(files.length > 0 ? { files } : {}),
            ...(replyToSeq === undefined ? {} : { replyToSeq }),
            ...(finishTask === undefined ? {} : { finishTask }),
          },
          {
            ...(useContinuationId ? { continuationRunId: run.id } : {}),
            ...(finishTask !== undefined ? { finishTaskRunId: run.id } : {}),
          },
        );
        sent();
      } else if (completed && lastSent) {
        const finishTask = yield* threads.clubHubTaskFinish(run.id);
        if (target.dispatchId !== undefined || finishTask !== undefined) {
          // Close using the existing public message when the tool was the whole reply.
          yield* send(
            {
              type: "msg.commit",
              ...target,
              ...absorbed,
              clientMsgId: lastSent.clientMsgId,
              msgType: "text",
              body: { text: lastSent.text },
              ...(replyToSeq === undefined ? {} : { replyToSeq }),
              ...(finishTask === undefined ? {} : { finishTask }),
            },
            {
              ...(options?.isContinuation || target.dispatchId === undefined
                ? { continuationRunId: run.id }
                : {}),
              ...(finishTask === undefined ? {} : { finishTaskRunId: run.id }),
            },
          );
        } else {
          yield* recordReplySettled(run.id);
        }
      } else {
        yield* threads.clearClubHubTaskFinish(run.id);
        if (target.dispatchId === undefined) yield* recordReplySettled(run.id);
      }
      yield* send(clearRun(streamTargetFor(threadId, target), runId));
      forgetRelayStatusRun(threadId, runId);
      lastEmittedStatusByRun.delete(runId);
      return completed && Boolean(text || lastSent);
    },
    (effect, _threadId, _target, run) =>
      effect.pipe(Effect.ensuring(Effect.sync(() => replyPartsCache.delete(run.id)))),
  );

  type SharedRunError =
    | Effect.Error<ReturnType<typeof streamRun>>
    | Effect.Error<ReturnType<typeof publishReply>>
    | Effect.Error<ReturnType<typeof syncOwnerMessages>>
    | Effect.Error<ReturnType<typeof settleProgress>>;

  const watchThread = Effect.fn("ClubHubBridge.watchThread")(function* (
    threadId: ThreadId,
    target: RunTarget,
    send: SendFrame,
    options?: {
      readonly isPrimaryTask?: boolean;
      readonly suppressTextDeltas?: boolean;
      readonly publicToolReplies?: boolean;
      readonly synchronizeOwner?: ReturnType<typeof syncOwnerMessages>;
      readonly publishShared?: (
        run: OrchestrationV2Run,
        cursor: number,
        isContinuation: boolean,
      ) => Effect.Effect<boolean, SharedRunError>;
      readonly movedDispatch?: (run: OrchestrationV2Run) => boolean;
    },
  ) {
    const isSyncedTrigger = (trigger: OrchestrationV2ConversationMessage | undefined) =>
      options?.isPrimaryTask === true
        ? trigger !== undefined &&
          trigger.role === "user" &&
          !trigger.id.startsWith("club-hub:") &&
          !trigger.id.startsWith("club-hub-msg:") &&
          trigger.context?.clubInternalWake === undefined &&
          (trigger.createdBy === "user" || isContinuation(trigger))
        : isContinuation(trigger);
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    if (options?.synchronizeOwner) yield* options.synchronizeOwner;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const pendingRunIds = new Set((yield* pendingReplies(threadId)).map(({ run_id }) => run_id));
    const terminal = runs.filter((run) => ThreadManagement.isTerminalRunStatus(run.status));
    const replay = terminal
      .filter((run) => pendingRunIds.has(run.id))
      .toSorted((a, b) => a.ordinal - b.ordinal);
    const unfinished = runs.filter((run) => !ThreadManagement.isTerminalRunStatus(run.status));
    const candidates = [...replay, ...unfinished].filter(
      ({ userMessageId }) =>
        !userMessageId.startsWith("club-hub:") && !userMessageId.startsWith("club-hub-msg:"),
    );
    const { messages } =
      candidates.length > 0
        ? yield* threads.getThreadRecords(threadId, ["messages"], {
            messageIds: candidates.map(({ userMessageId }) => userMessageId),
          })
        : { messages: [] };
    const knownTriggers = new Set(messages.filter(isSyncedTrigger).map(({ id }) => id));
    const seen = new Set(terminal.map(({ id }) => id));
    const replayProgress = progress.get(threadId);
    for (const run of replay) {
      if (!knownTriggers.has(run.userMessageId)) {
        yield* recordReplySettled(run.id);
        continue;
      }
      const currentCycle = replayProgress && run.ordinal > replayProgress.firstRunOrdinal;
      const publish: Effect.Effect<boolean, SharedRunError> =
        options?.publishShared?.(run, afterSequence, true) ??
        Effect.gen(function* () {
          const reply = yield* streamRun(threadId, run, afterSequence, target, send, options);
          return yield* publishReply(
            threadId,
            target,
            run,
            reply,
            send,
            undefined,
            options?.isPrimaryTask === true || options?.suppressTextDeltas === true,
            { isContinuation: true },
          );
        });
      const text = yield* publish.pipe(
        Effect.onExit((exit) =>
          currentCycle && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
            ? clearFailedRun(threadId, target, run.id, send)
            : Effect.void,
        ),
      );
      if (currentCycle) {
        replayProgress.hasReply ||= Boolean(text);
        replayProgress.failed ||= !text;
      }
    }
    const scope = yield* Scope.Scope;
    const follow = Effect.fn("ClubHubBridge.followContinuation")(function* (
      run: OrchestrationV2Run,
      cursor: number,
      knownContinuation?: boolean,
    ) {
      if (seen.has(run.id)) return;
      if (run.userMessageId.startsWith("club-hub:")) {
        if (!options?.movedDispatch?.(run) || !options.publishShared) return;
        seen.add(run.id);
        yield* options.publishShared(run, cursor, false).pipe(
          Effect.catch((error) =>
            Effect.logWarning("群任务重新排队后回传失败", { threadId, error }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return;
      }
      if (run.userMessageId.startsWith("club-hub-msg:")) return;
      seen.add(run.id);
      if (knownContinuation === undefined) {
        const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
          messageIds: [run.userMessageId],
        });
        knownContinuation = isSyncedTrigger(messages[0]);
      }
      if (!knownContinuation) return;
      progress.get(threadId)?.awaitingResults.add(run.id);
      const publish: Effect.Effect<boolean, SharedRunError> =
        options?.publishShared?.(run, cursor, true) ??
        publishRunResult(
          threadId,
          target,
          run.id,
          send,
          Effect.gen(function* () {
            const reply = yield* streamRun(threadId, run, cursor, target, send, options);
            return yield* publishReply(
              threadId,
              target,
              run,
              reply,
              send,
              undefined,
              options?.isPrimaryTask === true || options?.suppressTextDeltas === true,
              { isContinuation: true },
            );
          }),
        );
      yield* publish.pipe(
        Effect.catch((error) => Effect.logWarning("群任务续跑回传失败", { threadId, error })),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    });
    for (const run of unfinished) {
      yield* follow(run, afterSequence, knownTriggers.has(run.userMessageId));
    }
    const state = progress.get(threadId);
    if (state?.waitingRunId && !relayStatusRunsByRoot.has(threadId)) {
      yield* send({
        type: "stream.delta",
        ...target,
        ...(state.dispatchId ? { dispatchId: state.dispatchId } : {}),
        runId: state.waitingRunId,
        delta: "",
        status: state.waitingStatus ?? HUB_STATUS_WAITING_BACKGROUND,
      });
    }
    yield* settleProgress(threadId, target, runs.find((run) => run.status === "waiting")?.id, send);
    // 等待后台任务期间子代理、节点事件很密：合并成每 SETTLE_CHECK_INTERVAL 至多一次检查（每次两次查询）。
    let settleCheckPending = false;
    const scheduleSettleCheck = Effect.suspend(() => {
      if (settleCheckPending) return Effect.void;
      settleCheckPending = true;
      return Effect.sleep(SETTLE_CHECK_INTERVAL).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            settleCheckPending = false;
            return settleProgress(threadId, target, undefined, send);
          }),
        ),
        Effect.catch((error) => Effect.logWarning("群任务进度检查失败", { threadId, error })),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      );
    });
    yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.runForEach(({ event, sequence }): Effect.Effect<void, SharedRunError> => {
        if (
          event.type === "message.updated" &&
          options?.synchronizeOwner &&
          isOwnerMessage(event.payload)
        )
          return options.synchronizeOwner;
        if (event.type === "run.background-work-cancelled")
          return settleProgress(threadId, target, undefined, send, false);
        if (event.type === "run.updated" && event.payload.status === "waiting") {
          return follow(event.payload, sequence).pipe(
            Effect.andThen(settleProgress(threadId, target, event.payload.id, send)),
          );
        }
        if (event.type === "run.created" || event.type === "run.updated")
          return follow(event.payload, sequence);
        if (
          progress.get(threadId)?.waitingRunId &&
          (event.type === "node.updated" ||
            event.type === "subagent.updated" ||
            event.type === "provider-thread.updated" ||
            (event.type === "turn-item.updated" &&
              (event.payload.type === "subagent" ||
                turnItemUpdateCanEndBackgroundWork(event.payload))))
        )
          return scheduleSettleCheck;
        return Effect.void;
      }),
    );
  });

  const pushedEvents = new Set<string>();
  const recordPushedEvent = (eventId: string) => {
    pushedEvents.add(eventId);
    if (pushedEvents.size > 4096) {
      const oldest = pushedEvents.values().next();
      if (!oldest.done) pushedEvents.delete(oldest.value);
    }
  };
  // 因后台工作（子代理、Monitor、PR 盯办等）暂缓的完成推送，按线程记最近一次，后台清空后补发。
  const heldCompletions = new Map<
    ThreadId,
    Extract<OrchestrationV2DomainEvent, { type: "run.updated" }>
  >();
  // 同轮发出异步确认卡后，短窗口内该轮完成且卡片仍待确认时合并为一条推送，避免连弹两声。
  const CONFIRM_COMPLETION_MERGE_WINDOW_MS = 30_000;
  const recentConfirmPushByRun = new Map<
    RunId,
    { readonly confirmId: string; readonly pushedAtMs: number }
  >();
  const recordConfirmPushForRun = (runId: RunId, confirmId: string, pushedAtMs: number) => {
    recentConfirmPushByRun.delete(runId);
    recentConfirmPushByRun.set(runId, { confirmId, pushedAtMs });
    if (recentConfirmPushByRun.size > 512) {
      const oldest = recentConfirmPushByRun.keys().next();
      if (!oldest.done) recentConfirmPushByRun.delete(oldest.value);
    }
  };
  const clearConfirmPushById = (confirmId: string) => {
    for (const [runId, entry] of recentConfirmPushByRun) {
      if (entry.confirmId === confirmId) {
        recentConfirmPushByRun.delete(runId);
      }
    }
  };
  /**
   * Hub 房间里的非 Owner 看不到运行时的提问卡和审批，否则只看到「运行中…」像卡住了：
   * 提问直接回给 Agent，请它改在回复里用文字提问；审批与重新登录只有 Owner 能处理，房间状态改为等待 Owner。
   * 返回 true 表示已处理，不再推送给 Owner。
   */
  const relayHubRuntimeRequest = Effect.fn("ClubHubBridge.relayHubRuntimeRequest")(function* (
    event: Extract<OrchestrationV2DomainEvent, { type: "runtime-request.updated" }>,
    send: SendFrame,
  ) {
    const eventThread = yield* threads.getThreadShell(event.threadId);
    if (!eventThread) return false;
    let root =
      eventThread.lineage.relationshipToParent === "subagent"
        ? yield* threads.getThreadShell(eventThread.lineage.rootThreadId)
        : eventThread;
    if (root?.club?.kind === "participant") {
      root = yield* threads.getThreadShell(root.club.sourceThreadId);
    }
    const club = root?.club;
    if (
      !root?.id.startsWith("club-hub:") ||
      (club?.kind !== "room" && club?.kind !== "task") ||
      !club.hubRoomId ||
      !club.agentId
    ) {
      return false;
    }
    const pending = event.payload.status === "pending";
    if (pending && event.payload.kind === "user_input" && club.kind === "room") {
      const { turnItems } = yield* threads.getThreadRecords(event.threadId, ["turnItems"], {
        turnItemNodeIds: [event.payload.nodeId],
        turnItemTypes: ["user_input_request"],
      });
      const question = turnItems.find(
        (item) => item.type === "user_input_request" && item.requestId === event.payload.id,
      );
      if (question?.type !== "user_input_request") return false;
      yield* threads.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`club-hub-question:${event.payload.id}`),
        threadId: event.threadId,
        requestId: event.payload.id,
        answers: Object.fromEntries(
          question.questions.map(({ id }) => [id, CLUB_HUB_QUESTION_FALLBACK_ANSWER]),
        ),
      });
      return true;
    }
    if (!isApprovalRequest(event.payload.kind) && event.payload.kind !== "auth_refresh") {
      return false;
    }
    const rootThread = root;
    const hubTarget = { roomId: club.hubRoomId, agentId: club.agentId };
    return yield* locks.withLock(
      rootThread.id,
      Effect.gen(function* () {
        const latestRoot = (yield* threads.getThreadShell(rootThread.id)) ?? rootThread;
        const state = progress.get(latestRoot.id);
        const liveRunId =
          latestRoot.activeRunId !== null
            ? hubRunId(latestRoot.activeRunId)
            : yield* resolveWaitingRelayRunId(latestRoot, state);
        const recordedRunIds = relayStatusRunsByRoot.get(latestRoot.id);
        const streamTarget = streamTargetFor(latestRoot.id, hubTarget);
        if (pending) {
          if (!liveRunId) return false;
          const status = isApprovalRequest(event.payload.kind)
            ? HUB_STATUS_WAITING_APPROVAL
            : HUB_STATUS_WAITING_AUTH;
          const tracked = recordedRunIds ?? new Set<string>();
          tracked.add(liveRunId);
          relayStatusRunsByRoot.set(latestRoot.id, tracked);
          lastEmittedStatusByRun.set(liveRunId, status);
          yield* send({
            type: "stream.delta",
            ...streamTarget,
            runId: liveRunId,
            delta: "",
            status,
          });
          return false;
        }
        if (!liveRunId && !recordedRunIds) return false;
        const snapshot = yield* threads.getShellSnapshot().pipe(Effect.orElseSucceed(() => null));
        const allThreads = snapshot?.threads ?? [];
        // 快照读取失败时无法确认其他协作者/子代理是否清空，不误切回运行态。
        const remainingStatus = resolvePendingRelayStatus(latestRoot, allThreads, {
          extraThreads: [eventThread],
          excludeRequestId: event.payload.id,
        });
        if (remainingStatus) {
          const targets = liveRunId ? [liveRunId] : [...(recordedRunIds ?? [])];
          const tracked = recordedRunIds ?? new Set<string>();
          for (const targetRunId of targets) {
            tracked.add(targetRunId);
            lastEmittedStatusByRun.set(targetRunId, remainingStatus);
            yield* send({
              type: "stream.delta",
              ...streamTarget,
              runId: targetRunId,
              delta: "",
              status: remainingStatus,
            });
          }
          if (tracked.size > 0) relayStatusRunsByRoot.set(latestRoot.id, tracked);
          return false;
        }
        if (snapshot === null) return false;
        relayStatusRunsByRoot.delete(latestRoot.id);
        const activeSubagentCount =
          latestRoot.activeRunId !== null
            ? (yield* listActiveSubagentIds(latestRoot.id, latestRoot.activeRunId)).size
            : 0;
        const resumeStatus =
          latestRoot.activeRunId !== null
            ? activeSubagentCount > 0
              ? formatHubSubagentStatus(activeSubagentCount)
              : HUB_STATUS_RUNNING
            : backgroundWorkStatus(latestRoot.pendingBackgroundTasks);
        if (liveRunId) {
          lastEmittedStatusByRun.set(liveRunId, resumeStatus);
          yield* send({
            type: "stream.delta",
            ...streamTarget,
            runId: liveRunId,
            delta: "",
            status: resumeStatus,
          });
          if (state?.waitingRunId === liveRunId) {
            state.waitingStatus = resumeStatus;
          }
        }
        // 若先前挂在「等待 Owner」的旧流已不再活跃（如主轮次已切到 waiting/结束），显式 done:true 清除，避免残留僵尸提示。
        for (const oldRunId of recordedRunIds ?? []) {
          if (oldRunId !== liveRunId) {
            yield* send(clearRun(streamTarget, oldRunId));
            lastEmittedStatusByRun.delete(oldRunId);
          }
        }
        return false;
      }),
    );
  });

  const pushLocalEvent = Effect.fn("ClubHubBridge.pushLocalEvent")(function* (
    incoming: OrchestrationV2DomainEvent,
    send: SendFrame,
  ) {
    let event = incoming;
    if (incoming.type === "run.created") {
      heldCompletions.delete(incoming.threadId);
      return;
    }
    if (
      incoming.type === "provider-thread.updated" ||
      incoming.type === "run.background-work-cancelled" ||
      incoming.type === "subagent.updated" ||
      incoming.type === "thread.pull-request-link-updated" ||
      incoming.type === "thread.pull-request-synced" ||
      incoming.type === "thread.workflow-run-synced" ||
      incoming.type === "thread.settled" ||
      (incoming.type === "turn-item.updated" &&
        turnItemUpdateCanEndBackgroundWork(incoming.payload))
    ) {
      // 后台工作可能来自子代理、后台命令或 PR 盯办，任一结束信号都要复查暂缓的完成推送。
      const held = heldCompletions.get(incoming.threadId);
      if (!held) return;
      const current = yield* threads.getThreadShell(incoming.threadId);
      // 已有更新的一轮时由那一轮自己推送；否则按原完成事件复查后台并补发。
      if (!current || current.activeRunId !== null || current.latestRunId !== held.payload.id) {
        heldCompletions.delete(incoming.threadId);
        return;
      }
      event = held;
    }
    if (
      event.type === "turn-item.updated" &&
      event.payload.type === "club_confirm_request" &&
      event.payload.confirmStatus !== "pending"
    ) {
      clearConfirmPushById(event.payload.confirmId ?? event.payload.id);
      return;
    }

    const isPendingPrimaryClubConfirm =
      event.type === "turn-item.updated" &&
      event.payload.type === "club_confirm_request" &&
      event.payload.confirmStatus === "pending" &&
      event.payload.status === "waiting" &&
      (event.payload.runId !== null || event.payload.confirmId === undefined) &&
      (event.payload.expiresAt === undefined ||
        Date.parse(event.payload.expiresAt) > DateTime.toEpochMillis(event.occurredAt));
    const isPendingSecretRequest =
      event.type === "turn-item.updated" &&
      event.payload.type === "secret_request" &&
      event.payload.secretStatus === "pending" &&
      event.payload.status === "waiting";

    if (
      event.type !== "runtime-request.updated" &&
      event.type !== "run.updated" &&
      !isPendingPrimaryClubConfirm &&
      !isPendingSecretRequest
    ) {
      return;
    }
    if (event.type === "runtime-request.updated" && (yield* relayHubRuntimeRequest(event, send))) {
      return;
    }

    // 终态记录也可能随后更新，结束事件的发生时间和完成时间一致。
    const isTerminalMatch =
      event.type === "run.updated" &&
      event.payload.completedAt !== null &&
      DateTime.toEpochMillis(event.payload.completedAt) ===
        DateTime.toEpochMillis(event.occurredAt);
    const runStatus = event.type === "run.updated" && isTerminalMatch ? event.payload.status : null;
    const kind: HubNodePushNotificationKind | undefined =
      isPendingPrimaryClubConfirm || isPendingSecretRequest
        ? "approval"
        : event.type === "runtime-request.updated" &&
            event.payload.status === "pending" &&
            (isApprovalRequest(event.payload.kind) ||
              event.payload.kind === "user_input" ||
              event.payload.kind === "auth_refresh")
          ? "approval"
          : runStatus === "completed" || runStatus === "failed" || runStatus === "interrupted"
            ? "completed"
            : undefined;
    if (kind === undefined) return;
    // 回复和完成已由 Hub 消息与任务状态推送，群聊映射线程这里只补发审批。
    if (event.threadId.startsWith("club-hub:") && kind !== "approval") return;

    const eventThread = yield* threads.getThreadShell(event.threadId);
    if (!eventThread) return;
    // 子代理的完成由父会话汇总；子代理的审批会卡住整件事，按所属的顶层会话推送并直达那里。
    const isSubagent = eventThread.lineage.relationshipToParent === "subagent";
    if (isSubagent && kind !== "approval") return;
    let thread = isSubagent
      ? yield* threads.getThreadShell(eventThread.lineage.rootThreadId)
      : eventThread;
    if (!thread || thread.lineage.relationshipToParent === "subagent") return;
    // 协作线程本身不在任务列表展示，且其阻塞态会卡住整个主任务，因此需折叠回 sourceThread 推送。
    let participantAgentId: string | undefined;
    let participantTitle: string | undefined;
    if (thread.club?.kind === "participant") {
      if (kind !== "approval") return;
      participantAgentId = thread.club.agentId;
      participantTitle = thread.title;
      const sourceThread = yield* threads.getThreadShell(thread.club.sourceThreadId);
      if (!sourceThread || sourceThread.lineage.relationshipToParent === "subagent") return;
      thread = sourceThread;
    }
    const isHubThread = thread.id.startsWith("club-hub:");
    // 「最后一轮完成且没有 Monitor 或后台工作在跑」才算完成。
    const holdsCompletion = clubBackgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);

    // 后台空闲压缩（/compact）属于内部维护轮次，不触发群聊盯办播报或移动端推送。
    if (
      event.type === "run.updated" &&
      event.payload.userMessageId?.startsWith("idle-compact:") === true
    ) {
      return;
    }

    const watchClub = thread.club;
    if (event.type === "run.updated" && runStatus === "completed" && watchClub?.kind === "watch") {
      if (holdsCompletion) return;
      const watchEventId = hubRunId(`watch-room:${event.threadId}:${event.payload.id}`);
      if (pushedEvents.has(watchEventId) || Option.isNone(scheduledTasks)) return;
      const list = yield* scheduledTasks.value
        .list()
        .pipe(Effect.orElseSucceed(() => ({ tasks: [] })));
      const scheduledTask = list.tasks.find((item) => item.id === watchClub.scheduledTaskId);
      if (scheduledTask?.club?.destination.kind !== "room") return;
      const reply = yield* finalReply(thread.id, event.payload.id);
      if (!reply) return;
      yield* send({
        type: "msg.commit",
        agentId: scheduledTask.club.agentId,
        roomId: scheduledTask.club.destination.hubRoomId,
        runId: hubRunId(event.payload.id),
        clientMsgId: `watch_${watchEventId.slice(0, 48)}`,
        msgType: "text",
        body: { text: `盯办播报 · **${scheduledTask.title}**\n\n${reply}` },
      });
      recordPushedEvent(watchEventId);
      return;
    }

    const club = thread.club;
    const hubRoomId = club?.kind === "room" || club?.kind === "task" ? club.hubRoomId : undefined;
    if (club?.kind !== "dm" && club?.kind !== "task" && club?.kind !== "room") return;
    if (isHubThread && hubRoomId === undefined) return;
    if (club.kind === "room" && !isHubThread) return;

    if (event.type === "run.updated" && runStatus === "completed") {
      if (holdsCompletion) {
        heldCompletions.set(thread.id, event);
        return;
      }
      heldCompletions.delete(thread.id);
      const recentConfirm = recentConfirmPushByRun.get(event.payload.id);
      if (recentConfirm !== undefined) {
        recentConfirmPushByRun.delete(event.payload.id);
        const elapsedMs = DateTime.toEpochMillis(event.occurredAt) - recentConfirm.pushedAtMs;
        if (elapsedMs >= 0 && elapsedMs <= CONFIRM_COMPLETION_MERGE_WINDOW_MS) {
          return;
        }
      }
    } else if (event.type === "run.updated" && runStatus !== null) {
      recentConfirmPushByRun.delete(event.payload.id);
    }

    // 用户自己点了停止的中断不提醒。
    if (event.type === "run.updated" && runStatus === "interrupted") {
      const { turnItems } = yield* threads.getThreadRecords(thread.id, ["turnItems"], {
        turnItemRunId: event.payload.id,
        turnItemTypes: ["run_interrupt_request"],
      });
      if (turnItems.some((item) => item.type === "run_interrupt_request")) return;
    }

    const eventKey = isPendingPrimaryClubConfirm
      ? "club_confirm"
      : isPendingSecretRequest
        ? "secret"
        : runStatus === "failed" || runStatus === "interrupted"
          ? runStatus
          : kind;
    const payloadId =
      event.type === "turn-item.updated"
        ? event.payload.id
        : event.type === "runtime-request.updated"
          ? event.payload.id
          : event.type === "run.updated"
            ? event.payload.id
            : "";
    const eventId =
      event.type === "turn-item.updated" &&
      event.payload.type === "club_confirm_request" &&
      event.payload.confirmId !== undefined
        ? hubRunId(`club_confirm:${event.payload.confirmId}`)
        : hubRunId(`${eventKey}:${event.threadId.length}:${event.threadId}:${payloadId}`);
    if (pushedEvents.has(eventId)) return;

    const agentId = participantAgentId ?? club.agentId;
    const { clubAgents } = yield* settingsService.getSettings;
    const agent = agentId && Object.hasOwn(clubAgents, agentId) ? clubAgents[agentId] : undefined;
    const agentName = agent?.name;
    const agentAvatarUrl = agent?.avatarUrl?.trim() || undefined;
    const participantLabel = agentName?.trim() || participantTitle?.trim() || "";
    const participantPrefix =
      participantAgentId !== undefined && participantLabel ? `${participantLabel} · ` : "";
    const title =
      club.kind === "task"
        ? thread.taskNumber
          ? "#" + thread.taskNumber + " " + thread.title
          : thread.title
        : (agentName ?? thread.title);
    // 私聊回复按私聊消息呈现：标题是 Agent，正文是回复。
    const pushKind: HubNodePushNotificationKind =
      runStatus === "completed" && club.kind === "dm" ? "message" : kind;
    let subtitle = "";
    let body = "";
    if (event.type === "run.updated") {
      if (runStatus === "failed") {
        const { turnItems } = yield* threads.getThreadRecords(thread.id, ["turnItems"], {
          turnItemRunId: event.payload.id,
          turnItemTypes: ["error"],
        });
        const errorItem = turnItems.findLast(
          (item) => item.type === "error" && item.status === "failed",
        );
        const isUsageLimit =
          errorItem?.type === "error"
            ? errorItem.failure.class === "usage_limit"
            : thread.latestRunId === event.payload.id && thread.lastErrorClass === "usage_limit";
        subtitle = isUsageLimit
          ? club.kind === "task"
            ? (agentName ?? "Agent") + " 额度已达上限"
            : "模型额度已达上限"
          : club.kind === "task"
            ? (agentName ?? "Agent") + " 执行失败"
            : "执行失败";
        body = errorItem?.type === "error" ? errorItem.failure.message : "";
      } else if (runStatus === "interrupted") {
        subtitle = club.kind === "task" ? (agentName ?? "Agent") + " 已中断" : "已中断";
        body = "执行意外中断，打开 Club 查看。";
      } else {
        // 私下协作轮次（clubAgentInput 且非 publicReply）的 assistant_message 对用户时间线不可见，
        // 仅提取公开工具输出（publish/dispatch/send_to_user）、附图/附件或方案；
        // 无论私下协作还是普通公开轮次，若本轮无任何对用户可见产出则跳过完成推送，避免空通知。
        const isPrivateClubCoordination =
          club.kind === "task"
            ? yield* threads
                .getThreadRecords(thread.id, ["messages"], {
                  messageIds: [event.payload.userMessageId],
                })
                .pipe(
                  Effect.map(({ messages }) => {
                    const trigger = (messages ?? []).find(
                      (item) => item.id === event.payload.userMessageId,
                    );
                    return (
                      trigger?.context?.clubAgentInput !== undefined &&
                      !trigger.context.clubAgentInput.publicReply
                    );
                  }),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Club 推送读取触发消息失败", {
                      threadId: thread.id,
                      runId: event.payload.id,
                      cause,
                    }).pipe(Effect.as(false)),
                  ),
                )
            : false;
        body = yield* finalReply(thread.id, event.payload.id, {
          excludeAssistantMessages: isPrivateClubCoordination,
        });
        if (!body) return;
        if (club.kind === "task") subtitle = (agentName ?? "Agent") + " 已完成";
      }
    } else if (
      event.type === "turn-item.updated" &&
      event.payload.type === "club_confirm_request"
    ) {
      subtitle = `${participantPrefix}需要你确认`;
      body = event.payload.title || event.payload.detail || "";
    } else if (event.type === "turn-item.updated" && event.payload.type === "secret_request") {
      subtitle = `${participantPrefix}需要你提供密钥`;
      body = event.payload.label || event.payload.reason || "";
    } else if (event.type === "runtime-request.updated" && isApprovalRequest(event.payload.kind)) {
      subtitle = `${participantPrefix}待审批 · ${approvalActions[event.payload.kind]}`;
      const { turnItems } = yield* threads.getThreadRecords(event.threadId, ["turnItems"], {
        turnItemNodeIds: [event.payload.nodeId],
        turnItemTypes: ["approval_request"],
      });
      const approval = turnItems.find(
        (item) => item.type === "approval_request" && item.requestId === event.payload.id,
      );
      if (approval?.type === "approval_request") body = approval.prompt || approval.reason || "";
    } else if (event.type === "runtime-request.updated" && event.payload.kind === "user_input") {
      subtitle = `${participantPrefix}需要你确认`;
      const { turnItems } = yield* threads.getThreadRecords(event.threadId, ["turnItems"], {
        turnItemNodeIds: [event.payload.nodeId],
        turnItemTypes: ["user_input_request"],
      });
      const question = turnItems.find(
        (item) => item.type === "user_input_request" && item.requestId === event.payload.id,
      );
      if (question?.type === "user_input_request") {
        body = question.questions
          .map((q) => q.question)
          .filter(Boolean)
          .join(" / ");
      }
    } else if (event.type === "runtime-request.updated" && event.payload.kind === "auth_refresh") {
      subtitle = `${participantPrefix}需要重新登录`;
      body = "打开 Club 完成身份验证。";
    }
    // 子代理的 user_input 提问仅在子代理自身线程展示卡片，直达子线程；审批卡在父任务内嵌展示，指向顶层线程。
    const pushTargetThreadId =
      isSubagent && event.type === "runtime-request.updated" && event.payload.kind === "user_input"
        ? eventThread.id
        : thread.id;
    const frame = {
      type: "push.notify",
      eventId,
      kind: pushKind,
      threadKind: club.kind,
      environmentId,
      threadId: pushTargetThreadId,
      ...(hubRoomId !== undefined ? { roomId: hubRoomId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(club.kind === "dm"
        ? {
            ...(agentName?.trim() ? { senderName: clubPushSummary(agentName, 80) } : {}),
            ...(agentAvatarUrl ? { senderAvatarUrl: agentAvatarUrl } : {}),
          }
        : {}),
      title: clubPushSummary(title, 80) || "Club",
      ...(subtitle ? { subtitle: clubPushSummary(subtitle, 80) } : {}),
      body:
        clubPushSummary(body) ||
        (kind === "approval" ? "打开 Club 查看并处理。" : "打开 Club 查看回复。"),
    };
    if (!isNodeFrame(frame)) {
      yield* Effect.logWarning("Club 推送事件格式无效", { eventId });
      return;
    }
    yield* send(frame);
    recordPushedEvent(eventId);
    if (
      event.type === "turn-item.updated" &&
      event.payload.type === "club_confirm_request" &&
      event.payload.runId !== null
    ) {
      recordConfirmPushForRun(
        event.payload.runId,
        event.payload.confirmId ?? event.payload.id,
        DateTime.toEpochMillis(event.occurredAt),
      );
    }
  });

  const bridgeContext = yield* Effect.context<never>();
  const wakeReconnect = yield* Queue.sliding<void>(1);
  let skipNextReconnectDelay = false;
  // 注册成功前的连续失败次数。Hub 重启时所有电脑同时掉线，指数退避加抖动把重连摊开。
  let reconnectFailures = 0;
  let activeProbeWake: ((reason: string, forceTerminate: boolean) => void) | undefined;

  const notifyWake = (reason: string, forceTerminate = false) => {
    skipNextReconnectDelay = true;
    Queue.offerUnsafe(wakeReconnect, undefined);
    activeProbeWake?.(reason, forceTerminate);
  };

  if (wakeTriggers) {
    yield* wakeTriggers.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          notifyWake(event.reason, false);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  if (wakeCheckIntervalMs > 0 && wakeJumpThresholdMs > 0) {
    let lastWakeTickAt = Date.now();
    const wakeCheckTimer = NodeTimers.setInterval(() => {
      const now = Date.now();
      const gapMs = now - lastWakeTickAt;
      lastWakeTickAt = now;
      if (gapMs > wakeJumpThresholdMs) {
        Effect.runSyncWith(bridgeContext)(
          Effect.logWarning("Club Hub 节点检测到时钟跳变，立即触发连接重建", {
            closeCause: "wake_clock_jump",
            gapMs,
          }),
        );
        notifyWake("clock-jump", true);
      }
    }, wakeCheckIntervalMs);
    wakeCheckTimer.unref?.();
    yield* Effect.addFinalizer(() => Effect.sync(() => NodeTimers.clearInterval(wakeCheckTimer)));
  }

  const connect = Effect.gen(function* () {
    // 每次建连清空上一连接遗留的审批抑制/去重缓存，避免断线期间本地解决审批导致重连后永久静音。
    relayStatusRunsByRoot.clear();
    lastEmittedStatusByRun.clear();
    const usesDelegationToken = !token && getToken !== undefined;
    const ownerSession = desktopOwner?.available
      ? yield* readOwnerSession(desktopOwner)
      : undefined;
    const accessToken = token || (getToken ? yield* getToken() : undefined);
    if (!accessToken) {
      if (usesDelegationToken && !ownerSession) memories?.clearHub();
      return;
    }
    if (memories && usesDelegationToken && desktopOwner) {
      const current = yield* readOwnerSession(desktopOwner);
      if (current !== ownerSession) {
        memories.clearHub();
        return;
      }
    }
    if (memories) yield* Effect.addFinalizer(() => Effect.sync(memories.suspendHub));
    const requestHubJson = <A>(
      method: "GET" | "PUT" | "POST",
      path: string,
      schema: Schema.Decoder<A>,
      body?: unknown,
      fallbackMessage = "暂时无法保存或读取记忆",
    ) => {
      const run = Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        if (
          usesDelegationToken &&
          desktopOwner &&
          (yield* readOwnerSession(desktopOwner)) !== ownerSession
        ) {
          return yield* new ClubMemoryError({ code: "forbidden", message: "登录身份已变更" });
        }
        const currentToken = token || (getToken ? yield* getToken() : undefined);
        if (!currentToken)
          return yield* new ClubMemoryError({
            code: "unavailable",
            message: "暂时无法连接消息服务",
          });
        if (
          usesDelegationToken &&
          desktopOwner &&
          (yield* readOwnerSession(desktopOwner)) !== ownerSession
        ) {
          return yield* new ClubMemoryError({ code: "forbidden", message: "登录身份已变更" });
        }
        const request = HttpClientRequest.make(method)(
          new URL(path, `${url.replace(/\/+$/, "")}/`).href,
        ).pipe(HttpClientRequest.bearerToken(currentToken));
        const response = yield* http.execute(
          body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)),
        );
        if (response.status !== 200) {
          const failure = yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ message: Schema.String }))),
            Effect.option,
          );
          const code =
            response.status === 409
              ? "conflict"
              : response.status === 403 || response.status === 401
                ? "forbidden"
                : response.status === 404
                  ? "not_found"
                  : response.status === 400
                    ? "invalid_request"
                    : "unavailable";
          return yield* new ClubMemoryError({
            code,
            message: Option.isSome(failure) ? failure.value.message : fallbackMessage,
          });
        }
        return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout("10 seconds"),
        Effect.tapError((error) =>
          isClubMemoryError(error)
            ? Effect.void
            : Effect.logWarning("Club Hub 请求失败或响应解码失败", { method, path, error }),
        ),
        Effect.mapError((cause) =>
          isClubMemoryError(cause)
            ? cause
            : new ClubMemoryError({ code: "unavailable", message: "暂时无法连接消息服务" }),
        ),
      );
      return Option.isSome(httpClientOption)
        ? run.pipe(Effect.provideService(HttpClient.HttpClient, httpClientOption.value))
        : run.pipe(Effect.provide(FetchHttpClient.layer));
    };

    const requestMemory = <A>(
      method: "GET" | "PUT" | "POST",
      path: string,
      schema: Schema.Decoder<A>,
      body?: unknown,
    ) => requestHubJson(method, path, schema, body, "暂时无法保存或读取记忆");

    const requestOutreach = <A>(
      method: "GET" | "PUT" | "POST",
      path: string,
      schema: Schema.Decoder<A>,
      body?: unknown,
    ) => requestHubJson(method, path, schema, body, "消息服务请求失败");

    const readOutreachAttachment = (
      roomId: string,
      attachmentId: string,
    ): Effect.Effect<Uint8Array, ClubMemoryError> => {
      const run = Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        if (
          usesDelegationToken &&
          desktopOwner &&
          (yield* readOwnerSession(desktopOwner)) !== ownerSession
        ) {
          return yield* new ClubMemoryError({ code: "forbidden", message: "登录身份已变更" });
        }
        const currentToken = token || (getToken ? yield* getToken() : undefined);
        if (!currentToken) {
          return yield* new ClubMemoryError({ code: "forbidden", message: "未登录消息服务" });
        }
        if (
          usesDelegationToken &&
          desktopOwner &&
          (yield* readOwnerSession(desktopOwner)) !== ownerSession
        ) {
          return yield* new ClubMemoryError({ code: "forbidden", message: "登录身份已变更" });
        }
        const request = HttpClientRequest.get(hubAttachmentUrl(url, roomId, attachmentId)).pipe(
          HttpClientRequest.bearerToken(currentToken),
        );
        const response = yield* http.execute(request);
        if (response.status !== 200) {
          return yield* new ClubMemoryError({
            code: response.status === 404 ? "not_found" : "unavailable",
            message: `读取附件失败（HTTP ${response.status}）`,
          });
        }
        const bytes = new Uint8Array(yield* response.arrayBuffer);
        if (bytes.byteLength === 0 || bytes.byteLength > HUB_MESSAGE_MAX_ATTACHMENT_BYTES) {
          return yield* new ClubMemoryError({
            code: "invalid_request",
            message: `附件大小异常: ${bytes.byteLength}`,
          });
        }
        return bytes;
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout("15 seconds"),
        Effect.mapError((cause) =>
          isClubMemoryError(cause)
            ? cause
            : new ClubMemoryError({ code: "unavailable", message: "暂时无法读取外派附件" }),
        ),
      );
      return Option.isSome(httpClientOption)
        ? run.pipe(Effect.provideService(HttpClient.HttpClient, httpClientOption.value))
        : run.pipe(Effect.provide(FetchHttpClient.layer));
    };

    if (outreach) {
      outreach.bindHub({ request: requestOutreach, readAttachment: readOutreachAttachment });
      yield* Effect.addFinalizer(() => Effect.sync(outreach.clearHub));
    }

    type IncomingWsMessage =
      | { readonly kind: "text"; readonly data: string; readonly bytes: number }
      | { readonly kind: "binary"; readonly data: Buffer; readonly bytes: number };

    type WsClosedEvent =
      | { readonly kind: "error"; readonly error: Error }
      | { readonly kind: "close"; readonly closeCode: number };

    const inbound = yield* Queue.unbounded<IncomingWsMessage>();
    const closedDeferred = yield* Deferred.make<WsClosedEvent>();
    const ws = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const client = new NodeWS.WebSocket(endpoint, {
          headers: { Authorization: `Bearer ${accessToken}` },
          perMessageDeflate: true,
          handshakeTimeout: CLUB_HUB_NODE_HANDSHAKE_TIMEOUT_MS,
        });
        // ws@8 在 CONNECTING 阶段调用 terminate() 会同步触发 error 事件，挂兜底监听防止未捕获异常。
        client.on("error", () => {});
        return client;
      }),
      (client) =>
        Effect.sync(() => {
          if (
            client.readyState === NodeWS.WebSocket.OPEN ||
            client.readyState === NodeWS.WebSocket.CONNECTING
          ) {
            client.terminate();
          }
        }),
    );

    // 握手等待放在 acquireRelease 之外，保证任务取消或退出可立即中断，并受 handshakeTimeout 限制。
    yield* Effect.callback<void, Socket.SocketError>((resume, signal) => {
      if (ws.readyState === NodeWS.WebSocket.OPEN) {
        resume(Effect.void);
        return;
      }
      let settled = false;
      const cleanupHandshake = () => {
        signal.removeEventListener("abort", onAbort);
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
      };
      const finish = (effect: Effect.Effect<void, Socket.SocketError>) => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        resume(effect);
      };
      const onAbort = () => {
        cleanupHandshake();
        ws.terminate();
      };
      const onOpen = () => finish(Effect.void);
      const onError = (cause: Error) =>
        finish(
          Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
            }),
          ),
        );
      const onClose = (code: number, reason: Buffer) =>
        finish(
          Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketCloseError({ code, closeReason: reason.toString() }),
            }),
          ),
        );
      signal.addEventListener("abort", onAbort, { once: true });
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    });

    let lastFrameAt = Date.now();
    let lastPongAt = lastFrameAt;
    let inboundQueuedBytes = 0;
    let inboundPaused = false;
    let closeCause: string | undefined;
    let pongWatchdog: NodeJS.Timeout | undefined;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    const clearPongWatchdog = () => {
      if (pongWatchdog !== undefined) {
        NodeTimers.clearTimeout(pongWatchdog);
        pongWatchdog = undefined;
      }
    };
    const clearHeartbeatTimers = () => {
      if (heartbeatTimer !== undefined) {
        NodeTimers.clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      clearPongWatchdog();
    };
    const terminateDeadSocket = (cause: string) => {
      closeCause = cause;
      clearHeartbeatTimers();
      const now = Date.now();
      Effect.runSyncWith(bridgeContext)(
        Effect.logWarning("Club Hub 节点心跳探测失败，主动重建连接", {
          closeCause: cause,
          lastFrameAgoMs: now - lastFrameAt,
          lastPongAgoMs: now - lastPongAt,
        }),
      );
      skipNextReconnectDelay = true;
      ws.terminate();
    };
    const sendPingProbe = (timeoutMs: number, closeCause: string) => {
      if (ws.readyState !== NodeWS.WebSocket.OPEN) {
        skipNextReconnectDelay = true;
        ws.terminate();
        return;
      }
      clearPongWatchdog();
      pongWatchdog = NodeTimers.setTimeout(() => {
        pongWatchdog = undefined;
        terminateDeadSocket(closeCause);
      }, timeoutMs);
      pongWatchdog.unref?.();
      try {
        ws.ping();
      } catch {
        terminateDeadSocket(closeCause);
      }
    };

    // 直接在底层 WS 事件刷新活性，绕过 Effect 队列确保高负载下不误杀活连接；按字节做入站背压暂停/恢复。
    ws.on("pong", () => {
      const now = Date.now();
      lastPongAt = now;
      lastFrameAt = now;
      clearPongWatchdog();
    });
    ws.on("message", (raw, isBinary) => {
      lastFrameAt = Date.now();
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      const bytes = buf.byteLength;
      inboundQueuedBytes += bytes;
      if (!inboundPaused && inboundQueuedBytes >= CLUB_HUB_NODE_INBOUND_HIGH_WATER_BYTES) {
        inboundPaused = true;
        ws.pause();
      }
      if (isBinary) {
        Queue.offerUnsafe(inbound, { kind: "binary", data: buf, bytes });
      } else {
        Queue.offerUnsafe(inbound, { kind: "text", data: buf.toString("utf8"), bytes });
      }
    });
    ws.once("error", (error) => {
      clearHeartbeatTimers();
      Deferred.doneUnsafe(closedDeferred, Effect.succeed({ kind: "error", error }));
    });
    ws.once("close", (closeCode) => {
      clearHeartbeatTimers();
      Deferred.doneUnsafe(closedDeferred, Effect.succeed({ kind: "close", closeCode }));
    });

    if (heartbeatIntervalMs > 0) {
      heartbeatTimer = NodeTimers.setInterval(() => {
        if (ws.readyState !== NodeWS.WebSocket.OPEN) return;
        const now = Date.now();
        if (now - lastFrameAt >= heartbeatIntervalMs + pongTimeoutMs) {
          terminateDeadSocket("silence_timeout");
          return;
        }
        sendPingProbe(pongTimeoutMs, "pong_timeout");
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    }

    activeProbeWake = (reason, forceTerminate) => {
      if (forceTerminate) {
        terminateDeadSocket(`wake_${reason}`);
        return;
      }
      sendPingProbe(wakeProbeTimeoutMs, `wake_probe_timeout:${reason}`);
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activeProbeWake = undefined;
        clearHeartbeatTimers();
      }),
    );

    const writeRaw = (data: string | Uint8Array, binary: boolean) =>
      Effect.callback<void, Socket.SocketError>((resume) => {
        if (ws.readyState !== NodeWS.WebSocket.OPEN) {
          resume(
            Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketWriteError({ cause: new Error("WebSocket not open") }),
              }),
            ),
          );
          return;
        }
        ws.send(data, { binary }, (cause) => {
          resume(
            cause
              ? Effect.fail(
                  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
                )
              : Effect.void,
          );
        });
      });

    const replyAckSupported = yield* Deferred.make<boolean>();
    const ownerCommitSupported = yield* Deferred.make<boolean>();
    const absorbedDispatchesSupported = yield* Deferred.make<boolean>();
    const hubCapability = (capability: Deferred.Deferred<boolean>) =>
      Deferred.await(capability).pipe(
        Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.succeed(false) }),
      );
    const publicToolRepliesSupported = yield* Deferred.make<boolean>();
    const supportsPublicToolReplies = Deferred.await(publicToolRepliesSupported).pipe(
      Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.succeed(false) }),
    );
    hubReactionClear = false;
    const replySlots = yield* Semaphore.make(4);
    const pendingAcks = new Map<
      string,
      {
        readonly continuationRunId?: RunId;
        readonly finishTaskRunId?: RunId;
        readonly roomId: string;
        readonly agentId: string;
        readonly ack: Deferred.Deferred<CommitAckOutcome, Socket.SocketError>;
      }
    >();
    const unackedFinishRuns = new Map<string, Set<RunId>>();
    const replyWriteError = (message: string) =>
      new Socket.SocketError({
        reason: new Socket.SocketWriteError({ cause: new Error(message) }),
      });
    const send: SendFrame = Effect.fn("ClubHubBridge.sendFrame")(function* (frame, options) {
      if (frame.type !== "msg.commit" && frame.type !== "owner.msg.commit") {
        return yield* writeRaw(encodeFrame(frame), false);
      }
      const ownerCommit = frame.type === "owner.msg.commit";
      const supported = yield* hubCapability(
        ownerCommit ? ownerCommitSupported : replyAckSupported,
      );
      if (ownerCommit && !supported) return;
      if (!supported) {
        if (options?.finishTaskRunId !== undefined) {
          const roomKey = `${frame.roomId}:${frame.agentId}`;
          const runs = unackedFinishRuns.get(roomKey) ?? new Set<RunId>();
          runs.add(options.finishTaskRunId);
          unackedFinishRuns.set(roomKey, runs);
        }
        return yield* writeRaw(encodeFrame(frame), false);
      }
      const { clientMsgId, roomId, agentId } = frame;
      const encoded = encodeFrame(ownerCommit ? frame : { ...frame, requestAck: true });
      const dispatchId = frame.type === "msg.commit" ? frame.dispatchId : undefined;
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 0) {
          const delayMs = commitRetryDelaysMs[attempt - 1] ?? 1_000;
          if (ws.readyState !== NodeWS.WebSocket.OPEN) {
            return yield* replyWriteError("Hub 连接已断开，等待重连重放");
          }
          const wake = yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(delayMs)).pipe(Effect.as("retry" as const)),
            Deferred.await(closedDeferred).pipe(Effect.as("closed" as const)),
          );
          if (wake === "closed" || ws.readyState !== NodeWS.WebSocket.OPEN) {
            return yield* replyWriteError("Hub 连接已断开，等待重连重放");
          }
        }
        const outcome = yield* replySlots.withPermits(1)(
          Effect.gen(function* () {
            const ack = yield* Deferred.make<CommitAckOutcome, Socket.SocketError>();
            const entry = {
              ...(options?.continuationRunId === undefined
                ? {}
                : { continuationRunId: options.continuationRunId }),
              ...(options?.finishTaskRunId === undefined
                ? {}
                : { finishTaskRunId: options.finishTaskRunId }),
              roomId,
              agentId,
              ack,
            };
            pendingAcks.set(clientMsgId, entry);
            return yield* writeRaw(encoded, false).pipe(
              Effect.andThen(
                Effect.raceFirst(
                  Deferred.await(ack),
                  Deferred.await(closedDeferred).pipe(
                    Effect.andThen(replyWriteError("Hub 连接已断开，未确认回复入库")),
                  ),
                ).pipe(
                  Effect.timeoutOrElse({
                    duration: commitAckTimeout,
                    orElse: () => Effect.succeed<CommitAckOutcome>({ _tag: "timeout" }),
                  }),
                ),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (pendingAcks.get(clientMsgId) === entry) {
                    pendingAcks.delete(clientMsgId);
                  }
                }),
              ),
            );
          }),
        );
        if (outcome._tag === "acked") return;
        if (outcome._tag === "timeout") {
          if (attempt < commitRetryDelaysMs.length) {
            yield* Effect.logWarning("Hub 回复入库回执超时，准备按原消息 ID 退避重送", {
              roomId,
              agentId,
              clientMsgId,
              ...(dispatchId !== undefined ? { dispatchId } : {}),
              attempt: attempt + 1,
              nextDelayMs: commitRetryDelaysMs[attempt],
            });
            continue;
          }
          if (ws.readyState !== NodeWS.WebSocket.OPEN) {
            return yield* replyWriteError("Hub 连接已断开，未确认回复入库");
          }
          if (dispatchId === undefined) {
            // 无 dispatchId 的续跑回复在 Hub 侧没有可收口的派发终态；
            // 耗尽后主动断线，复用原有重连重放兜底按原消息 ID 续投，避免无限期滞留。
            yield* Effect.sync(() => ws.terminate());
            return yield* replyWriteError("Hub 多次按原消息 ID 对账后仍未确认续跑回复入库");
          }
          return yield* new HubCommitFailedError({
            reason: "timeout",
            message: "Hub 多次按原消息 ID 对账后仍未确认回复入库",
          });
        }
        if (isRetryableCommitErrorCode(outcome.code)) {
          if (attempt < commitRetryDelaysMs.length) {
            yield* Effect.logWarning("Hub 回复入库返回可重试错误，准备按原消息 ID 退避重送", {
              roomId,
              agentId,
              clientMsgId,
              ...(dispatchId !== undefined ? { dispatchId } : {}),
              code: outcome.code,
              attempt: attempt + 1,
              nextDelayMs: commitRetryDelaysMs[attempt],
            });
            continue;
          }
          if (ws.readyState !== NodeWS.WebSocket.OPEN) {
            return yield* replyWriteError(outcome.message);
          }
          if (dispatchId === undefined) {
            // 无 dispatchId 的续跑回复在可重试错误耗尽后同样断线重连重放。
            yield* Effect.sync(() => ws.terminate());
            return yield* replyWriteError(outcome.message);
          }
          return yield* new HubCommitFailedError({
            reason: "retry_exhausted",
            code: outcome.code,
            message: outcome.message,
          });
        }
        return yield* new HubCommitFailedError({
          reason: "rejected",
          code: outcome.code,
          message: outcome.message,
        });
      }
    });
    const relayContext = yield* Effect.context<never>();
    // 中继帧按产生顺序串行发出，避免 relay.ws.data 抢跑在 relay.ws.opened 之前或流式分片乱序；
    // 同时限制流式视频分片的待发积压上限，慢连接超限时只取消该路预览而不阻塞整条 Hub 连接。
    const MAX_QUEUED_RELAY_STREAM_BYTES = 8 * 1024 * 1024;
    const MAX_QUEUED_RELAY_STREAM_FRAMES = 256;
    let queuedStreamBytes = 0;
    let queuedStreamFrames = 0;
    type QueuedRelayItem =
      | {
          readonly kind: "text";
          readonly frame: HubNodeFrame;
          readonly streamBytes: number;
          readonly staleCheck?: () => boolean;
        }
      | {
          readonly kind: "binary";
          readonly payload: Uint8Array;
          readonly streamBytes: number;
          readonly staleCheck?: () => boolean;
        };
    const relayFrames = listeningPort ? yield* Queue.unbounded<QueuedRelayItem>() : undefined;
    if (relayFrames) {
      yield* Queue.take(relayFrames).pipe(
        Effect.flatMap((item) =>
          (item.staleCheck?.() === true
            ? Effect.void
            : item.kind === "binary"
              ? writeRaw(item.payload, true)
              : send(item.frame)
          ).pipe(
            Effect.ignore,
            Effect.ensuring(
              Effect.sync(() => {
                if (item.streamBytes > 0) {
                  queuedStreamBytes = Math.max(0, queuedStreamBytes - item.streamBytes);
                  queuedStreamFrames = Math.max(0, queuedStreamFrames - 1);
                }
              }),
            ),
          ),
        ),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true }),
      );
    }
    const relayBaseUrl = new URL(buildHubRelayEndpoint(url, environmentId));
    const enqueueRelayItem = (item: QueuedRelayItem) => {
      if (!relayFrames) return false;
      if (
        item.streamBytes > 0 &&
        (queuedStreamBytes + item.streamBytes > MAX_QUEUED_RELAY_STREAM_BYTES ||
          queuedStreamFrames >= MAX_QUEUED_RELAY_STREAM_FRAMES)
      ) {
        return false;
      }
      if (item.streamBytes > 0) {
        queuedStreamBytes += item.streamBytes;
        queuedStreamFrames += 1;
      }
      Effect.runSyncWith(relayContext)(Queue.offer(relayFrames, item));
      return true;
    };
    const relay: ReturnType<typeof makeClubHubRelay> | undefined =
      listeningPort && relayFrames
        ? makeClubHubRelay(
            listeningPort,
            relayBaseUrl,
            (frame) => {
              const streamBytes = frame.type === "relay.http.chunk" ? frame.body.length : 0;
              const staleCheck =
                frame.type === "relay.http.chunk"
                  ? () => relay!.isHttpRequestCanceled(frame.id)
                  : frame.type === "relay.ws.data"
                    ? () => relay!.isStreamCanceled(frame.streamId)
                    : undefined;
              return enqueueRelayItem({
                kind: "text",
                frame,
                streamBytes,
                ...(staleCheck ? { staleCheck } : {}),
              });
            },
            (header: HubNodeBinaryHeader, payload: Uint8Array) => {
              const streamBytes = header.type === "relay.http.chunk" ? payload.byteLength : 0;
              const staleCheck =
                header.type === "relay.http.chunk"
                  ? () => relay!.isHttpRequestCanceled(header.id)
                  : header.type === "relay.ws.data"
                    ? () => relay!.isStreamCanceled(header.streamId)
                    : undefined;
              return enqueueRelayItem({
                kind: "binary",
                payload: encodeHubRelayBinaryFrame(header, payload),
                streamBytes,
                ...(staleCheck ? { staleCheck } : {}),
              });
            },
          )
        : undefined;
    if (relay && relayFrames)
      yield* Effect.addFinalizer(() =>
        Queue.shutdown(relayFrames).pipe(Effect.andThen(Effect.sync(() => relay.close()))),
      );
    const registrationLock = yield* Semaphore.make(1);
    const sendRegistration = registrationLock.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* settingsService.getSettings;
        const outreachRuntimes = outreach ? yield* outreach.capableRuntimes : [];
        const dynamicRegistration = resolveRegistration ? yield* resolveRegistration() : undefined;
        const effectiveEndpoints =
          endpoints && endpoints.length > 0 ? endpoints : dynamicRegistration?.endpoints;
        const effectivePairingUrl =
          pairingUrl !== undefined ? pairingUrl : dynamicRegistration?.pairingUrl;
        yield* send({
          type: "node.register",
          nodeId: environmentId,
          name: label,
          relayCapabilities: { binary: true },
          ...(memories === undefined ? {} : { memorySync: true as const }),
          ...(outreachRuntimes.length > 0
            ? { outreachCapability: { runtimes: outreachRuntimes } }
            : {}),
          taskStatusSync: true,
          ...(effectiveEndpoints && effectiveEndpoints.length > 0
            ? { endpoints: effectiveEndpoints }
            : {}),
          ...(effectivePairingUrl !== undefined ? { pairingUrl: effectivePairingUrl } : {}),
          knownAgentIds: Object.keys(settings.clubAgents),
          agents: Object.entries(settings.clubAgents)
            .filter(
              ([, agent]) =>
                ServerSettings.clubAgentHasWorkspace(agent) && agent.modelSelection !== null,
            )
            .map(([id, agent]) => ({
              id,
              name: agent.name,
              description: agent.description,
              avatarUrl: agent.avatarUrl ?? null,
              mentionable: true,
            })),
        });
      }),
    );
    if (resolveRegistration && registrationRefreshTriggers) {
      yield* registrationRefreshTriggers.pipe(
        Stream.runForEach(() =>
          sendRegistration.pipe(
            Effect.catch((error) =>
              Effect.logWarning("消费后补发 Club Hub 配对链接失败", { error }),
            ),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
    }
    yield* sendRegistration;
    // 外派沙箱自检结果变化后重新注册，Hub 据此决定是否派发 dm_agent 房间。
    if (outreach) {
      yield* outreach.capabilityChanges.pipe(
        Stream.runForEach(() =>
          sendRegistration.pipe(
            Effect.catch((error) =>
              Effect.logWarning("外派能力变化后重新注册 Club Hub 失败", { error }),
            ),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
    }
    // Agent 增删改后立即重新注册：删除的 Agent 要马上从 @ 候选和成员列表里消失，不等下次重连。
    yield* settingsService.streamChanges.pipe(
      Stream.map(({ clubAgents }) => clubAgentRegistrationKey(clubAgents)),
      Stream.changes,
      Stream.runForEach(() =>
        sendRegistration.pipe(
          Effect.catch((error) =>
            Effect.logWarning("Agent 变更后重新注册 Club Hub 失败", { error }),
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const scope = yield* Scope.Scope;
    const watchers = new Map<ThreadId, Fiber.Fiber<void>>();
    const blocked = new Set<ThreadId>();
    const watchLock = yield* Semaphore.make(1);
    // Hub 下发的群任务状态按到达顺序逐条落到本机线程，废弃要等停止，不能阻塞收帧。
    const taskStatusLock = yield* Semaphore.make(1);
    const sharedDispatches = new Map<string, { input: Dispatch; runId: RunId }>();
    const sharedRuns = new Map<RunId, Deferred.Deferred<boolean>>();
    const settledSharedRuns = new Set<RunId>();
    const roomRunDispatches = Effect.fn("ClubHubBridge.roomRunDispatches")(function* (
      threadId: ThreadId,
      roomId: string,
      run: OrchestrationV2Run,
    ) {
      const { messages, turnItems } = yield* threads.getThreadRecords(
        threadId,
        ["messages", "turnItems"],
        {
          messageRunIds: [run.id],
          turnItemRunId: run.id,
          turnItemTypes: ["user_message"],
        },
      );
      const order = new Map(
        turnItems.flatMap((item) =>
          item.type === "user_message" ? [[item.messageId, item.ordinal] as const] : [],
        ),
      );
      return messages
        .flatMap((message) => {
          const fromHub = message.context?.clubHubInput;
          if (
            !message.id.startsWith("club-hub:") ||
            fromHub?.roomId !== roomId ||
            (fromHub.roomKind !== "group" && fromHub.roomKind !== "task") ||
            fromHub.seq === undefined
          )
            return [];
          return [
            {
              id: message.id.slice("club-hub:".length),
              seq: fromHub.seq,
              root: message.id === run.userMessageId,
              ordinal: order.get(message.id) ?? Number.MAX_SAFE_INTEGER,
            },
          ];
        })
        .toSorted((a, b) => Number(b.root) - Number(a.root) || a.ordinal - b.ordinal);
    });

    const settledSteers = Effect.fn("ClubHubBridge.settledSteers")(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      while (true) {
        const steers = yield* sql<{ message_id: string; status: string }>`
          SELECT m.message_id, e.status FROM orchestration_v2_effect_outbox e
          JOIN orchestration_v2_projection_messages m
            ON m.message_id = json_extract(e.payload_json, '$.messageId')
          WHERE e.thread_id = ${threadId} AND e.effect_type = 'provider-turn.steer'
            AND m.run_id = ${runId} AND m.message_id GLOB 'club-hub:*'
        `.pipe(NodeSqliteClient.readOnly);
        if (steers.every(({ status }) => status !== "pending" && status !== "running")) {
          return new Set(
            steers
              .filter(({ status }) => status === "failed" || status === "cancelled")
              .map(({ message_id }) => message_id.slice("club-hub:".length)),
          );
        }
        // The provider may have completed just before acknowledging a steer. Wait for the
        // outbox to finish moving a declined input to its own run before settling dispatches.
        yield* Effect.sleep("50 millis");
      }
    });

    const publishSharedRun = Effect.fn("ClubHubBridge.publishSharedRun")(function* (
      threadId: ThreadId,
      target: RunTarget,
      run: OrchestrationV2Run,
      cursor: number,
      options: {
        readonly isTask: boolean;
        readonly isPrimaryTask: boolean;
        readonly publicToolReplies: boolean;
        readonly isContinuation: boolean;
      },
    ) {
      if (settledSharedRuns.has(run.id)) return true;
      const existing = sharedRuns.get(run.id);
      if (existing) return yield* Deferred.await(existing);
      const result = Deferred.makeUnsafe<boolean>();
      sharedRuns.set(run.id, result);
      const readDispatches = locks.withLock(
        threadId,
        roomRunDispatches(threadId, target.roomId, run),
      );
      const fail = (ids: ReadonlyArray<{ id: string }>, message: string) =>
        Effect.forEach(
          ids,
          ({ id }) => send({ type: "dispatch.failed", ...target, dispatchId: id, message }),
          { discard: true },
        );
      return yield* publishRunResult(
        threadId,
        target,
        run.id,
        send,
        Effect.gen(function* () {
          const [first] = yield* readDispatches;
          const reply = yield* streamRun(
            threadId,
            run,
            cursor,
            {
              ...target,
              ...(first === undefined ? {} : { dispatchId: first.id }),
            },
            send,
            {
              publicToolReplies: options.publicToolReplies,
              suppressTextDeltas: options.isTask,
              ...(first === undefined ? {} : { replyToSeq: first.seq }),
            },
          );
          if (options.isPrimaryTask) {
            yield* syncOwnerMessages(threadId, target, send, ownerCommitSupported);
          }
          const failedSteers = yield* settledSteers(threadId, run.id);
          const dispatches = yield* readDispatches;
          const notDelivered = dispatches.filter(({ id }) => failedSteers.has(id));
          const [primary, ...absorbed] = dispatches.filter(({ id }) => !failedSteers.has(id));
          yield* fail(notDelivered, "Agent 未收到这条补充");

          const input = primary === undefined ? undefined : sharedDispatches.get(primary.id)?.input;
          const relayLimit =
            input?.relayMaxHops ??
            (options.isTask ? HUB_TASK_AGENT_RELAY_MAX_HOPS : HUB_GROUP_AGENT_RELAY_MAX_HOPS);
          const finalTarget =
            primary === undefined ? target : { ...target, dispatchId: primary.id };
          const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
            runIds: [run.id],
          });
          const current = runs[0] ?? run;
          const published = yield* publishReply(
            threadId,
            finalTarget,
            run,
            reply,
            send,
            primary?.seq,
            options.isTask,
            {
              isContinuation:
                options.isContinuation || !current.userMessageId.startsWith("club-hub:"),
              stableRunReplyId: primary !== undefined,
              allowRelay: input !== undefined && (input.relayDepth ?? 0) < relayLimit,
              ...(primary === undefined
                ? {}
                : { absorbedDispatchIds: absorbed.map(({ id }) => id) }),
            },
          );
          if (!published) {
            const { turnItems } = yield* threads
              .getThreadRecords(threadId, ["turnItems"], {
                turnItemRunId: run.id,
                turnItemTypes: ["error"],
              })
              .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
            const errorItem = turnItems.findLast((item) => item.type === "error");
            yield* fail(
              dispatches,
              errorItem?.type === "error" && errorItem.failure.class === "usage_limit"
                ? "模型额度已达上限，请稍后重试或切换模型"
                : "Agent 未返回结论",
            );
          }
          for (const { id } of dispatches) sharedDispatches.delete(id);
          return published;
        }).pipe(
          Effect.catchTags({
            HubCommitFailedError: Effect.fn("ClubHubBridge.failSharedCommit")(function* (error) {
              const dispatches = yield* readDispatches;
              yield* fail(dispatches, error.message);
              for (const { id } of dispatches) sharedDispatches.delete(id);
              yield* send(clearRun(target, hubRunId(run.id)));
              return false;
            }),
          }),
        ),
      ).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            sharedRuns.delete(run.id);
            if (Exit.isSuccess(exit)) {
              settledSharedRuns.add(run.id);
              if (settledSharedRuns.size > 4096) {
                const oldest = settledSharedRuns.values().next();
                if (!oldest.done) settledSharedRuns.delete(oldest.value);
              }
            }
            yield* Deferred.succeed(result, Exit.isSuccess(exit) && exit.value);
          }),
        ),
      );
    });
    const watch = (
      threadId: ThreadId,
      target: RunTarget,
      options?: {
        readonly isPrimaryTask?: boolean;
        readonly suppressTextDeltas?: boolean;
        readonly publicToolReplies?: boolean;
        readonly isSharedRoom?: boolean;
      },
    ) =>
      watchLock
        .withPermits(1)(
          Effect.gen(function* () {
            if (watchers.has(threadId) || blocked.has(threadId)) return;
            const watcher = yield* Effect.gen(function* () {
              const publicToolReplies =
                options?.publicToolReplies === true && (yield* supportsPublicToolReplies);
              const isPrimaryTask = options?.isPrimaryTask === true;
              const grouped =
                options?.isSharedRoom === true &&
                (yield* hubCapability(absorbedDispatchesSupported));
              yield* watchThread(threadId, target, send, {
                ...options,
                publicToolReplies,
                ...(isPrimaryTask
                  ? {
                      synchronizeOwner: syncOwnerMessages(
                        threadId,
                        target,
                        send,
                        ownerCommitSupported,
                      ),
                    }
                  : {}),
                ...(grouped
                  ? {
                      publishShared: (run, cursor, isContinuation) =>
                        publishSharedRun(threadId, target, run, cursor, {
                          isTask: options?.suppressTextDeltas === true,
                          isPrimaryTask,
                          publicToolReplies,
                          isContinuation,
                        }),
                      movedDispatch: (run) => {
                        const entry = sharedDispatches.get(
                          run.userMessageId.slice("club-hub:".length),
                        );
                        if (!entry || entry.runId === run.id) return false;
                        entry.runId = run.id;
                        progress.get(threadId)?.awaitingResults.add(run.id);
                        return true;
                      },
                    }
                  : {}),
              });
            }).pipe(
              Effect.scoped,
              Effect.catch((error) => Effect.logWarning("群任务续跑监听结束", { threadId, error })),
              Effect.forkIn(scope, { startImmediately: true }),
            );
            watchers.set(threadId, watcher);
          }),
        )
        .pipe(Effect.withSpan("ClubHubBridge.watch"));
    const isGroupContinuationThread = (threadId: ThreadId) =>
      sql<{ room_kind: string | null }>`
        SELECT json_extract(payload_json, '$.context.clubHubInput.roomKind') AS room_kind
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId} AND message_id GLOB 'club-hub:*'
        ORDER BY created_at DESC LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map(([row]) => row?.room_kind === "group" || row?.room_kind === "task"),
      );
    const clubThreadTarget = (
      threadId: ThreadId,
      clubAgents: Readonly<Record<string, ClubAgent>>,
    ) => {
      const match = CLUB_HUB_THREAD_PATTERN.exec(threadId);
      if (!match || !Object.hasOwn(clubAgents, match[2]!)) return undefined;
      return { roomId: match[1]!, agentId: match[2]! };
    };
    // 未监听的线程出现非派发触发的续跑时按需开始监听；派发 Run 由 execute 自行监听。
    const watchOnDemand = Effect.fn("ClubHubBridge.watchOnDemand")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      const ownerMessage = event.type === "message.updated" && isOwnerMessage(event.payload);
      if (!ownerMessage && event.type !== "run.created" && event.type !== "run.updated") return;
      const { threadId } = event;
      if (watchers.has(threadId) || blocked.has(threadId)) return;
      if (
        (event.type === "run.created" || event.type === "run.updated") &&
        (event.payload.userMessageId.startsWith("club-hub:") ||
          event.payload.userMessageId.startsWith("club-hub-msg:"))
      )
        return;
      const target = clubThreadTarget(threadId, (yield* settingsService.getSettings).clubAgents);
      if (!target) return;
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.archivedAt !== null) return;
      const isPrimaryTask = shell.club?.kind === "task";
      if (ownerMessage && !isPrimaryTask) return;
      yield* watch(threadId, target, {
        isPrimaryTask,
        isSharedRoom: isPrimaryTask,
        suppressTextDeltas: isPrimaryTask,
        publicToolReplies:
          isPrimaryTask ||
          (shell.club?.kind === "room" && (yield* isGroupContinuationThread(threadId))),
      });
    });
    yield* threads.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        Effect.all(
          [
            pushLocalEvent(event, send).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Club 推送上报失败", { eventId: event.id, error }),
              ),
            ),
            watchOnDemand(event).pipe(
              Effect.catch((error) =>
                Effect.logWarning("群任务按需监听失败", { threadId: event.threadId, error }),
              ),
            ),
          ],
          { discard: true },
        ),
      ),
      Effect.catch((error) => Effect.logWarning("Club 推送事件监听结束", { error })),
      Effect.forkScoped({ startImmediately: true }),
    );
    if (resolveRegistration) {
      yield* Effect.sleep(renewInterval).pipe(
        Effect.andThen(sendRegistration),
        Effect.catch((error) => Effect.logWarning("定期续发 Club Hub 配对链接失败", { error })),
        Effect.forever,
        Effect.forkScoped,
      );
    }

    const settings = yield* settingsService.getSettings;
    const shell = yield* threads.getShellSnapshot();
    const pendingThreads = new Set((yield* pendingReplies()).map(({ thread_id }) => thread_id));
    const pendingOwnerThreads = new Set(
      (yield* sql<{ thread_id: string }>`
      SELECT DISTINCT thread_id FROM club_hub_owner_messages
    `.pipe(NodeSqliteClient.readOnly)).map(({ thread_id }) => thread_id),
    );
    for (const thread of shell.threads) {
      if (thread.archivedAt !== null) continue;
      const target = clubThreadTarget(thread.id, settings.clubAgents);
      if (!target) continue;
      const initialPendingRelayStatus = resolvePendingRelayStatus(thread, shell.threads);
      const running =
        thread.activeRunId !== null ||
        (thread.activityRunStatus ?? null) !== null ||
        (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
        initialPendingRelayStatus !== undefined;
      const isPrimaryTask = thread.club?.kind === "task";
      const pendingOwner = isPrimaryTask && pendingOwnerThreads.has(thread.id);
      if (
        !pendingOwner &&
        (thread.settledOverride === "settled" || (!running && !pendingThreads.has(thread.id)))
      )
        continue;
      if (initialPendingRelayStatus) {
        const existingState = progress.get(thread.id);
        const recoveryRunId =
          thread.activeRunId !== null
            ? hubRunId(thread.activeRunId)
            : yield* resolveWaitingRelayRunId(thread, existingState);
        if (recoveryRunId) {
          const tracked = relayStatusRunsByRoot.get(thread.id) ?? new Set<string>();
          tracked.add(recoveryRunId);
          relayStatusRunsByRoot.set(thread.id, tracked);
          lastEmittedStatusByRun.set(recoveryRunId, initialPendingRelayStatus);
          yield* send({
            type: "stream.delta",
            ...streamTargetFor(thread.id, target),
            runId: recoveryRunId,
            delta: "",
            status: initialPendingRelayStatus,
          });
        }
      }
      yield* watch(thread.id, target, {
        isPrimaryTask,
        isSharedRoom: isPrimaryTask,
        suppressTextDeltas: isPrimaryTask,
        publicToolReplies:
          isPrimaryTask ||
          (thread.club?.kind === "room" && (yield* isGroupContinuationThread(thread.id))),
      });
    }

    // 外派私聊不进 Agent 的常规会话：每轮在系统沙箱里做一次无工具的结构化调用，直接提交回复。
    const executeOutreach = Effect.fn("ClubHubBridge.executeOutreach")(function* (
      input: Dispatch,
      context: NonNullable<Dispatch["outreach"]>,
    ) {
      const { dispatchId, agentId, message } = input;
      const target = { roomId: message.roomId, agentId, dispatchId };
      if (!outreach) {
        return yield* send({
          type: "dispatch.failed",
          ...target,
          message: "该 Agent 所在机器暂不支持外派私聊",
        });
      }
      const messages = [
        ...input.contextMessages.filter((item) => item.seq !== message.seq),
        message,
      ];
      const result = yield* outreach
        .runTurn({ agentId, outreach: context, messages })
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        return yield* send({ type: "dispatch.failed", ...target, message: result.failure.message });
      }
      const { reply, end, summary } = result.success;
      yield* send({
        type: "msg.commit",
        ...target,
        clientMsgId: dispatchId,
        msgType: "text",
        body: { text: reply },
        ...(end === undefined ? {} : { outreachEnd: end }),
        ...(end === undefined && summary ? { outreachSummary: summary } : {}),
      });
      yield* outreach.noteTurnCommitted({
        outreachId: context.id,
        mayHaveEnded: end !== undefined || context.phase !== "reply",
      });
    });

    const execute = Effect.fn("ClubHubBridge.execute")(function* (input: Dispatch) {
      // 发起方外派回合走受限无工具沙箱；跨 Owner 接收方（role=target_agent）落入常规会话并携带 clubUntrustedTrigger 进原生工作区沙箱。
      if (input.outreach && input.outreach.role !== "target_agent") {
        return yield* executeOutreach(input, input.outreach);
      }
      const { dispatchId, agentId, message } = input;
      const publicToolReplies = canPublishToolReplies(input) && (yield* supportsPublicToolReplies);
      const target = { roomId: message.roomId, agentId, dispatchId };
      const threadId = ThreadId.make(`club-hub:${target.roomId}:${agentId}`);
      const isTaskRoom = input.roomKind === "task";
      const isPrimaryTask =
        isTaskRoom && (input.assigneeAgentId === undefined || input.assigneeAgentId === agentId);
      const grouped =
        canPublishToolReplies(input) && (yield* hubCapability(absorbedDispatchesSupported));
      const result = yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const accepted = yield* accept(threadId, input, grouped);
          if (!accepted) return undefined;
          if (grouped && settledSharedRuns.has(accepted.run.id)) return accepted;
          const state = progress.get(threadId) ?? {
            triggerSeqs: new Set<number>(),
            dispatchId,
            firstRunOrdinal: accepted.run.ordinal,
            awaitingResults: new Set<RunId>(),
            hasReply: false,
            failed: false,
            skipReactions: input.roomKind === "dm_agent",
          };
          state.triggerSeqs.add(message.seq);
          state.awaitingResults.add(accepted.run.id);
          progress.set(threadId, state);
          if (grouped) {
            sharedDispatches.set(dispatchId, { input, runId: accepted.run.id });
            if (
              !isTaskSource(target, message.seq) &&
              !ThreadManagement.isTerminalRunStatus(accepted.run.status)
            ) {
              yield* send(reaction(target, message.seq, "👀", true));
            }
          }
          return accepted;
        }),
      );
      if (!result) {
        yield* send({
          type: "dispatch.failed",
          ...target,
          message: "这位 Agent 已删除，或还没完成设置。",
        });
        return;
      }
      blocked.delete(threadId);
      const { run, afterSequence } = result;
      if (grouped) {
        const roomTarget = { roomId: target.roomId, agentId };
        yield* watch(threadId, roomTarget, {
          isPrimaryTask,
          isSharedRoom: true,
          suppressTextDeltas: isTaskRoom,
          publicToolReplies,
        });
        yield* publishSharedRun(threadId, roomTarget, run, afterSequence, {
          isTask: isTaskRoom,
          isPrimaryTask,
          publicToolReplies,
          isContinuation: !run.userMessageId.startsWith("club-hub:"),
        });
        return;
      }
      yield* publishRunResult(
        threadId,
        target,
        run.id,
        send,
        Effect.gen(function* () {
          if (!isTaskSource(target, message.seq) && input.roomKind !== "dm_agent")
            yield* send(reaction(target, message.seq, "👀", true));
          yield* watch(
            threadId,
            {
              roomId: target.roomId,
              agentId,
              // dm_agent 房中 target_agent 走后台任务续跑时，Hub 要求 msg.commit 仍携带 dispatchId。
              ...(input.roomKind === "dm_agent" ? { dispatchId: target.dispatchId } : {}),
            },
            {
              isPrimaryTask,
              suppressTextDeltas: isTaskRoom,
              publicToolReplies,
            },
          );
          const reply = yield* streamRun(threadId, run, afterSequence, target, send, {
            suppressTextDeltas: isTaskRoom,
            publicToolReplies,
            replyToSeq: message.seq,
          });
          const relayMaxHops =
            input.relayMaxHops ??
            (input.roomKind === "group"
              ? HUB_GROUP_AGENT_RELAY_MAX_HOPS
              : HUB_TASK_AGENT_RELAY_MAX_HOPS);
          const allowRelay =
            (input.roomKind === "group" || input.roomKind === "task") &&
            (input.relayDepth ?? 0) < relayMaxHops;
          const published = yield* publishReply(
            threadId,
            target,
            run,
            reply,
            send,
            message.seq,
            isTaskRoom,
            {
              allowRelay,
            },
          );
          if (!published) {
            const { turnItems } = yield* threads
              .getThreadRecords(threadId, ["turnItems"], {
                turnItemRunId: run.id,
                turnItemTypes: ["error"],
              })
              .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
            const errorItem = turnItems.findLast((item) => item.type === "error");
            const failMessage =
              errorItem?.type === "error" && errorItem.failure.class === "usage_limit"
                ? "模型额度已达上限，请稍后重试或切换模型"
                : "Agent 未返回结论";
            yield* send({ type: "dispatch.failed", ...target, message: failMessage });
          }
          return published;
        }),
      );
    });

    const active = new Set<string>();
    while (true) {
      const next = yield* Effect.raceFirst(
        Deferred.await(closedDeferred).pipe(
          Effect.map((closed) => ({ kind: "closed" as const, closed })),
        ),
        Queue.take(inbound),
      );
      if (next.kind === "closed") {
        if (next.closed.kind === "error") {
          const attributes = {
            errorName: next.closed.error.name,
            ...(closeCause !== undefined ? { closeCause } : {}),
          };
          yield* recordBridgeTraceSpan(
            "ClubHubBridge.wsClose",
            "hub.ws.error",
            attributes,
            Effect.logWarning("Club Hub Node WS 错误关闭", attributes),
          );
          return yield* Effect.fail(next.closed.error);
        }
        if (next.closed.closeCode !== 1000) {
          const attributes = {
            closeCode: next.closed.closeCode,
            ...(closeCause !== undefined ? { closeCause } : {}),
          };
          yield* recordBridgeTraceSpan(
            "ClubHubBridge.wsClose",
            "hub.ws.close",
            attributes,
            Effect.logWarning("Club Hub Node WS 异常关闭", attributes),
          );
        }
        return;
      }
      inboundQueuedBytes = Math.max(0, inboundQueuedBytes - next.bytes);
      if (inboundPaused && inboundQueuedBytes <= CLUB_HUB_NODE_INBOUND_LOW_WATER_BYTES) {
        inboundPaused = false;
        if (ws.readyState === NodeWS.WebSocket.OPEN) ws.resume();
      }
      if (next.kind === "binary") {
        const decoded = decodeHubRelayBinaryFrame(next.data, HubNodeServerBinaryHeader);
        if (!decoded) return yield* Effect.fail("Hub 发送了无效中继二进制帧");
        relay?.receiveBinary(
          decoded.header,
          Buffer.from(
            decoded.payload.buffer,
            decoded.payload.byteOffset,
            decoded.payload.byteLength,
          ),
        );
        continue;
      }
      const input = yield* decodeFrame(next.data);
      if (input.type === "node.registered") {
        reconnectFailures = 0;
        hubReactionClear = input.reactionClear === true;
        relay?.setBinaryMode(input.relayCapabilities?.binary === true);
        notifySupervisor("club-registered");
        yield* Effect.logInfo("Club Hub 节点已连接");
        yield* Deferred.succeed(replyAckSupported, input.commitAck === true);
        yield* Deferred.succeed(ownerCommitSupported, input.ownerMessageCommit === true);
        yield* Deferred.succeed(absorbedDispatchesSupported, input.absorbedDispatches === true);
        yield* Deferred.succeed(publicToolRepliesSupported, input.publicToolReplies === true);
        if (memories && input.ownerMemory) {
          const { ownerUserId, memory } = input.ownerMemory;
          memories.bindHub({
            ownerUserId,
            ...(ownerSession === undefined ? {} : { ownerSession }),
            ...(token ? { staticToken: true } : {}),
            putOwner: (body) =>
              requestMemory("PUT", "api/hub/owner-memory", ClubMemoryResult, body).pipe(
                Effect.map(({ memory }) => memory),
              ),
            getNotebook: (roomId) =>
              requestMemory(
                "GET",
                `api/hub/rooms/${encodeURIComponent(roomId)}/memory`,
                ClubMemoryResult,
              ).pipe(Effect.map(({ memory }) => memory)),
            proposeNotebook: (roomId, body) =>
              requestMemory(
                "POST",
                `api/hub/rooms/${encodeURIComponent(roomId)}/memory-requests`,
                HubRoomMemoryRequestResult,
                body,
              ).pipe(Effect.map(({ request }) => request)),
            listNotebookRequests: (roomId) =>
              requestMemory(
                "GET",
                `api/hub/rooms/${encodeURIComponent(roomId)}/memory-requests`,
                HubRoomMemoryRequestsResult,
              ).pipe(Effect.map(({ requests }) => requests)),
          });
          yield* memories
            .syncOwner(ownerUserId, memory)
            .pipe(Effect.catch((error) => Effect.logWarning("同步 Owner 记忆失败", { error })));
        }
        continue;
      }
      if (input.type === "owner-memory.sync") {
        if (memories)
          yield* memories
            .syncOwner(input.ownerUserId, input.memory)
            .pipe(Effect.catch((error) => Effect.logWarning("同步 Owner 记忆失败", { error })));
        continue;
      }
      if (input.type === "room-memory.sync") {
        if (memories)
          yield* memories
            .syncNotebook(input.roomId, input.memory)
            .pipe(Effect.catch((error) => Effect.logWarning("同步群记忆失败", { error })));
        continue;
      }
      if (input.type === "room-memory.revoke") {
        memories?.revokeNotebook(input.roomId);
        continue;
      }
      if (input.type === "outreach.changed") {
        if (outreach) {
          yield* outreach.noteTurnCommitted({
            outreachId: input.outreachId,
            mayHaveEnded: true,
          });
        }
        continue;
      }
      if (input.type === "msg.ack") {
        const pending = pendingAcks.get(input.clientMsgId);
        if (pending?.roomId === input.roomId && pending.agentId === input.agentId) {
          if (pending.continuationRunId !== undefined) {
            yield* recordReplySettled(pending.continuationRunId);
          }
          if (pending.finishTaskRunId !== undefined) {
            yield* threads.clearClubHubTaskFinish(pending.finishTaskRunId);
          }
          yield* Deferred.succeed(pending.ack, { _tag: "acked" });
        }
        continue;
      }
      if (input.type === "error") {
        const pending =
          input.requestId === undefined ? undefined : pendingAcks.get(input.requestId);
        if (pending && pending.roomId === input.roomId && pending.agentId === input.agentId) {
          yield* Deferred.succeed(pending.ack, {
            _tag: "error",
            code: input.code,
            message: input.message,
          });
        }
        const traceAttributes = {
          code: input.code,
          ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
          ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        };
        if (input.code === "forbidden" && input.roomId && input.agentId) {
          const threadId = ThreadId.make(`club-hub:${input.roomId}:${input.agentId}`);
          blocked.add(threadId);
          const watcher = watchers.get(threadId);
          if (watcher) yield* Fiber.interrupt(watcher);
          watchers.delete(threadId);
          progress.delete(threadId);
          relayStatusRunsByRoot.delete(threadId);
          yield* recordBridgeTraceSpan(
            "ClubHubBridge.hubError",
            "hub.error",
            traceAttributes,
            Effect.logWarning("Hub 拒绝 Node 请求", traceAttributes),
          );
        } else {
          yield* recordBridgeTraceSpan(
            "ClubHubBridge.hubError",
            "hub.error",
            traceAttributes,
            Effect.logWarning("Hub 拒绝 Node 请求", {
              ...traceAttributes,
              message: input.message,
            }),
          );
        }
        continue;
      }
      if (input.type === "task.status") {
        if (input.taskStatus !== "open") {
          const roomKey = `${input.roomId}:${input.agentId}`;
          const finishedRuns = unackedFinishRuns.get(roomKey);
          if (finishedRuns) {
            unackedFinishRuns.delete(roomKey);
            for (const finishedRunId of finishedRuns) {
              yield* threads.clearClubHubTaskFinish(finishedRunId);
            }
          }
        }
        yield* taskStatusLock
          .withPermits(1)(applyHubTaskStatus(threads, input))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("按 Hub 同步群任务状态失败", { roomId: input.roomId, cause }),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
        continue;
      }
      if (input.type === "room.message") {
        const primaryThreadId = ThreadId.make(`club-hub:${input.roomId}:${input.assigneeAgentId}`);
        const text = messageText(input.message).trim();
        if (text && !blocked.has(primaryThreadId)) {
          const shell = yield* threads
            .getThreadShell(primaryThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell !== null) {
            const syncKey = `club-hub-msg:${input.roomId}:${input.message.seq}`;
            yield* threads
              .dispatch({
                type: "club_external_reply.record",
                commandId: CommandId.make(syncKey),
                threadId: primaryThreadId,
                turnItemId: TurnItemId.make(syncKey),
                messageId: MessageId.make(syncKey),
                senderKind: input.message.senderKind === "agent" ? "agent" : "user",
                senderId: input.message.senderId,
                authorName: input.senderName,
                ...(input.senderAvatarUrl ? { authorAvatarUrl: input.senderAvatarUrl } : {}),
                sourceThreadId: ThreadId.make(`club-hub:${input.roomId}:${input.message.senderId}`),
                sourceItemId: TurnItemId.make(`hub-msg:${input.roomId}:${input.message.seq}`),
                text,
                createdAt: input.message.createdAt,
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("同步任务室外部消息到本地失败", {
                    roomId: input.roomId,
                    seq: input.message.seq,
                    error,
                  }),
                ),
              );
          }
        }
        continue;
      }
      if (input.type !== "input.dispatch") {
        relay?.receive(input);
        continue;
      }
      if (memories && input.roomMemory) {
        yield* memories
          .syncNotebook(input.roomMemory.roomId, input.roomMemory.memory)
          .pipe(Effect.catch((error) => Effect.logWarning("同步派发的群记忆失败", { error })));
      }
      rememberTaskSource(input);
      // Keep public-message dispatches replayable until their reply commit closes them.
      // The command and message IDs allow reattaching to the same local run.
      if (!canPublishToolReplies(input) || !(yield* supportsPublicToolReplies))
        yield* send({ type: "input.ack", dispatchId: input.dispatchId });
      if (active.has(input.dispatchId)) continue;
      active.add(input.dispatchId);
      yield* dispatchSlots
        .withSlot(
          {
            agentId: input.agentId,
            conversationKey: `${input.message.roomId}:${input.agentId}`,
          },
          execute(input),
        )
        .pipe(
          Effect.catchIf(
            (error) => !Socket.isSocketError(error),
            (error) =>
              Effect.logError("执行 Club Hub 派发失败", {
                dispatchId: input.dispatchId,
                error,
              }).pipe(
                Effect.andThen(
                  send({
                    type: "dispatch.failed",
                    dispatchId: input.dispatchId,
                    agentId: input.agentId,
                    roomId: input.message.roomId,
                    message: isHubCommitFailedError(error) ? error.message : "无法处理这条消息",
                  }),
                ),
              ),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Hub 执行结果发送失败", { dispatchId: input.dispatchId, error }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              active.delete(input.dispatchId);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
    }
  });

  const waitReconnect = Effect.gen(function* () {
    if (skipNextReconnectDelay) {
      skipNextReconnectDelay = false;
      yield* Queue.clear(wakeReconnect);
      return;
    }
    const backoffMs = Math.min(
      Duration.toMillis(reconnectDelay) * 2 ** Math.min(reconnectFailures, 16),
      Duration.toMillis(maxReconnectDelay),
    );
    reconnectFailures += 1;
    const delayMs = yield* Random.nextBetween(backoffMs / 2, backoffMs);
    yield* Effect.raceFirst(
      Effect.sleep(Duration.millis(delayMs)),
      Queue.take(wakeReconnect).pipe(Effect.asVoid),
    );
    skipNextReconnectDelay = false;
  });

  // 每次重连重新订阅未收口的执行，T3 回执保留原 Run。
  return yield* Effect.scoped(connect).pipe(
    Effect.catch((error) => {
      if (
        Socket.isSocketError(error) &&
        error.reason._tag === "SocketCloseError" &&
        error.reason.code !== 1000
      ) {
        const closeCode = error.reason.code;
        return recordBridgeTraceSpan(
          "ClubHubBridge.wsClose",
          "hub.ws.close",
          { closeCode, phase: "handshake" },
          Effect.logWarning("Club Hub 连接已结束", { closeCode, error }),
        );
      }
      return Effect.logWarning("Club Hub 连接已结束", { error });
    }),
    Effect.andThen(waitReconnect),
    Effect.forever,
    Effect.forkScoped,
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const url = yield* Config.String("CLUB_HUB_URL").pipe(Config.withDefault(""));
    const envToken = yield* Config.Redacted("CLUB_HUB_TOKEN").pipe(
      Config.withDefault(Redacted.make("")),
    );
    const tokenFilePath = yield* Config.String("CLUB_HUB_TOKEN_FILE").pipe(Config.withDefault(""));
    // @effect-diagnostics-next-line processEnvInEffect:off -- 读取后立即从进程环境清除，避免 Provider 或终端子进程继承 Hub 凭据。
    delete process.env.CLUB_HUB_TOKEN;
    // @effect-diagnostics-next-line processEnvInEffect:off -- 读取后立即从进程环境清除，避免子进程获知无界面凭据路径。
    delete process.env.CLUB_HUB_TOKEN_FILE;
    let resolvedToken = Redacted.value(envToken).trim();
    if (!resolvedToken && tokenFilePath.trim()) {
      const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
      if (Option.isSome(fileSystem)) {
        resolvedToken = yield* fileSystem.value.readFileString(tokenFilePath.trim()).pipe(
          Effect.map((content) => content.trim()),
          Effect.tapError((error) => Effect.logWarning("读取 CLUB_HUB_TOKEN_FILE 失败", { error })),
          Effect.orElseSucceed(() => ""),
        );
      }
    }
    const token = Redacted.make(resolvedToken);
    const resource = yield* Config.String("CLUB_HUB_RESOURCE").pipe(Config.withDefault(""));
    const scope = yield* Config.String("CLUB_HUB_REQUIRED_SCOPE").pipe(
      Config.withDefault("club-hub:access"),
    );
    const desktop = yield* Effect.serviceOption(DesktopBrowserChannel.DesktopBrowserChannel);
    const getToken =
      resource && Option.isSome(desktop)
        ? () =>
            desktop.value
              .requestClubAction({ kind: "hub_delegation_token", resource, scope })
              .pipe(
                Effect.map((result) => (result.status === "hub_token" ? result.token : undefined)),
              )
        : undefined;
    if (!url || (!Redacted.value(token) && !getToken)) return;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const { environmentId } = yield* environment.getDescriptor;
    const relayEndpoint = buildHubRelayEndpoint(url, environmentId);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
    const address = Option.isSome(httpServer) ? httpServer.value.address : undefined;
    const listeningPort =
      typeof address === "object" && address !== null && "port" in address
        ? address.port
        : Option.getOrUndefined(serverConfig)?.port;
    const environmentAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
    const pairingGrantStore = yield* Effect.serviceOption(PairingGrantStore.PairingGrantStore);
    const directEndpoints = yield* Effect.serviceOption(DirectEndpoints.DirectEndpoints);
    const resolveRegistrationEndpoints = Effect.gen(function* () {
      const direct = Option.isSome(directEndpoints)
        ? yield* directEndpoints.value.resolveAvailable().pipe(Effect.orElseSucceed(() => []))
        : [];
      const seen = new Set<string>();
      const result: string[] = [];
      for (const item of direct) {
        const normalized = item.httpBaseUrl.trim();
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        result.push(normalized);
      }
      if (!seen.has(relayEndpoint)) {
        result.push(relayEndpoint);
      }
      return result;
    });
    let lastAutoPairingLinkId: string | undefined;
    let cleanedOrphanedAutoPairingLinks = false;
    const revokePairingLinkWithWarning = (linkId: string) =>
      Option.isSome(environmentAuth)
        ? environmentAuth.value.revokePairingLink(linkId).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("撤销旧 Club Hub 自动配对链接失败", { linkId, error }),
            ),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(false);
    const revokePreviousAutoPairingLink = Effect.gen(function* () {
      const previousId = lastAutoPairingLinkId;
      lastAutoPairingLinkId = undefined;
      if (previousId) {
        yield* revokePairingLinkWithWarning(previousId);
      }
    });
    yield* Effect.addFinalizer(() => revokePreviousAutoPairingLink);
    const resolveRegistration = Effect.fn("ClubHubBridge.resolveRegistration")(function* () {
      yield* revokePreviousAutoPairingLink;
      const registeredEndpoints = yield* resolveRegistrationEndpoints;
      if (Option.isNone(environmentAuth)) {
        return { endpoints: registeredEndpoints, pairingUrl: null };
      }
      const auth = environmentAuth.value;
      if (!cleanedOrphanedAutoPairingLinks) {
        const existingLinks = yield* auth.listPairingLinks().pipe(
          Effect.tapError((error) =>
            Effect.logWarning("查询历史 Club Hub 自动配对链接失败", { error }),
          ),
          Effect.option,
        );
        if (Option.isSome(existingLinks)) {
          cleanedOrphanedAutoPairingLinks = true;
          for (const link of existingLinks.value) {
            if (link.label === CLUB_HUB_AUTO_PAIRING_LABEL) {
              yield* revokePairingLinkWithWarning(link.id);
            }
          }
        }
      }
      const issued = yield* auth
        .createPairingLink({
          label: CLUB_HUB_AUTO_PAIRING_LABEL,
          requiresConnectApproval: true,
          ttl: CLUB_HUB_AUTO_PAIRING_TTL,
          scopes: CLUB_HUB_AUTO_PAIRING_SCOPES,
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logWarning("签发 Club Hub 自动配对链接失败", { error }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      if (!issued) return { endpoints: registeredEndpoints, pairingUrl: null };
      lastAutoPairingLinkId = issued.id;
      return {
        endpoints: registeredEndpoints,
        pairingUrl: buildPairingUrl(relayEndpoint, issued.credential),
      };
    });
    const registrationRefreshTriggers = Option.isSome(pairingGrantStore)
      ? pairingGrantStore.value.streamChanges.pipe(
          Stream.filter(
            (change) =>
              change.type === "pairingLinkRemoved" &&
              lastAutoPairingLinkId !== undefined &&
              change.id === lastAutoPairingLinkId,
          ),
          Stream.map(() => undefined),
        )
      : undefined;
    const desktopTelemetry = yield* Effect.serviceOption(
      DesktopTelemetryReceiver.DesktopTelemetryReceiver,
    );
    const wakeTriggers = Option.isSome(desktopTelemetry)
      ? desktopTelemetry.value.wakeups
      : undefined;
    yield* ServerActivation.forkParked(
      start({
        url,
        token: Redacted.value(token),
        ...(getToken ? { getToken } : {}),
        ...(listeningPort ? { listeningPort } : {}),
        resolveRegistration,
        ...(registrationRefreshTriggers ? { registrationRefreshTriggers } : {}),
        ...(wakeTriggers ? { wakeTriggers } : {}),
      }).pipe(Effect.flatMap(Fiber.join)),
    );
  }),
);
