import { makeClubHubOutreachClient } from "@t3tools/client-runtime/club-hub-outreach";
import {
  type HubSetRoomPrefsInput,
  type ClubMemory,
  type ClubMemoryPutInput,
  type HubAddRoomMemberInput,
  type HubAgent,
  type HubAgentSearchInput,
  type HubAnswerRoomMemoryRequestInput,
  type HubClientEvent,
  type HubConnectionState,
  type HubCreateRoomInput,
  type HubDecideAgentApprovalInput,
  type HubDecideAgentApprovalResult,
  type HubLocalApprovalSummary,
  type HubLocalMessage,
  type HubLocalRoomSummary,
  type HubCustodyConfig,
  type HubOutreach,
  type HubOutreachPublic,
  type HubUpdateOutreachInput,
  type HubPushPreferencesPatch,
  type HubPushPreferencesResult,
  type HubRemoveRoomMemberInput,
  type HubRoom,
  type HubRoomAttachment,
  type HubRoomMemoryRequest,
  type HubRoomSnapshot,
  type HubSearchInput,
  type HubSendMessageInput,
  type HubSendAttachmentMessageInput,
  type HubRoomAttachmentReadInput,
  type HubSetTaskStatusInput,
  type HubTakeoverTaskInput,
  type HubToggleReactionInput,
  type HubToggleReactionResult,
  type HubUpdateRoomInput,
  type HubUser,
} from "@t3tools/contracts";
import {
  clubHubMessageText as hubMessageText,
  mergeClubHubApproval as mergeApproval,
  mergeClubHubMessage as mergeMessage,
  mergeClubHubMessages as mergeMessagesBatch,
  mergeClubHubReaction as mergeReaction,
} from "@t3tools/client-runtime/club-hub-messages";
import {
  applyClubHubStreamDelta,
  clearClubHubAgentStreamsOnMessage,
  selectClubHubDisplayStreams,
  syncClubHubActiveStreamRoomIds,
  type ClubHubAgentStream,
} from "@t3tools/client-runtime/club-hub-sync";
import { msg } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";

import {
  isClubHubImageAttachment,
  matchesCommittedAttachmentUpload,
} from "@t3tools/client-runtime/club-hub-attachments";
import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import {
  prepareHubAttachmentUploadFile,
  readHubImageHeaderDimensions,
  type PreparedHubUploadFile,
} from "./clubHubImageUpload";
import {
  clearRoomAttachmentCaches,
  roomImageCache,
  roomImageCacheKey,
  seedRoomImageCache,
} from "./clubRoomImageCache";
import { getWebClubHubBridge, type ClubHubTransport } from "./webClubHubBridge";

export type HubAgentStream = ClubHubAgentStream;

const DISCONNECTED_STATE: HubConnectionState = {
  status: "disconnected",
  url: null,
  userId: null,
};
const EMPTY_ROOMS: readonly HubLocalRoomSummary[] = [];
const EMPTY_APPROVALS: readonly HubLocalApprovalSummary[] = [];
const EMPTY_STREAMS: readonly HubAgentStream[] = [];
const EMPTY_ACTIVE_STREAM_ROOMS: ReadonlySet<string> = new Set();
const MAX_IDLE_ROOM_SNAPSHOTS = 8;
const MAX_ROOM_SNAPSHOT_MESSAGES = 400;
const STREAM_FLUSH_INTERVAL_MS = 48;
const APPROVALS_REFRESH_DEBOUNCE_MS = 150;
export const CLUB_HUB_OFFLINE_GRACE_MS = 2_000;

type Listener = () => void;

let subscribedBridge: ClubHubTransport | null = null;
let overrideBridge: ClubHubTransport | null = null;
let unsubscribeBridge: (() => void) | null = null;
let connectionState: HubConnectionState = DISCONNECTED_STATE;
let offlineConfirmed = false;
let offlineGraceTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectEpoch = 0;
const reconnectListeners = new Set<Listener>();
let onlineListenerAttached = false;

interface PendingAttachmentUploadFile {
  readonly name: string;
  readonly mimeType: string;
  readonly file: File;
}

type HubAttachmentMention = NonNullable<HubSendAttachmentMessageInput["mentions"]>[number];

interface PendingAttachmentUpload {
  readonly roomId: string;
  readonly clientMsgId: string;
  readonly text: string;
  readonly mentions: readonly HubAttachmentMention[];
  readonly replyToSeq: number | undefined;
  readonly files: readonly PendingAttachmentUploadFile[];
  readonly localPreviewReleases: (() => void)[];
  readonly localAttachmentIds: readonly string[];
  message: HubLocalMessage;
  prepared?: readonly PreparedHubUploadFile[];
  inFlight: boolean;
  disposed: boolean;
}

const pendingAttachmentUploads = new Map<string, PendingAttachmentUpload>();

function pendingAttachmentUploadKey(roomId: string, clientMsgId: string): string {
  return `${roomId}:${clientMsgId}`;
}

function emitReconnectEpochChange() {
  reconnectEpoch += 1;
  for (const listener of reconnectListeners) listener();
}

function handleWindowOnline() {
  emitReconnectEpochChange();
}

function syncOnlineListener() {
  if (typeof window === "undefined") return;
  if (reconnectListeners.size > 0 && !onlineListenerAttached) {
    window.addEventListener("online", handleWindowOnline);
    onlineListenerAttached = true;
  } else if (reconnectListeners.size === 0 && onlineListenerAttached) {
    window.removeEventListener("online", handleWindowOnline);
    onlineListenerAttached = false;
  }
}

function releasePendingAttachmentUpload(entry: PendingAttachmentUpload) {
  entry.disposed = true;
  while (entry.localPreviewReleases.length > 0) {
    entry.localPreviewReleases.pop()?.();
  }
  for (const localId of entry.localAttachmentIds) {
    roomImageCache.invalidate(roomImageCacheKey(entry.roomId, localId, "original"));
  }
}

function clearPendingAttachmentUploads() {
  for (const entry of pendingAttachmentUploads.values()) {
    releasePendingAttachmentUpload(entry);
  }
  pendingAttachmentUploads.clear();
}

async function seedCommittedAttachmentsFromUpload(
  entry: PendingAttachmentUpload,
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
      seedRoomImageCache(entry.roomId, attachment.id, "original", source.file).catch(
        () => undefined,
      ),
    );
    const prepared = entry.prepared?.[index];
    if (attachment.hasThumbnail && prepared?.thumbnail) {
      tasks.push(
        seedRoomImageCache(
          entry.roomId,
          attachment.id,
          "thumbnail",
          new Blob([new Uint8Array(prepared.thumbnail)], { type: "image/jpeg" }),
        ).catch(() => undefined),
      );
    }
  }
  await Promise.all(tasks);
}

function reconcileCommittedPendingUpload(roomId: string, message: HubLocalMessage): boolean {
  if (message.state !== "committed" || !message.clientMsgId) return false;
  const key = pendingAttachmentUploadKey(roomId, message.clientMsgId);
  const entry = pendingAttachmentUploads.get(key);
  if (!entry || !matchesCommittedAttachmentUpload(message, entry)) return false;
  pendingAttachmentUploads.delete(key);
  void seedCommittedAttachmentsFromUpload(entry, message).finally(() =>
    releasePendingAttachmentUpload(entry),
  );
  return true;
}

function overlayPendingAttachmentUploads(
  roomId: string,
  messages: readonly HubLocalMessage[],
): readonly HubLocalMessage[] {
  let result = messages;
  for (const entry of pendingAttachmentUploads.values()) {
    if (entry.roomId !== roomId) continue;
    const committed = result.find((item) => matchesCommittedAttachmentUpload(item, entry));
    if (committed) {
      reconcileCommittedPendingUpload(roomId, committed);
      continue;
    }
    result = mergeMessage(result, entry.message);
  }
  return result;
}
let rooms: readonly HubLocalRoomSummary[] = EMPTY_ROOMS;
let roomsLoaded = false;
let roomsGeneration = 0;
let roomsLoadingGeneration: number | null = null;
let approvals: readonly HubLocalApprovalSummary[] = EMPTY_APPROVALS;
let approvalsLoaded = false;
let approvalsLoadingGeneration: number | null = null;
let approvalsRefreshQueued = false;
let approvalsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
const snapshots = new Map<string, HubRoomSnapshot>();
const streams = new Map<string, Map<string, HubAgentStream>>();
const streamLists = new Map<string, readonly HubAgentStream[]>();
let activeStreamRoomIds: ReadonlySet<string> = EMPTY_ACTIVE_STREAM_ROOMS;
const dirtyStreamRooms = new Set<string>();
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;
let ownerMemoryRevision = 0;
const ownerMemoryListeners = new Set<Listener>();
const listeners = new Set<Listener>();
const snapshotListenersByRoom = new Map<string, Set<Listener>>();
const streamListenersByRoom = new Map<string, Set<Listener>>();
const activeStreamRoomListeners = new Set<Listener>();
const outreaches = new Map<string, HubOutreach>();
const outreachListeners = new Map<string, Set<Listener>>();
const outreachLoads = new Set<string>();
const outreachBlockedAgents = new Set<string>();
const outreachBlockListeners = new Set<Listener>();
const outreachBlockLoads = new Set<string>();
let custodyState: HubCustodyConfig | null = null;
let custodyLoaded = false;
const custodyListeners = new Set<Listener>();

