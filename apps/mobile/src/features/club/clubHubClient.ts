import {
  isClubHubImageAttachment,
  matchesCommittedAttachmentUpload,
} from "@t3tools/client-runtime/club-hub-attachments";
import { preferNewerHubRoom } from "@t3tools/client-runtime/club-hub-collab";
import { hasActiveThreadGrant } from "@t3tools/client-runtime/club-hub-tasks";
import {
  hasUnreadClubMention,
  hasUnreadClubMentionInSortedMessages,
} from "@t3tools/client-runtime/club-hub-mentions";
import { clubHubResponseError } from "@t3tools/client-runtime/club-hub-error-copy";
import {
  clubHubDecoders,
  clubHubPaths,
  decodeClubMemoryPutPayload,
} from "@t3tools/client-runtime/club-hub-protocol";
import {
  clubHubMessagePreviewText,
  clubHubPreviewLabels,
} from "@t3tools/client-runtime/club-hub-message-preview";
import {
  applyClubHubStreamDelta,
  buildClubHubRoomCursors,
  clearClubHubAgentStreamsOnMessage,
  CLUB_HUB_STABLE_CONNECTION_MS,
  CLUB_HUB_SYNC_PROTOCOL_VERSION,
  CLUB_STREAM_TEXT_MAX_CHARS,
  jitterClubHubReconnectDelay,
  makeClubHubRoomFocus,
  selectClubHubDisplayStreams,
  summarizeRoomMembers,
  syncClubHubActiveStreamRoomIds,
  withInheritedTaskMembers,
  type ClubHubAgentStream,
  applyClubHubRoomPrefsSnapshot,
} from "@t3tools/client-runtime/club-hub-sync";
import {
  type ClubMemory,
  type ClubMemoryPutInput,
  HUB_CLIENT_FRAME_MAX_BYTES,
  type HubAnswerRoomMemoryRequestInput,
  type HubCustodyConfig,
  type HubDecideAgentApprovalResult,
  type HubRemoveRoomMemberInput,
  type HubRevokeTaskGrantResult,
  type HubRoomMemoryRequest,
  type HubServerFrame,
  type HubToggleReactionResult,
  type HubUpdateRoomInput,
  type HubAgent,
  type HubAgentApproval,
  type HubAgentSearchInput,
  type HubConnectionState,
  type HubCreateRoomInput,
  type HubDecideAgentApprovalInput,
  type HubLocalMessage,
  type HubLocalRoomSummary,
  type HubMessage,
  type HubMessageReaction,
  type HubRoom,
  type HubRoomAttachment,
  type HubRoomMember,
  type HubRoomSnapshot,
  type HubSearchInput,
  type HubSendMessageInput,
  type HubSendAttachmentMessageInput,
  type HubRoomAttachmentReadInput,
  type HubSetTaskStatusInput,
  type HubTakeoverTaskInput,
  type HubToggleReactionInput,
  type HubUser,
  type HubRoomPrefs,
  type HubSetRoomPrefsInput,
  type HubOutreach,
  type HubUpdateOutreachInput,
  type HubOutreachRequest,
  hubOutreachRequestRoute,
} from "@t3tools/contracts";
import {
  clubHubMessageText as hubMessageText,
  createClubHubReadCoalescer,
  mergeClubHubApproval as mergeApproval,
  mergeClubHubApprovalsBatch as mergeApprovalsBatch,
  mergeClubHubMessage,
  mergeClubHubMessages,
  mergeClubHubReaction as mergeReaction,
  mergeClubHubReactionsBatch as mergeReactionsBatch,
} from "@t3tools/client-runtime/club-hub-messages";
import { makeClubHubOutreachClient } from "@t3tools/client-runtime/club-hub-outreach";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { msg } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { m } from "../../i18n/messages";
import {
  clearMobileRoomAttachmentCaches,
  mobileRoomImageCache,
  mobileRoomImageCacheKey,
  seedMobileRoomImageCache,
  stageMobileAttachmentFile,
  type MobileCachedAttachmentFile,
} from "./clubHubImageCache";
import {
  prepareMobileHubAttachmentUploadFile,
  readMobileImageHeaderDimensions,
  type PreparedMobileHubUploadFile,
} from "./clubHubImageUpload";
import {
  expireClubSession,
  getCurrentClubSession,
  subscribeClubSession,
  type ClubAccountSession,
} from "./clubAccountAuth";
import {
  expoClubHubOutboxStorage,
  optimisticMessageFromOutboxEntry,
  type ClubHubOutboxStorage,
  type HubOutboxEntry,
  type HubOutboxRuntimeMeta,
} from "./clubHubOutbox";

type HubAgentStream = ClubHubAgentStream;

const roomMemoryRevisions = new Map<string, number>();
let ownerMemoryRevision = 0;
/** Owner 自己的外派（经 outreach.updated 或按需读取），按 ID 缓存。 */
const outreachesById = new Map<string, HubOutreach>();
/** 本次登录内拒收过的 Agent；Hub 不提供查询，只反映本机操作。 */
const blockedOutreachAgentIds = new Set<string>();
const outreachBlockLoads = new Set<string>();
let outreachRevision = 0;
let custodyConfig: HubCustodyConfig | null = null;
let custodyLoaded = false;

function bumpRoomMemoryRevision(roomId: string) {
  roomMemoryRevisions.set(roomId, (roomMemoryRevisions.get(roomId) ?? 0) + 1);
}

function removeLocalRoomState(roomId: string): string[] {
  // Hub 会对每个实际失权的子任务单独发 room.left / removedRoomIds，不按 parentRoomId 递归清直属成员任务。
  roomMap.delete(roomId);
  roomMembersMap.delete(roomId);
  roomMessagesMap.delete(roomId);
  roomPreviewTails.delete(roomId);
  roomReactionsMap.delete(roomId);
  roomApprovalsMap.delete(roomId);
  roomHasMoreMap.delete(roomId);
  cachedSnapshots.delete(roomId);
  roomSummaryCache.delete(roomId);
  staleSummaryRoomIds.delete(roomId);
  loadedHistoryRooms.delete(roomId);
  syncedDirectories.delete(roomId);
  roomContiguousTipSeq.delete(roomId);
  legacyFullSyncCursors.delete(roomId);
  roomReads.forget(roomId);
  roomMemoryRevisions.delete(roomId);
  if (streamsMap.delete(roomId)) {
    cachedStreamLists.delete(roomId);
    emitStreamChange(roomId);
  }
  return [roomId];
}

function removeLocalMemberState(
  roomId: string,
  actorKind: HubRoomMember["actorKind"],
  actorId: string,
) {
  const current = roomMembersMap.get(roomId);
  if (!current) return;
  roomMembersMap.set(
    roomId,
    current.filter((member) => !(member.actorKind === actorKind && member.actorId === actorId)),
  );
}

const DISCONNECTED_STATE: HubConnectionState = {
  status: "disconnected",
  url: null,
  userId: null,
};
export interface HubRoomIndicator {
  readonly hasUnreadMention: boolean;
  readonly hasPendingApproval: boolean;
}

const EMPTY_ROOMS: readonly HubLocalRoomSummary[] = [];
const EMPTY_STREAMS: readonly HubAgentStream[] = [];
const EMPTY_APPROVALS: readonly HubAgentApproval[] = [];
const EMPTY_ROOM_INDICATORS: ReadonlyMap<string, HubRoomIndicator> = new Map();
const EMPTY_ACTIVE_STREAM_ROOMS: ReadonlySet<string> = new Set();
const EMPTY_OUTBOX_META: ReadonlyMap<string, HubOutboxRuntimeMeta> = new Map();

export interface ClubHubHealth {
  readonly status: HubConnectionState["status"];
  readonly hasSession: boolean;
  readonly networkOffline: boolean;
  readonly probingSlow: boolean;
  readonly outboxMeta: ReadonlyMap<string, HubOutboxRuntimeMeta>;
}

const DISCONNECTED_HEALTH: ClubHubHealth = {
  status: "disconnected",
  hasSession: false,
  networkOffline: false,
  probingSlow: false,
  outboxMeta: EMPTY_OUTBOX_META,
};

type Listener = () => void;

export type ClubHubLiveNotificationEvent =
  | {
      readonly type: "message";
      readonly userId: string;
      readonly message: HubLocalMessage;
      readonly room: HubLocalRoomSummary | null;
      readonly senderName: string | null;
      readonly senderOwnerUserId?: string | null | undefined;
      readonly taskCardRoom: HubLocalRoomSummary | null;
      readonly taskCardParentTaskKey: string | null;
    }
  | {
      readonly type: "approval";
      readonly userId: string;
      readonly approval: HubAgentApproval;
      readonly room: HubLocalRoomSummary | null;
    }
  | {
      readonly type: "room-done";
      readonly userId: string;
      readonly room: HubLocalRoomSummary;
      readonly parentTaskKey: string | null;
    };

type LiveNotificationListener = (event: ClubHubLiveNotificationEvent) => void;

const listeners = new Set<Listener>();
const liveNotificationListeners = new Set<LiveNotificationListener>();

export function subscribeClubHubLiveNotificationEvents(
  listener: LiveNotificationListener,
): () => void {
  liveNotificationListeners.add(listener);
  return () => {
    liveNotificationListeners.delete(listener);
  };
}

function emitLiveNotificationEvent(event: ClubHubLiveNotificationEvent): void {
  if (liveNotificationListeners.size === 0) return;
  for (const listener of liveNotificationListeners) {
    listener(event);
  }
}
const streamListenersByRoom = new Map<string, Set<Listener>>();
const activeStreamRoomListeners = new Set<Listener>();
const inFlightRoomRefreshes = new Map<
  string,
  { readonly task: Promise<void>; readonly controller: AbortController | undefined }
>();
const activeRoomSubscribers = new Map<string, number>();
/** 最近一次房间快照刷新失败的提示文案；成功刷新或会话重置时清除。 */
const roomRefreshErrors = new Map<string, string>();
const loadedHistoryRooms = new Set<string>();
/**
 * 本次会话里已拉过目录或经 room.updated/room.joined 收到完整目录的房间；之后成员变化由同步推送，
 * 进房不再重复请求目录（与网页一致）。用户显式刷新、建群、入群、加人时仍会重新拉取。
 */
const syncedDirectories = new Set<string>();
const roomContiguousTipSeq = new Map<string, number>();
const legacyFullSyncCursors = new Map<string, number | null>();
let connectionState: HubConnectionState = DISCONNECTED_STATE;
let metadataCursor: string | null = null;
const roomMap = new Map<string, HubRoom>();
const roomMembersMap = new Map<string, HubRoomMember[]>();
const usersById = new Map<string, HubUser>();
let knownUserNames: ReadonlyMap<string, string> | undefined;
const agentsById = new Map<string, HubAgent>();
const roomMessagesMap = new Map<string, HubLocalMessage[]>();
/** 未打开房间的最新一条消息，只用于列表摘要；不进入时间线缓存，避免与历史分页之间留下断层。 */
const roomPreviewTails = new Map<string, HubMessage>();
const roomReactionsMap = new Map<string, readonly HubMessageReaction[]>();
const roomPrefsMap = new Map<string, HubRoomPrefs>();
const roomApprovalsMap = new Map<string, HubAgentApproval[]>();
const roomHasMoreMap = new Map<string, boolean>();
const streamsMap = new Map<string, Map<string, HubAgentStream>>();
/** 已读上报：进度不前进不发，每房间一帧在途，最新者胜；待确认进度参与本地未读计算。 */
const roomReads = createClubHubReadCoalescer();

let cachedRooms: readonly HubLocalRoomSummary[] = EMPTY_ROOMS;
interface RoomSummaryEntry {
  readonly summary: HubLocalRoomSummary;
  readonly indicator: HubRoomIndicator | null;
}
/** 每房间摘要缓存：实时帧只重算受影响房间，避免每条消息遍历全部房间。 */
const roomSummaryCache = new Map<string, RoomSummaryEntry>();
let roomSummaryCacheUserId: string | null = null;
/**
 * 输入已变但当时不刷新列表的房间（与全量重建时代一致：这些路径本就不触发列表重建，
 * 由下一次任意重建顺带刷新）。下一次增量重建会连同它们一起重算，保证结果与全量重建一致。
 */
const staleSummaryRoomIds = new Set<string>();
let cachedPendingApprovals: readonly HubAgentApproval[] = EMPTY_APPROVALS;
let cachedAllApprovals: readonly HubAgentApproval[] = EMPTY_APPROVALS;
let cachedRoomIndicators: ReadonlyMap<string, HubRoomIndicator> = EMPTY_ROOM_INDICATORS;
const cachedSnapshots = new Map<string, HubRoomSnapshot>();
export type HubStreamRow = Omit<HubAgentStream, "text">;
const cachedStreamLists = new Map<
  string,
  { rows: readonly HubStreamRow[]; streams: readonly HubAgentStream[] }
>();
let cachedActiveStreamRoomIds: ReadonlySet<string> = EMPTY_ACTIVE_STREAM_ROOMS;

let activeSession: ClubAccountSession | null = null;
let sessionGeneration = 0;
let socket: WebSocket | null = null;
// 正在渲染流式正文的房间即查看中的房间；Hub 声明支持后报告，只为这些房间推送正文。
const roomFocus = makeClubHubRoomFocus((frame) => {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(frame));
  return true;
});
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pongWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let pongWatchdogDeadlineMs = 0;
let slowProbeTimer: ReturnType<typeof setTimeout> | null = null;
let slowSendProbeTimer: ReturnType<typeof setTimeout> | null = null;
let socketConnectedAt: number | null = null;
let socketConnectStartedAt = 0;
let initialSyncReady = false;
let outboxHydrated = false;
let outboxAttemptSeq = 0;
let outboxMutationQueue: Promise<void> = Promise.resolve();
let inboundFrameSeq = 0;
let networkOffline = false;
let lastNetworkType: string | undefined;
let probingSlow = false;
let retryDelayMs = 500;
let authProbeInFlight = false;
let installed = false;

interface OutboxSlot {
  phase: HubOutboxRuntimeMeta["phase"];
  sentAtMs: number | null;
  attemptId: number;
  transientRetried: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

let outboxStorage: ClubHubOutboxStorage = expoClubHubOutboxStorage;
const outboxEntries: HubOutboxEntry[] = [];
const outboxSlots = new Map<string, OutboxSlot>();
let cachedOutboxMeta: ReadonlyMap<string, HubOutboxRuntimeMeta> = EMPTY_OUTBOX_META;
let cachedHealth: ClubHubHealth = DISCONNECTED_HEALTH;

const HUB_HEARTBEAT_INTERVAL_MS = 20_000;
const HUB_PONG_TIMEOUT_MS = 10_000;
const HUB_FOREGROUND_PONG_TIMEOUT_MS = 5_000;
const HUB_SEND_SLOW_PROBE_DELAY_MS = 2_000;
const HUB_SLOW_PROBE_REPORT_DELAY_MS = 2_000;
const HUB_MESSAGE_ACK_TIMEOUT_MS = 15_000;
const HUB_ACK_VERIFY_TIMEOUT_MS = 5_000;
const HUB_TRANSIENT_ERROR_RETRY_DELAY_MS = 2_000;
const HUB_CONNECTING_DEBOUNCE_MS = 1_500;
const PERMANENT_HUB_ERROR_CODES = new Set([
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "disabled",
  "conflict",
]);
/** 流式增量按房间合并刷新的间隔，避免每个 delta 帧都触发重渲染。 */
const HUB_STREAM_FLUSH_INTERVAL_MS = 100;
/** 单个流式运行在内存里保留的最大字符数（保留尾部），防止长运行无限增长。 */
export const HUB_STREAM_TEXT_MAX_CHARS = CLUB_STREAM_TEXT_MAX_CHARS;
/** 未打开房间在内存里最多保留的最新消息数；更早的消息打开房间后可向上翻页重新拉取。 */
export const HUB_INACTIVE_ROOM_MESSAGE_LIMIT = 300;
const pendingStreamFlushes = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * 裁剪时被移出内存、仍未读且 @ 了当前用户的最大消息序号。未读 @ 标记据此判断，
 * 不依赖裁剪后的消息；读到该序号后自动失效。
 */
const trimmedUnreadMentionSeqByRoom = new Map<string, number>();

function syncActiveStreamRoomIds() {
  const next = syncClubHubActiveStreamRoomIds(
    cachedActiveStreamRoomIds,
    streamsMap,
    EMPTY_ACTIVE_STREAM_ROOMS,
  );
  if (!next) return;
  cachedActiveStreamRoomIds = next;
  for (const listener of activeStreamRoomListeners) listener();
}

function rebuildOutboxMetaCache() {
  if (outboxEntries.length === 0) {
    cachedOutboxMeta = EMPTY_OUTBOX_META;
    return;
  }
  const next = new Map<string, HubOutboxRuntimeMeta>();
  for (const entry of outboxEntries) {
    if (entry.needsManualRetry) continue;
    const slot = outboxSlots.get(entry.clientMsgId);
    if (!slot) continue;
    next.set(entry.clientMsgId, {
      phase: slot.phase,
      everSent: entry.everSent,
      sentAtMs: slot.sentAtMs,
    });
  }
  cachedOutboxMeta = next.size === 0 ? EMPTY_OUTBOX_META : next;
}

function rebuildHealthCache() {
  const hasSession = activeSession !== null || connectionState.userId !== null;
  if (
    cachedHealth.status === connectionState.status &&
    cachedHealth.hasSession === hasSession &&
    cachedHealth.networkOffline === networkOffline &&
    cachedHealth.probingSlow === probingSlow &&
    cachedHealth.outboxMeta === cachedOutboxMeta
  ) {
    return;
  }
  cachedHealth = {
    status: connectionState.status,
    hasSession,
    networkOffline,
    probingSlow,
    outboxMeta: cachedOutboxMeta,
  };
}

function clearSlowProbeTimers() {
  if (slowProbeTimer !== null) {
    clearTimeout(slowProbeTimer);
    slowProbeTimer = null;
  }
  if (slowSendProbeTimer !== null) {
    clearTimeout(slowSendProbeTimer);
    slowSendProbeTimer = null;
  }
}

function setProbingSlow(next: boolean): boolean {
  if (probingSlow === next) return false;
  probingSlow = next;
  rebuildHealthCache();
  return true;
}

function cleanupDisconnectedTransientState() {
  const hadStreams = streamsMap.size > 0;
  cancelAllStreamFlushes();
  streamsMap.clear();
  cachedStreamLists.clear();
  syncActiveStreamRoomIds();
  if (hadStreams) emitAllStreamChanges();
  clearSlowProbeTimers();
  setProbingSlow(false);
  requeueInFlightOutboxOnDisconnect();
  // 断线时在途的已读帧作废，待确认进度保留到重连后补发。
  roomReads.resetInFlight();
}

function emitChange() {
  rebuildHealthCache();
  for (const listener of listeners) listener();
}

function emitStreamChange(roomId: string) {
  const roomListeners = streamListenersByRoom.get(roomId);
  if (!roomListeners) return;
  for (const listener of roomListeners) listener();
}

function emitAllStreamChanges() {
  for (const roomListeners of streamListenersByRoom.values()) {
    for (const listener of roomListeners) listener();
  }
}

function isSameSession(left: ClubAccountSession | null, right: ClubAccountSession | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.hubUrl === right.hubUrl && left.token === right.token && left.user.id === right.user.id
  );
}

function isGenerationCurrent(generation: number, session: ClubAccountSession): boolean {
  if (generation !== sessionGeneration) return false;
  const current = activeSession ?? getCurrentClubSession();
  return isSameSession(current, session);
}

export { hubMessageText };

function assigneeOwner(room: HubRoom): { assigneeOwnerUserId?: string } {
  const owner = room.assigneeAgentId
    ? agentsById.get(room.assigneeAgentId)?.ownerUserId
    : undefined;
  return owner ? { assigneeOwnerUserId: owner } : {};
}

function memberAgentOwners(
  room: HubRoom,
  members: ReadonlyArray<HubRoomMember>,
): { memberAgentOwnerUserIds?: string[] } {
  if (room.kind !== "task") return {};
  const owners = new Set<string>();
  for (const member of members) {
    if (member.actorKind !== "agent") continue;
    const owner = agentsById.get(member.actorId)?.ownerUserId;
    if (owner) owners.add(owner);
  }
  return owners.size > 0 ? { memberAgentOwnerUserIds: [...owners].sort() } : {};
}

function actorFor(actorKind: "user" | "agent", actorId: string): HubUser | HubAgent | null {
  return actorKind === "user"
    ? (usersById.get(actorId) ?? null)
    : (agentsById.get(actorId) ?? null);
}

function actorNameFor(actorKind: "user" | "agent" | "system", actorId: string): string {
  if (actorKind === "system")
    return m(msg("System", { $context: "sender name of system messages" }));
  return actorFor(actorKind, actorId)?.name ?? actorId;
}

function roomIndicatorsEqual(
  left: ReadonlyMap<string, HubRoomIndicator>,
  right: ReadonlyMap<string, HubRoomIndicator>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [roomId, value] of left) {
    const other = right.get(roomId);
    if (
      !other ||
      other.hasUnreadMention !== value.hasUnreadMention ||
      other.hasPendingApproval !== value.hasPendingApproval
    ) {
      return false;
    }
  }
  return true;
}