function hasAnySubscribers(): boolean {
  return (
    listeners.size > 0 ||
    snapshotListenersByRoom.size > 0 ||
    streamListenersByRoom.size > 0 ||
    activeStreamRoomListeners.size > 0 ||
    outreachListeners.size > 0 ||
    custodyListeners.size > 0
  );
}

function clearOfflineGraceTimer() {
  if (offlineGraceTimer !== null) {
    clearTimeout(offlineGraceTimer);
    offlineGraceTimer = null;
  }
}

function resetOfflineConfirmation() {
  clearOfflineGraceTimer();
  offlineConfirmed = false;
}

function hasClubHubSession(state: HubConnectionState): boolean {
  return state.url !== null || state.userId !== null;
}

export function readClubHubHasSession(): boolean {
  return hasClubHubSession(connectionState);
}

// 断连后经静默缓冲确认离线；期间即使收到 connecting 也不提前撤销，直到 connected 或退出会话才收起。
function syncOfflineConfirmation(next: HubConnectionState, accountChanged: boolean) {
  if (accountChanged) {
    resetOfflineConfirmation();
  }
  if (next.status === "connected" || !hasClubHubSession(next)) {
    resetOfflineConfirmation();
    return;
  }
  if (next.status === "disconnected" && !offlineConfirmed && offlineGraceTimer === null) {
    offlineGraceTimer = setTimeout(() => {
      offlineGraceTimer = null;
      if (connectionState.status !== "connected" && hasClubHubSession(connectionState)) {
        offlineConfirmed = true;
        emitChange();
      }
    }, CLUB_HUB_OFFLINE_GRACE_MS);
  }
}

function detachBridgeIfUnused() {
  if (!hasAnySubscribers()) {
    clearStreamFlushTimer();
    clearApprovalsRefreshTimer();
    resetOfflineConfirmation();
    unsubscribeBridge?.();
    unsubscribeBridge = null;
    subscribedBridge = null;
  }
}

function emitChange() {
  for (const listener of listeners) listener();
}

function emitRoomSnapshotChange(roomId: string) {
  const roomListeners = snapshotListenersByRoom.get(roomId);
  if (!roomListeners) return;
  for (const listener of roomListeners) listener();
}

function emitAllRoomSnapshotChanges() {
  for (const roomListeners of snapshotListenersByRoom.values()) {
    for (const listener of roomListeners) listener();
  }
}

function emitStreamChange(roomId: string) {
  const roomListeners = streamListenersByRoom.get(roomId);
  if (!roomListeners) return;
  for (const listener of roomListeners) listener();
}

function syncActiveStreamRoomIds() {
  const next = syncClubHubActiveStreamRoomIds(
    activeStreamRoomIds,
    streams,
    EMPTY_ACTIVE_STREAM_ROOMS,
  );
  if (!next) return;
  activeStreamRoomIds = next;
  for (const listener of activeStreamRoomListeners) listener();
}

function clearRoomActiveAgent(roomId: string, agentId: string) {
  let roomsChanged = false;
  rooms = rooms.map((room) => {
    if (room.id !== roomId || !room.activeAgentIds?.includes(agentId)) return room;
    roomsChanged = true;
    return {
      ...room,
      activeAgentIds: room.activeAgentIds.filter((id) => id !== agentId),
    };
  });
  const current = snapshots.get(roomId);
  if (current?.room.activeAgentIds?.includes(agentId)) {
    snapshots.set(roomId, {
      ...current,
      room: {
        ...current.room,
        activeAgentIds: current.room.activeAgentIds.filter((id) => id !== agentId),
      },
    });
    emitRoomSnapshotChange(roomId);
  }
  if (roomsChanged) emitChange();
}

function emitAllStreamChanges() {
  for (const roomListeners of streamListenersByRoom.values()) {
    for (const listener of roomListeners) listener();
  }
}

function bridge(): ClubHubTransport | undefined {
  if (overrideBridge) return overrideBridge;
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (desktop && typeof desktop.listClubHubRooms === "function") return desktop;
  return getWebClubHubBridge();
}

export function setClubHubBridgeForTest(next: ClubHubTransport | null): void {
  overrideBridge = next;
  ensureAttached();
}

export function subscribeClubHubGlobalForTest(listener: () => void): () => void {
  return subscribe(listener);
}

export function getClubHubOfflineForTest(): boolean {
  return offlineConfirmed;
}

export function getClubHubRoomsLoadedForTest(): boolean {
  return subscribedBridge === null || roomsLoaded;
}

export function subscribeClubHubRoomSnapshotForTest(
  roomId: string,
  listener: () => void,
): () => void {
  return subscribeRoomSnapshot(roomId, listener);
}

export function subscribeClubHubRoomStreamsForTest(
  roomId: string,
  listener: () => void,
): () => void {
  return subscribeRoomStreams(roomId, listener);
}

export function subscribeClubHubActiveStreamRoomsForTest(listener: () => void): () => void {
  return subscribeActiveStreamRooms(listener);
}

export function refreshClubHubRoomSnapshotForTest(roomId: string): Promise<void> {
  return refreshRoomSnapshot(roomId);
}

export function getClubHubRoomSnapshotForTest(roomId: string): HubRoomSnapshot | null {
  return snapshots.get(roomId) ?? null;
}

export function getClubHubRoomStreamsForTest(roomId: string): readonly HubAgentStream[] {
  return streamLists.get(roomId) ?? EMPTY_STREAMS;
}

export function getClubHubActiveStreamRoomIdsForTest(): ReadonlySet<string> {
  return activeStreamRoomIds;
}

function clearStreamFlushTimer() {
  if (streamFlushTimer !== null) {
    clearTimeout(streamFlushTimer);
    streamFlushTimer = null;
  }
}

function flushStreamRoom(roomId: string) {
  dirtyStreamRooms.delete(roomId);
  rebuildStreamList(roomId);
  emitStreamChange(roomId);
}

function flushDirtyStreams() {
  streamFlushTimer = null;
  if (dirtyStreamRooms.size === 0) return;
  const pending = [...dirtyStreamRooms];
  for (const roomId of pending) {
    if (!streamListenersByRoom.has(roomId)) continue;
    flushStreamRoom(roomId);
  }
}

function scheduleStreamFlush() {
  if (streamFlushTimer !== null) return;
  streamFlushTimer = setTimeout(flushDirtyStreams, STREAM_FLUSH_INTERVAL_MS);
}

function capRoomSnapshotMessages(snapshot: HubRoomSnapshot): HubRoomSnapshot {
  if (snapshot.messages.length <= MAX_ROOM_SNAPSHOT_MESSAGES) return snapshot;
  return {
    ...snapshot,
    messages: snapshot.messages.slice(-MAX_ROOM_SNAPSHOT_MESSAGES),
    hasMore: true,
  };
}

function pruneIdleSnapshots() {
  let idleCount = 0;
  for (const roomId of snapshots.keys()) {
    if (!snapshotListenersByRoom.has(roomId)) idleCount += 1;
  }
  if (idleCount <= MAX_IDLE_ROOM_SNAPSHOTS) return;
  for (const roomId of snapshots.keys()) {
    if (idleCount <= MAX_IDLE_ROOM_SNAPSHOTS) break;
    if (snapshotListenersByRoom.has(roomId)) continue;
    snapshots.delete(roomId);
    idleCount -= 1;
  }
}

function setRoomSnapshot(roomId: string, snapshot: HubRoomSnapshot) {
  const overlaidMessages = overlayPendingAttachmentUploads(roomId, snapshot.messages);
  const nextSnapshot =
    overlaidMessages === snapshot.messages ? snapshot : { ...snapshot, messages: overlaidMessages };
  snapshots.delete(roomId);
  snapshots.set(roomId, nextSnapshot);
  pruneIdleSnapshots();
}

function rebuildStreamList(roomId: string) {
  const roomStreams = streams.get(roomId);
  if (!roomStreams || roomStreams.size === 0) {
    streams.delete(roomId);
    streamLists.delete(roomId);
    syncActiveStreamRoomIds();
    return;
  }
  streamLists.set(roomId, [...roomStreams.values()]);
  syncActiveStreamRoomIds();
}

function roomSortTime(room: HubLocalRoomSummary): string {
  return room.lastMessage?.createdAt ?? room.updatedAt;
}

function mergeRooms(
  existing: readonly HubLocalRoomSummary[],
  updates: readonly HubLocalRoomSummary[],
): readonly HubLocalRoomSummary[] {
  if (updates.length === 0) return existing;
  const byId = new Map(existing.map((room) => [room.id, room]));
  for (const room of updates) byId.set(room.id, room);
  return [...byId.values()].toSorted(
    (a, b) => roomSortTime(b).localeCompare(roomSortTime(a)) || a.id.localeCompare(b.id),
  );
}

async function refreshRooms() {
  const api = bridge();
  const generation = roomsGeneration;
  if (!api || roomsLoadingGeneration === generation) return;
  roomsLoadingGeneration = generation;
  try {
    const nextRooms = await api.listClubHubRooms();
    if (generation !== roomsGeneration || subscribedBridge !== api) return;
    rooms = nextRooms;
    roomsLoaded = true;
    emitChange();
  } catch {
    // 主进程未连接账号或首次拉取异常时保留空列表，并落定初始加载态避免空态组件永久消失。
    if (generation === roomsGeneration && subscribedBridge === api && !roomsLoaded) {
      roomsLoaded = true;
      emitChange();
    }
  } finally {
    if (roomsLoadingGeneration === generation) roomsLoadingGeneration = null;
  }
}

function clearApprovalsRefreshTimer() {
  approvalsRefreshQueued = false;
  if (approvalsRefreshTimer !== null) {
    clearTimeout(approvalsRefreshTimer);
    approvalsRefreshTimer = null;
  }
}

// 同步、房间和审批事件常成批到达，合并为一次审批查询。
function scheduleApprovalsRefresh() {
  if (approvalsRefreshTimer !== null) return;
  approvalsRefreshTimer = setTimeout(() => {
    approvalsRefreshTimer = null;
    void refreshApprovals(true);
  }, APPROVALS_REFRESH_DEBOUNCE_MS);
}

async function refreshApprovals(requeueIfBusy = false) {
  const api = bridge();
  const generation = roomsGeneration;
  if (!api || typeof api.listClubHubApprovals !== "function") return;
  if (approvalsLoadingGeneration === generation) {
    // 查询进行中又有新事件时，结束后补查一次，避免漏掉期间的变化。
    approvalsRefreshQueued ||= requeueIfBusy;
    return;
  }
  approvalsLoadingGeneration = generation;
  try {
    const loaded = await api.listClubHubApprovals();
    if (generation !== roomsGeneration || subscribedBridge !== api) return;
    approvals = loaded;
    approvalsLoaded = true;
    emitChange();
  } catch {
    // 主进程未连接账号时保留空列表。
  } finally {
    if (approvalsLoadingGeneration === generation) {
      approvalsLoadingGeneration = null;
      if (approvalsRefreshQueued) {
        approvalsRefreshQueued = false;
        scheduleApprovalsRefresh();
      }
    }
  }
}

function mergeHubActors(
  base: HubRoomSnapshot["actors"],
  incoming: HubRoomSnapshot["actors"],
): HubRoomSnapshot["actors"] {
  if (!incoming || (incoming.users.length === 0 && incoming.agents.length === 0)) {
    return base;
  }
  if (!base || (base.users.length === 0 && base.agents.length === 0)) {
    return incoming;
  }
  return {
    users: [...new Map([...base.users, ...incoming.users].map((user) => [user.id, user])).values()],
    agents: [
      ...new Map([...base.agents, ...incoming.agents].map((agent) => [agent.id, agent])).values(),
    ],
  };
}

function snapshotHistoryStart(snapshot: HubRoomSnapshot) {
  return (
    snapshot.members.find((m) => m.actorKind === "user" && m.actorId === connectionState.userId)
      ?.visibleFromSeq ?? 1
  );
}

async function refreshRoomSnapshot(roomId: string) {
  const api = bridge();
  if (!api) return;
  try {
    const current = snapshots.get(roomId);
    const isSubscribed = snapshotListenersByRoom.has(roomId);
    const requestedLimit = isSubscribed
      ? Math.max(50, current?.messages.length ?? 50)
      : Math.min(Math.max(50, current?.messages.length ?? 50), MAX_ROOM_SNAPSHOT_MESSAGES);
    const snapshot = await api.getClubHubRoomSnapshot({
      roomId,
      limit: requestedLimit,
    });
    if (snapshot) {
      const latestCurrent = snapshots.get(roomId);
      const stillSubscribed = snapshotListenersByRoom.has(roomId);
      let nextSnapshot = snapshot;
      if (
        stillSubscribed &&
        latestCurrent &&
        latestCurrent.messages.length > 0 &&
        snapshot.messages.length > 0
      ) {
        const floor = snapshotHistoryStart(snapshot);
        const firstFreshSeq =
          snapshot.messages.find((message) => message.seq !== null)?.seq ?? null;
        const olderLoaded =
          firstFreshSeq === null
            ? []
            : latestCurrent.messages.filter(
                (message) =>
                  message.seq !== null && message.seq >= floor && message.seq < firstFreshSeq,
              );
        if (olderLoaded.length > 0) {
          const mergedActors = mergeHubActors(latestCurrent.actors, snapshot.actors);
          nextSnapshot = {
            ...snapshot,
            ...(mergedActors ? { actors: mergedActors } : {}),
            messages: [...olderLoaded, ...snapshot.messages],
            hasMore: latestCurrent.hasMore,
          };
        }
      }
      setRoomSnapshot(roomId, nextSnapshot);
    } else {
      snapshots.delete(roomId);
    }
    emitRoomSnapshotChange(roomId);
  } catch {
    // 忽略瞬时读取失败，等待下一次同步事件刷新。
  }
}

// 只认紧挨在 sync 之前的 rooms 增量：中间隔了别的事件就作废，避免用过期的覆盖判断跳过对已移除房间的刷新。
let roomsJustUpdated: ReadonlySet<string> | null = null;

function handleHubEvent(event: HubClientEvent) {
  if (event.type !== "rooms" && event.type !== "sync") roomsJustUpdated = null;
  switch (event.type) {
    case "state": {
      const accountChanged =
        connectionState.userId !== event.state.userId || connectionState.url !== event.state.url;
      const reconnecting = event.state.status !== "connected";
      const reconnected = !reconnecting && connectionState.status !== "connected";
      connectionState = event.state;
      syncOfflineConfirmation(event.state, accountChanged);
      let clearedStreams = false;
      if (accountChanged) {
        clearApprovalsRefreshTimer();
        clearPendingAttachmentUploads();
        clearRoomAttachmentCaches();
        roomsGeneration += 1;
        roomsLoadingGeneration = null;
        rooms = EMPTY_ROOMS;
        roomsLoaded = false;
        approvals = EMPTY_APPROVALS;
        approvalsLoaded = false;
        snapshots.clear();
        clearedStreams = streams.size > 0;
        clearStreamFlushTimer();
        dirtyStreamRooms.clear();
        streams.clear();
        streamLists.clear();
        clearClubHubOutreaches();
      } else if (reconnecting && streams.size > 0) {
        // 断线或重连期间清空瞬时流式态，避免错过的 done 帧残留僵尸状态。
        clearStreamFlushTimer();
        dirtyStreamRooms.clear();
        streams.clear();
        streamLists.clear();
        clearedStreams = true;
      }
      if (accountChanged) syncActiveStreamRoomIds();
      else if (clearedStreams) syncActiveStreamRoomIds();
      emitChange();
      if (accountChanged) emitAllRoomSnapshotChanges();
      if (clearedStreams) emitAllStreamChanges();
      if (accountChanged || !roomsLoaded) void refreshRooms();
      if (accountChanged || !approvalsLoaded) void refreshApprovals();
      if (accountChanged) {
        for (const roomId of snapshotListenersByRoom.keys()) void refreshRoomSnapshot(roomId);
      }
      // 断线期间可能错过 outreach.updated / custody.updated，重连后补拉。
      if (reconnected && !accountChanged) {
        emitReconnectEpochChange();
        refreshWatchedClubHubOutreaches();
        refreshClubHubCustody();
      } else if (accountChanged || !custodyLoaded) {
        refreshClubHubCustody();
      }
      break;
    }
    case "rooms": {
      roomsJustUpdated = new Set(event.rooms.map((room) => room.id));
      if (event.rooms.length === 0 && roomsLoaded) break;
      rooms = mergeRooms(rooms, event.rooms);
      roomsLoaded = true;
      const clearedStreamRooms: string[] = [];
      for (const room of event.rooms) {
        if (room.kind === "task" && room.taskStatus !== "open" && streams.delete(room.id)) {
          dirtyStreamRooms.delete(room.id);
          streamLists.delete(room.id);
          clearedStreamRooms.push(room.id);
        }
      }
      if (clearedStreamRooms.length > 0) syncActiveStreamRoomIds();
      emitChange();
      for (const roomId of clearedStreamRooms) emitStreamChange(roomId);
      if (event.rooms.some((room) => room.kind === "task")) scheduleApprovalsRefresh();
      break;
    }
    case "sync": {
      // 桥接层在 sync 之前已用 rooms 事件推送这些房间的增量摘要；只有未覆盖的房间
      // （被移除、或只有记忆变化等没有摘要的情况）才回源刷新整个列表。
      const covered = roomsJustUpdated;
      roomsJustUpdated = null;
      for (const roomId of event.roomIds) {
        roomSyncRevisions.set(roomId, (roomSyncRevisions.get(roomId) ?? 0) + 1);
        emitRoomSyncRevisionChange(roomId);
        if (snapshotListenersByRoom.has(roomId)) void refreshRoomSnapshot(roomId);
      }
      if (!covered || !event.roomIds.every((roomId) => covered.has(roomId))) void refreshRooms();
      scheduleApprovalsRefresh();
      break;
    }
    case "message": {
      reconcileCommittedPendingUpload(event.roomId, event.message);
      const current = snapshots.get(event.roomId);
      const merged = current ? mergeMessage(current.messages, event.message) : null;
      // 与快照里已有消息完全一致（重复推送）时不再通知订阅者。
      if (current && merged && merged !== current.messages) {
        const nextActors = mergeHubActors(current.actors, event.actors);
        const nextSnapshot: HubRoomSnapshot = {
          ...current,
          ...(nextActors ? { actors: nextActors } : {}),
          room:
            event.message.seq !== null && event.message.seq > current.room.lastSeq
              ? {
                  ...current.room,
                  lastSeq: event.message.seq,
                  updatedAt: event.message.createdAt,
                }
              : current.room,
          messages: merged,
        };
        setRoomSnapshot(
          event.roomId,
          snapshotListenersByRoom.has(event.roomId)
            ? nextSnapshot
            : capRoomSnapshotMessages(nextSnapshot),
        );
        emitRoomSnapshotChange(event.roomId);
      }
      if (event.message.senderKind === "agent") {
        if (clearClubHubAgentStreamsOnMessage(streams, event.roomId, event.message.senderId)) {
          flushStreamRoom(event.roomId);
        }
        clearRoomActiveAgent(event.roomId, event.message.senderId);
      }
      if (
        event.message.seq !== null &&
        (approvals.some(
          (item) =>
            item.roomId === event.roomId &&
            item.requestSeq === event.message.seq &&
            !item.requestText,
        ) ||
          approvalsLoadingGeneration !== null)
      ) {
        scheduleApprovalsRefresh();
      }
      break;
    }
    case "reaction.updated": {
      const current = snapshots.get(event.reaction.roomId);
      if (current) {
        snapshots.set(event.reaction.roomId, {
          ...current,
          reactions: mergeReaction(current.reactions, event.reaction),
        });
        emitRoomSnapshotChange(event.reaction.roomId);
      }
      break;
    }
    case "approval.updated": {
      const current = snapshots.get(event.approval.roomId);
      if (current) {
        snapshots.set(event.approval.roomId, {
          ...current,
          approvals: mergeApproval(current.approvals, event.approval),
        });
        emitRoomSnapshotChange(event.approval.roomId);
      }
      if (approvals.some((item) => item.id === event.approval.id)) {
        approvals = approvals.map((item) =>
          item.id === event.approval.id ? { ...item, ...event.approval } : item,
        );
        emitChange();
      }
      scheduleApprovalsRefresh();
      break;
    }
    case "stream.delta": {
      const outcome = applyClubHubStreamDelta(streams, event);
      if (outcome.kind === "done") {
        if (outcome.deleted) {
          flushStreamRoom(event.roomId);
        }
        if (!outcome.agentStillStreaming) {
          clearRoomActiveAgent(event.roomId, event.agentId);
        }
        break;
      }
      syncActiveStreamRoomIds();
      dirtyStreamRooms.add(event.roomId);
      if (streamListenersByRoom.has(event.roomId)) {
        scheduleStreamFlush();
      }
      break;
    }
    case "memory.updated": {
      if (event.scope === "owner") {
        ownerMemoryRevision += 1;
        for (const listener of ownerMemoryListeners) listener();
      } else {
        roomSyncRevisions.set(event.scopeId, (roomSyncRevisions.get(event.scopeId) ?? 0) + 1);
        emitRoomSyncRevisionChange(event.scopeId);
      }
      break;
    }
    case "outreach": {
      setClubHubOutreach(event.outreach);
      break;
    }
    case "custody": {
      setClubHubCustody(event.custody);
      break;
    }
    case "presence": {
      for (const [roomId, snapshot] of snapshots) {
        let roomTouched = false;
        const members = snapshot.members.map((member) => {
          if (
            member.actorKind !== event.actorKind ||
            member.actorId !== event.actorId ||
            !member.actor ||
            !("status" in member.actor)
          ) {
            return member;
          }
          roomTouched = true;
          return { ...member, actor: { ...member.actor, status: event.status } };
        });
        if (roomTouched) {
          snapshots.set(roomId, { ...snapshot, members });
          emitRoomSnapshotChange(roomId);
        }
      }
      break;
    }
  }
}