function commitRoomIndicators(next: Map<string, HubRoomIndicator>) {
  const candidate = next.size === 0 ? EMPTY_ROOM_INDICATORS : next;
  if (!roomIndicatorsEqual(cachedRoomIndicators, candidate)) {
    cachedRoomIndicators = candidate;
  }
}

function computeRoomIndicator(
  roomId: string,
  currentUserId: string,
  lastReadSeq: number,
  messages: readonly HubLocalMessage[],
): HubRoomIndicator | null {
  const trimmedMentionSeq = trimmedUnreadMentionSeqByRoom.get(roomId);
  if (trimmedMentionSeq !== undefined && trimmedMentionSeq <= lastReadSeq) {
    trimmedUnreadMentionSeqByRoom.delete(roomId);
  }
  const hasUnreadMention =
    (trimmedMentionSeq !== undefined && trimmedMentionSeq > lastReadSeq) ||
    hasUnreadClubMentionInSortedMessages(currentUserId, lastReadSeq, messages);
  const hasPendingApproval = (roomApprovalsMap.get(roomId) ?? []).some(
    (approval) => approval.status === "pending" && approval.ownerUserId === currentUserId,
  );
  return hasUnreadMention || hasPendingApproval ? { hasUnreadMention, hasPendingApproval } : null;
}

function roomLastReadSeq(roomId: string, currentUserId: string | null): number {
  const selfMember = currentUserId
    ? (roomMembersMap.get(roomId) ?? []).find(
        (member) => member.actorKind === "user" && member.actorId === currentUserId,
      )
    : undefined;
  const pendingRead = roomReads.pending(roomId) ?? 0;
  return Math.max(selfMember?.lastReadSeq ?? 0, pendingRead);
}

/** 全量重算所有房间角标（不重建列表）；摘要缓存不可用时的兜底。 */
function rebuildAllRoomIndicators(currentUserId: string | null) {
  if (!currentUserId) {
    commitRoomIndicators(new Map());
    return;
  }
  const next = new Map<string, HubRoomIndicator>();
  for (const room of roomMap.values()) {
    const indicator = computeRoomIndicator(
      room.id,
      currentUserId,
      roomLastReadSeq(room.id, currentUserId),
      roomMessagesMap.get(room.id) ?? [],
    );
    if (indicator) next.set(room.id, indicator);
  }
  commitRoomIndicators(next);
}

/**
 * 审批变化只影响所在房间的角标：只重算这些房间（以及待刷新房间）的指示，不重建列表。
 * 结果与全量重算所有房间角标一致。
 */
function refreshRoomIndicators(roomIds: Iterable<string>) {
  const currentUserId = currentSummaryUserId();
  if (!currentUserId || currentUserId !== roomSummaryCacheUserId) {
    rebuildAllRoomIndicators(currentUserId);
    return;
  }
  const changed = new Map<string, HubRoomIndicator | null>();
  for (const roomId of new Set([...roomIds, ...staleSummaryRoomIds])) {
    const entry = roomSummaryCache.get(roomId);
    if (!entry) continue;
    const indicator = computeRoomIndicator(
      roomId,
      currentUserId,
      roomLastReadSeq(roomId, currentUserId),
      roomMessagesMap.get(roomId) ?? [],
    );
    roomSummaryCache.set(roomId, { summary: entry.summary, indicator });
    changed.set(roomId, indicator);
  }
  applyIndicatorChanges(changed);
}

function indicatorEqual(left: HubRoomIndicator | undefined, right: HubRoomIndicator | null) {
  if (!left || !right) return !left && !right;
  return (
    left.hasUnreadMention === right.hasUnreadMention &&
    left.hasPendingApproval === right.hasPendingApproval
  );
}

function applyIndicatorChanges(changed: ReadonlyMap<string, HubRoomIndicator | null>) {
  let differs = false;
  for (const [roomId, indicator] of changed) {
    if (!indicatorEqual(cachedRoomIndicators.get(roomId), indicator)) {
      differs = true;
      break;
    }
  }
  if (!differs) return;
  const next = new Map(cachedRoomIndicators);
  for (const [roomId, indicator] of changed) {
    if (indicator) next.set(roomId, indicator);
    else next.delete(roomId);
  }
  commitRoomIndicators(next);
}

// 只重建待审批列表；房间角标由调用方通过 rebuildRoomsCache / refreshRoomIndicators 增量更新。
function rebuildPendingApprovalsCache() {
  const pending: HubAgentApproval[] = [];
  const all: HubAgentApproval[] = [];
  for (const approvals of roomApprovalsMap.values()) {
    for (const approval of approvals) {
      all.push(approval);
      if (approval.status === "pending") {
        pending.push(approval);
      }
    }
  }
  cachedPendingApprovals = pending.length === 0 ? EMPTY_APPROVALS : pending;
  cachedAllApprovals = all.length === 0 ? EMPTY_APPROVALS : all;
}

// 协议 4 的同步省略他人在任务房的继承成员行，读取时用父群成员补全。
function effectiveMembers(room: HubRoom): ReadonlyArray<HubRoomMember> {
  const own = roomMembersMap.get(room.id) ?? [];
  return room.kind === "task" && room.parentRoomId
    ? withInheritedTaskMembers(room, own, roomMembersMap.get(room.parentRoomId))
    : own;
}

// 父群成员变化会改变其任务房的成员列表。
function childTaskIds(roomIds: Iterable<string>): string[] {
  const groups = new Set([...roomIds].filter((id) => roomMap.get(id)?.kind === "group"));
  if (groups.size === 0) return [];
  const children: string[] = [];
  for (const room of roomMap.values()) {
    if (room.kind === "task" && room.parentRoomId && groups.has(room.parentRoomId)) {
      children.push(room.id);
    }
  }
  return children;
}

function rebuildRoomSnapshot(roomId: string) {
  const room = roomMap.get(roomId);
  if (!room) {
    cachedSnapshots.delete(roomId);
    return;
  }
  const members = effectiveMembers(room).map((member) => ({
    ...member,
    actor: actorFor(member.actorKind, member.actorId),
  }));
  const messages = roomMessagesMap.get(roomId) ?? [];
  const reactions = roomReactionsMap.get(roomId) ?? [];
  const approvals = roomApprovalsMap.get(roomId) ?? [];
  const memberKeys = new Set(members.map((member) => `${member.actorKind}:${member.actorId}`));
  const extraUsers = new Map<string, HubUser>();
  const extraAgents = new Map<string, HubAgent>();
  const collectExtraActor = (actorKind: "user" | "agent" | "system", actorId: string) => {
    if (actorKind === "system" || memberKeys.has(`${actorKind}:${actorId}`)) return;
    if (actorKind === "user") {
      const user = usersById.get(actorId);
      if (user) extraUsers.set(user.id, user);
    } else {
      const agent = agentsById.get(actorId);
      if (agent) extraAgents.set(agent.id, agent);
    }
  };
  if (room.ownerUserId) collectExtraActor("user", room.ownerUserId);
  for (const message of messages) {
    collectExtraActor(message.senderKind, message.senderId);
    for (const mention of message.mentions) {
      collectExtraActor(mention.actorKind, mention.actorId);
    }
  }
  for (const reaction of reactions) collectExtraActor(reaction.actorKind, reaction.actorId);
  for (const approval of approvals) {
    collectExtraActor("user", approval.requesterUserId);
    collectExtraActor("user", approval.ownerUserId);
    collectExtraActor("agent", approval.agentId);
  }
  const actors =
    extraUsers.size > 0 || extraAgents.size > 0
      ? { users: [...extraUsers.values()], agents: [...extraAgents.values()] }
      : undefined;
  cachedSnapshots.set(roomId, {
    room,
    members,
    ...(actors ? { actors } : {}),
    messages,
    reactions,
    approvals,
    hasMore: roomHasMoreMap.get(roomId) ?? false,
  });
}

function currentSummaryUserId(): string | null {
  return connectionState.userId ?? activeSession?.user.id ?? null;
}

function compareRoomSummaries(a: HubLocalRoomSummary, b: HubLocalRoomSummary): number {
  const aTime = a.lastMessage?.createdAt ?? a.updatedAt;
  const bTime = b.lastMessage?.createdAt ?? b.updatedAt;
  return bTime.localeCompare(aTime) || a.id.localeCompare(b.id);
}

function insertSortedSummary(list: HubLocalRoomSummary[], summary: HubLocalRoomSummary) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareRoomSummaries(list[mid]!, summary) <= 0) low = mid + 1;
    else high = mid;
  }
  list.splice(low, 0, summary);
}

/**
 * 重建房间列表摘要。传入 changedRoomIds 时只重算这些房间并就地重排；
 * 不传（同步全量、账号切换、成员名称/头像等影响多房间的变更）时全量重建。
 * 摘要依赖房间、自身成员、父群成员（任务房）、最后一条消息与发送人名称：
 * 父群成员变化时调用方须连同 childTaskIds 一起传入。
 */
function rebuildRoomsCache(changedRoomIds?: Iterable<string>) {
  const currentUserId = currentSummaryUserId();
  if (changedRoomIds === undefined || currentUserId !== roomSummaryCacheUserId) {
    rebuildAllRoomSummaries(currentUserId);
    return;
  }
  const changed = new Set([...changedRoomIds, ...staleSummaryRoomIds]);
  staleSummaryRoomIds.clear();
  if (changed.size === 0) return;
  const updated: HubLocalRoomSummary[] = [];
  const indicatorChanges = new Map<string, HubRoomIndicator | null>();
  for (const roomId of changed) {
    const room = roomMap.get(roomId);
    if (!room) {
      roomSummaryCache.delete(roomId);
      indicatorChanges.set(roomId, null);
      continue;
    }
    const entry = computeRoomSummaryEntry(room, currentUserId);
    roomSummaryCache.set(roomId, entry);
    updated.push(entry.summary);
    indicatorChanges.set(roomId, entry.indicator);
  }
  // 兜底：有房间未经本函数写入缓存时退回全量，保证列表与 roomMap 一致。
  if (roomSummaryCache.size !== roomMap.size) {
    rebuildAllRoomSummaries(currentUserId);
    return;
  }
  const list = cachedRooms.filter((summary) => !changed.has(summary.id));
  for (const summary of updated) insertSortedSummary(list, summary);
  cachedRooms = list.length === 0 ? EMPTY_ROOMS : list;
  applyIndicatorChanges(indicatorChanges);
}

function rebuildAllRoomSummaries(currentUserId: string | null) {
  roomSummaryCache.clear();
  staleSummaryRoomIds.clear();
  roomSummaryCacheUserId = currentUserId;
  const list: HubLocalRoomSummary[] = [];
  const nextIndicators = new Map<string, HubRoomIndicator>();
  for (const room of roomMap.values()) {
    const entry = computeRoomSummaryEntry(room, currentUserId);
    roomSummaryCache.set(room.id, entry);
    list.push(entry.summary);
    if (entry.indicator) nextIndicators.set(room.id, entry.indicator);
  }
  list.sort(compareRoomSummaries);
  cachedRooms = list.length === 0 ? EMPTY_ROOMS : list;
  commitRoomIndicators(nextIndicators);
}

function newestRoomMessage(
  loaded: HubLocalMessage | undefined,
  previewTail: HubMessage | undefined,
): HubLocalMessage | HubMessage | undefined {
  if (!previewTail || (loaded && (loaded.seq === null || loaded.seq >= previewTail.seq))) {
    return loaded;
  }
  return previewTail;
}

function computeRoomSummaryEntry(room: HubRoom, currentUserId: string | null): RoomSummaryEntry {
  const members = roomMembersMap.get(room.id) ?? [];
  const memberSummary = summarizeRoomMembers(
    room,
    members,
    room.parentRoomId ? roomMembersMap.get(room.parentRoomId) : undefined,
    9,
  );
  const lastReadSeq = roomLastReadSeq(room.id, currentUserId);
  const unreadCount = Math.max(0, room.lastSeq - lastReadSeq);
  const messages = roomMessagesMap.get(room.id) ?? [];
  const lastMsg = newestRoomMessage(messages.at(-1), roomPreviewTails.get(room.id));
  const indicator = currentUserId
    ? computeRoomIndicator(room.id, currentUserId, lastReadSeq, messages)
    : null;
  const previewMembers = memberSummary.preview.map((member) => {
    const actor = actorFor(member.actorKind, member.actorId);
    const ownerName =
      member.actorKind === "agent" && actor && "ownerUserId" in actor
        ? (usersById.get(actor.ownerUserId)?.name ?? null)
        : undefined;
    return {
      actorKind: member.actorKind,
      actorId: member.actorId,
      name: actor?.name ?? null,
      avatarUrl: actor?.avatarUrl ?? null,
      ...(ownerName !== undefined ? { ownerName } : {}),
    };
  });
  if (
    room.kind === "task" &&
    !previewMembers.some(
      (member) => member.actorKind === "user" && member.actorId === room.ownerUserId,
    )
  ) {
    const owner = usersById.get(room.ownerUserId);
    if (owner) {
      previewMembers.unshift({
        actorKind: "user",
        actorId: owner.id,
        name: owner.name,
        avatarUrl: owner.avatarUrl,
      });
      if (previewMembers.length > 9) previewMembers.pop();
    }
  }
  const summary: HubLocalRoomSummary = {
    ...room,
    lastReadSeq,
    unreadCount,
    memberCount: memberSummary.count,
    ...assigneeOwner(room),
    ...memberAgentOwners(room, members),
    ...(roomPrefsMap.get(room.id)?.muted ? { muted: true } : {}),
    ...(roomPrefsMap.get(room.id)?.hidden ? { hidden: true } : {}),
    members: previewMembers,
    lastMessage: lastMsg
      ? {
          text: clubHubMessagePreviewText(lastMsg, clubHubPreviewLabels(m)),
          senderName: actorNameFor(lastMsg.senderKind, lastMsg.senderId),
          createdAt: lastMsg.createdAt,
        }
      : null,
  };
  return { summary, indicator };
}

function rebuildStreamList(roomId: string) {
  cancelStreamFlush(roomId);
  const roomStreams = streamsMap.get(roomId);
  if (!roomStreams || roomStreams.size === 0) {
    streamsMap.delete(roomId);
    cachedStreamLists.delete(roomId);
    syncActiveStreamRoomIds();
    return;
  }
  const streams = selectClubHubDisplayStreams([...roomStreams.values()]);
  const previous = cachedStreamLists.get(roomId)?.rows;
  // Only text changes during normal streaming. Keep the timeline's row identities stable.
  const rows =
    previous &&
    previous.length === streams.length &&
    streams.every(
      (s, i) =>
        s.runId === previous[i]?.runId &&
        s.agentId === previous[i]?.agentId &&
        s.status === previous[i]?.status,
    )
      ? previous
      : streams.map(({ text: _text, ...row }) => row);
  cachedStreamLists.set(roomId, { rows, streams });
  syncActiveStreamRoomIds();
}

function pruneActiveAgent(roomId: string, agentId: string): boolean {
  const room = roomMap.get(roomId);
  if (!room || !room.activeAgentIds?.includes(agentId)) return false;
  roomMap.set(roomId, {
    ...room,
    activeAgentIds: room.activeAgentIds.filter((id) => id !== agentId),
  });
  return true;
}

// 合并规则与网页、桌面共用；与已有消息完全一致时返回原数组，调用方据此跳过重复通知。
function mergeMessagesBatch(
  existing: readonly HubLocalMessage[],
  incomingList: readonly HubLocalMessage[],
): HubLocalMessage[] {
  // History and reconnect can be the first confirmation if the upload response was lost.
  if (pendingMobileAttachmentUploads.size > 0) {
    for (const message of incomingList)
      reconcileCommittedMobileAttachmentUpload(message.roomId, message);
  }
  return mergeClubHubMessages(existing, incomingList) as HubLocalMessage[];
}

function mergeMessage(
  existing: readonly HubLocalMessage[],
  incoming: HubLocalMessage,
): HubLocalMessage[] {
  return mergeClubHubMessage(existing, incoming) as HubLocalMessage[];
}

// 返回是否改变了房间摘要用到的字段（名称、头像、Agent 归属），以决定是否需要全量重建列表。
function setUser(user: HubUser): boolean {
  const prev = usersById.get(user.id);
  usersById.set(user.id, user);
  if (prev?.name !== user.name) knownUserNames = undefined;
  return !prev || prev.name !== user.name || prev.avatarUrl !== user.avatarUrl;
}

function setAgent(agent: HubAgent): boolean {
  const prev = agentsById.get(agent.id);
  agentsById.set(agent.id, agent);
  return (
    !prev ||
    prev.name !== agent.name ||
    prev.avatarUrl !== agent.avatarUrl ||
    prev.ownerUserId !== agent.ownerUserId
  );
}

function upsertActors(actors: {
  readonly users: ReadonlyArray<HubUser>;
  readonly agents: ReadonlyArray<HubAgent>;
}): boolean {
  let changed = false;
  for (const user of actors.users) changed = setUser(user) || changed;
  for (const agent of actors.agents) changed = setAgent(agent) || changed;
  return changed;
}

/**
 * 未打开的房间只保留最新 HUB_INACTIVE_ROOM_MESSAGE_LIMIT 条已提交消息；裁掉更早消息时标记 hasMore，
 * 打开后向上翻页可重新拉取。只裁最旧的一端，连续游标（最新端）不受影响；未提交消息排在末尾不会被裁。
 * 被裁掉的未读 @ 当前用户消息记入 trimmedUnreadMentionSeqByRoom，未读 @ 标记不随裁剪消失。
 */
function capRoomMessages(roomId: string, messages: HubLocalMessage[]): HubLocalMessage[] {
  if (messages.length <= HUB_INACTIVE_ROOM_MESSAGE_LIMIT || activeRoomSubscribers.has(roomId)) {
    return messages;
  }
  const cut = messages.length - HUB_INACTIVE_ROOM_MESSAGE_LIMIT;
  const currentUserId = currentSummaryUserId();
  if (currentUserId) {
    const lastReadSeq = roomLastReadSeq(roomId, currentUserId);
    let trimmedMentionSeq = trimmedUnreadMentionSeqByRoom.get(roomId) ?? 0;
    for (let index = 0; index < cut; index += 1) {
      const message = messages[index]!;
      if (
        message.seq !== null &&
        message.seq > trimmedMentionSeq &&
        hasUnreadClubMention(currentUserId, lastReadSeq, [message])
      ) {
        trimmedMentionSeq = message.seq;
      }
    }
    if (trimmedMentionSeq > lastReadSeq) {
      trimmedUnreadMentionSeqByRoom.set(roomId, trimmedMentionSeq);
    }
  }
  roomHasMoreMap.set(roomId, true);
  return messages.slice(cut);
}

function setRoomMessages(roomId: string, messages: HubLocalMessage[]) {
  const capped = capRoomMessages(roomId, messages);
  roomMessagesMap.set(roomId, capped);
  if (reconcileCommittedOutbox(roomId, capped)) {
    flushOutbox(socket);
  }
}

function cancelStreamFlush(roomId: string) {
  const timer = pendingStreamFlushes.get(roomId);
  if (timer === undefined) return;
  clearTimeout(timer);
  pendingStreamFlushes.delete(roomId);
}

function cancelAllStreamFlushes() {
  for (const timer of pendingStreamFlushes.values()) clearTimeout(timer);
  pendingStreamFlushes.clear();
}

function flushRoomStream(roomId: string) {
  rebuildStreamList(roomId);
  emitStreamChange(roomId);
}

// 同一房间的连续增量在一个间隔内合并为一次列表重建与通知。
function scheduleRoomStreamFlush(roomId: string) {
  if (pendingStreamFlushes.has(roomId)) return;
  pendingStreamFlushes.set(
    roomId,
    setTimeout(() => {
      pendingStreamFlushes.delete(roomId);
      flushRoomStream(roomId);
    }, HUB_STREAM_FLUSH_INTERVAL_MS),
  );
}

function historyStart(roomId: string) {
  const self = currentSummaryUserId();
  return Math.max(
    1,
    roomMembersMap.get(roomId)?.find((m) => m.actorKind === "user" && m.actorId === self)
      ?.visibleFromSeq ?? 1,
  );
}