function ensureAttached() {
  const api = bridge();
  if (api === subscribedBridge) return;
  unsubscribeBridge?.();
  unsubscribeBridge = null;
  subscribedBridge = api ?? null;
  reportedFocusKey = "";
  if (streamListenersByRoom.size > 0) scheduleFocusReport();
  clearApprovalsRefreshTimer();
  clearPendingAttachmentUploads();
  clearRoomAttachmentCaches();
  resetOfflineConfirmation();
  connectionState = DISCONNECTED_STATE;
  roomsGeneration += 1;
  roomsLoadingGeneration = null;
  rooms = EMPTY_ROOMS;
  roomsLoaded = false;
  approvals = EMPTY_APPROVALS;
  approvalsLoaded = false;
  snapshots.clear();
  clearStreamFlushTimer();
  dirtyStreamRooms.clear();
  streams.clear();
  streamLists.clear();
  syncActiveStreamRoomIds();
  emitAllRoomSnapshotChanges();
  emitAllStreamChanges();
  if (!api) return;
  unsubscribeBridge = api.onClubHubEvent(handleHubEvent);
  void api
    .getClubHubState()
    .then((state) => {
      if (subscribedBridge !== api) return;
      connectionState = state;
      syncOfflineConfirmation(state, false);
      emitChange();
      if (!roomsLoaded) void refreshRooms();
      if (!approvalsLoaded) void refreshApprovals();
    })
    .catch(() => undefined);
}

function subscribe(listener: Listener) {
  ensureAttached();
  listeners.add(listener);
  if (!roomsLoaded) void refreshRooms();
  if (!approvalsLoaded) void refreshApprovals();
  return () => {
    listeners.delete(listener);
    detachBridgeIfUnused();
  };
}

const roomSnapshotSubscribers = new Map<string, (listener: Listener) => () => void>();
const roomStreamSubscribers = new Map<string, (listener: Listener) => () => void>();
const noopSubscribe = () => () => {};

function getRoomSnapshotSubscriber(roomId: string | null | undefined) {
  if (!roomId) return noopSubscribe;
  let fn = roomSnapshotSubscribers.get(roomId);
  if (!fn) {
    fn = (listener: Listener) => {
      roomSnapshotSubscribers.set(roomId, fn!);
      return subscribeRoomSnapshot(roomId, listener);
    };
    roomSnapshotSubscribers.set(roomId, fn);
  }
  return fn;
}

function getRoomStreamSubscriber(roomId: string | null | undefined) {
  if (!roomId) return noopSubscribe;
  let fn = roomStreamSubscribers.get(roomId);
  if (!fn) {
    fn = (listener: Listener) => {
      roomStreamSubscribers.set(roomId, fn!);
      return subscribeRoomStreams(roomId, listener);
    };
    roomStreamSubscribers.set(roomId, fn);
  }
  return fn;
}

function subscribeRoomSnapshot(roomId: string, listener: Listener) {
  if (!roomId) return () => {};
  ensureAttached();
  let set = snapshotListenersByRoom.get(roomId);
  if (!set) {
    set = new Set();
    snapshotListenersByRoom.set(roomId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      snapshotListenersByRoom.delete(roomId);
      roomSnapshotSubscribers.delete(roomId);
      const current = snapshots.get(roomId);
      if (current) {
        const capped = capRoomSnapshotMessages(current);
        snapshots.delete(roomId);
        snapshots.set(roomId, capped);
      }
      pruneIdleSnapshots();
    }
    detachBridgeIfUnused();
  };
}

// 正在渲染流式正文的房间即查看中的房间，同一轮事件循环内的切换合并后报告给 Hub。
let reportedFocusKey = "";
let focusReportScheduled = false;
function scheduleFocusReport() {
  if (focusReportScheduled) return;
  focusReportScheduled = true;
  queueMicrotask(() => {
    focusReportScheduled = false;
    const roomIds = [...streamListenersByRoom.keys()].toSorted();
    const key = roomIds.join("\n");
    if (key === reportedFocusKey) return;
    reportedFocusKey = key;
    void bridge()
      ?.focusClubHubRooms?.({ roomIds })
      .catch(() => undefined);
  });
}

function subscribeRoomStreams(roomId: string, listener: Listener) {
  if (!roomId) return () => {};
  ensureAttached();
  let set = streamListenersByRoom.get(roomId);
  if (!set) {
    if (dirtyStreamRooms.delete(roomId)) {
      rebuildStreamList(roomId);
    }
    set = new Set();
    streamListenersByRoom.set(roomId, set);
    scheduleFocusReport();
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) {
      streamListenersByRoom.delete(roomId);
      roomStreamSubscribers.delete(roomId);
      scheduleFocusReport();
    }
    detachBridgeIfUnused();
  };
}

function subscribeActiveStreamRooms(listener: Listener) {
  ensureAttached();
  activeStreamRoomListeners.add(listener);
  return () => {
    activeStreamRoomListeners.delete(listener);
    detachBridgeIfUnused();
  };
}

export function readClubHubState(): HubConnectionState {
  return connectionState;
}

export function readClubHubRooms(): readonly HubLocalRoomSummary[] {
  return rooms;
}

export function readClubHubApprovals(): readonly HubLocalApprovalSummary[] {
  return approvals;
}

export function useClubHubState(): HubConnectionState {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureAttached();
      return connectionState;
    },
    () => DISCONNECTED_STATE,
  );
}

export function useClubHubHasSession(): boolean {
  return hasClubHubSession(useClubHubState());
}

export function useClubHubOffline(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureAttached();
      return offlineConfirmed;
    },
    () => false,
  );
}