function upsertMembers(members: ReadonlyArray<HubRoomMember>, replaceRoomId?: string) {
  const byRoom = new Map<string, HubRoomMember[]>();
  if (replaceRoomId) byRoom.set(replaceRoomId, []);
  for (const member of members) {
    const bucket = byRoom.get(member.roomId) ?? [];
    bucket.push(member);
    byRoom.set(member.roomId, bucket);
  }
  for (const [roomId, list] of byRoom) {
    const existing = new Map(
      (roomMembersMap.get(roomId) ?? []).map((item) => [`${item.actorKind}:${item.actorId}`, item]),
    );
    for (const item of list) {
      const key = `${item.actorKind}:${item.actorId}`;
      const prev = existing.get(key);
      const floor = item.visibleFromSeq ?? 0;
      if (floor < (prev?.visibleFromSeq ?? 0)) continue;
      if (
        item.actorKind === "user" &&
        item.actorId === currentSummaryUserId() &&
        floor > (prev?.visibleFromSeq ?? 1)
      ) {
        roomPreviewTails.delete(roomId);
        roomMessagesMap.set(
          roomId,
          (roomMessagesMap.get(roomId) ?? []).filter((m) => m.seq === null || m.seq >= floor),
        );
        roomReactionsMap.set(
          roomId,
          (roomReactionsMap.get(roomId) ?? []).filter((r) => r.messageSeq >= floor),
        );
        roomApprovalsMap.set(
          roomId,
          (roomApprovalsMap.get(roomId) ?? []).filter((a) => a.requestSeq >= floor),
        );
        roomContiguousTipSeq.set(
          roomId,
          Math.max(roomContiguousTipSeq.get(roomId) ?? 0, floor - 1),
        );
        roomHasMoreMap.set(roomId, false);
      }
      existing.set(
        key,
        prev ? { ...item, lastReadSeq: Math.max(prev.lastReadSeq, item.lastReadSeq) } : item,
      );
    }
    if (replaceRoomId === roomId) {
      const present = new Set(list.map((item) => item.actorKind + ":" + item.actorId));
      for (const key of existing.keys()) if (!present.has(key)) existing.delete(key);
    }
    roomMembersMap.set(roomId, [...existing.values()]);
  }
}

let reconnectEpoch = 0;
const reconnectListeners = new Set<Listener>();

function emitReconnectEpochChange() {
  reconnectEpoch += 1;
  for (const listener of reconnectListeners) listener();
}

export function useClubHubReconnectEpoch(): number {
  return useSyncExternalStore(
    (listener) => {
      reconnectListeners.add(listener);
      return () => {
        reconnectListeners.delete(listener);
      };
    },
    () => reconnectEpoch,
    () => 0,
  );
}

type HubAttachmentMention = NonNullable<HubSendAttachmentMessageInput["mentions"]>[number];

interface PendingMobileAttachmentFile {
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly staged: MobileCachedAttachmentFile;
}

interface PendingMobileAttachmentUpload {
  readonly roomId: string;
  readonly clientMsgId: string;
  readonly text: string;
  readonly mentions: readonly HubAttachmentMention[];
  readonly replyToSeq: number | undefined;
  readonly files: readonly PendingMobileAttachmentFile[];
  readonly localPreviewReleases: (() => void)[];
  readonly localAttachmentIds: readonly string[];
  message: HubLocalMessage;
  prepared?: readonly PreparedMobileHubUploadFile[];
  inFlight: boolean;
  disposed: boolean;
}

const pendingMobileAttachmentUploads = new Map<string, PendingMobileAttachmentUpload>();

function pendingMobileAttachmentKey(roomId: string, clientMsgId: string): string {
  return `${roomId}:${clientMsgId}`;
}

function disposePendingMobileAttachmentUpload(entry: PendingMobileAttachmentUpload) {
  entry.disposed = true;
  while (entry.localPreviewReleases.length > 0) {
    entry.localPreviewReleases.pop()?.();
  }
  for (const localId of entry.localAttachmentIds) {
    mobileRoomImageCache.invalidate(mobileRoomImageCacheKey(entry.roomId, localId, "original"));
  }
  if (entry.prepared) {
    for (const item of entry.prepared) item.disposeThumbnail?.();
  }
  for (const item of entry.files) {
    item.staged.dispose();
  }
}

function clearPendingMobileAttachmentUploads() {
  for (const entry of pendingMobileAttachmentUploads.values()) {
    disposePendingMobileAttachmentUpload(entry);
  }
  pendingMobileAttachmentUploads.clear();
}

async function seedCommittedMobileAttachments(
  entry: PendingMobileAttachmentUpload,
  committed: HubLocalMessage,
): Promise<void> {
  const attachments = committed.attachments;
  if (!attachments || attachments.length === 0) return;
  const tasks: Promise<unknown>[] = [];
  for (const [index, attachment] of attachments.entries()) {
    if (!isClubHubImageAttachment(attachment)) continue;
    const source = entry.files[index];
    if (!source) continue;
    tasks.push(
      seedMobileRoomImageCache(entry.roomId, attachment.id, "original", () =>
        stageMobileAttachmentFile({
          uri: source.staged.uri,
          name: attachment.name,
          mimeType: attachment.mimeType,
        }),
      ).catch(() => undefined),
    );
    const prepared = entry.prepared?.[index];
    if (attachment.hasThumbnail && prepared?.thumbnailUri) {
      const thumbUri = prepared.thumbnailUri;
      tasks.push(
        seedMobileRoomImageCache(entry.roomId, attachment.id, "thumbnail", () =>
          stageMobileAttachmentFile({
            uri: thumbUri,
            name: `${attachment.id}.jpg`,
            mimeType: "image/jpeg",
          }),
        ).catch(() => undefined),
      );
    }
  }
  await Promise.all(tasks);
}

function reconcileCommittedMobileAttachmentUpload(roomId: string, committed: HubLocalMessage) {
  if (committed.state !== "committed" || !committed.clientMsgId) return;
  const key = pendingMobileAttachmentKey(roomId, committed.clientMsgId);
  const entry = pendingMobileAttachmentUploads.get(key);
  if (!entry || !matchesCommittedAttachmentUpload(committed, entry)) return;
  pendingMobileAttachmentUploads.delete(key);
  void seedCommittedMobileAttachments(entry, committed).finally(() =>
    disposePendingMobileAttachmentUpload(entry),
  );
}

function resetStore() {
  clearPendingMobileAttachmentUploads();
  clearMobileRoomAttachmentCaches();
  metadataCursor = null;
  outreachesById.clear();
  blockedOutreachAgentIds.clear();
  outreachBlockLoads.clear();
  outreachRevision += 1;
  custodyConfig = null;
  custodyLoaded = false;
  roomMap.clear();
  roomMembersMap.clear();
  usersById.clear();
  knownUserNames = undefined;
  agentsById.clear();
  roomMessagesMap.clear();
  roomPreviewTails.clear();
  roomPreviewTailTriedSeq.clear();
  roomReactionsMap.clear();
  roomPrefsMap.clear();
  roomApprovalsMap.clear();
  roomHasMoreMap.clear();
  streamsMap.clear();
  roomReads.clear();
  loadedHistoryRooms.clear();
  syncedDirectories.clear();
  roomRefreshErrors.clear();
  roomContiguousTipSeq.clear();
  legacyFullSyncCursors.clear();
  for (const entry of inFlightRoomRefreshes.values()) entry.controller?.abort();
  inFlightRoomRefreshes.clear();
  cancelAllStreamFlushes();
  trimmedUnreadMentionSeqByRoom.clear();
  roomSummaryCache.clear();
  staleSummaryRoomIds.clear();
  roomSummaryCacheUserId = null;
  clearAllOutboxTimers();
  outboxEntries.length = 0;
  outboxSlots.clear();
  rebuildOutboxMetaCache();
  initialSyncReady = false;
  outboxHydrated = false;
  clearSlowProbeTimers();
  probingSlow = false;
  cachedRooms = EMPTY_ROOMS;
  cachedPendingApprovals = EMPTY_APPROVALS;
  cachedRoomIndicators = EMPTY_ROOM_INDICATORS;
  cachedSnapshots.clear();
  cachedStreamLists.clear();
  syncActiveStreamRoomIds();
  emitAllStreamChanges();
}

function buildHubApiUrl(session: Pick<ClubAccountSession, "hubUrl">, path: string): string {
  const base = session.hubUrl.replace(/\/+$/, "");
  return `${base}/api/hub/${path.replace(/^\/+/, "")}`;
}

function buildHubWsUrl(session: Pick<ClubAccountSession, "hubUrl" | "token">): string {
  const normalized = session.hubUrl.endsWith("/") ? session.hubUrl : `${session.hubUrl}/`;
  const url = new URL("ws/client", normalized);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", session.token);
  return url.toString();
}

interface HubHttpResult<T> {
  readonly data: T;
  readonly session: ClubAccountSession;
  readonly generation: number;
}

async function hubHttpResponse(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
  allowStatuses?: readonly number[],
) {
  const session = activeSession ?? getCurrentClubSession();
  if (!session) throw new Error(m(msg("Sign in to your Club account first.")));
  const generation = sessionGeneration;
  const form = body instanceof FormData ? body : null;
  const resolvedMethod = body === undefined && method === "POST" ? "GET" : method;
  const response = await fetch(buildHubApiUrl(session, path), {
    method: resolvedMethod,
    headers: {
      authorization: `Bearer ${session.token}`,
      accept: "application/json",
      ...(body === undefined || form ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: form ?? JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 401) {
    if (isGenerationCurrent(generation, session)) {
      await expireClubSession(session);
    }
    const error = new Error(m(msg("Your Club sign-in has expired. Sign in again.")));
    Object.assign(error, { status: 401 });
    throw error;
  }
  if (!response.ok && !allowStatuses?.includes(response.status)) {
    throw await clubHubResponseError(response, m);
  }
  return { response, session, generation };
}

async function hubHttpRequestWithContext<T>(
  path: string,
  decode: (data: unknown) => T,
  body?: unknown,
  signal?: AbortSignal,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
): Promise<HubHttpResult<T>> {
  const { response, session, generation } = await hubHttpResponse(path, body, signal, method);
  return { data: decode(await response.json()), session, generation };
}

async function hubHttpRequest<T>(
  path: string,
  decode: (data: unknown) => T,
  body?: unknown,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
): Promise<T> {
  const result = await hubHttpRequestWithContext(path, decode, body, undefined, method);
  return result.data;
}

function buildRoomCursors(): Record<string, number | null> {
  const { cursors } = buildClubHubRoomCursors(
    [...roomMap.values()].filter((room) => !legacyFullSyncCursors.has(room.id)),
    (room) =>
      loadedHistoryRooms.has(room.id) ? (roomContiguousTipSeq.get(room.id) ?? 0) : room.lastSeq,
  );
  for (const [roomId, cursor] of legacyFullSyncCursors) {
    if (roomMap.has(roomId)) cursors[roomId] = cursor;
  }
  return cursors;
}

function sendSyncHello(ws: WebSocket) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      type: "sync.hello",
      protocolVersion: CLUB_HUB_SYNC_PROTOCOL_VERSION,
      features: ["roomPrefs", "agentDm"],
      syncMode: "directory",
      metadataCursor,
      roomCursors: buildRoomCursors(),
    }),
  );
}

function flushPendingRoomReads(ws: WebSocket) {
  if (ws.readyState !== WebSocket.OPEN) return;
  for (const [roomId, lastReadSeq] of roomReads.takeAll()) {
    ws.send(JSON.stringify({ type: "room.read", roomId, lastReadSeq }));
  }
}

function serializeOutboxMutation<A>(mutation: () => Promise<A>): Promise<A> {
  const result = outboxMutationQueue.then(mutation, mutation);
  outboxMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function clearSlotTimer(clientMsgId: string) {
  const slot = outboxSlots.get(clientMsgId);
  if (slot && slot.timer !== null) {
    clearTimeout(slot.timer);
    slot.timer = null;
  }
}

function clearAllOutboxTimers() {
  for (const slot of outboxSlots.values()) {
    if (slot.timer !== null) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }
}

function findOutboxEntryIndex(roomId: string, clientMsgId: string): number {
  return outboxEntries.findIndex(
    (entry) => entry.roomId === roomId && entry.clientMsgId === clientMsgId,
  );
}

/** 仅在收到明确服务端终态（已落库/永久拒收）或用户确认删除后，移除持久化记录。 */
function removeOutboxEntry(
  roomId: string,
  clientMsgId: string,
  options?: { readonly persistRemoval?: boolean },
): HubOutboxEntry | null {
  clearSlotTimer(clientMsgId);
  const index = findOutboxEntryIndex(roomId, clientMsgId);
  if (index === -1) return null;
  const [removed] = outboxEntries.splice(index, 1);
  outboxSlots.delete(clientMsgId);
  rebuildOutboxMetaCache();
  if (options?.persistRemoval !== false && removed) {
    void serializeOutboxMutation(() =>
      outboxStorage
        .remove({
          hubUrl: removed.hubUrl,
          userId: removed.userId,
          clientMsgId: removed.clientMsgId,
        })
        .catch(() => {}),
    );
  }
  return removed ?? null;
}

/** 仅复位已发出的 in_flight 回队首；preparing（写盘中）与 canceling（删盘中）保持占槽，避免重连绕过。 */
function requeueInFlightOutboxOnDisconnect() {
  let changed = false;
  for (const [clientMsgId, slot] of outboxSlots) {
    if (slot.phase === "in_flight") {
      clearSlotTimer(clientMsgId);
      slot.phase = "queued";
      changed = true;
    }
  }
  if (changed) {
    rebuildOutboxMetaCache();
  }
}

function reconcileCommittedOutbox(roomId: string, messages: readonly HubLocalMessage[]): boolean {
  if (outboxEntries.length === 0) return false;
  let removedAny = false;
  for (let index = outboxEntries.length - 1; index >= 0; index -= 1) {
    const entry = outboxEntries[index]!;
    if (entry.roomId !== roomId) continue;
    const committed = messages.some(
      (item) => item.clientMsgId === entry.clientMsgId && item.state === "committed",
    );
    if (!committed) continue;
    clearSlotTimer(entry.clientMsgId);
    outboxEntries.splice(index, 1);
    outboxSlots.delete(entry.clientMsgId);
    removedAny = true;
    void serializeOutboxMutation(() =>
      outboxStorage
        .remove({
          hubUrl: entry.hubUrl,
          userId: entry.userId,
          clientMsgId: entry.clientMsgId,
        })
        .catch(() => {}),
    );
  }
  if (removedAny) {
    rebuildOutboxMetaCache();
  }
  return removedAny;
}

function hasInFlightOutboxMessages(): boolean {
  for (const slot of outboxSlots.values()) {
    if (slot.phase === "in_flight") return true;
  }
  return false;
}

function scheduleSlowSendProbe(ws: WebSocket, session: ClubAccountSession, generation: number) {
  if (slowSendProbeTimer !== null) return;
  const frameSeqAtSend = inboundFrameSeq;
  slowSendProbeTimer = setTimeout(() => {
    slowSendProbeTimer = null;
    if (
      socket !== ws ||
      ws.readyState !== WebSocket.OPEN ||
      !isGenerationCurrent(generation, session) ||
      !hasInFlightOutboxMessages() ||
      inboundFrameSeq !== frameSeqAtSend
    ) {
      return;
    }
    const changed = setProbingSlow(true);
    if (changed) emitChange();
    try {
      ws.send(JSON.stringify({ type: "ping" }));
      armPongWatchdog(ws, session, generation, HUB_FOREGROUND_PONG_TIMEOUT_MS);
    } catch {
      cleanupDisconnectedTransientState();
      retryDelayMs = 500;
      connectSocket(session, generation);
    }
  }, HUB_SEND_SLOW_PROBE_DELAY_MS);
}

/** 将结果未知或临时失败的消息转为待手动重试：必须先确认磁盘落盘成功才切 UI 为 failed，避免界面与重启行为不一致。 */
function parkOutboxForManualRetry(
  session: ClubAccountSession,
  generation: number,
  roomId: string,
  clientMsgId: string,
  errorMessage: string,
) {
  const index = findOutboxEntryIndex(roomId, clientMsgId);
  const slot = outboxSlots.get(clientMsgId);
  if (index === -1 || !slot) return;
  clearSlotTimer(clientMsgId);
  const currentEntry = outboxEntries[index]!;
  const updatedEntry: HubOutboxEntry = {
    ...currentEntry,
    needsManualRetry: true,
    lastError: errorMessage,
  };
  slot.phase = "preparing";
  slot.sentAtMs = null;
  rebuildOutboxMetaCache();
  const finishWrite = (saved: boolean) => {
    if (!isGenerationCurrent(generation, session)) return;
    const liveIndex = findOutboxEntryIndex(roomId, clientMsgId);
    if (liveIndex === -1 || outboxSlots.get(clientMsgId) !== slot || slot.phase !== "preparing")
      return;
    if (saved) outboxEntries[liveIndex] = updatedEntry;
    slot.phase = "queued";
    rebuildOutboxMetaCache();
    const currentMessages = roomMessagesMap.get(roomId) ?? [];
    const existing = currentMessages.find((item) => item.clientMsgId === clientMsgId);
    if (existing && existing.state !== "committed") {
      // 写盘失败时仍需自动重试，不能向用户显示为已停止发送。
      roomMessagesMap.set(
        roomId,
        mergeMessage(currentMessages, {
          ...existing,
          state: saved ? "failed" : "pending",
          error: saved
            ? errorMessage
            : m(msg("Delivery not confirmed · Waiting to retry automatically")),
        }),
      );
      rebuildRoomSnapshot(roomId);
      rebuildRoomsCache([roomId]);
    }
    emitChange();
    if (saved) flushOutbox(socket);
  };
  void serializeOutboxMutation(() => outboxStorage.write(updatedEntry)).then(
    () => finishWrite(true),
    () => finishWrite(false),
  );
}

/** 直接向服务端查询最新消息核实回执（带有限超时且绝不走本地缓存短路）；只作用于匹配的 attemptId，防止旧核对误伤新一轮发送。 */
function armInFlightAckWatchdog(
  ws: WebSocket,
  session: ClubAccountSession,
  generation: number,
  roomId: string,
  clientMsgId: string,
  attemptId: number,
) {
  clearSlotTimer(clientMsgId);
  const slot = outboxSlots.get(clientMsgId);
  if (!slot) return;
  slot.timer = setTimeout(() => {
    slot.timer = null;
    if (
      socket !== ws ||
      ws.readyState !== WebSocket.OPEN ||
      !isGenerationCurrent(generation, session) ||
      slot.phase !== "in_flight" ||
      slot.attemptId !== attemptId
    ) {
      return;
    }
    const controller = new AbortController();
    let verifyTimer: ReturnType<typeof setTimeout> | null = null;
    const verifyRequest = Promise.race([
      hubHttpRequestWithContext(
        clubHubPaths.roomMessages(roomId, { limit: 30 }),
        clubHubDecoders.roomMessages,
        undefined,
        controller.signal,
        "GET",
      ),
      new Promise<never>((_resolve, reject) => {
        verifyTimer = setTimeout(() => {
          controller.abort();
          reject(new Error("ack verify timeout"));
        }, HUB_ACK_VERIFY_TIMEOUT_MS);
      }),
    ]).finally(() => {
      if (verifyTimer !== null) {
        clearTimeout(verifyTimer);
        verifyTimer = null;
      }
    });
    void verifyRequest
      .then((result) => {
        if (!isGenerationCurrent(result.generation, result.session)) return;
        if (result.data.actors) upsertActors(result.data.actors);
        const committedMatch = result.data.messages.find(
          (item) => item.clientMsgId === clientMsgId,
        );
        if (committedMatch) {
          const current = roomMessagesMap.get(roomId) ?? [];
          setRoomMessages(roomId, mergeMessage(current, { ...committedMatch, state: "committed" }));
          const room = roomMap.get(roomId);
          if (room && committedMatch.seq > room.lastSeq) {
            roomMap.set(roomId, {
              ...room,
              lastSeq: committedMatch.seq,
              updatedAt: committedMatch.createdAt,
            });
          }
          rebuildRoomSnapshot(roomId);
          rebuildRoomsCache([roomId]);
          emitChange();
          flushOutbox(socket);
          return;
        }
        // 严格核对 attemptId，防止旧连接的核对结果覆盖重连后的新一轮发送。
        const liveSlot = outboxSlots.get(clientMsgId);
        if (!liveSlot || liveSlot.phase !== "in_flight" || liveSlot.attemptId !== attemptId) return;
        parkOutboxForManualRetry(
          session,
          generation,
          roomId,
          clientMsgId,
          m(msg("Delivery not confirmed. Tap to retry.")),
        );
      })
      .catch(() => {
        if (!isGenerationCurrent(generation, session)) return;
        const liveSlot = outboxSlots.get(clientMsgId);
        if (!liveSlot || liveSlot.phase !== "in_flight" || liveSlot.attemptId !== attemptId) return;
        parkOutboxForManualRetry(
          session,
          generation,
          roomId,
          clientMsgId,
          m(msg("Delivery not confirmed. Tap to retry.")),
        );
      });
  }, HUB_MESSAGE_ACK_TIMEOUT_MS);
}

function sendInFlightEntry(
  ws: WebSocket,
  session: ClubAccountSession,
  generation: number,
  entry: HubOutboxEntry,
  slot: OutboxSlot,
  payload: string,
) {
  const attemptId = ++outboxAttemptSeq;
  slot.phase = "in_flight";
  slot.attemptId = attemptId;
  slot.sentAtMs = slot.sentAtMs ?? Date.now();
  const currentMessages = roomMessagesMap.get(entry.roomId) ?? [];
  const existing = currentMessages.find((item) => item.clientMsgId === entry.clientMsgId);
  if (existing && existing.state === "pending" && existing.error !== undefined) {
    roomMessagesMap.set(
      entry.roomId,
      mergeMessage(currentMessages, { ...existing, error: undefined }),
    );
    rebuildRoomSnapshot(entry.roomId);
  }
  rebuildOutboxMetaCache();
  emitChange();
  try {
    ws.send(payload);
    armInFlightAckWatchdog(ws, session, generation, entry.roomId, entry.clientMsgId, attemptId);
    scheduleSlowSendProbe(ws, session, generation);
  } catch {
    requeueInFlightOutboxOnDisconnect();
  }
}

/** 每个房间同时只处理队首 1 条自动消息（含写盘、在途、重试、取消），严格保序且不同房间互不阻塞。 */
function flushOutbox(ws: WebSocket | null) {
  if (
    !ws ||
    ws.readyState !== WebSocket.OPEN ||
    !initialSyncReady ||
    !outboxHydrated ||
    !activeSession
  ) {
    return;
  }
  const session = activeSession;
  const generation = sessionGeneration;
  const roomsBusy = new Set<string>();
  const failedRooms = new Set<string>();
  let stateChanged = false;

  for (let index = 0; index < outboxEntries.length; index += 1) {
    const entry = outboxEntries[index]!;
    if (entry.needsManualRetry) continue;
    if (roomsBusy.has(entry.roomId)) continue;

    const slot = outboxSlots.get(entry.clientMsgId);
    if (!slot) continue;

    // 规则 2：队首正处于 preparing / in_flight / canceling / retrying 时，整房暂停推进，绝不跳过发后续消息。
    if (slot.phase !== "queued") {
      roomsBusy.add(entry.roomId);
      continue;
    }

    const roomMessages = roomMessagesMap.get(entry.roomId) ?? [];
    if (
      roomMessages.some(
        (item) => item.clientMsgId === entry.clientMsgId && item.state === "committed",
      )
    ) {
      removeOutboxEntry(entry.roomId, entry.clientMsgId);
      index -= 1;
      stateChanged = true;
      continue;
    }

    const payload = JSON.stringify({
      type: "msg.send",
      clientMsgId: entry.clientMsgId,
      roomId: entry.roomId,
      msgType: entry.msgType,
      body: entry.body,
      ...(entry.replyToSeq !== null ? { replyToSeq: entry.replyToSeq } : {}),
      ...(entry.mentions.length > 0 ? { mentions: entry.mentions } : {}),
    });
    if (new TextEncoder().encode(payload).byteLength > HUB_CLIENT_FRAME_MAX_BYTES) {
      removeOutboxEntry(entry.roomId, entry.clientMsgId);
      index -= 1;
      const existing = roomMessages.find((item) => item.clientMsgId === entry.clientMsgId);
      if (existing) {
        roomMessagesMap.set(
          entry.roomId,
          mergeMessage(roomMessages, {
            ...existing,
            state: "failed",
            error: m(msg("The message is too large")),
          }),
        );
        failedRooms.add(entry.roomId);
      }
      stateChanged = true;
      continue;
    }

    roomsBusy.add(entry.roomId);
    if (!entry.everSent) {
      // 规则 1+2：先占槽为 preparing，仅在磁盘确认写入 everSent=true 后才更新内存标记并写入 socket。
      slot.phase = "preparing";
      stateChanged = true;
      const persistedEntry: HubOutboxEntry = { ...entry, everSent: true };
      void serializeOutboxMutation(() => outboxStorage.write(persistedEntry)).then(
        () => {
          if (!isGenerationCurrent(generation, session)) return;
          const liveIndex = findOutboxEntryIndex(entry.roomId, entry.clientMsgId);
          const liveSlot = outboxSlots.get(entry.clientMsgId);
          if (liveIndex === -1 || liveSlot !== slot || liveSlot.phase !== "preparing") return;
          outboxEntries[liveIndex] = persistedEntry;
          if (socket === ws && ws.readyState === WebSocket.OPEN && initialSyncReady) {
            sendInFlightEntry(ws, session, generation, persistedEntry, liveSlot, payload);
          } else {
            // 写盘期间连接断开或已换新连接：磁盘已安全落盘 everSent=true，回 queued 交由新连接补发。
            liveSlot.phase = "queued";
            rebuildOutboxMetaCache();
            emitChange();
            flushOutbox(socket);
          }
        },
        () => {
          if (!isGenerationCurrent(generation, session)) return;
          const liveSlot = outboxSlots.get(entry.clientMsgId);
          if (liveSlot !== slot || liveSlot.phase !== "preparing") return;
          // 写盘失败：entry.everSent 始终为 false 且从未写入 socket，安全退回 queued。
          liveSlot.phase = "queued";
          rebuildOutboxMetaCache();
          emitChange();
        },
      );
    } else {
      sendInFlightEntry(ws, session, generation, entry, slot, payload);
    }
  }

  if (failedRooms.size > 0) {
    for (const roomId of failedRooms) rebuildRoomSnapshot(roomId);
    rebuildRoomsCache(failedRooms);
  }
  if (stateChanged) {
    rebuildOutboxMetaCache();
    emitChange();
  }
}

async function loadPersistedOutbox(session: ClubAccountSession, generation: number): Promise<void> {
  let persisted: ReadonlyArray<HubOutboxEntry> = [];
  try {
    persisted = await outboxStorage.load({
      hubUrl: session.hubUrl,
      userId: session.user.id,
    });
  } catch {
    persisted = [];
  }
  if (!isGenerationCurrent(generation, session)) return;
  const touchedRooms = new Set<string>();
  const recovered: HubOutboxEntry[] = [];
  for (const entry of persisted) {
    if (findOutboxEntryIndex(entry.roomId, entry.clientMsgId) !== -1) {
      continue;
    }
    const current = roomMessagesMap.get(entry.roomId) ?? [];
    if (
      current.some((item) => item.clientMsgId === entry.clientMsgId && item.state === "committed")
    ) {
      void serializeOutboxMutation(() =>
        outboxStorage
          .remove({
            hubUrl: entry.hubUrl,
            userId: entry.userId,
            clientMsgId: entry.clientMsgId,
          })
          .catch(() => {}),
      );
      continue;
    }
    recovered.push(entry);
    outboxSlots.set(entry.clientMsgId, {
      phase: "queued",
      sentAtMs:
        entry.everSent && !entry.needsManualRetry
          ? Date.parse(entry.createdAt) || Date.now()
          : null,
      attemptId: 0,
      transientRetried: false,
      timer: null,
    });
    if (!current.some((item) => item.clientMsgId === entry.clientMsgId)) {
      roomMessagesMap.set(
        entry.roomId,
        mergeMessage(current, optimisticMessageFromOutboxEntry(entry)),
      );
    }
    touchedRooms.add(entry.roomId);
  }
  if (recovered.length > 0) {
    // 磁盘旧消息严格排在本次会话新消息之前，避免恢复竞态导致乱序。
    outboxEntries.splice(0, 0, ...recovered);
    outboxEntries.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    rebuildOutboxMetaCache();
    for (const roomId of touchedRooms) rebuildRoomSnapshot(roomId);
    rebuildRoomsCache(touchedRooms);
    emitChange();
  }
  outboxHydrated = true;
  flushOutbox(socket);
}

function handleServerFrame(ws: WebSocket, raw: string) {
  let frame: HubServerFrame;
  try {
    frame = clubHubDecoders.serverFrame(raw);
  } catch {
    return;
  }

  switch (frame.type) {
    case "sync.delta": {
      roomFocus.syncReceived(frame);
      const preDeltaCursors = frame.hasMore ? buildRoomCursors() : null;
      metadataCursor = frame.metadataCursor;
      const actorsChanged = upsertActors(frame.actors);
      const touched = new Set<string>();
      applyClubHubRoomPrefsSnapshot(roomPrefsMap, frame.roomPrefs, touched);
      for (const room of frame.rooms) {
        roomMap.set(room.id, preferNewerHubRoom(roomMap.get(room.id), room));
        touched.add(room.id);
      }
      upsertMembers(frame.members);
      for (const removed of frame.removedMembers ?? []) {
        removeLocalMemberState(removed.roomId, removed.actorKind, removed.actorId);
        touched.add(removed.roomId);
      }
      for (const removedRoomId of frame.removedRoomIds ?? []) {
        for (const id of removeLocalRoomState(removedRoomId)) touched.add(id);
      }
      for (const member of frame.members) touched.add(member.roomId);
      for (const childId of childTaskIds(new Set(frame.members.map(({ roomId }) => roomId)))) {
        touched.add(childId);
      }
      const messagesByRoom = new Map<string, HubLocalMessage[]>();
      for (const message of frame.messages) {
        let bucket = messagesByRoom.get(message.roomId);
        if (!bucket) {
          bucket = [];
          messagesByRoom.set(message.roomId, bucket);
        }
        bucket.push({ ...message, state: "committed" });
        touched.add(message.roomId);
      }
      for (const [roomId, incoming] of messagesByRoom) {
        const current = roomMessagesMap.get(roomId) ?? [];
        const merged = mergeMessagesBatch(current, incoming);
        setRoomMessages(roomId, merged);
        let maxIncomingSeq = 0;
        for (const msg of incoming) {
          if (msg.seq !== null && msg.seq > maxIncomingSeq) maxIncomingSeq = msg.seq;
        }
        if (frame.hasMore && maxIncomingSeq > 0) {
          legacyFullSyncCursors.set(
            roomId,
            Math.max(legacyFullSyncCursors.get(roomId) ?? 0, maxIncomingSeq),
          );
        }
        if (loadedHistoryRooms.has(roomId)) {
          let tip = roomContiguousTipSeq.get(roomId) ?? 0;
          const seqSet = new Set(
            merged.map((msg) => msg.seq).filter((seq): seq is number => seq !== null),
          );
          while (seqSet.has(tip + 1)) tip += 1;
          roomContiguousTipSeq.set(roomId, tip);
        }
      }
      if (frame.hasMore && preDeltaCursors) {
        // 旧 Hub 忽略 directory 并分页返回全量消息时，未收到消息的房间保持旧游标，避免用目录 lastSeq 跳过后续页。
        for (const room of frame.rooms) {
          if (!messagesByRoom.has(room.id) && !legacyFullSyncCursors.has(room.id)) {
            legacyFullSyncCursors.set(room.id, preDeltaCursors[room.id] ?? null);
          }
        }
      } else if (!frame.hasMore) {
        legacyFullSyncCursors.clear();
      }
      if (frame.reactions) {
        // 同步帧带的是所列房间的全量表情：先清空，离线期间被撤掉的表情才不会残留（与桌面端一致）。
        for (const room of frame.rooms) {
          if (roomReactionsMap.delete(room.id)) touched.add(room.id);
        }
        const reactionsByRoom = new Map<string, HubMessageReaction[]>();
        for (const reaction of frame.reactions) {
          const list = reactionsByRoom.get(reaction.roomId);
          if (list) list.push(reaction);
          else reactionsByRoom.set(reaction.roomId, [reaction]);
          touched.add(reaction.roomId);
        }
        for (const [roomId, batch] of reactionsByRoom) {
          roomReactionsMap.set(
            roomId,
            mergeReactionsBatch(roomReactionsMap.get(roomId) ?? [], batch),
          );
        }
      }
      if (frame.approvals) {
        const approvalsByRoom = new Map<string, HubAgentApproval[]>();
        for (const approval of frame.approvals) {
          const list = approvalsByRoom.get(approval.roomId);
          if (list) list.push(approval);
          else approvalsByRoom.set(approval.roomId, [approval]);
          touched.add(approval.roomId);
        }
        for (const [roomId, batch] of approvalsByRoom) {
          roomApprovalsMap.set(
            roomId,
            mergeApprovalsBatch(roomApprovalsMap.get(roomId) ?? [], batch),
          );
        }
        rebuildPendingApprovalsCache();
      }
      const snapshotRooms = new Set<string>(touched);
      if (actorsChanged) {
        for (const cachedRoomId of cachedSnapshots.keys()) {
          snapshotRooms.add(cachedRoomId);
        }
      }
      for (const roomId of snapshotRooms) {
        const room = roomMap.get(roomId);
        const msgs = roomMessagesMap.get(roomId) ?? [];
        const firstSeq = msgs.find((m) => m.seq !== null)?.seq ?? null;
        if (room && firstSeq !== null && firstSeq > historyStart(roomId)) {
          roomHasMoreMap.set(roomId, true);
        }
        rebuildRoomSnapshot(roomId);
      }
      rebuildRoomsCache(actorsChanged ? undefined : touched);
      if (frame.hasMore) {
        sendSyncHello(ws);
      } else {
        void refreshStaleRoomPreviews();
        if (socket === ws && socketConnectedAt === null) {
          socketConnectedAt = Date.now();
        }
        if (socket === ws) {
          initialSyncReady = true;
        }
        if (connectionState.status !== "connected") {
          const { error: _cleared, ...rest } = connectionState;
          connectionState = { ...rest, status: "connected" };
          emitReconnectEpochChange();
        }
        flushPendingRoomReads(ws);
        // 目录就绪后，对当前已打开且尚未拉取或历史落后于最新 seq 的房间按需补拉最新页。
        for (const openRoomId of activeRoomSubscribers.keys()) {
          const room = roomMap.get(openRoomId);
          if (
            !room ||
            !loadedHistoryRooms.has(openRoomId) ||
            (roomContiguousTipSeq.get(openRoomId) ?? 0) < room.lastSeq
          ) {
            void refreshClubHubRoom(openRoomId, { preferSyncedDirectory: true }).catch(() => {});
          }
        }
        flushOutbox(ws);
      }
      emitChange();
      break;
    }
    case "msg.new": {
      const { message } = frame;
      if (message.seq < historyStart(message.roomId)) break;
      const actorsChanged = frame.actors ? upsertActors(frame.actors) : false;
      const current = roomMessagesMap.get(message.roomId) ?? [];
      const committedMessage: HubLocalMessage = { ...message, state: "committed" };
      reconcileCommittedMobileAttachmentUpload(message.roomId, committedMessage);
      const merged = mergeMessage(current, committedMessage);
      const previousRoom = roomMap.get(message.roomId);
      const isNewMessage = message.seq > (previousRoom?.lastSeq ?? 0);
      // 发送方 ack 之后还会收到同一条 msg.new：内容一致且房间无变化时不重建、不通知。
      if (!actorsChanged && merged === current && message.senderKind !== "agent" && !isNewMessage) {
        break;
      }
      setRoomMessages(message.roomId, merged);
      if (loadedHistoryRooms.has(message.roomId)) {
        const prevTip = roomContiguousTipSeq.get(message.roomId) ?? 0;
        if (message.seq === prevTip + 1) {
          roomContiguousTipSeq.set(message.roomId, message.seq);
        }
      }
      const room = previousRoom;
      let activeAgentPruned = false;
      if (room) {
        const seqAdvanced = message.seq > room.lastSeq;
        const shouldClearActive =
          message.senderKind === "agent" &&
          message.seq >= room.lastSeq &&
          room.activeAgentIds?.includes(message.senderId) === true;
        if (seqAdvanced || shouldClearActive) {
          roomMap.set(message.roomId, {
            ...room,
            ...(shouldClearActive && room.activeAgentIds
              ? { activeAgentIds: room.activeAgentIds.filter((id) => id !== message.senderId) }
              : {}),
            ...(seqAdvanced ? { lastSeq: message.seq, updatedAt: message.createdAt } : {}),
          });
          activeAgentPruned = shouldClearActive;
        }
      }
      if (message.senderKind === "agent") {
        if (clearClubHubAgentStreamsOnMessage(streamsMap, message.roomId, message.senderId)) {
          rebuildStreamList(message.roomId);
          emitStreamChange(message.roomId);
        }
        if (!activeAgentPruned) {
          pruneActiveAgent(message.roomId, message.senderId);
        }
      }
      rebuildRoomSnapshot(message.roomId);
      if (actorsChanged) {
        for (const cachedRoomId of cachedSnapshots.keys()) {
          if (cachedRoomId !== message.roomId) rebuildRoomSnapshot(cachedRoomId);
        }
      }
      rebuildRoomsCache(actorsChanged ? undefined : [message.roomId]);
      if (isNewMessage && connectionState.userId !== null && liveNotificationListeners.size > 0) {
        const senderAgent =
          message.senderKind === "agent" ? agentsById.get(message.senderId) : undefined;
        const senderName =
          message.senderKind === "agent"
            ? (senderAgent?.name ?? null)
            : message.senderKind === "user"
              ? (usersById.get(message.senderId)?.name ?? null)
              : null;
        const senderOwnerUserId = senderAgent?.ownerUserId ?? null;
        const body = message.body;
        const taskCardRoomId =
          message.msgType === "task_card" &&
          body &&
          typeof body === "object" &&
          !Array.isArray(body) &&
          "taskRoomId" in body &&
          typeof body.taskRoomId === "string"
            ? body.taskRoomId
            : null;
        const taskCardRoom =
          taskCardRoomId !== null ? (roomSummaryCache.get(taskCardRoomId)?.summary ?? null) : null;
        const taskCardParentTaskKey =
          taskCardRoom?.parentRoomId != null
            ? (roomMap.get(taskCardRoom.parentRoomId)?.taskKey ?? null)
            : null;
        emitLiveNotificationEvent({
          type: "message",
          userId: connectionState.userId,
          message: committedMessage,
          room: roomSummaryCache.get(message.roomId)?.summary ?? null,
          senderName,
          senderOwnerUserId,
          taskCardRoom,
          taskCardParentTaskKey,
        });
      }
      emitChange();
      break;
    }
    case "msg.ack": {
      const current = roomMessagesMap.get(frame.roomId) ?? [];
      const existing = current.find((item) => item.clientMsgId === frame.clientMsgId);
      if (existing) {
        const merged = mergeMessage(current, {
          ...existing,
          id: frame.messageId,
          seq: frame.seq,
          createdAt: frame.createdAt,
          state: "committed",
          error: undefined,
        });
        roomMessagesMap.set(frame.roomId, merged);
      }
      removeOutboxEntry(frame.roomId, frame.clientMsgId);
      if (loadedHistoryRooms.has(frame.roomId)) {
        const prevTip = roomContiguousTipSeq.get(frame.roomId) ?? 0;
        if (frame.seq === prevTip + 1) {
          roomContiguousTipSeq.set(frame.roomId, frame.seq);
        }
      }
      const room = roomMap.get(frame.roomId);
      if (room && frame.seq > room.lastSeq) {
        roomMap.set(frame.roomId, { ...room, lastSeq: frame.seq, updatedAt: frame.createdAt });
      }
      rebuildRoomSnapshot(frame.roomId);
      rebuildRoomsCache([frame.roomId]);
      emitChange();
      flushOutbox(ws);
      break;
    }
    case "room.updated":
    case "room.joined": {
      const previousRoom = roomMap.get(frame.room.id);
      const actorsChanged = upsertActors(frame.actors);
      roomMap.set(frame.room.id, frame.room);
      upsertMembers(frame.members);
      syncedDirectories.add(frame.room.id);
      if (frame.type === "room.joined") {
        if (frame.messages.length > 0) {
          const current = roomMessagesMap.get(frame.room.id) ?? [];
          setRoomMessages(
            frame.room.id,
            mergeMessagesBatch(
              current,
              frame.messages.map((msg) => ({ ...msg, state: "committed" as const })),
            ),
          );
        }
        if (frame.reactions) {
          for (const reaction of frame.reactions) {
            const current = roomReactionsMap.get(frame.room.id) ?? [];
            roomReactionsMap.set(
              frame.room.id,
              mergeReaction(current, { ...reaction, active: true }),
            );
          }
        }
        if (frame.approvals) {
          for (const approval of frame.approvals) {
            const current = roomApprovalsMap.get(frame.room.id) ?? [];
            roomApprovalsMap.set(frame.room.id, mergeApproval(current, approval));
          }
          rebuildPendingApprovalsCache();
        }
      }
      if (
        frame.type === "room.updated" &&
        frame.room.kind === "task" &&
        frame.room.taskStatus !== "open"
      ) {
        if (streamsMap.delete(frame.room.id)) {
          rebuildStreamList(frame.room.id);
          emitStreamChange(frame.room.id);
        }
      }
      rebuildRoomSnapshot(frame.room.id);
      const childIds = frame.members.length > 0 ? childTaskIds([frame.room.id]) : [];
      for (const childId of childIds) rebuildRoomSnapshot(childId);
      if (actorsChanged) {
        const rebuilt = new Set<string>([frame.room.id, ...childIds]);
        for (const cachedRoomId of cachedSnapshots.keys()) {
          if (!rebuilt.has(cachedRoomId)) rebuildRoomSnapshot(cachedRoomId);
        }
      }
      rebuildRoomsCache(actorsChanged ? undefined : [frame.room.id, ...childIds]);
      if (
        frame.type === "room.updated" &&
        connectionState.userId !== null &&
        previousRoom?.kind === "task" &&
        previousRoom.taskStatus === "open" &&
        frame.room.kind === "task" &&
        frame.room.taskStatus === "done" &&
        liveNotificationListeners.size > 0
      ) {
        const updatedSummary = roomSummaryCache.get(frame.room.id)?.summary;
        if (updatedSummary) {
          const parentTaskKey =
            updatedSummary.parentRoomId != null
              ? (roomMap.get(updatedSummary.parentRoomId)?.taskKey ?? null)
              : null;
          emitLiveNotificationEvent({
            type: "room-done",
            userId: connectionState.userId,
            room: updatedSummary,
            parentTaskKey,
          });
        }
      }
      emitChange();
      break;
    }
    case "room.memberRemoved": {
      removeLocalMemberState(frame.roomId, frame.actorKind, frame.actorId);
      const childIds = childTaskIds([frame.roomId]);
      for (const id of [frame.roomId, ...childIds]) rebuildRoomSnapshot(id);
      rebuildRoomsCache([frame.roomId, ...childIds]);
      emitChange();
      break;
    }
    case "room.left": {
      removeLocalRoomState(frame.roomId);
      rebuildPendingApprovalsCache();
      rebuildRoomsCache();
      emitChange();
      break;
    }
    case "room.prefs.updated": {
      roomPrefsMap.set(frame.prefs.roomId, frame.prefs);
      rebuildRoomsCache([frame.prefs.roomId]);
      emitChange();
      break;
    }
    case "outreach.updated": {
      storeOutreach(frame.outreach);
      emitChange();
      break;
    }
    case "custody.updated": {
      custodyConfig = frame.custody;
      custodyLoaded = true;
      emitChange();
      break;
    }
    case "memory.updated": {
      if (frame.scope === "owner") ownerMemoryRevision += 1;
      else bumpRoomMemoryRevision(frame.scopeId);
      emitChange();
      break;
    }
    case "memory.request.updated": {
      bumpRoomMemoryRevision(frame.roomId);
      if (frame.sourceRoomId !== frame.roomId) bumpRoomMemoryRevision(frame.sourceRoomId);
      emitChange();
      break;
    }
    case "room.read.ack": {
      // 在途期间又读到更新的位置时，回执后补发最新进度。
      if (roomReads.ack(frame.roomId, frame.lastReadSeq)) {
        const nextSeq = roomReads.take(frame.roomId);
        if (nextSeq !== null && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({ type: "room.read", roomId: frame.roomId, lastReadSeq: nextSeq }),
          );
        }
      }
      const currentUserId = connectionState.userId;
      if (currentUserId) {
        const members = roomMembersMap.get(frame.roomId);
        if (members) {
          let changed = false;
          const nextMembers = members.map((member) => {
            if (member.actorKind === "user" && member.actorId === currentUserId) {
              const nextSeq = Math.max(member.lastReadSeq, frame.lastReadSeq);
              if (nextSeq !== member.lastReadSeq) {
                changed = true;
                return { ...member, lastReadSeq: nextSeq };
              }
            }
            return member;
          });
          if (changed) {
            roomMembersMap.set(frame.roomId, nextMembers);
            rebuildRoomSnapshot(frame.roomId);
            rebuildRoomsCache([frame.roomId]);
            emitChange();
          }
        }
      }
      break;
    }
    case "reaction.updated": {
      const current = roomReactionsMap.get(frame.reaction.roomId) ?? [];
      roomReactionsMap.set(frame.reaction.roomId, mergeReaction(current, frame.reaction));
      rebuildRoomSnapshot(frame.reaction.roomId);
      emitChange();
      break;
    }
    case "approval.updated": {
      const current = roomApprovalsMap.get(frame.approval.roomId) ?? [];
      const previous = current.find((item) => item.id === frame.approval.id);
      roomApprovalsMap.set(frame.approval.roomId, mergeApproval(current, frame.approval));
      rebuildPendingApprovalsCache();
      refreshRoomIndicators([frame.approval.roomId]);
      rebuildRoomSnapshot(frame.approval.roomId);
      if (
        connectionState.userId !== null &&
        frame.approval.status === "pending" &&
        previous?.status !== "pending" &&
        liveNotificationListeners.size > 0
      ) {
        const targetRoomId = frame.approval.taskRoomId ?? frame.approval.roomId;
        const roomSummary =
          roomSummaryCache.get(targetRoomId)?.summary ??
          roomSummaryCache.get(frame.approval.roomId)?.summary ??
          null;
        emitLiveNotificationEvent({
          type: "approval",
          userId: connectionState.userId,
          approval: frame.approval,
          room: roomSummary,
        });
      }
      emitChange();
      break;
    }
    case "stream.delta": {
      const outcome = applyClubHubStreamDelta(streamsMap, frame, HUB_STREAM_TEXT_MAX_CHARS);
      if (outcome.kind === "done") {
        if (outcome.deleted) {
          flushRoomStream(frame.roomId);
        }
        if (!outcome.agentStillStreaming && pruneActiveAgent(frame.roomId, frame.agentId)) {
          rebuildRoomSnapshot(frame.roomId);
          rebuildRoomsCache([frame.roomId]);
          emitChange();
        }
        break;
      }
      // 新运行出现或状态变化立即展示；纯正文增量按间隔合并刷新。
      if (outcome.isNew || frame.snapshot === true || outcome.statusChanged) {
        flushRoomStream(frame.roomId);
      } else {
        scheduleRoomStreamFlush(frame.roomId);
      }
      break;
    }
    case "presence.update": {
      if (frame.actorKind === "agent") {
        const existing = agentsById.get(frame.actorId);
        if (existing && existing.status !== frame.status) {
          agentsById.set(frame.actorId, { ...existing, status: frame.status });
          let touchedAny = false;
          for (const roomId of cachedSnapshots.keys()) {
            const members = roomMembersMap.get(roomId);
            if (
              members?.some(
                (member) => member.actorKind === "agent" && member.actorId === frame.actorId,
              )
            ) {
              rebuildRoomSnapshot(roomId);
              touchedAny = true;
            }
          }
          if (touchedAny) emitChange();
        }
      }
      break;
    }
    case "error": {
      // 已读上报失败：放弃该房间的在途帧，避免后续已读一直等待回执。
      if (frame.roomId && !frame.requestId) roomReads.forget(frame.roomId);
      if (frame.roomId && frame.requestId) {
        const clientMsgId = frame.requestId;
        clearSlotTimer(clientMsgId);
        const isPermanent = PERMANENT_HUB_ERROR_CODES.has(frame.code);
        const slot = outboxSlots.get(clientMsgId);
        if (
          !isPermanent &&
          slot !== undefined &&
          slot.phase === "in_flight" &&
          !slot.transientRetried &&
          activeSession !== null
        ) {
          // 临时服务端错误（如 internal/rate_limited）保留持久化记录并自动退避重试一次。
          slot.transientRetried = true;
          slot.phase = "retrying";
          rebuildOutboxMetaCache();
          emitChange();
          const retrySession = activeSession;
          const retryGeneration = sessionGeneration;
          slot.timer = setTimeout(() => {
            slot.timer = null;
            if (isGenerationCurrent(retryGeneration, retrySession) && slot.phase === "retrying") {
              slot.phase = "queued";
              rebuildOutboxMetaCache();
              flushOutbox(socket);
            }
          }, HUB_TRANSIENT_ERROR_RETRY_DELAY_MS);
          break;
        }
        if (isPermanent) {
          removeOutboxEntry(frame.roomId, clientMsgId);
          const current = roomMessagesMap.get(frame.roomId) ?? [];
          const existing = current.find((item) => item.clientMsgId === clientMsgId);
          if (existing) {
            roomMessagesMap.set(
              frame.roomId,
              mergeMessage(current, { ...existing, state: "failed", error: frame.message }),
            );
            staleSummaryRoomIds.add(frame.roomId);
            rebuildRoomSnapshot(frame.roomId);
            emitChange();
          }
        } else if (activeSession !== null) {
          // 非永久错误重试后仍失败：确认写盘后转待手动重试，保留磁盘记录不丢消息。
          parkOutboxForManualRetry(
            activeSession,
            sessionGeneration,
            frame.roomId,
            clientMsgId,
            frame.message,
          );
          break;
        }
        flushOutbox(ws);
      }
      break;
    }
    case "pong":
      clearPongWatchdog();
      if (setProbingSlow(false)) emitChange();
      break;
  }
}