export function useClubHubReconnectEpoch(): number {
  return useSyncExternalStore(
    (listener) => {
      ensureAttached();
      reconnectListeners.add(listener);
      syncOnlineListener();
      return () => {
        reconnectListeners.delete(listener);
        syncOnlineListener();
      };
    },
    () => reconnectEpoch,
    () => 0,
  );
}

export function useClubHubRooms(): readonly HubLocalRoomSummary[] {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureAttached();
      return rooms;
    },
    () => EMPTY_ROOMS,
  );
}

export function useClubHubRoomsLoaded(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureAttached();
      return subscribedBridge === null || roomsLoaded;
    },
    () => false,
  );
}

export function useClubHubApprovals(): readonly HubLocalApprovalSummary[] {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureAttached();
      return approvals;
    },
    () => EMPTY_APPROVALS,
  );
}

export function useClubHubRoomSnapshot(
  roomId: string | null | undefined,
  refreshOnMount = true,
): HubRoomSnapshot | null {
  const snapshot = useSyncExternalStore(
    getRoomSnapshotSubscriber(roomId),
    () => {
      if (!roomId) return null;
      ensureAttached();
      return snapshots.get(roomId) ?? null;
    },
    () => null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 切换房间时从主进程本地 SQLite 拉取该房间快照。
  useEffect(() => {
    if (!roomId || !refreshOnMount) return;
    ensureAttached();
    void refreshRoomSnapshot(roomId);
  }, [roomId, refreshOnMount]);
  return snapshot;
}

function useRoomStreamSelection<T>(
  roomId: string | null | undefined,
  select: (streams: readonly HubAgentStream[]) => T,
  equal?: (a: T, b: T) => boolean,
): T {
  return useSyncExternalStoreWithSelector(
    getRoomStreamSubscriber(roomId),
    () => {
      if (!roomId) return EMPTY_STREAMS;
      ensureAttached();
      return streamLists.get(roomId) ?? EMPTY_STREAMS;
    },
    () => EMPTY_STREAMS,
    select,
    equal,
  );
}

export function useClubHubRoomHasActiveStreams(roomId: string | null | undefined): boolean {
  return useRoomStreamSelection(roomId, (streams) => streams.length > 0);
}

// Only membership and order affect the timeline. Each mounted row reads its own content.
export function useClubHubStreamRows(roomId: string) {
  return useRoomStreamSelection(
    roomId,
    (streams) =>
      selectClubHubDisplayStreams(streams).map(({ runId, agentId }) => ({ runId, agentId })),
    (a, b) =>
      a.length === b.length &&
      a.every((row, i) => row.runId === b[i]?.runId && row.agentId === b[i]?.agentId),
  );
}

export function useClubHubStream(roomId: string, runId: string, showText: boolean) {
  return useRoomStreamSelection(
    roomId,
    (streams) => streams.find((stream) => stream.runId === runId),
    (a, b) =>
      a === b ||
      (!showText &&
        a?.runId === b?.runId &&
        a?.roomId === b?.roomId &&
        a?.agentId === b?.agentId &&
        a?.status === b?.status),
  );
}

export function useClubHubActiveStreamRoomIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeActiveStreamRooms,
    () => {
      ensureAttached();
      return activeStreamRoomIds;
    },
    () => EMPTY_ACTIVE_STREAM_ROOMS,
  );
}

/** 单个会话渲染所需的房间切片：子任务、被引用的任务、这些任务的待审批数与流式态。 */
export interface ClubHubRoomScope {
  readonly rooms: readonly HubLocalRoomSummary[];
  readonly pendingApprovalsByTask: ReadonlyMap<string, number>;
  readonly activeStreamRoomIds: ReadonlySet<string>;
}

const EMPTY_ROOM_SCOPE: ClubHubRoomScope = {
  rooms: EMPTY_ROOMS,
  pendingApprovalsByTask: new Map(),
  activeStreamRoomIds: EMPTY_ACTIVE_STREAM_ROOMS,
};

function sameRoomScope(a: ClubHubRoomScope, b: ClubHubRoomScope): boolean {
  if (a.rooms.length !== b.rooms.length) return false;
  for (let index = 0; index < a.rooms.length; index += 1) {
    if (a.rooms[index] !== b.rooms[index]) return false;
  }
  if (a.pendingApprovalsByTask.size !== b.pendingApprovalsByTask.size) return false;
  for (const [taskId, count] of a.pendingApprovalsByTask) {
    if (b.pendingApprovalsByTask.get(taskId) !== count) return false;
  }
  if (a.activeStreamRoomIds.size !== b.activeStreamRoomIds.size) return false;
  for (const roomId of a.activeStreamRoomIds) {
    if (!b.activeStreamRoomIds.has(roomId)) return false;
  }
  return true;
}

function selectRoomScope(roomId: string, referencedRoomIds: ReadonlySet<string>): ClubHubRoomScope {
  const scopedRooms = rooms.filter(
    (room) => room.parentRoomId === roomId || referencedRoomIds.has(room.id),
  );
  const scopedIds = new Set(scopedRooms.map((room) => room.id));
  const pendingApprovalsByTask = new Map<string, number>();
  for (const approval of approvals) {
    if (approval.status !== "pending" || approval.taskRoomId === null) continue;
    if (!scopedIds.has(approval.taskRoomId)) continue;
    pendingApprovalsByTask.set(
      approval.taskRoomId,
      (pendingApprovalsByTask.get(approval.taskRoomId) ?? 0) + 1,
    );
  }
  const scopedActive = new Set<string>();
  for (const id of activeStreamRoomIds) if (scopedIds.has(id)) scopedActive.add(id);
  return {
    rooms: scopedRooms,
    pendingApprovalsByTask,
    activeStreamRoomIds: scopedActive.size === 0 ? EMPTY_ACTIVE_STREAM_ROOMS : scopedActive,
  };
}

/** 切片内容不变时返回同一引用，其他房间变化不会让订阅者重渲染。 */
export function createClubHubRoomScopeGetter(
  roomId: string,
  referencedRoomIds: readonly string[],
): () => ClubHubRoomScope {
  const referenced = new Set(referencedRoomIds);
  let sourceRooms: readonly HubLocalRoomSummary[] | null = null;
  let sourceApprovals: readonly HubLocalApprovalSummary[] | null = null;
  let sourceActive: ReadonlySet<string> | null = null;
  let value = EMPTY_ROOM_SCOPE;
  return () => {
    ensureAttached();
    if (
      sourceRooms === rooms &&
      sourceApprovals === approvals &&
      sourceActive === activeStreamRoomIds
    ) {
      return value;
    }
    sourceRooms = rooms;
    sourceApprovals = approvals;
    sourceActive = activeStreamRoomIds;
    const next = selectRoomScope(roomId, referenced);
    if (!sameRoomScope(value, next)) value = next;
    return value;
  };
}

function subscribeRoomScope(listener: Listener) {
  const unsubscribeGlobal = subscribe(listener);
  activeStreamRoomListeners.add(listener);
  return () => {
    activeStreamRoomListeners.delete(listener);
    unsubscribeGlobal();
  };
}

export function subscribeClubHubRoomScopeForTest(listener: () => void): () => void {
  return subscribeRoomScope(listener);
}

export function useClubHubRoomScope(
  roomId: string,
  referencedRoomIds: readonly string[],
): ClubHubRoomScope {
  const referencedKey = referencedRoomIds.join("\n");
  // React Compiler 按 roomId/referencedKey 缓存 getter，切片引用才能跨渲染保持稳定。
  const getSnapshot = createClubHubRoomScopeGetter(
    roomId,
    referencedKey ? referencedKey.split("\n") : [],
  );
  return useSyncExternalStore(subscribeRoomScope, getSnapshot, () => EMPTY_ROOM_SCOPE);
}

export function readClubHubRoomLastReadSeq(roomId: string): number | null {
  ensureAttached();
  const room = rooms.find((candidate) => candidate.id === roomId);
  return room ? room.lastReadSeq : null;
}

export function useClubHubRoomLastReadSeq(roomId: string): number | null {
  return useSyncExternalStore(
    subscribe,
    () => readClubHubRoomLastReadSeq(roomId),
    () => null,
  );
}

export function useClubHubPendingApprovalCount(taskRoomId: string): number {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureAttached();
      let count = 0;
      for (const approval of approvals) {
        if (approval.taskRoomId === taskRoomId && approval.status === "pending") count += 1;
      }
      return count;
    },
    () => 0,
  );
}

export function useClubHubRoomHasActiveStream(roomId: string): boolean {
  return useSyncExternalStore(
    subscribeActiveStreamRooms,
    () => {
      ensureAttached();
      return activeStreamRoomIds.has(roomId);
    },
    () => false,
  );
}

export { hubMessageText };

function requireBridge() {
  const api = bridge();
  if (!api) throw new Error(m(msg("Club Hub isn't configured or isn't available here")));
  return api;
}

function applyPendingAttachmentToSnapshot(roomId: string, message: HubLocalMessage) {
  const current = snapshots.get(roomId);
  if (!current) return;
  const merged = mergeMessage(current.messages, message);
  if (merged === current.messages) return;
  setRoomSnapshot(roomId, { ...current, messages: merged });
  emitRoomSnapshotChange(roomId);
}

async function runPendingAttachmentUpload(entry: PendingAttachmentUpload): Promise<void> {
  if (entry.inFlight || entry.disposed) return;
  entry.inFlight = true;
  const generation = roomsGeneration;
  const key = pendingAttachmentUploadKey(entry.roomId, entry.clientMsgId);
  try {
    if (!entry.prepared) {
      const files: PreparedHubUploadFile[] = [];
      for (const file of entry.files) {
        files.push(await prepareHubAttachmentUploadFile(file));
        if (entry.disposed || pendingAttachmentUploads.get(key) !== entry) return;
      }
      entry.prepared = files;
    }
    const committed = await requireBridge().sendClubHubAttachmentMessage({
      roomId: entry.roomId,
      clientMsgId: entry.clientMsgId,
      text: entry.text,
      ...(entry.mentions.length > 0 ? { mentions: [...entry.mentions] } : {}),
      ...(entry.replyToSeq === undefined ? {} : { replyToSeq: entry.replyToSeq }),
      files: [...entry.prepared],
    });
    if (pendingAttachmentUploads.get(key) === entry) {
      pendingAttachmentUploads.delete(key);
      await seedCommittedAttachmentsFromUpload(entry, committed);
      releasePendingAttachmentUpload(entry);
    }
    if (generation !== roomsGeneration) return;
    const current = snapshots.get(entry.roomId);
    if (current) {
      const merged = mergeMessage(current.messages, committed);
      if (merged !== current.messages) {
        setRoomSnapshot(entry.roomId, {
          ...current,
          room:
            committed.seq !== null && committed.seq > current.room.lastSeq
              ? { ...current.room, lastSeq: committed.seq, updatedAt: committed.createdAt }
              : current.room,
          messages: merged,
        });
        emitRoomSnapshotChange(entry.roomId);
      }
    }
  } catch (reason) {
    if (entry.disposed || pendingAttachmentUploads.get(key) !== entry) return;
    entry.inFlight = false;
    entry.message = {
      ...entry.message,
      state: "failed",
      error: reason instanceof Error ? reason.message : m(msg("Couldn't send the attachments")),
    };
    applyPendingAttachmentToSnapshot(entry.roomId, entry.message);
  }
}

export interface EnqueueClubHubAttachmentMessageInput {
  readonly roomId: string;
  readonly clientMsgId?: string;
  readonly text: string;
  readonly mentions?: readonly HubAttachmentMention[];
  readonly replyToSeq?: number;
  readonly files: readonly {
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly file: File;
  }[];
}

/**
 * Optimistically inserts a local attachment message so images render immediately without blocking
 * the composer, uploads in the background with optional thumbnails, seeds the local cache on
 * commit, and retains local files for idempotent retry if upload fails.
 */
export async function enqueueClubHubAttachmentMessage(
  input: EnqueueClubHubAttachmentMessageInput,
): Promise<HubLocalMessage> {
  const senderId = connectionState.userId;
  const startGeneration = roomsGeneration;
  if (!senderId) throw new Error(m(msg("Sign in to connect to the message service")));
  const clientMsgId = input.clientMsgId ?? randomUUID();
  const key = pendingAttachmentUploadKey(input.roomId, clientMsgId);
  const existing = pendingAttachmentUploads.get(key);
  if (existing) {
    if (existing.message.state === "failed") {
      return retryClubHubMessage(input.roomId, clientMsgId);
    }
    return existing.message;
  }

  const headerDimensions = await Promise.all(
    input.files.map(({ file, name, mimeType }) =>
      readHubImageHeaderDimensions(file, { name, mimeType }),
    ),
  );
  if (roomsGeneration !== startGeneration || connectionState.userId !== senderId) {
    throw new Error(m(msg("The message service connection changed")));
  }
  const localPreviewReleases: (() => void)[] = [];
  const localAttachmentIds: string[] = [];
  const localAttachments: HubRoomAttachment[] = [];

  try {
    for (const [index, item] of input.files.entries()) {
      const localAttachmentId = `local:${clientMsgId}:${index}`;
      const dimensions = headerDimensions[index];
      localAttachments.push({
        id: localAttachmentId,
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
      });
      if (isClubHubImageAttachment(item)) {
        localAttachmentIds.push(localAttachmentId);
        const cacheKey = roomImageCacheKey(input.roomId, localAttachmentId, "original");
        localPreviewReleases.push(roomImageCache.retain(cacheKey));
        await seedRoomImageCache(input.roomId, localAttachmentId, "original", item.file).catch(
          () => undefined,
        );
      }
    }
    if (roomsGeneration !== startGeneration || connectionState.userId !== senderId) {
      throw new Error(m(msg("The message service connection changed")));
    }
  } catch (error) {
    while (localPreviewReleases.length > 0) localPreviewReleases.pop()?.();
    for (const localId of localAttachmentIds) {
      roomImageCache.invalidate(roomImageCacheKey(input.roomId, localId, "original"));
    }
    throw error;
  }

  const optimistic: HubLocalMessage = {
    id: `local:${clientMsgId}`,
    roomId: input.roomId,
    seq: null,
    clientMsgId,
    senderKind: "user",
    senderId,
    msgType: "text",
    body: { text: input.text },
    replyToSeq: input.replyToSeq ?? null,
    mentions: input.mentions ? [...input.mentions] : [],
    attachments: localAttachments,
    createdAt: new Date().toISOString(),
    state: "pending",
  };

  const entry: PendingAttachmentUpload = {
    roomId: input.roomId,
    clientMsgId,
    text: input.text,
    mentions: input.mentions ? [...input.mentions] : [],
    replyToSeq: input.replyToSeq,
    files: input.files,
    localPreviewReleases,
    localAttachmentIds,
    message: optimistic,
    inFlight: false,
    disposed: false,
  };
  pendingAttachmentUploads.set(key, entry);
  applyPendingAttachmentToSnapshot(input.roomId, optimistic);
  void runPendingAttachmentUpload(entry);
  return optimistic;
}

export async function retryClubHubMessage(roomId: string, clientMsgId: string) {
  const key = pendingAttachmentUploadKey(roomId, clientMsgId);
  const entry = pendingAttachmentUploads.get(key);
  if (entry) {
    const { error: _cleared, ...previous } = entry.message;
    entry.message = { ...previous, state: "pending" };
    applyPendingAttachmentToSnapshot(roomId, entry.message);
    void runPendingAttachmentUpload(entry);
    return entry.message;
  }
  return requireBridge().retryClubHubMessage({ roomId, clientMsgId });
}

/** 删除从未送达的失败消息：桥接层删掉本地记录后，当前快照里也立即去掉。 */
export async function discardClubHubMessage(roomId: string, clientMsgId: string) {
  const key = pendingAttachmentUploadKey(roomId, clientMsgId);
  const entry = pendingAttachmentUploads.get(key);
  if (entry) {
    pendingAttachmentUploads.delete(key);
    releasePendingAttachmentUpload(entry);
    const current = snapshots.get(roomId);
    if (current) {
      setRoomSnapshot(roomId, {
        ...current,
        messages: current.messages.filter((message) => message.id !== entry.message.id),
      });
      emitRoomSnapshotChange(roomId);
    }
    return;
  }
  const discard = requireBridge().discardClubHubMessage;
  if (!discard) throw new Error(m(msg("This version can't delete failed messages. Update Club.")));
  await discard({ roomId, clientMsgId });
  const current = snapshots.get(roomId);
  if (!current) return;
  setRoomSnapshot(roomId, {
    ...current,
    messages: current.messages.filter(
      (message) =>
        message.clientMsgId !== clientMsgId ||
        message.senderKind !== "user" ||
        message.senderId !== connectionState.userId,
    ),
  });
  emitRoomSnapshotChange(roomId);
}

export function sendClubHubAttachmentMessage(input: HubSendAttachmentMessageInput) {
  return requireBridge().sendClubHubAttachmentMessage(input);
}