function clearPongWatchdog() {
  if (pongWatchdogTimer !== null) {
    clearTimeout(pongWatchdogTimer);
    pongWatchdogTimer = null;
  }
  pongWatchdogDeadlineMs = 0;
  if (slowProbeTimer !== null) {
    clearTimeout(slowProbeTimer);
    slowProbeTimer = null;
  }
}

function clearHeartbeatTimers() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  clearPongWatchdog();
  clearSlowProbeTimers();
}

function armPongWatchdog(
  ws: WebSocket,
  session: ClubAccountSession,
  generation: number,
  timeoutMs: number,
) {
  const nextDeadline = Date.now() + timeoutMs;
  if (pongWatchdogTimer !== null && pongWatchdogDeadlineMs <= nextDeadline) {
    return;
  }
  clearPongWatchdog();
  pongWatchdogDeadlineMs = nextDeadline;
  const frameSeqAtProbe = inboundFrameSeq;
  if (timeoutMs >= HUB_SLOW_PROBE_REPORT_DELAY_MS) {
    slowProbeTimer = setTimeout(() => {
      slowProbeTimer = null;
      if (
        socket === ws &&
        pongWatchdogTimer !== null &&
        inboundFrameSeq === frameSeqAtProbe &&
        isGenerationCurrent(generation, session)
      ) {
        if (setProbingSlow(true)) emitChange();
      }
    }, HUB_SLOW_PROBE_REPORT_DELAY_MS);
  }
  pongWatchdogTimer = setTimeout(() => {
    pongWatchdogTimer = null;
    pongWatchdogDeadlineMs = 0;
    if (socket === ws && isGenerationCurrent(generation, session)) {
      cleanupDisconnectedTransientState();
      retryDelayMs = 500;
      connectSocket(session, generation);
    }
  }, timeoutMs);
}

function startHeartbeat(ws: WebSocket, session: ClubAccountSession, generation: number) {
  clearHeartbeatTimers();
  heartbeatTimer = setInterval(() => {
    if (
      socket !== ws ||
      ws.readyState !== WebSocket.OPEN ||
      !isGenerationCurrent(generation, session)
    ) {
      clearHeartbeatTimers();
      return;
    }
    try {
      ws.send(JSON.stringify({ type: "ping" }));
      armPongWatchdog(ws, session, generation, HUB_PONG_TIMEOUT_MS);
    } catch {
      cleanupDisconnectedTransientState();
      retryDelayMs = 500;
      connectSocket(session, generation);
    }
  }, HUB_HEARTBEAT_INTERVAL_MS);
}

function closeSocket() {
  clearHeartbeatTimers();
  socketConnectedAt = null;
  initialSyncReady = false;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const previous = socket;
  socket = null;
  if (previous) {
    previous.onopen = null;
    previous.onmessage = null;
    previous.onerror = null;
    previous.onclose = null;
    try {
      previous.close();
    } catch {
      // 忽略已关闭套接字的异常。
    }
  }
}

const AUTH_PROBE_TIMEOUT_MS = 5_000;

async function probeSessionAuthAfterHandshakeFailure(
  session: ClubAccountSession,
  generation: number,
): Promise<boolean> {
  if (authProbeInFlight || !isGenerationCurrent(generation, session)) return false;
  authProbeInFlight = true;
  const controller = typeof AbortController === "undefined" ? null : new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const fetchPromise = fetch(buildHubApiUrl(session, "rooms?limit=1"), {
      method: "GET",
      headers: {
        authorization: `Bearer ${session.token}`,
        accept: "application/json",
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => {
        controller?.abort();
        resolve(null);
      }, AUTH_PROBE_TIMEOUT_MS);
    });
    const response = await Promise.race([fetchPromise, timeoutPromise]);
    if (response === null) return false;
    if (response.status === 401 && isGenerationCurrent(generation, session)) {
      await expireClubSession(session);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    authProbeInFlight = false;
  }
}

function connectSocket(
  session: ClubAccountSession,
  generation: number,
  options?: { readonly silentRetry?: boolean },
) {
  closeSocket();
  if (!isGenerationCurrent(generation, session)) return;
  // 退避重试期间保持 disconnected，避免持续不可达时反复在 connecting / disconnected 之间切换。
  if (!(options?.silentRetry && connectionState.status === "disconnected")) {
    connectionState = {
      status: "connecting",
      url: session.hubUrl,
      userId: session.user.id,
      ...(session.user.account.trim() ? { account: session.user.account.trim() } : {}),
      ...(session.user.memberId ? { memberId: session.user.memberId } : {}),
      ...(session.user.employeeCode ? { employeeCode: session.user.employeeCode } : {}),
    };
    emitChange();
  }

  const ws = new WebSocket(buildHubWsUrl(session));
  socket = ws;
  socketConnectStartedAt = Date.now();
  initialSyncReady = false;
  roomFocus.reset();
  let opened = false;
  ws.onopen = () => {
    if (socket !== ws || !isGenerationCurrent(generation, session)) return;
    opened = true;
    sendSyncHello(ws);
    flushPendingRoomReads(ws);
    startHeartbeat(ws, session, generation);
  };
  ws.onmessage = (event) => {
    if (
      socket !== ws ||
      !isGenerationCurrent(generation, session) ||
      typeof event.data !== "string"
    ) {
      return;
    }
    inboundFrameSeq += 1;
    if (slowSendProbeTimer !== null) {
      clearTimeout(slowSendProbeTimer);
      slowSendProbeTimer = null;
    }
    if (slowProbeTimer !== null) {
      clearTimeout(slowProbeTimer);
      slowProbeTimer = null;
    }
    if (setProbingSlow(false)) {
      emitChange();
    }
    handleServerFrame(ws, event.data);
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    clearHeartbeatTimers();
    const stable =
      socketConnectedAt !== null && Date.now() - socketConnectedAt >= CLUB_HUB_STABLE_CONNECTION_MS;
    socketConnectedAt = null;
    initialSyncReady = false;
    socket = null;
    cleanupDisconnectedTransientState();
    if (!isGenerationCurrent(generation, session)) return;
    if (stable) retryDelayMs = 500;
    connectionState = {
      status: "disconnected",
      url: session.hubUrl,
      userId: session.user.id,
      ...(session.user.account.trim() ? { account: session.user.account.trim() } : {}),
      ...(session.user.memberId ? { memberId: session.user.memberId } : {}),
      ...(session.user.employeeCode ? { employeeCode: session.user.employeeCode } : {}),
      error: m(msg("Reconnecting to the message service…")),
    };
    emitChange();

    const scheduleReconnect = () => {
      if (networkOffline || !isGenerationCurrent(generation, session) || reconnectTimer !== null)
        return;
      const delay = jitterClubHubReconnectDelay(retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 12_000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!networkOffline && isGenerationCurrent(generation, session)) {
          connectSocket(session, generation, { silentRetry: true });
        }
      }, delay);
    };

    if (!opened) {
      if (networkOffline) return;
      void probeSessionAuthAfterHandshakeFailure(session, generation).then((expired) => {
        if (!expired) scheduleReconnect();
      });
      return;
    }
    scheduleReconnect();
  };
}

export interface ClubHubNetworkEvent {
  readonly isConnected?: boolean | null;
  readonly isInternetReachable?: boolean | null;
  readonly type?: string | null;
}

function handleMobileNetworkState(next: ClubHubNetworkEvent) {
  if (next.isConnected === false) {
    const changed = !networkOffline;
    networkOffline = true;
    lastNetworkType = undefined;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket && activeSession) {
      closeSocket();
      cleanupDisconnectedTransientState();
      connectionState = {
        status: "disconnected",
        url: activeSession.hubUrl,
        userId: activeSession.user.id,
        ...(activeSession.user.account.trim()
          ? { account: activeSession.user.account.trim() }
          : {}),
        ...(activeSession.user.memberId ? { memberId: activeSession.user.memberId } : {}),
        ...(activeSession.user.employeeCode
          ? { employeeCode: activeSession.user.employeeCode }
          : {}),
        error: m(msg("You are offline")),
      };
      emitChange();
      return;
    }
    if (changed) emitChange();
    return;
  }

  if (next.isConnected !== true) return;

  const wasOffline = networkOffline;
  const nextType = next.type ?? undefined;
  const pathChanged =
    lastNetworkType !== undefined && nextType !== undefined && nextType !== lastNetworkType;
  if (nextType !== undefined) lastNetworkType = nextType;
  const reachableHintOff = next.isInternetReachable === false;
  networkOffline = false;

  if (!activeSession) {
    if (wasOffline) emitChange();
    return;
  }

  const session = activeSession;
  const generation = sessionGeneration;
  if (wasOffline) {
    retryDelayMs = 500;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      connectSocket(session, generation);
    } else {
      emitReconnectEpochChange();
      emitChange();
    }
    return;
  }

  if (!pathChanged && !reachableHintOff) return;

  if (socket && socket.readyState === WebSocket.OPEN) {
    // 切网或系统提示无外网时先单飞探活，不暴力断开健康连接。
    try {
      socket.send(JSON.stringify({ type: "ping" }));
      armPongWatchdog(socket, session, generation, HUB_FOREGROUND_PONG_TIMEOUT_MS);
    } catch {
      cleanupDisconnectedTransientState();
      retryDelayMs = 500;
      connectSocket(session, generation);
    }
    return;
  }

  if (
    socket &&
    socket.readyState === WebSocket.CONNECTING &&
    Date.now() - socketConnectStartedAt < HUB_CONNECTING_DEBOUNCE_MS
  ) {
    return;
  }

  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    retryDelayMs = 500;
    connectSocket(session, generation);
  }
}

function applySession(next: ClubAccountSession | null) {
  if (isSameSession(activeSession, next)) return;
  sessionGeneration += 1;
  activeSession = next;
  closeSocket();
  resetStore();
  if (!next) {
    connectionState = DISCONNECTED_STATE;
    emitChange();
    return;
  }
  setUser(next.user);
  retryDelayMs = 500;
  const currentGeneration = sessionGeneration;
  void loadPersistedOutbox(next, currentGeneration);
  if (!networkOffline) {
    connectSocket(next, currentGeneration);
  } else {
    connectionState = {
      status: "disconnected",
      url: next.hubUrl,
      userId: next.user.id,
      ...(next.user.account.trim() ? { account: next.user.account.trim() } : {}),
      ...(next.user.memberId ? { memberId: next.user.memberId } : {}),
      ...(next.user.employeeCode ? { employeeCode: next.user.employeeCode } : {}),
      error: m(msg("You are offline")),
    };
    emitChange();
  }
  for (const openRoomId of activeRoomSubscribers.keys()) {
    void refreshClubHubRoom(openRoomId).catch(() => {});
  }
}

export function installClubHubSync(): () => void {
  if (installed) return () => {};
  installed = true;
  let disposed = false;
  let unsubscribeNetwork: (() => void) | null = null;
  let lastAppState: string = AppState.currentState ?? "active";
  const unsubscribeSession = subscribeClubSession(applySession);
  void import("../../connection/platform")
    .then(({ subscribeMobileNetworkState, readMobileNetworkState }) => {
      if (disposed) return;
      unsubscribeNetwork = subscribeMobileNetworkState(handleMobileNetworkState);
      void readMobileNetworkState()
        .then((initial) => {
          if (!disposed) handleMobileNetworkState(initial);
        })
        .catch(() => {});
    })
    .catch(() => {});
  const appStateSub = AppState.addEventListener("change", (nextState) => {
    const wasBackground = lastAppState !== "active";
    lastAppState = nextState;
    if (nextState !== "active" || !activeSession) return;
    if (networkOffline) return;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      retryDelayMs = 500;
      connectSocket(activeSession, sessionGeneration);
      return;
    }
    if (!wasBackground) return;
    // iOS 挂起后 WS 可能停留在假 OPEN 状态；回前台立即发 ping + sync.hello 并限时兜底重连。
    const probeSocket = socket;
    const probeSession = activeSession;
    const probeGeneration = sessionGeneration;
    try {
      probeSocket.send(JSON.stringify({ type: "ping" }));
      sendSyncHello(probeSocket);
      // 挂起期间的在途已读帧可能已丢失，探测时照旧补发一次待确认进度。
      roomReads.resetInFlight();
      flushPendingRoomReads(probeSocket);
      armPongWatchdog(probeSocket, probeSession, probeGeneration, HUB_FOREGROUND_PONG_TIMEOUT_MS);
    } catch {
      cleanupDisconnectedTransientState();
      retryDelayMs = 500;
      connectSocket(probeSession, probeGeneration);
    }
  });
  applySession(getCurrentClubSession());
  return () => {
    disposed = true;
    installed = false;
    unsubscribeNetwork?.();
    unsubscribeNetwork = null;
    unsubscribeSession();
    appStateSub.remove();
    closeSocket();
  };
}

export function applyClubHubSessionForTest(session: ClubAccountSession | null): void {
  applySession(session);
}

export function subscribeActiveStreamRoomsForTest(listener: Listener): () => void {
  return subscribeActiveStreamRooms(listener);
}

export function subscribeClubHubRoomStreamsForTest(roomId: string, listener: Listener) {
  return subscribeRoomStreams(roomId, listener);
}