export async function readClubHubAttachment(
  input: HubRoomAttachmentReadInput,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    throw new DOMException("Attachment read cancelled", "AbortError");
  }
  const api = requireBridge();
  if (!signal) {
    return api.readClubHubAttachment(input);
  }
  const requestId = input.requestId ?? randomUUID();
  const onAbort = () => {
    void api.cancelClubHubAttachmentRead?.(requestId).catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const bytes = await api.readClubHubAttachment({ ...input, requestId });
    if (signal.aborted) {
      throw new DOMException("Attachment read cancelled", "AbortError");
    }
    return bytes;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function sendClubHubMessage(input: HubSendMessageInput): Promise<HubLocalMessage> {
  const message = await requireBridge().sendClubHubMessage(input);
  // 桥接层发送时已推送同一条乐观消息的 message 事件；快照里已有则不再重复合并与通知。
  const current = snapshots.get(input.roomId);
  if (current) {
    const merged = mergeMessage(current.messages, message);
    if (merged !== current.messages) {
      snapshots.set(input.roomId, { ...current, messages: merged });
      emitRoomSnapshotChange(input.roomId);
    }
  }
  return message;
}

export async function loadOlderClubHubMessages(
  roomId: string,
  beforeSeq: number,
): Promise<{ readonly hasMore: boolean; readonly messages: readonly HubLocalMessage[] }> {
  const older = await requireBridge().getClubHubRoomSnapshot({ roomId, beforeSeq, limit: 50 });
  if (!older) return { hasMore: false, messages: [] };
  const current = snapshots.get(roomId);
  if (!current) {
    snapshots.set(roomId, older);
    emitRoomSnapshotChange(roomId);
    return { hasMore: older.hasMore, messages: older.messages };
  }
  if (snapshotHistoryStart(older) !== snapshotHistoryStart(current))
    return { hasMore: current.hasMore, messages: [] };
  const merged = mergeMessagesBatch(current.messages, older.messages);
  const mergedActors = mergeHubActors(older.actors, current.actors);
  snapshots.set(roomId, {
    ...current,
    ...(mergedActors ? { actors: mergedActors } : {}),
    messages: merged,
    hasMore: older.hasMore,
  });
  emitRoomSnapshotChange(roomId);
  return { hasMore: older.hasMore, messages: older.messages };
}

export async function markClubHubRoomRead(roomId: string, lastReadSeq: number) {
  const api = bridge();
  if (!api) return;
  await api.markClubHubRoomRead({ roomId, lastReadSeq });
}

export async function createClubHubRoom(input: HubCreateRoomInput): Promise<HubRoom> {
  return (await requireBridge().createClubHubRoom(input)).room;
}

export async function setClubHubTaskStatus(input: HubSetTaskStatusInput): Promise<HubRoom> {
  const { room } = await requireBridge().setClubHubTaskStatus(input);
  const current = snapshots.get(input.roomId);
  const clearedStream = input.taskStatus !== "open" && streams.delete(input.roomId);
  if (clearedStream) {
    dirtyStreamRooms.delete(input.roomId);
    streamLists.delete(input.roomId);
    syncActiveStreamRoomIds();
  }
  if (current) {
    snapshots.set(input.roomId, { ...current, room });
    emitRoomSnapshotChange(input.roomId);
  }
  if (clearedStream) emitStreamChange(input.roomId);
  emitChange();
  return room;
}

export async function takeoverClubHubTask(input: HubTakeoverTaskInput): Promise<HubRoom> {
  const bridge = requireBridge();
  if (!bridge.takeoverClubHubTask) {
    throw new Error(m(msg("Update the app to take over unassigned tasks.")));
  }
  const { room } = await bridge.takeoverClubHubTask(input);
  const current = snapshots.get(input.roomId);
  if (current) {
    snapshots.set(input.roomId, { ...current, room });
    emitRoomSnapshotChange(input.roomId);
  }
  emitChange();
  return room;
}

export async function completeClubHubTask(roomId: string): Promise<HubRoom> {
  // 只在仍进行中时验收，避免覆盖别处刚做的废弃；回告卡由 Hub 在完成时生成。
  return setClubHubTaskStatus({
    roomId,
    taskStatus: "done",
    expectedStatus: "open",
  });
}

export async function toggleClubHubReaction(
  input: HubToggleReactionInput,
): Promise<HubToggleReactionResult> {
  const result = await requireBridge().toggleClubHubReaction(input);
  const current = snapshots.get(input.roomId);
  if (current) {
    snapshots.set(input.roomId, {
      ...current,
      reactions: mergeReaction(current.reactions, result),
    });
    emitRoomSnapshotChange(input.roomId);
  }
  return result;
}

export async function decideClubHubApproval(
  input: HubDecideAgentApprovalInput,
): Promise<HubDecideAgentApprovalResult> {
  const result = await requireBridge().decideClubHubApproval(input);
  const current = snapshots.get(input.roomId);
  if (current) {
    snapshots.set(input.roomId, {
      ...current,
      approvals: mergeApproval(current.approvals, result.approval),
    });
    emitRoomSnapshotChange(input.roomId);
  }
  if (approvals.some((item) => item.id === result.approval.id)) {
    approvals = approvals.map((item) =>
      item.id === result.approval.id
        ? {
            ...item,
            ...result.approval,
            taskNumber: result.taskRoom?.taskNumber ?? item.taskNumber,
          }
        : item,
    );
    emitChange();
  }
  // 审批列表由桥接层随后推送的 approval.updated 事件刷新，这里不再额外查询。
  return result;
}

/** Owner 撤回任务线程的整条线程授权；审批状态经 approval.updated 事件回流到快照。 */
export async function revokeClubHubTaskGrant(roomId: string) {
  return requireBridge().revokeClubHubTaskGrant({ roomId });
}

export async function joinClubHubRoom(roomId: string): Promise<HubRoom> {
  return (await requireBridge().joinClubHubRoom({ roomId })).room;
}

export async function addClubHubMember(input: HubAddRoomMemberInput) {
  const result = await requireBridge().addClubHubMember(input);
  if (snapshots.has(input.roomId)) void refreshRoomSnapshot(input.roomId);
  return result;
}

export async function searchClubHubUsers(input: HubSearchInput): Promise<readonly HubUser[]> {
  return (await requireBridge().searchClubHubUsers(input)).users;
}

export async function searchClubHubAgents(
  input: HubAgentSearchInput,
): Promise<readonly HubAgent[]> {
  return (await requireBridge().searchClubHubAgents(input)).agents;
}

/** Owner 设置 Agent 是否接受跨 Owner 协作；关闭时他人的协作申请自动拒绝。 */
/** 外派私聊：Owner 看进度、记录与终止，同事拒收某个 Agent 的外派。旧版桌面没有此通道。 */
export const clubHubOutreaches = makeClubHubOutreachClient((input) => {
  const request = requireBridge().requestClubHubOutreach;
  if (!request)
    throw new Error(m(msg("This version doesn't support agent outreach. Update Club.")));
  return request(input);
});

export function clubHubSupportsOutreach(): boolean {
  return typeof bridge()?.requestClubHubOutreach === "function";
}

function emitOutreachChange(outreachId: string) {
  for (const listener of outreachListeners.get(outreachId) ?? []) listener();
}

/** Keeps the newest copy: a late HTTP read must not roll back a fresher realtime frame. */
function setClubHubOutreach(next: HubOutreach) {
  const current = outreaches.get(next.id);
  if (current && Date.parse(current.updatedAt) > Date.parse(next.updatedAt)) return;
  outreaches.set(next.id, next);
  emitOutreachChange(next.id);
}

function clearClubHubOutreaches() {
  const ids = [...outreaches.keys()];
  outreaches.clear();
  outreachLoads.clear();
  outreachBlockedAgents.clear();
  outreachBlockLoads.clear();
  custodyState = null;
  custodyLoaded = false;
  for (const id of ids) emitOutreachChange(id);
  for (const listener of outreachBlockListeners) listener();
  for (const listener of custodyListeners) listener();
}

function setClubHubCustody(next: HubCustodyConfig | null) {
  custodyState = next;
  custodyLoaded = true;
  for (const listener of custodyListeners) listener();
}

function refreshClubHubCustody() {
  if (!clubHubSupportsOutreach()) return;
  clubHubOutreaches.custodyRead().then(
    (next) => setClubHubCustody(next),
    () => {
      // 旧版 Hub 或断线时忽略，重连后再补拉。
    },
  );
}

/** Owner's live custody configuration (active agent, countdown, greeting); null when inactive. */
export function useClubHubCustody(): HubCustodyConfig | null {
  return useSyncExternalStore(
    (listener) => {
      ensureAttached();
      custodyListeners.add(listener);
      if (!custodyLoaded) refreshClubHubCustody();
      return () => {
        custodyListeners.delete(listener);
        detachBridgeIfUnused();
      };
    },
    () => custodyState,
    () => null,
  );
}

export async function stopClubHubCustody(): Promise<void> {
  await clubHubOutreaches.custodyStop();
  setClubHubCustody(null);
}

export async function noteOnlyClubHubOutreach(outreachId: string): Promise<HubOutreachPublic> {
  const outreach = await clubHubOutreaches.noteOnly(outreachId);
  applyClubHubPublicOutreach(outreach);
  return outreach;
}

function loadClubHubOutreach(outreachId: string) {
  if (outreachLoads.has(outreachId) || !clubHubSupportsOutreach()) return;
  outreachLoads.add(outreachId);
  clubHubOutreaches.read(outreachId).then(setClubHubOutreach, () => {
    // 读取失败（旧版 Hub 或断线）时允许下次订阅重试，卡片先按确认结果展示。
    outreachLoads.delete(outreachId);
  });
}

function refreshWatchedClubHubOutreaches() {
  for (const outreachId of outreachListeners.keys()) {
    outreachLoads.delete(outreachId);
    loadClubHubOutreach(outreachId);
  }
}

/** The Owner's live outreach: read once, then kept current by outreach.updated frames. */
export function useClubHubOutreach(outreachId: string | null | undefined): HubOutreach | null {
  return useSyncExternalStore(
    (listener) => {
      if (!outreachId) return () => {};
      ensureAttached();
      let set = outreachListeners.get(outreachId);
      if (!set) {
        set = new Set();
        outreachListeners.set(outreachId, set);
      }
      set.add(listener);
      loadClubHubOutreach(outreachId);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) outreachListeners.delete(outreachId);
        detachBridgeIfUnused();
      };
    },
    () => (outreachId ? (outreaches.get(outreachId) ?? null) : null),
    () => null,
  );
}

export async function terminateClubHubOutreach(outreachId: string): Promise<HubOutreach> {
  const outreach = await clubHubOutreaches.terminate(outreachId);
  setClubHubOutreach(outreach);
  return outreach;
}

function applyClubHubPublicOutreach(outreach: HubOutreachPublic) {
  let roomsChanged = false;
  rooms = rooms.map((room) => {
    if (room.outreach?.id !== outreach.id) return room;
    roomsChanged = true;
    return { ...room, outreach };
  });
  if (roomsChanged) emitChange();
  for (const [roomId, snapshot] of snapshots) {
    if (snapshot.room.outreach?.id !== outreach.id) continue;
    setRoomSnapshot(roomId, { ...snapshot, room: { ...snapshot.room, outreach } });
    emitRoomSnapshotChange(roomId);
  }
}

export async function endClubHubOutreach(outreachId: string): Promise<HubOutreachPublic> {
  const outreach = await clubHubOutreaches.end(outreachId);
  applyClubHubPublicOutreach(outreach);
  return outreach;
}

export async function updateClubHubOutreach(
  outreachId: string,
  patch: HubUpdateOutreachInput,
): Promise<HubOutreach> {
  const outreach = await clubHubOutreaches.update(outreachId, patch);
  setClubHubOutreach(outreach);
  return outreach;
}

function applyOutreachBlock(agentId: string, blocked: boolean) {
  if (blocked === outreachBlockedAgents.has(agentId)) return;
  if (blocked) outreachBlockedAgents.add(agentId);
  else outreachBlockedAgents.delete(agentId);
  for (const listener of outreachBlockListeners) listener();
}

function loadClubHubOutreachBlock(agentId: string) {
  if (outreachBlockLoads.has(agentId) || !clubHubSupportsOutreach()) return;
  outreachBlockLoads.add(agentId);
  clubHubOutreaches.blockStatus(agentId).then(
    (result) => applyOutreachBlock(agentId, result.blocked),
    // 旧版 Hub 或断线时允许下次订阅重试。
    () => outreachBlockLoads.delete(agentId),
  );
}

/** Whether this user stopped receiving the agent's outreach; read once per agent, then kept here. */
export function useClubHubOutreachBlocked(agentId: string | null | undefined): boolean {
  return useSyncExternalStore(
    (listener) => {
      if (agentId) loadClubHubOutreachBlock(agentId);
      outreachBlockListeners.add(listener);
      return () => {
        outreachBlockListeners.delete(listener);
      };
    },
    () => (agentId ? outreachBlockedAgents.has(agentId) : false),
    () => false,
  );
}

export async function setClubHubOutreachBlocked(agentId: string, blocked: boolean) {
  const result = blocked
    ? await clubHubOutreaches.block(agentId)
    : await clubHubOutreaches.unblock(agentId);
  outreachBlockLoads.add(agentId);
  applyOutreachBlock(agentId, result.blocked);
  return result;
}

export async function setClubHubRoomPrefs(input: HubSetRoomPrefsInput) {
  return requireBridge().setClubHubRoomPrefs(input);
}

export async function setClubHubAgentCollaboration(agentId: string, enabled: boolean) {
  return requireBridge().setClubHubAgentCollaboration({ agentId, enabled });
}

export async function listClubHubPublicRooms(input: HubSearchInput): Promise<readonly HubRoom[]> {
  return (await requireBridge().listClubHubPublicRooms(input)).rooms;
}

export function clubHubSupportsPushPreferences(): boolean {
  const api = bridge();
  return Boolean(api?.getClubHubPushPreferences && api.updateClubHubPushPreferences);
}

export async function getClubHubPushPreferences(): Promise<HubPushPreferencesResult> {
  const api = requireBridge();
  if (!api.getClubHubPushPreferences)
    throw new Error(m(msg("This version can't sync phone notification settings")));
  return api.getClubHubPushPreferences();
}

const roomSyncRevisions = new Map<string, number>();
const roomSyncRevisionListeners = new Map<string, Set<Listener>>();

function emitRoomSyncRevisionChange(roomId: string) {
  const roomListeners = roomSyncRevisionListeners.get(roomId);
  if (!roomListeners) return;
  for (const listener of roomListeners) listener();
}

export function useClubHubRoomSyncRevision(roomId: string): number {
  return useSyncExternalStore(
    (listener) => {
      ensureAttached();
      let set = roomSyncRevisionListeners.get(roomId);
      if (!set) {
        set = new Set();
        roomSyncRevisionListeners.set(roomId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) roomSyncRevisionListeners.delete(roomId);
        detachBridgeIfUnused();
      };
    },
    () => roomSyncRevisions.get(roomId) ?? 0,
    () => 0,
  );
}

export async function updateClubHubPushPreferences(
  patch: HubPushPreferencesPatch,
): Promise<HubPushPreferencesResult> {
  const api = requireBridge();
  if (!api.updateClubHubPushPreferences)
    throw new Error(m(msg("This version can't sync phone notification settings")));
  return api.updateClubHubPushPreferences(patch);
}

export type PutClubMemoryOutcome =
  | { readonly ok: true; readonly memory: ClubMemory }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly message: string;
      readonly memory: ClubMemory;
    };

export function useClubHubOwnerMemoryRevision(): number {
  return useSyncExternalStore(
    (listener) => {
      ensureAttached();
      ownerMemoryListeners.add(listener);
      return () => {
        ownerMemoryListeners.delete(listener);
      };
    },
    () => {
      ensureAttached();
      return ownerMemoryRevision;
    },
    () => 0,
  );
}

export async function getClubHubOwnerMemory(): Promise<ClubMemory> {
  const api = requireBridge();
  if (!api.getClubHubOwnerMemory)
    throw new Error(m(msg("This version doesn't support owner memory")));
  return (await api.getClubHubOwnerMemory()).memory;
}

export async function putClubHubOwnerMemory(
  input: ClubMemoryPutInput,
): Promise<PutClubMemoryOutcome> {
  const api = requireBridge();
  if (!api.putClubHubOwnerMemory) throw new Error(m(msg("This version can't save owner memory")));
  const result = await api.putClubHubOwnerMemory(input);
  if ("code" in result && result.code === "conflict") {
    return { ok: false, conflict: true, message: result.message, memory: result.memory };
  }
  return { ok: true, memory: result.memory };
}

export async function getClubHubRoomMemory(roomId: string): Promise<ClubMemory> {
  const api = requireBridge();
  if (!api.getClubHubRoomMemory)
    throw new Error(m(msg("This version doesn't support the group Notebook")));
  return (await api.getClubHubRoomMemory({ roomId })).memory;
}

export async function putClubHubRoomMemory(
  roomId: string,
  input: ClubMemoryPutInput,
): Promise<PutClubMemoryOutcome> {
  const api = requireBridge();
  if (!api.putClubHubRoomMemory)
    throw new Error(m(msg("This version can't save the group Notebook")));
  const result = await api.putClubHubRoomMemory({ roomId, ...input });
  if ("code" in result && result.code === "conflict") {
    return { ok: false, conflict: true, message: result.message, memory: result.memory };
  }
  roomSyncRevisions.set(roomId, (roomSyncRevisions.get(roomId) ?? 0) + 1);
  emitRoomSyncRevisionChange(roomId);
  return { ok: true, memory: result.memory };
}

export async function listClubHubRoomMemoryRequests(
  roomId: string,
): Promise<readonly HubRoomMemoryRequest[]> {
  const api = requireBridge();
  if (!api.listClubHubRoomMemoryRequests) return [];
  return (await api.listClubHubRoomMemoryRequests({ roomId })).requests;
}

export async function answerClubHubRoomMemoryRequest(
  input: { readonly roomId: string; readonly requestId: string } & HubAnswerRoomMemoryRequestInput,
): Promise<HubRoomMemoryRequest> {
  const api = requireBridge();
  if (!api.answerClubHubRoomMemoryRequest)
    throw new Error(m(msg("This version can't handle group memory confirmation cards")));
  const { request } = await api.answerClubHubRoomMemoryRequest(input);
  roomSyncRevisions.set(input.roomId, (roomSyncRevisions.get(input.roomId) ?? 0) + 1);
  emitRoomSyncRevisionChange(input.roomId);
  if (request.roomId !== input.roomId) {
    roomSyncRevisions.set(request.roomId, (roomSyncRevisions.get(request.roomId) ?? 0) + 1);
    emitRoomSyncRevisionChange(request.roomId);
  }
  return request;
}

export async function updateClubHubRoom(
  roomId: string,
  input: HubUpdateRoomInput,
): Promise<HubRoom> {
  const api = requireBridge();
  if (!api.updateClubHubRoom) throw new Error(m(msg("This version can't edit group details")));
  const { room } = await api.updateClubHubRoom({ roomId, ...input });
  void refreshRooms();
  if (snapshots.has(roomId)) void refreshRoomSnapshot(roomId);
  return room;
}

export async function removeClubHubRoomMember(input: HubRemoveRoomMemberInput) {
  const api = requireBridge();
  if (!api.removeClubHubRoomMember)
    throw new Error(m(msg("This version can't remove group members")));
  const result = await api.removeClubHubRoomMember(input);
  void refreshRooms();
  if (snapshots.has(input.roomId)) void refreshRoomSnapshot(input.roomId);
  return result;
}

export async function dissolveClubHubRoom(roomId: string): Promise<{ readonly roomId: string }> {
  const api = requireBridge();
  if (!api.dissolveClubHubRoom) throw new Error(m(msg("This version can't disband groups")));
  const result = await api.dissolveClubHubRoom({ roomId });
  snapshots.delete(roomId);
  emitRoomSnapshotChange(roomId);
  void refreshRooms();
  return result;
}