export function getClubHubRoomStreamsForTest(roomId: string): readonly HubAgentStream[] {
  return cachedStreamLists.get(roomId)?.streams ?? EMPTY_STREAMS;
}

export function getClubHubRoomIndicatorsForTest(): ReadonlyMap<string, HubRoomIndicator> {
  return cachedRoomIndicators;
}

export function getClubHubActiveStreamRoomIdsForTest(): ReadonlySet<string> {
  return cachedActiveStreamRoomIds;
}

export function resetClubHubClientForTest(): void {
  sessionGeneration += 1;
  activeSession = null;
  authProbeInFlight = false;
  networkOffline = false;
  lastNetworkType = undefined;
  outboxStorage = expoClubHubOutboxStorage;
  closeSocket();
  resetStore();
  connectionState = DISCONNECTED_STATE;
  emitChange();
}

export function setClubHubOutboxStorageForTest(storage: ClubHubOutboxStorage | null): void {
  outboxStorage = storage ?? expoClubHubOutboxStorage;
}

export function emitMobileNetworkStateForTest(next: ClubHubNetworkEvent): void {
  handleMobileNetworkState(next);
}

export function getClubHubHealthForTest(): ClubHubHealth {
  rebuildHealthCache();
  return cachedHealth;
}

export function flushClubHubOutboxMutationsForTest(): Promise<void> {
  return outboxMutationQueue;
}

export function getClubHubRoomsSnapshotForTest(): readonly HubLocalRoomSummary[] {
  return cachedRooms;
}

export function getClubHubStateForTest(): HubConnectionState {
  return connectionState;
}

export function getClubHubRoomSnapshotForTest(roomId: string): HubRoomSnapshot | null {
  return cachedSnapshots.get(roomId) ?? null;
}

export function getClubHubRoomLoadErrorForTest(roomId: string): string | null {
  return roomRefreshErrors.get(roomId) ?? null;
}

export function subscribeActiveClubHubRoomForTest(roomId: string): () => void {
  return subscribeActiveRoom(roomId);
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useClubHubState(): HubConnectionState {
  return useSyncExternalStore(
    subscribe,
    () => connectionState,
    () => DISCONNECTED_STATE,
  );
}

export function useClubHubHealth(): ClubHubHealth {
  return useSyncExternalStore(
    subscribe,
    () => {
      rebuildHealthCache();
      return cachedHealth;
    },
    () => DISCONNECTED_HEALTH,
  );
}

function storeOutreach(outreach: HubOutreach) {
  const current = outreachesById.get(outreach.id);
  if (current && Date.parse(current.updatedAt) > Date.parse(outreach.updatedAt)) return;
  outreachesById.set(outreach.id, outreach);
  outreachRevision += 1;
}

async function requestClubHubOutreach(request: HubOutreachRequest): Promise<unknown> {
  const { path, body, method } = hubOutreachRequestRoute(request);
  const { response } = await hubHttpResponse(
    path,
    body,
    undefined,
    method ?? (body === undefined ? "GET" : "POST"),
  );
  return response.json();
}

const outreachClient = makeClubHubOutreachClient(requestClubHubOutreach);

/** 外派请求；读取与终止的结果写回缓存，进度卡和外派任务页随之刷新。 */
export const clubHubOutreaches = {
  read: async (outreachId: string) => {
    const outreach = await outreachClient.read(outreachId);
    storeOutreach(outreach);
    emitChange();
    return outreach;
  },
  messages: outreachClient.messages,
  terminate: async (outreachId: string) => {
    const outreach = await outreachClient.terminate(outreachId);
    storeOutreach(outreach);
    emitChange();
    return outreach;
  },
  end: async (outreachId: string) => {
    const result = await outreachClient.end(outreachId);
    const touchedRoomIds: string[] = [];
    for (const [roomId, room] of roomMap) {
      if (room.outreach?.id !== result.id) continue;
      roomMap.set(roomId, { ...room, outreach: result });
      rebuildRoomSnapshot(roomId);
      touchedRoomIds.push(roomId);
    }
    if (touchedRoomIds.length > 0) rebuildRoomsCache(touchedRoomIds);
    outreachRevision += 1;
    emitChange();
    return result;
  },
  noteOnly: async (outreachId: string) => {
    const result = await outreachClient.noteOnly(outreachId);
    const touchedRoomIds: string[] = [];
    for (const [roomId, room] of roomMap) {
      if (room.outreach?.id !== result.id) continue;
      roomMap.set(roomId, { ...room, outreach: result });
      rebuildRoomSnapshot(roomId);
      touchedRoomIds.push(roomId);
    }
    if (touchedRoomIds.length > 0) rebuildRoomsCache(touchedRoomIds);
    outreachRevision += 1;
    emitChange();
    return result;
  },
  custodyRead: async () => {
    const next = await outreachClient.custodyRead();
    custodyConfig = next;
    custodyLoaded = true;
    emitChange();
    return next;
  },
  custodyStop: async () => {
    await outreachClient.custodyStop();
    custodyConfig = null;
    custodyLoaded = true;
    emitChange();
  },
  update: async (outreachId: string, patch: HubUpdateOutreachInput) => {
    const outreach = await outreachClient.update(outreachId, patch);
    storeOutreach(outreach);
    emitChange();
    return outreach;
  },
  block: async (agentId: string) => {
    const result = await outreachClient.block(agentId);
    outreachBlockLoads.add(agentId);
    blockedOutreachAgentIds.add(agentId);
    outreachRevision += 1;
    emitChange();
    return result;
  },
  unblock: async (agentId: string) => {
    const result = await outreachClient.unblock(agentId);
    outreachBlockLoads.add(agentId);
    blockedOutreachAgentIds.delete(agentId);
    outreachRevision += 1;
    emitChange();
    return result;
  },
};

export function useClubHubOutreach(outreachId: string | null | undefined): HubOutreach | null {
  return useSyncExternalStore(
    subscribe,
    () => (outreachId ? (outreachesById.get(outreachId) ?? null) : null),
    () => null,
  );
}

/** Changes whenever any outreach is updated; the task view refetches its transcript on it. */
export function useClubHubOutreachRevision(): number {
  return useSyncExternalStore(
    subscribe,
    () => outreachRevision,
    () => 0,
  );
}

let custodyFetchInFlight = false;
function ensureCustodyLoaded() {
  if (custodyLoaded || custodyFetchInFlight || connectionState.status !== "connected") return;
  custodyFetchInFlight = true;
  outreachClient
    .custodyRead()
    .then(
      (next) => {
        custodyConfig = next;
        custodyLoaded = true;
        emitChange();
      },
      () => {
        // 旧版 Hub 或断线时静默忽略，下次重连再尝试。
      },
    )
    .finally(() => {
      custodyFetchInFlight = false;
    });
}

/** Owner 的托管值守实时状态（由 custody.updated 维护，首次连上按需补拉）。 */
export function useClubHubCustody(): HubCustodyConfig | null {
  const status = useClubHubState().status;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 首次连上或重连 Hub 后拉取当前托管值守状态，后续变更由 custody.updated 实时推送。
  useEffect(() => {
    if (status === "connected") ensureCustodyLoaded();
  }, [status]);
  return useSyncExternalStore(
    subscribe,
    () => custodyConfig,
    () => null,
  );
}

function loadOutreachAgentBlock(agentId: string) {
  if (outreachBlockLoads.has(agentId)) return;
  outreachBlockLoads.add(agentId);
  outreachClient.blockStatus(agentId).then(
    (result) => {
      if (result.blocked === blockedOutreachAgentIds.has(agentId)) return;
      if (result.blocked) blockedOutreachAgentIds.add(agentId);
      else blockedOutreachAgentIds.delete(agentId);
      emitChange();
    },
    // 旧版 Hub 或断线时允许下次进入房间重试。
    () => outreachBlockLoads.delete(agentId),
  );
}

/** Whether this user stopped receiving the agent's outreach; read from the Hub once per agent. */
export function useClubHubOutreachAgentBlocked(agentId: string | null | undefined): boolean {
  return useSyncExternalStore(
    (listener) => {
      if (agentId) loadOutreachAgentBlock(agentId);
      return subscribe(listener);
    },
    () => (agentId ? blockedOutreachAgentIds.has(agentId) : false),
    () => false,
  );
}

export function getClubHubOutreachForTest(outreachId: string): HubOutreach | null {
  return outreachesById.get(outreachId) ?? null;
}

/** A user known to this client (members, owners of colleagues' agents), for display names. */
export function getClubHubKnownUser(userId: string): HubUser | null {
  return usersById.get(userId) ?? null;
}

/** An agent known to this client (members, message senders), for display names and avatars. */
export function getClubHubKnownAgent(agentId: string): HubAgent | null {
  return agentsById.get(agentId) ?? null;
}

/** Zero-subscription lookup for group approval metadata (room name, requester name, message body). */
export function getClubHubApprovalContext(
  approval: Pick<HubAgentApproval, "roomId" | "requestSeq" | "requesterUserId">,
): {
  readonly roomName: string | null;
  readonly requesterName: string | null;
  readonly requestText: string | null;
} {
  const roomName = roomMap.get(approval.roomId)?.name ?? null;
  const requesterName = usersById.get(approval.requesterUserId)?.name ?? null;
  const sourceMessage = roomMessagesMap
    .get(approval.roomId)
    ?.find((message) => message.seq === approval.requestSeq);
  const requestText = sourceMessage ? hubMessageText(sourceMessage.body).trim() || null : null;
  return { roomName, requesterName, requestText };
}

function getKnownUserNames(): ReadonlyMap<string, string> {
  if (knownUserNames) return knownUserNames;
  const names = new Map<string, string>();
  for (const [id, user] of usersById) names.set(id, user.name);
  knownUserNames = names;
  return names;
}

export function useClubHubKnownUserNames(searching: boolean) {
  return useSyncExternalStore(
    subscribe,
    () => (searching ? getKnownUserNames() : undefined),
    () => undefined,
  );
}

export function useClubHubRooms(): readonly HubLocalRoomSummary[] {
  return useSyncExternalStore(
    subscribe,
    () => cachedRooms,
    () => EMPTY_ROOMS,
  );
}

export function useClubHubPendingApprovals(): readonly HubAgentApproval[] {
  return useSyncExternalStore(
    subscribe,
    () => cachedPendingApprovals,
    () => EMPTY_APPROVALS,
  );
}

export function useClubHubAllApprovals(): readonly HubAgentApproval[] {
  return useSyncExternalStore(
    subscribe,
    () => cachedAllApprovals,
    () => EMPTY_APPROVALS,
  );
}

/** 任务线程是否仍有整条线程授权：来源审批可能在父群里，也可能是线程内补充审批。 */
export function useClubHubActiveTaskGrant(taskRoomId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      for (const approvals of roomApprovalsMap.values()) {
        if (hasActiveThreadGrant(approvals, taskRoomId)) return true;
      }
      return false;
    },
    () => false,
  );
}

export function useClubHubRoomIndicators(): ReadonlyMap<string, HubRoomIndicator> {
  return useSyncExternalStore(
    subscribe,
    () => cachedRoomIndicators,
    () => EMPTY_ROOM_INDICATORS,
  );
}

function subscribeActiveRoom(roomId: string): () => void {
  activeRoomSubscribers.set(roomId, (activeRoomSubscribers.get(roomId) ?? 0) + 1);
  if (activeSession || getCurrentClubSession()) {
    void refreshClubHubRoom(roomId, { preferSyncedDirectory: true }).catch(() => {});
  }
  return () => {
    const nextCount = (activeRoomSubscribers.get(roomId) ?? 1) - 1;
    if (nextCount <= 0) {
      activeRoomSubscribers.delete(roomId);
      const messages = roomMessagesMap.get(roomId);
      if (messages && messages.length > HUB_INACTIVE_ROOM_MESSAGE_LIMIT) {
        // 离开房间后释放向上翻页加载的旧消息，只保留最新一段。
        setRoomMessages(roomId, messages);
        rebuildRoomSnapshot(roomId);
        emitChange();
      }
      const inflightKey = `${sessionGeneration}:${roomId}`;
      const inflight = inFlightRoomRefreshes.get(inflightKey);
      if (inflight) {
        inFlightRoomRefreshes.delete(inflightKey);
        inflight.controller?.abort();
      }
    } else {
      activeRoomSubscribers.set(roomId, nextCount);
    }
  };
}

export function useClubHubRoomSnapshot(
  roomId: string,
  refreshOnMount = true,
): HubRoomSnapshot | null {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => cachedSnapshots.get(roomId) ?? null,
    () => null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 进入房间时按需从 Hub HTTP 拉取目录与最新页，离开时中止在途请求避免阻塞新房间。
  useEffect(() => {
    if (!roomId || !refreshOnMount) return;
    return subscribeActiveRoom(roomId);
  }, [roomId, refreshOnMount]);

  return snapshot;
}

/** 房间快照最近一次加载失败的原因；没有失败或已恢复时为 null。 */
export function useClubHubRoomLoadError(roomId: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => roomRefreshErrors.get(roomId) ?? null,
    () => null,
  );
}

// 订阅函数每次渲染都会重建，退订再订阅发生在同一次提交内，合并到微任务里再报告。
let focusReportScheduled = false;
function scheduleFocusReport() {
  if (focusReportScheduled) return;
  focusReportScheduled = true;
  queueMicrotask(() => {
    focusReportScheduled = false;
    roomFocus.setRooms(streamListenersByRoom.keys());
  });
}

function subscribeRoomStreams(roomId: string, listener: Listener): () => void {
  let set = streamListenersByRoom.get(roomId);
  if (!set) {
    set = new Set();
    streamListenersByRoom.set(roomId, set);
    scheduleFocusReport();
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      streamListenersByRoom.delete(roomId);
      scheduleFocusReport();
    }
  };
}

export function useClubHubStreamRows(roomId: string): readonly HubStreamRow[] {
  return useSyncExternalStore(
    (listener) => subscribeRoomStreams(roomId, listener),
    () => cachedStreamLists.get(roomId)?.rows ?? EMPTY_STREAMS,
    () => EMPTY_STREAMS,
  );
}

export function useClubHubStreamText(roomId: string, runId: string) {
  return useSyncExternalStore(
    (listener) => subscribeRoomStreams(roomId, listener),
    () =>
      cachedStreamLists.get(roomId)?.streams.find((stream) => stream.runId === runId)?.text ?? "",
    () => "",
  );
}

function subscribeActiveStreamRooms(listener: Listener): () => void {
  activeStreamRoomListeners.add(listener);
  return () => {
    activeStreamRoomListeners.delete(listener);
  };
}

export function useClubHubActiveStreamRoomIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeActiveStreamRooms,
    () => cachedActiveStreamRoomIds,
    () => EMPTY_ACTIVE_STREAM_ROOMS,
  );
}

export function refreshClubHubRoom(
  roomId: string,
  options?: { readonly preferSyncedDirectory?: boolean },
): Promise<void> {
  const inflightKey = `${sessionGeneration}:${roomId}`;
  const existing = inFlightRoomRefreshes.get(inflightKey);
  if (existing && !existing.controller?.signal.aborted) return existing.task;

  existing?.controller?.abort();
  const controller = typeof AbortController === "undefined" ? undefined : new AbortController();
  let entry: { readonly task: Promise<void>; readonly controller: AbortController | undefined };
  const task = refreshClubHubRoomInner(
    roomId,
    controller?.signal,
    options?.preferSyncedDirectory === true,
  )
    .then(
      () => {
        if (roomRefreshErrors.delete(roomId)) emitChange();
      },
      (error: unknown) => {
        if (!controller?.signal.aborted) {
          roomRefreshErrors.set(
            roomId,
            error instanceof Error && error.message ? error.message : m(msg("Try again later.")),
          );
          emitChange();
        }
        throw error;
      },
    )
    .finally(() => {
      if (inFlightRoomRefreshes.get(inflightKey) === entry) {
        inFlightRoomRefreshes.delete(inflightKey);
      }
    });
  entry = { task, controller };
  inFlightRoomRefreshes.set(inflightKey, entry);
  return task;
}

function applyLatestHistoryPage(
  roomId: string,
  incomingMessages: ReadonlyArray<HubMessage>,
  hasMore: boolean,
) {
  const current = roomMessagesMap.get(roomId) ?? [];
  const floor = historyStart(roomId);
  const incomingCommitted = incomingMessages
    .filter((msg) => msg.seq >= floor)
    .map((msg) => ({
      ...msg,
      state: "committed" as const,
    }));
  const incomingSeqs = incomingCommitted.map((msg) => msg.seq).filter((seq) => seq > 0);
  const minIncomingSeq = incomingSeqs.length > 0 ? Math.min(...incomingSeqs) : null;
  const maxIncomingSeq = incomingSeqs.length > 0 ? Math.max(...incomingSeqs) : null;
  const prevTip = roomContiguousTipSeq.get(roomId) ?? 0;
  // 若新尾页与旧缓存连续游标之间存在断层（如离线跨过 50 条），用连续新尾页替换旧已提交缓存并保留未发消息，
  // 避免向上翻页从旧最小 seq 往前查留下永久缺口。
  const base =
    minIncomingSeq !== null && prevTip > 0 && minIncomingSeq > prevTip + 1
      ? current.filter((msg) => msg.seq === null || msg.seq >= minIncomingSeq)
      : current;
  const merged = mergeMessagesBatch(base, incomingCommitted);
  if (maxIncomingSeq !== null) {
    let tip = maxIncomingSeq;
    const seqSet = new Set(
      merged.map((msg) => msg.seq).filter((seq): seq is number => seq !== null),
    );
    while (seqSet.has(tip + 1)) tip += 1;
    roomContiguousTipSeq.set(roomId, tip);
  }
  const hasOlderThanMerged =
    minIncomingSeq !== null && base !== current
      ? minIncomingSeq > historyStart(roomId) || hasMore
      : hasMore;
  roomHasMoreMap.set(roomId, hasOlderThanMerged);
  // 在 hasMore 之后写入：未打开房间被裁剪时会把 hasMore 置为 true。
  setRoomMessages(roomId, merged);
  loadedHistoryRooms.add(roomId);
}

const ROOM_PREVIEW_TAIL_CONCURRENCY = 4;
const roomPreviewTailsInFlight = new Set<string>();
// 按房间记已补拉到的 lastSeq：最新一条拉不到（已删除、失败）时，房间没有新消息就不再重拉。
const roomPreviewTailTriedSeq = new Map<string, number>();

function latestCommittedSeq(roomId: string): number {
  let latest = roomPreviewTails.get(roomId)?.seq ?? 0;
  for (const message of roomMessagesMap.get(roomId) ?? []) {
    if (message.seq !== null && message.seq > latest) latest = message.seq;
  }
  return latest;
}

// directory 同步不带消息：未打开房间只拉最新一条，列表摘要才能显示离线期间的新消息。
async function refreshStaleRoomPreviews(): Promise<void> {
  const queue = [...roomMap.values()]
    .filter(
      (room) =>
        room.lastSeq >= historyStart(room.id) &&
        room.lastSeq > latestCommittedSeq(room.id) &&
        room.lastSeq !== roomPreviewTailTriedSeq.get(room.id) &&
        (room.kind !== "task" || room.taskStatus === "open") &&
        !activeRoomSubscribers.has(room.id) &&
        !roomPreviewTailsInFlight.has(room.id),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const room of queue) {
    roomPreviewTailsInFlight.add(room.id);
    roomPreviewTailTriedSeq.set(room.id, room.lastSeq);
  }
  const worker = async () => {
    for (let room = queue.shift(); room; room = queue.shift()) {
      try {
        await fetchRoomPreviewTail(room.id, room.lastSeq);
      } catch {
        // 预览补拉失败不影响列表，打开房间时会完整拉取。
      } finally {
        roomPreviewTailsInFlight.delete(room.id);
      }
    }
  };
  await Promise.all(Array.from({ length: ROOM_PREVIEW_TAIL_CONCURRENCY }, worker));
}

async function fetchRoomPreviewTail(roomId: string, lastSeq: number): Promise<void> {
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.roomMessages(roomId, { before: lastSeq + 1, limit: 1 }),
    clubHubDecoders.roomMessages,
  );
  const tail = data.messages.at(-1);
  if (
    !isGenerationCurrent(generation, session) ||
    !tail ||
    !roomMap.has(roomId) ||
    tail.seq < historyStart(roomId)
  )
    return;
  if (data.actors) upsertActors(data.actors);
  roomPreviewTails.set(roomId, tail);
  rebuildRoomsCache([roomId]);
  emitChange();
}

async function refreshLatestHistory(
  roomId: string,
  lastSeq: number,
  signal?: AbortSignal,
): Promise<void> {
  if (lastSeq === 0) {
    loadedHistoryRooms.add(roomId);
    roomContiguousTipSeq.set(roomId, historyStart(roomId) - 1);
    roomHasMoreMap.set(roomId, false);
  } else if (!loadedHistoryRooms.has(roomId) || (roomContiguousTipSeq.get(roomId) ?? 0) < lastSeq) {
    const historyResult = await hubHttpRequestWithContext(
      clubHubPaths.roomMessages(roomId, { before: lastSeq + 1, limit: 50 }),
      clubHubDecoders.roomMessages,
      undefined,
      signal,
    );
    if (!isGenerationCurrent(historyResult.generation, historyResult.session) || signal?.aborted)
      return;
    if (historyResult.data.actors) upsertActors(historyResult.data.actors);
    applyLatestHistoryPage(roomId, historyResult.data.messages, historyResult.data.hasMore);
  } else if (cachedSnapshots.has(roomId)) {
    return;
  }
  rebuildRoomSnapshot(roomId);
  rebuildRoomsCache([roomId]);
  emitChange();
}

async function refreshClubHubRoomInner(
  roomId: string,
  signal?: AbortSignal,
  preferSyncedDirectory = false,
): Promise<void> {
  const knownRoom = roomMap.get(roomId);
  // 目录已同步：成员与房间由推送维护，只在本地历史落后时补拉最新页。
  if (preferSyncedDirectory && knownRoom && syncedDirectories.has(roomId)) {
    await refreshLatestHistory(roomId, knownRoom.lastSeq, signal);
    return;
  }
  const needsHistoryBefore =
    !loadedHistoryRooms.has(roomId) ||
    (knownRoom !== undefined && (roomContiguousTipSeq.get(roomId) ?? 0) < knownRoom.lastSeq);
  const prefetchedSeq =
    needsHistoryBefore && knownRoom && knownRoom.lastSeq > 0 ? knownRoom.lastSeq : null;
  const directoryPromise = hubHttpRequestWithContext(
    clubHubPaths.room(roomId),
    clubHubDecoders.roomDirectory,
    undefined,
    signal,
  );
  const prefetchedHistoryPromise =
    prefetchedSeq !== null
      ? hubHttpRequestWithContext(
          clubHubPaths.roomMessages(roomId, {
            before: prefetchedSeq + 1,
            limit: 50,
          }),
          clubHubDecoders.roomMessages,
          undefined,
          signal,
        ).catch(() => null)
      : Promise.resolve(null);

  const [{ data: directory, session, generation }, prefetchedHistory] = await Promise.all([
    directoryPromise,
    prefetchedHistoryPromise,
  ]);
  if (!isGenerationCurrent(generation, session) || signal?.aborted) return;
  // 公开群退出或被移出后 Hub 仍会返回 joined=false 的目录，不能写回已加入缓存。
  if (!directory.joined) {
    if (roomMap.has(roomId)) {
      removeLocalRoomState(roomId);
      rebuildPendingApprovalsCache();
      rebuildRoomsCache();
      emitChange();
    }
    return;
  }

  const existingRoom = roomMap.get(directory.room.id);
  roomMap.set(directory.room.id, preferNewerHubRoom(existingRoom, directory.room));
  const memberRows: HubRoomMember[] = [];
  let actorsChanged = false;
  for (const member of directory.members) {
    if (member.actor) {
      actorsChanged =
        (member.actorKind === "user"
          ? setUser(member.actor as HubUser)
          : setAgent(member.actor as HubAgent)) || actorsChanged;
    }
    const { actor: _actor, ...row } = member;
    memberRows.push(row);
  }
  upsertMembers(memberRows, roomId);
  syncedDirectories.add(roomId);

  if (directory.room.lastSeq === 0) {
    loadedHistoryRooms.add(roomId);
    roomContiguousTipSeq.set(roomId, historyStart(roomId) - 1);
    roomHasMoreMap.set(roomId, false);
  } else {
    // 仅当目录确认无更新消息时才采用并行预取页，避免旧预取页与最新页之间留下无法翻页补齐的永久缺口。
    const canUsePrefetchedHistory =
      prefetchedHistory !== null &&
      prefetchedSeq !== null &&
      directory.room.lastSeq <= prefetchedSeq &&
      isGenerationCurrent(prefetchedHistory.generation, prefetchedHistory.session);

    if (canUsePrefetchedHistory) {
      if (prefetchedHistory.data.actors) {
        actorsChanged = upsertActors(prefetchedHistory.data.actors) || actorsChanged;
      }
      applyLatestHistoryPage(
        roomId,
        prefetchedHistory.data.messages,
        prefetchedHistory.data.hasMore,
      );
    } else if (
      !loadedHistoryRooms.has(roomId) ||
      (roomContiguousTipSeq.get(roomId) ?? 0) < directory.room.lastSeq
    ) {
      const historyResult = await hubHttpRequestWithContext(
        clubHubPaths.roomMessages(roomId, {
          before: directory.room.lastSeq + 1,
          limit: 50,
        }),
        clubHubDecoders.roomMessages,
        undefined,
        signal,
      );
      if (!isGenerationCurrent(historyResult.generation, historyResult.session) || signal?.aborted)
        return;
      if (historyResult.data.actors) {
        actorsChanged = upsertActors(historyResult.data.actors) || actorsChanged;
      }
      // 始终基于最新缓存合并并在断层时替换为连续尾页，同时保留期间到达的实时消息与待发消息。
      applyLatestHistoryPage(roomId, historyResult.data.messages, historyResult.data.hasMore);
    }
  }
  rebuildRoomSnapshot(roomId);
  // 群成员已整体替换：其任务房的继承成员摘要也随之变化。
  const childIds = childTaskIds([roomId]);
  for (const childId of childIds) rebuildRoomSnapshot(childId);
  rebuildRoomsCache(actorsChanged ? undefined : [roomId, ...childIds]);
  emitChange();
}

export async function loadOlderClubHubMessages(
  roomId: string,
  beforeSeq: number,
): Promise<{ readonly hasMore: boolean; readonly messages: readonly HubLocalMessage[] }> {
  const {
    data: history,
    session,
    generation,
  } = await hubHttpRequestWithContext(
    clubHubPaths.roomMessages(roomId, { before: beforeSeq, limit: 50 }),
    clubHubDecoders.roomMessages,
  );
  if (!isGenerationCurrent(generation, session)) return { hasMore: false, messages: [] };
  if (history.actors) upsertActors(history.actors);
  const floor = historyStart(roomId);
  const loaded = history.messages
    .filter((msg) => msg.seq >= floor)
    .map((msg) => ({ ...msg, state: "committed" as const }));
  const current = roomMessagesMap.get(roomId) ?? [];
  roomMessagesMap.set(roomId, mergeMessagesBatch(current, loaded));
  staleSummaryRoomIds.add(roomId);
  const hasMore = history.hasMore && (loaded[0]?.seq ?? floor) > floor;
  roomHasMoreMap.set(roomId, hasMore);
  rebuildRoomSnapshot(roomId);
  emitChange();
  return { hasMore, messages: loaded };
}

export async function sendClubHubAttachmentMessage({
  roomId,
  files,
  beforeCommit,
  ...message
}: Omit<HubSendAttachmentMessageInput, "files"> & {
  readonly files: readonly {
    readonly name: string;
    readonly mimeType: string;
    readonly uri: string;
    readonly width?: number;
    readonly height?: number;
    readonly thumbnailUri?: string;
  }[];
  readonly beforeCommit?: (committed: HubLocalMessage) => Promise<void>;
}): Promise<HubLocalMessage> {
  const startGeneration = sessionGeneration;
  const { File } = await import("expo-file-system");
  if (sessionGeneration !== startGeneration)
    throw new Error(m(msg("The message service connection changed")));
  const form = new FormData();
  form.append(
    "message",
    JSON.stringify({
      ...message,
      files: files.map(({ name, mimeType, width, height }) => ({
        name,
        mimeType,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      })),
    }),
  );
  for (const [index, { uri, thumbnailUri }] of files.entries()) {
    form.append("file", new File(uri));
    if (thumbnailUri) {
      form.append(`thumbnail-${index}`, new File(thumbnailUri));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.roomAttachmentMessages(roomId),
    clubHubDecoders.sendMessageResult,
    form,
    controller.signal,
  ).finally(() => clearTimeout(timer));
  if (!isGenerationCurrent(generation, session))
    throw new Error(m(msg("The message service connection changed")));
  const committed = { ...data.message, state: "committed" as const };
  if (beforeCommit) {
    await beforeCommit(committed);
    if (!isGenerationCurrent(generation, session))
      throw new Error(m(msg("The message service connection changed")));
  }
  roomMessagesMap.set(roomId, mergeMessage(roomMessagesMap.get(roomId) ?? [], committed));
  const room = roomMap.get(roomId);
  if (room && room.lastSeq < committed.seq) {
    roomMap.set(roomId, { ...room, lastSeq: committed.seq, updatedAt: committed.createdAt });
  }
  rebuildRoomSnapshot(roomId);
  rebuildRoomsCache([roomId]);
  emitChange();
  return committed;
}

async function runPendingMobileAttachmentUpload(
  entry: PendingMobileAttachmentUpload,
): Promise<void> {
  if (entry.inFlight || entry.disposed) return;
  entry.inFlight = true;
  const key = pendingMobileAttachmentKey(entry.roomId, entry.clientMsgId);
  try {
    // Decode one full-resolution photo at a time, and stop staging when the account changes.
    if (!entry.prepared) {
      const files: PreparedMobileHubUploadFile[] = [];
      try {
        for (const { name, mimeType, sizeBytes, staged } of entry.files) {
          files.push(
            await prepareMobileHubAttachmentUploadFile({
              name,
              mimeType,
              uri: staged.uri,
              sizeBytes,
            }),
          );
          if (entry.disposed || pendingMobileAttachmentUploads.get(key) !== entry) return;
        }
        entry.prepared = files;
      } finally {
        if (!entry.prepared) for (const item of files) item.disposeThumbnail?.();
      }
    }
    const prepared = entry.prepared;
    await sendClubHubAttachmentMessage({
      roomId: entry.roomId,
      clientMsgId: entry.clientMsgId,
      text: entry.text,
      ...(entry.mentions.length > 0 ? { mentions: [...entry.mentions] } : {}),
      ...(entry.replyToSeq === undefined ? {} : { replyToSeq: entry.replyToSeq }),
      files: prepared.map(({ name, mimeType, uri, width, height, thumbnailUri }) => ({
        name,
        mimeType,
        uri,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(thumbnailUri !== undefined ? { thumbnailUri } : {}),
      })),
      beforeCommit: async (committed) => {
        if (pendingMobileAttachmentUploads.get(key) === entry) {
          pendingMobileAttachmentUploads.delete(key);
          await seedCommittedMobileAttachments(entry, committed);
          disposePendingMobileAttachmentUpload(entry);
        }
      },
    });
  } catch (reason) {
    if (entry.disposed || pendingMobileAttachmentUploads.get(key) !== entry) return;
    entry.inFlight = false;
    entry.message = {
      ...entry.message,
      state: "failed",
      error: reason instanceof Error ? reason.message : m(msg("Couldn't send the attachments")),
    };
    const current = roomMessagesMap.get(entry.roomId) ?? [];
    if (!current.some((item) => matchesCommittedAttachmentUpload(item, entry))) {
      roomMessagesMap.set(entry.roomId, mergeMessage(current, entry.message));
      rebuildRoomSnapshot(entry.roomId);
      rebuildRoomsCache([entry.roomId]);
      emitChange();
    }
  }
}

export interface EnqueueMobileClubHubAttachmentInput {
  readonly roomId: string;
  readonly clientMsgId?: string;
  readonly text: string;
  readonly mentions?: readonly HubAttachmentMention[];
  readonly replyToSeq?: number;
  readonly files: readonly {
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly uri?: string;
    readonly dataUrl?: string;
  }[];
}

/**
 * Optimistically adds an attachment message to the mobile timeline using staged local files,
 * uploads in the background with optional JPEG thumbnails, seeds cache on commit, and preserves
 * staged files for idempotent retry if upload fails.
 */
function generateClientMsgId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function enqueueClubHubAttachmentMessage(
  input: EnqueueMobileClubHubAttachmentInput,
): Promise<HubLocalMessage> {
  const session = activeSession ?? getCurrentClubSession();
  if (!session) throw new Error(m(msg("Sign in to Club first.")));
  const generation = sessionGeneration;
  const clientMsgId = input.clientMsgId ?? generateClientMsgId();
  const key = pendingMobileAttachmentKey(input.roomId, clientMsgId);
  const existing = pendingMobileAttachmentUploads.get(key);
  if (existing) {
    if (existing.message.state === "failed") {
      return retryClubHubMessage(input.roomId, clientMsgId);
    }
    return existing.message;
  }

  const stagedFiles: PendingMobileAttachmentFile[] = [];
  const localAttachments: HubRoomAttachment[] = [];
  const localPreviewReleases: (() => void)[] = [];
  const localAttachmentIds: string[] = [];

  try {
    for (const [index, item] of input.files.entries()) {
      let bytes: Uint8Array | undefined;
      if (!item.uri && item.dataUrl) {
        const decoded = Base64.decode(item.dataUrl.slice(item.dataUrl.indexOf(",") + 1));
        if (Result.isFailure(decoded)) {
          throw new Error(m(msg("Couldn't read the image")));
        }
        bytes = decoded.success;
      }
      const staged = await stageMobileAttachmentFile({
        ...(item.uri ? { uri: item.uri } : {}),
        ...(bytes ? { bytes } : {}),
        name: item.name,
        mimeType: item.mimeType,
      });
      const localAttachmentId = `local:${clientMsgId}:${index}`;
      stagedFiles.push({
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        staged,
      });
      const dimensions = await readMobileImageHeaderDimensions(staged.uri, item);
      if (!isGenerationCurrent(generation, session))
        throw new Error(m(msg("The message service connection changed")));
      localAttachments.push({
        id: localAttachmentId,
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
      });
      if (isClubHubImageAttachment(item)) {
        localAttachmentIds.push(localAttachmentId);
        const cacheKey = mobileRoomImageCacheKey(input.roomId, localAttachmentId, "original");
        localPreviewReleases.push(mobileRoomImageCache.retain(cacheKey));
        await seedMobileRoomImageCache(input.roomId, localAttachmentId, "original", async () => ({
          uri: staged.uri,
          // Lifecycle is owned by the pending upload entry until commit/discard.
          dispose: () => {},
        })).catch(() => undefined);
      }
    }
    if (!isGenerationCurrent(generation, session)) {
      throw new Error(m(msg("The message service connection changed")));
    }
  } catch (error) {
    while (localPreviewReleases.length > 0) localPreviewReleases.pop()?.();
    for (const localId of localAttachmentIds) {
      mobileRoomImageCache.invalidate(mobileRoomImageCacheKey(input.roomId, localId, "original"));
    }
    for (const staged of stagedFiles) staged.staged.dispose();
    throw error;
  }

  const optimistic: HubLocalMessage = {
    id: `local:${clientMsgId}`,
    roomId: input.roomId,
    seq: null,
    clientMsgId,
    senderKind: "user",
    senderId: session.user.id,
    msgType: "text",
    body: { text: input.text },
    replyToSeq: input.replyToSeq ?? null,
    mentions: input.mentions ? [...input.mentions] : [],
    attachments: localAttachments,
    createdAt: new Date().toISOString(),
    state: "pending",
  };

  const entry: PendingMobileAttachmentUpload = {
    roomId: input.roomId,
    clientMsgId,
    text: input.text,
    mentions: input.mentions ? [...input.mentions] : [],
    replyToSeq: input.replyToSeq,
    files: stagedFiles,
    localPreviewReleases,
    localAttachmentIds,
    message: optimistic,
    inFlight: false,
    disposed: false,
  };
  pendingMobileAttachmentUploads.set(key, entry);
  roomMessagesMap.set(
    input.roomId,
    mergeMessage(roomMessagesMap.get(input.roomId) ?? [], optimistic),
  );
  rebuildRoomSnapshot(input.roomId);
  rebuildRoomsCache([input.roomId]);
  emitChange();
  void runPendingMobileAttachmentUpload(entry);
  return optimistic;
}

export async function sendClubHubAttachmentBytesMessage({
  files,
  ...message
}: Omit<HubSendAttachmentMessageInput, "files"> & {
  readonly files: readonly {
    readonly name: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }[];
}): Promise<void> {
  const { File, Paths } = await import("expo-file-system");
  const tempFiles: InstanceType<typeof File>[] = [];
  try {
    const staged: { readonly name: string; readonly mimeType: string; readonly uri: string }[] = [];
    for (const [index, entry] of files.entries()) {
      const safeName = entry.name.replace(/[^A-Za-z0-9._-]+/g, "_");
      const tempFile = new File(
        Paths.cache,
        `club-forward-${Date.now().toString(36)}-${index}-${safeName}`,
      );
      tempFile.create({ overwrite: true });
      tempFile.write(entry.bytes);
      tempFiles.push(tempFile);
      staged.push({ name: entry.name, mimeType: entry.mimeType, uri: tempFile.uri });
    }
    await sendClubHubAttachmentMessage({
      ...message,
      files: staged,
    });
  } finally {
    for (const file of tempFiles) {
      try {
        file.delete();
      } catch {
        // Ignore cleanup failures for temporary cache files.
      }
    }
  }
}

export async function readClubHubAttachment(
  { roomId, attachmentId, variant }: HubRoomAttachmentReadInput,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const { response, session, generation } = await hubHttpResponse(
    clubHubPaths.roomAttachment(roomId, attachmentId, variant),
    undefined,
    signal,
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!isGenerationCurrent(generation, session))
    throw new Error(m(msg("The message service connection changed")));
  return bytes;
}

/** 先可靠落盘再乐观上屏并入队；磁盘写入失败直接抛错，确保调用方不误清草稿。 */
export async function sendClubHubMessage(input: HubSendMessageInput): Promise<HubLocalMessage> {
  const session = activeSession ?? getCurrentClubSession();
  if (!session) throw new Error(m(msg("Sign in to Club first.")));
  const generation = sessionGeneration;
  const entry: HubOutboxEntry = {
    hubUrl: session.hubUrl,
    userId: session.user.id,
    roomId: input.roomId,
    clientMsgId: input.clientMsgId,
    msgType: input.msgType,
    body: input.body,
    replyToSeq: input.replyToSeq ?? null,
    mentions: input.mentions ?? [],
    createdAt: new Date().toISOString(),
    everSent: false,
  };
  await serializeOutboxMutation(() => outboxStorage.write(entry));
  if (!isGenerationCurrent(generation, session)) {
    void serializeOutboxMutation(() =>
      outboxStorage
        .remove({
          hubUrl: entry.hubUrl,
          userId: entry.userId,
          clientMsgId: entry.clientMsgId,
        })
        .catch(() => {}),
    );
    throw new Error(m(msg("Your account session changed. Try again.")));
  }
  const existing = (roomMessagesMap.get(input.roomId) ?? []).find(
    (item) => item.clientMsgId === input.clientMsgId,
  );
  if (existing) return existing;
  const optimistic = optimisticMessageFromOutboxEntry(entry);
  outboxEntries.push(entry);
  outboxSlots.set(entry.clientMsgId, {
    phase: "queued",
    sentAtMs: null,
    attemptId: 0,
    transientRetried: false,
    timer: null,
  });
  rebuildOutboxMetaCache();
  const current = roomMessagesMap.get(input.roomId) ?? [];
  roomMessagesMap.set(input.roomId, mergeMessage(current, optimistic));
  rebuildRoomSnapshot(input.roomId);
  rebuildRoomsCache([input.roomId]);
  emitChange();
  flushOutbox(socket);
  return optimistic;
}

/** 取消尚未提交到网络的消息：占据队首槽位直到确认磁盘删除成功，防网络恢复时后续消息抢发乱序。 */
export async function cancelQueuedClubHubMessage(
  roomId: string,
  clientMsgId: string,
): Promise<HubLocalMessage | null> {
  const session = activeSession ?? getCurrentClubSession();
  const generation = sessionGeneration;
  const entry = outboxEntries.find(
    (item) => item.roomId === roomId && item.clientMsgId === clientMsgId,
  );
  const slot = outboxSlots.get(clientMsgId);
  if (
    !session ||
    !entry ||
    entry.everSent ||
    entry.needsManualRetry ||
    !slot ||
    slot.phase !== "queued"
  ) {
    return null;
  }
  slot.phase = "canceling";
  rebuildOutboxMetaCache();
  emitChange();
  let removedFromDisk = false;
  try {
    await serializeOutboxMutation(() =>
      outboxStorage.remove({
        hubUrl: entry.hubUrl,
        userId: entry.userId,
        clientMsgId: entry.clientMsgId,
      }),
    );
    removedFromDisk = true;
    if (!isGenerationCurrent(generation, session)) return null;
    const current = roomMessagesMap.get(roomId) ?? [];
    const target = current.find((item) => item.clientMsgId === clientMsgId) ?? null;
    removeOutboxEntry(roomId, clientMsgId, { persistRemoval: false });
    if (target) {
      roomMessagesMap.set(
        roomId,
        current.filter((item) => item.clientMsgId !== clientMsgId),
      );
      rebuildRoomSnapshot(roomId);
      rebuildRoomsCache([roomId]);
    }
    emitChange();
    return target;
  } finally {
    if (!removedFromDisk && isGenerationCurrent(generation, session)) {
      const liveSlot = outboxSlots.get(clientMsgId);
      if (liveSlot === slot && liveSlot.phase === "canceling") {
        liveSlot.phase = "queued";
        rebuildOutboxMetaCache();
        emitChange();
      }
    }
    flushOutbox(socket);
  }
}

/** 删除失败消息：复用 outboxSlots 与重试互斥，先确认删盘成功再移除内存，防止重启复活。 */
export async function discardClubHubMessage(roomId: string, clientMsgId: string): Promise<void> {
  const pendingKey = pendingMobileAttachmentKey(roomId, clientMsgId);
  const pendingUpload = pendingMobileAttachmentUploads.get(pendingKey);
  if (pendingUpload) {
    pendingMobileAttachmentUploads.delete(pendingKey);
    disposePendingMobileAttachmentUpload(pendingUpload);
    const latest = roomMessagesMap.get(roomId) ?? [];
    roomMessagesMap.set(
      roomId,
      latest.filter((item) => item.id !== pendingUpload.message.id),
    );
    rebuildRoomSnapshot(roomId);
    rebuildRoomsCache([roomId]);
    emitChange();
    return;
  }
  const session = activeSession ?? getCurrentClubSession();
  const generation = sessionGeneration;
  const current = roomMessagesMap.get(roomId) ?? [];
  if (!current.some((item) => item.clientMsgId === clientMsgId && item.state === "failed")) {
    throw new Error(m(msg("Couldn't find the failed message to delete")));
  }
  const existingSlot = outboxSlots.get(clientMsgId);
  if (existingSlot && existingSlot.phase !== "queued") {
    throw new Error(m(msg("Another action is in progress for this message")));
  }
  const persistedEntry = outboxEntries.find(
    (item) => item.roomId === roomId && item.clientMsgId === clientMsgId,
  );
  const slot: OutboxSlot = existingSlot ?? {
    phase: "canceling",
    sentAtMs: null,
    attemptId: 0,
    transientRetried: false,
    timer: null,
  };
  slot.phase = "canceling";
  if (!existingSlot) outboxSlots.set(clientMsgId, slot);
  let completed = false;
  try {
    if (persistedEntry) {
      await serializeOutboxMutation(() =>
        outboxStorage.remove({
          hubUrl: persistedEntry.hubUrl,
          userId: persistedEntry.userId,
          clientMsgId: persistedEntry.clientMsgId,
        }),
      );
      if (session && !isGenerationCurrent(generation, session)) return;
    }
    completed = true;
    const latest = roomMessagesMap.get(roomId) ?? [];
    if (latest.some((item) => item.clientMsgId === clientMsgId && item.state === "committed")) {
      return;
    }
    removeOutboxEntry(roomId, clientMsgId, { persistRemoval: false });
    if (!existingSlot) outboxSlots.delete(clientMsgId);
    roomMessagesMap.set(
      roomId,
      latest.filter((item) => !(item.clientMsgId === clientMsgId && item.state === "failed")),
    );
    rebuildRoomSnapshot(roomId);
    rebuildRoomsCache([roomId]);
    emitChange();
  } finally {
    if (!completed && (!session || isGenerationCurrent(generation, session))) {
      const liveSlot = outboxSlots.get(clientMsgId);
      if (liveSlot === slot && liveSlot.phase === "canceling") {
        if (existingSlot) {
          liveSlot.phase = "queued";
        } else {
          outboxSlots.delete(clientMsgId);
        }
      }
    }
  }
}

/** 重试失败消息：复用 outboxSlots 与删除互斥，写盘确认后沿用原 clientMsgId 重新入队。 */
export async function retryClubHubMessage(
  roomId: string,
  clientMsgId: string,
): Promise<HubLocalMessage> {
  const pendingKey = pendingMobileAttachmentKey(roomId, clientMsgId);
  const pendingUpload = pendingMobileAttachmentUploads.get(pendingKey);
  if (pendingUpload) {
    const { error: _cleared, ...previous } = pendingUpload.message;
    pendingUpload.message = { ...previous, state: "pending" };
    roomMessagesMap.set(
      roomId,
      mergeMessage(roomMessagesMap.get(roomId) ?? [], pendingUpload.message),
    );
    rebuildRoomSnapshot(roomId);
    rebuildRoomsCache([roomId]);
    emitChange();
    void runPendingMobileAttachmentUpload(pendingUpload);
    return pendingUpload.message;
  }
  const session = activeSession ?? getCurrentClubSession();
  if (!session) throw new Error(m(msg("Sign in to Club first.")));
  const generation = sessionGeneration;
  const current = roomMessagesMap.get(roomId) ?? [];
  const target = current.find(
    (item) => item.clientMsgId === clientMsgId && item.state === "failed",
  );
  if (!target) throw new Error(m(msg("Couldn't find the message to resend")));
  const existingSlot = outboxSlots.get(clientMsgId);
  if (existingSlot && existingSlot.phase !== "queued") {
    throw new Error(m(msg("Another action is in progress for this message")));
  }
  const slot: OutboxSlot = existingSlot ?? {
    phase: "preparing",
    sentAtMs: null,
    attemptId: 0,
    transientRetried: false,
    timer: null,
  };
  slot.phase = "preparing";
  if (!existingSlot) outboxSlots.set(clientMsgId, slot);
  const entry: HubOutboxEntry = {
    hubUrl: session.hubUrl,
    userId: session.user.id,
    roomId,
    clientMsgId,
    msgType: target.msgType,
    body: target.body,
    replyToSeq: target.replyToSeq,
    mentions: target.mentions,
    createdAt: target.createdAt,
    everSent: true,
  };
  let completed = false;
  try {
    await serializeOutboxMutation(() => outboxStorage.write(entry));
    if (!isGenerationCurrent(generation, session)) {
      throw new Error(m(msg("Your account session changed. Try again.")));
    }
    const latest = roomMessagesMap.get(roomId) ?? [];
    const liveTarget = latest.find((item) => item.clientMsgId === clientMsgId);
    if (!liveTarget || liveTarget.state !== "failed") {
      if (liveTarget?.state === "committed") {
        void serializeOutboxMutation(() =>
          outboxStorage
            .remove({
              hubUrl: entry.hubUrl,
              userId: entry.userId,
              clientMsgId: entry.clientMsgId,
            })
            .catch(() => {}),
        );
      }
      return liveTarget ?? target;
    }
    completed = true;
    const retried: HubLocalMessage = {
      ...liveTarget,
      state: "pending",
      error: undefined,
    };
    removeOutboxEntry(roomId, clientMsgId, { persistRemoval: false });
    outboxEntries.push(entry);
    outboxSlots.set(clientMsgId, {
      phase: "queued",
      sentAtMs: null,
      attemptId: 0,
      transientRetried: false,
      timer: null,
    });
    rebuildOutboxMetaCache();
    roomMessagesMap.set(roomId, mergeMessage(latest, retried));
    rebuildRoomSnapshot(roomId);
    rebuildRoomsCache([roomId]);
    emitChange();
    flushOutbox(socket);
    return retried;
  } finally {
    if (!completed && isGenerationCurrent(generation, session)) {
      const liveSlot = outboxSlots.get(clientMsgId);
      if (liveSlot === slot && liveSlot.phase === "preparing") {
        if (existingSlot) {
          liveSlot.phase = "queued";
        } else {
          outboxSlots.delete(clientMsgId);
        }
      }
    }
  }
}

export function markClubHubRoomRead(roomId: string, lastReadSeq: number): void {
  if (lastReadSeq <= 0) return;
  const currentUserId = connectionState.userId ?? activeSession?.user.id ?? null;
  // 进度没有超过已确认、待发或在途的位置时不再重复上报，也不重建摘要。
  if (!roomReads.request(roomId, lastReadSeq, roomLastReadSeq(roomId, currentUserId))) return;

  if (currentUserId) {
    const members = roomMembersMap.get(roomId);
    if (members) {
      roomMembersMap.set(
        roomId,
        members.map((member) =>
          member.actorKind === "user" && member.actorId === currentUserId
            ? { ...member, lastReadSeq: Math.max(member.lastReadSeq, lastReadSeq) }
            : member,
        ),
      );
      rebuildRoomSnapshot(roomId);
      rebuildRoomsCache([roomId]);
      emitChange();
    }
  }

  if (socket && socket.readyState === WebSocket.OPEN) {
    const sendSeq = roomReads.take(roomId);
    if (sendSeq !== null) {
      socket.send(JSON.stringify({ type: "room.read", roomId, lastReadSeq: sendSeq }));
    }
  }
}

export async function searchClubHubUsers(input: HubSearchInput): Promise<readonly HubUser[]> {
  const { data, generation, session } = await hubHttpRequestWithContext(
    clubHubPaths.usersSearch(input),
    clubHubDecoders.userList,
  );
  // 只记住按 ID 解析出的本人，任务搜索复用资料，不随输入请求目录。
  const user = data.users.find((item) => item.id === input.q);
  if (user && isGenerationCurrent(generation, session) && setUser(user)) emitChange();
  return data.users;
}

export async function searchClubHubAgents(
  input: HubAgentSearchInput,
): Promise<readonly HubAgent[]> {
  return (await hubHttpRequest(clubHubPaths.agentsSearch(input), clubHubDecoders.agentList)).agents;
}

export async function setClubHubRoomPrefs(input: HubSetRoomPrefsInput): Promise<HubRoomPrefs> {
  const { roomId, ...body } = input;
  const prefs = await hubHttpRequest(
    clubHubPaths.roomPrefs(roomId),
    clubHubDecoders.roomPrefs,
    body,
  );
  roomPrefsMap.set(prefs.roomId, prefs);
  rebuildRoomsCache([prefs.roomId]);
  emitChange();
  return prefs;
}

/** Owner 设置 Agent 是否接受跨 Owner 协作；关闭时他人的协作申请自动拒绝。 */
export async function setClubHubAgentCollaboration(
  agentId: string,
  enabled: boolean,
): Promise<HubAgent> {
  return hubHttpRequest(clubHubPaths.agentCollaboration(agentId), clubHubDecoders.agent, {
    enabled,
  });
}

export async function listClubHubPublicRooms(input: HubSearchInput): Promise<readonly HubRoom[]> {
  return (await hubHttpRequest(clubHubPaths.publicRooms(input), clubHubDecoders.roomList)).rooms;
}

export async function createClubHubRoom(input: HubCreateRoomInput): Promise<HubRoom> {
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.rooms,
    clubHubDecoders.roomResult,
    input,
  );
  const { room } = data;
  if (!isGenerationCurrent(generation, session)) {
    throw new Error(m(msg("Your account session changed. Try again.")));
  }
  roomMap.set(room.id, preferNewerHubRoom(roomMap.get(room.id), room));
  rebuildRoomSnapshot(room.id);
  rebuildRoomsCache([room.id]);
  emitChange();
  void refreshClubHubRoom(room.id).catch(() => {});
  return room;
}

export async function joinClubHubRoom(roomId: string): Promise<HubRoom> {
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.roomJoin(roomId),
    clubHubDecoders.roomResult,
    {},
  );
  const { room } = data;
  if (!isGenerationCurrent(generation, session)) {
    throw new Error(m(msg("Your account session changed. Try again.")));
  }
  roomMap.set(room.id, preferNewerHubRoom(roomMap.get(room.id), room));
  rebuildRoomSnapshot(room.id);
  rebuildRoomsCache([room.id]);
  emitChange();
  void refreshClubHubRoom(room.id).catch(() => {});
  return room;
}

export async function addClubHubMembers(
  roomId: string,
  members: ReadonlyArray<{ readonly actorKind: "user" | "agent"; readonly actorId: string }>,
): Promise<void> {
  const {
    data: result,
    session,
    generation,
  } = await hubHttpRequestWithContext(
    clubHubPaths.roomMembersBatch(roomId),
    clubHubDecoders.addMembers,
    {
      members,
    },
  );
  if (!isGenerationCurrent(generation, session)) return;
  if (result.members.length > 0) {
    upsertMembers(result.members);
  }
  if (result.approvals && result.approvals.length > 0) {
    let current = roomApprovalsMap.get(roomId) ?? [];
    for (const approval of result.approvals) {
      current = mergeApproval(current, approval);
    }
    roomApprovalsMap.set(roomId, current);
    rebuildPendingApprovalsCache();
    refreshRoomIndicators([roomId]);
    rebuildRoomSnapshot(roomId);
    emitChange();
  }
  await refreshClubHubRoom(roomId).catch(() => {
    if (!isGenerationCurrent(generation, session)) return;
    const childIds = childTaskIds([roomId]);
    for (const id of [roomId, ...childIds]) rebuildRoomSnapshot(id);
    rebuildRoomsCache([roomId, ...childIds]);
    emitChange();
  });
}

export function useClubHubRoomMemoryRevision(roomId: string): number {
  return useSyncExternalStore(
    subscribe,
    () => roomMemoryRevisions.get(roomId) ?? 0,
    () => 0,
  );
}

export function useClubHubOwnerMemoryRevision(): number {
  return useSyncExternalStore(
    subscribe,
    () => ownerMemoryRevision,
    () => 0,
  );
}

export type PutClubMemoryOutcome =
  | { readonly ok: true; readonly memory: ClubMemory }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly message: string;
      readonly memory: ClubMemory;
    };

export async function getClubHubOwnerMemory(): Promise<ClubMemory> {
  return (await hubHttpRequest(clubHubPaths.ownerMemory, clubHubDecoders.memoryResult)).memory;
}

export async function putClubHubOwnerMemory(
  input: ClubMemoryPutInput,
): Promise<PutClubMemoryOutcome> {
  const { response } = await hubHttpResponse(
    clubHubPaths.ownerMemory,
    input,
    undefined,
    "PUT",
    [409],
  );
  const decoded = decodeClubMemoryPutPayload(response.status, await response.json());
  if ("code" in decoded) {
    return { ok: false, conflict: true, message: decoded.message, memory: decoded.memory };
  }
  ownerMemoryRevision += 1;
  emitChange();
  return { ok: true, memory: decoded.memory };
}

export async function getClubHubRoomMemory(roomId: string): Promise<ClubMemory> {
  return (await hubHttpRequest(clubHubPaths.roomMemory(roomId), clubHubDecoders.memoryResult))
    .memory;
}

export async function putClubHubRoomMemory(
  roomId: string,
  input: ClubMemoryPutInput,
): Promise<PutClubMemoryOutcome> {
  const { response } = await hubHttpResponse(
    clubHubPaths.roomMemory(roomId),
    input,
    undefined,
    "PUT",
    [409],
  );
  const decoded = decodeClubMemoryPutPayload(response.status, await response.json());
  if ("code" in decoded) {
    return { ok: false, conflict: true, message: decoded.message, memory: decoded.memory };
  }
  bumpRoomMemoryRevision(roomId);
  emitChange();
  return { ok: true, memory: decoded.memory };
}

export async function listClubHubRoomMemoryRequests(
  roomId: string,
): Promise<readonly HubRoomMemoryRequest[]> {
  return (
    await hubHttpRequest(
      clubHubPaths.roomMemoryRequests(roomId),
      clubHubDecoders.roomMemoryRequests,
    )
  ).requests;
}

export async function answerClubHubRoomMemoryRequest(
  input: { readonly roomId: string; readonly requestId: string } & HubAnswerRoomMemoryRequestInput,
): Promise<HubRoomMemoryRequest> {
  const { roomId, requestId, ...body } = input;
  const { request } = await hubHttpRequest(
    clubHubPaths.roomMemoryRequest(roomId, requestId),
    clubHubDecoders.roomMemoryRequest,
    body,
  );
  bumpRoomMemoryRevision(roomId);
  if (request.roomId !== roomId) bumpRoomMemoryRevision(request.roomId);
  emitChange();
  return request;
}

export async function updateClubHubRoom(
  roomId: string,
  input: HubUpdateRoomInput,
): Promise<HubRoom> {
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.room(roomId),
    clubHubDecoders.roomResult,
    input,
    undefined,
    "PATCH",
  );
  if (isGenerationCurrent(generation, session)) {
    roomMap.set(data.room.id, preferNewerHubRoom(roomMap.get(data.room.id), data.room));
    rebuildRoomSnapshot(data.room.id);
    rebuildRoomsCache([data.room.id]);
    emitChange();
  }
  return data.room;
}

export async function removeClubHubRoomMember(input: HubRemoveRoomMemberInput) {
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.roomMember(input.roomId, input.actorKind, input.actorId),
    clubHubDecoders.removeRoomMember,
    undefined,
    undefined,
    "DELETE",
  );
  if (isGenerationCurrent(generation, session)) {
    if (input.actorKind === "user" && input.actorId === session.user.id) {
      removeLocalRoomState(input.roomId);
      rebuildPendingApprovalsCache();
      rebuildRoomsCache();
    } else {
      removeLocalMemberState(input.roomId, input.actorKind, input.actorId);
      const childIds = childTaskIds([input.roomId]);
      for (const id of [input.roomId, ...childIds]) rebuildRoomSnapshot(id);
      rebuildRoomsCache([input.roomId, ...childIds]);
    }
    emitChange();
  }
  return data;
}

export async function dissolveClubHubRoom(roomId: string): Promise<{ readonly roomId: string }> {
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.room(roomId),
    clubHubDecoders.roomInput,
    undefined,
    undefined,
    "DELETE",
  );
  if (isGenerationCurrent(generation, session)) {
    removeLocalRoomState(roomId);
    rebuildPendingApprovalsCache();
    rebuildRoomsCache();
    emitChange();
  }
  return data;
}

export async function toggleClubHubReaction(
  input: HubToggleReactionInput,
): Promise<HubToggleReactionResult> {
  const { roomId, ...body } = input;
  const {
    data: result,
    session,
    generation,
  } = await hubHttpRequestWithContext(
    clubHubPaths.roomReactions(roomId),
    clubHubDecoders.toggleReaction,
    body,
  );
  if (!isGenerationCurrent(generation, session)) return result;
  const current = roomReactionsMap.get(roomId) ?? [];
  roomReactionsMap.set(roomId, mergeReaction(current, result));
  rebuildRoomSnapshot(roomId);
  emitChange();
  return result;
}

export async function decideClubHubApproval(
  input: HubDecideAgentApprovalInput,
): Promise<HubDecideAgentApprovalResult> {
  const { roomId, approvalId, decision, scope } = input;
  const {
    data: result,
    session,
    generation,
  } = await hubHttpRequestWithContext(
    clubHubPaths.roomApproval(roomId, approvalId),
    clubHubDecoders.decideApproval,
    scope === undefined ? { decision } : { decision, scope },
  );
  if (!isGenerationCurrent(generation, session)) return result;
  const current = roomApprovalsMap.get(roomId) ?? [];
  roomApprovalsMap.set(roomId, mergeApproval(current, result.approval));
  rebuildPendingApprovalsCache();
  refreshRoomIndicators([roomId]);
  rebuildRoomSnapshot(roomId);
  emitChange();
  return result;
}

/** Owner 撤回任务线程的整条线程授权，并就地合并被撤回的审批。 */
export async function revokeClubHubTaskGrant(roomId: string): Promise<HubRevokeTaskGrantResult> {
  const {
    data: result,
    session,
    generation,
  } = await hubHttpRequestWithContext(
    clubHubPaths.roomGrantRevoke(roomId),
    clubHubDecoders.revokeTaskGrant,
    {},
  );
  if (!isGenerationCurrent(generation, session)) return result;
  const touched = new Set<string>();
  for (const approval of result.approvals) {
    const current = roomApprovalsMap.get(approval.roomId) ?? [];
    roomApprovalsMap.set(approval.roomId, mergeApproval(current, approval));
    touched.add(approval.roomId);
  }
  if (touched.size > 0) {
    rebuildPendingApprovalsCache();
    refreshRoomIndicators(touched);
    for (const id of touched) rebuildRoomSnapshot(id);
    emitChange();
  }
  return result;
}

export async function setClubHubTaskStatus(input: HubSetTaskStatusInput): Promise<HubRoom> {
  const { roomId, ...body } = input;
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.roomStatus(roomId),
    clubHubDecoders.roomResult,
    body,
  );
  const { room } = data;
  if (!isGenerationCurrent(generation, session)) return room;
  roomMap.set(room.id, preferNewerHubRoom(roomMap.get(room.id), room));
  rebuildRoomSnapshot(room.id);
  rebuildRoomsCache([room.id]);
  emitChange();
  return room;
}

export async function takeoverClubHubTask(input: HubTakeoverTaskInput): Promise<HubRoom> {
  const { roomId, ...body } = input;
  const { data, session, generation } = await hubHttpRequestWithContext(
    clubHubPaths.roomTakeover(roomId),
    clubHubDecoders.roomResult,
    body,
  );
  const { room } = data;
  if (!isGenerationCurrent(generation, session)) return room;
  roomMap.set(room.id, preferNewerHubRoom(roomMap.get(room.id), room));
  rebuildRoomSnapshot(room.id);
  rebuildRoomsCache([room.id]);
  emitChange();
  return room;
}

/** 发起人验收通过：落 done（Hub 在原消息贴 👌，并在父群发唯一一张回告卡）。 */
export async function completeClubHubTask(roomId: string): Promise<HubRoom> {
  return setClubHubTaskStatus({ roomId, taskStatus: "done", expectedStatus: "open" });
}
