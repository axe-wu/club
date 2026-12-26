import { preferNewerHubRoom } from "@t3tools/client-runtime/club-hub-collab";
import { clubHubAttachmentForm } from "@t3tools/client-runtime/club-hub-attachments";
import { hasUnreadClubMentionInSortedMessages } from "@t3tools/client-runtime/club-hub-mentions";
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
  clubHubMessageText as messageText,
  createClubHubReadCoalescer,
  mergeClubHubApproval as mergeApproval,
  mergeClubHubApprovalsBatch as mergeApprovalsBatch,
  mergeClubHubMessage as mergeMessage,
  mergeClubHubMessages as mergeMessagesBatch,
  mergeClubHubReaction as mergeReaction,
  mergeClubHubReactionsBatch as mergeReactionsBatch,
} from "@t3tools/client-runtime/club-hub-messages";
import {
  buildClubHubRoomCursors,
  CLUB_HUB_STABLE_CONNECTION_MS,
  makeClubHubRoomFocus,
  CLUB_HUB_SYNC_PROTOCOL_VERSION,
  jitterClubHubReconnectDelay,
  summarizeRoomMembers,
  withInheritedTaskMembers,
  applyClubHubRoomPrefsSnapshot,
  clubHubDeltaNeedsFollowUp,
} from "@t3tools/client-runtime/club-hub-sync";
import {
  type ClubMemoryPutInput,
  HUB_CLIENT_FRAME_MAX_BYTES,
  type HubAnswerRoomMemoryRequestInput,
  type HubRemoveRoomMemberInput,
  type HubUpdateRoomInput,
  type HubUser,
  HubWsTicketResult,
  type DesktopBridge,
  type HubAddRoomMemberInput,
  type HubAgent,
  type HubAgentApproval,
  type HubAgentSearchInput,
  type HubClientEvent,
  type HubClientFrame,
  type HubConnectionState,
  type HubCreateRoomInput,
  type HubCreateTaskInput,
  type HubDecideAgentApprovalInput,
  type HubLocalApprovalSummary,
  HubLocalMessage,
  type HubLocalRoomSummary,
  type HubMarkReadInput,
  type HubMessage,
  type HubMessageReaction,
  type HubPushPreferencesPatch,
  type HubRoom,
  type HubRoomInput,
  type HubRoomMember,
  type HubRoomSnapshot,
  type HubRoomSnapshotInput,
  type HubSearchInput,
  type HubSendMessageInput,
  type HubSendAttachmentMessageInput,
  type HubRoomAttachmentReadInput,
  type HubServerFrame,
  type HubSetTaskStatusInput,
  type HubTakeoverTaskInput,
  type HubToggleReactionInput,
  type HubSetAgentCollaborationInput,
  type HubRoomPrefs,
  type HubSetRoomPrefsInput,
  hubOutreachRequestRoute,
  type HubOutreachRequest,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import {
  getWebClubAuth,
  hubApiUrl,
  hubWsUrl,
  type WebClubAuthController,
  type WebClubHubSession,
} from "./webClubAuth";

export type ClubHubTransport = Pick<
  DesktopBridge,
  | "getClubHubState"
  | "listClubHubRooms"
  | "listClubHubApprovals"
  | "getClubHubRoomSnapshot"
  | "sendClubHubMessage"
  | "retryClubHubMessage"
  | "discardClubHubMessage"
  | "sendClubHubAttachmentMessage"
  | "cancelClubHubAttachmentRead"
  | "readClubHubAttachment"
  | "markClubHubRoomRead"
  | "createClubHubRoom"
  | "createClubHubTask"
  | "setClubHubTaskStatus"
  | "takeoverClubHubTask"
  | "toggleClubHubReaction"
  | "decideClubHubApproval"
  | "revokeClubHubTaskGrant"
  | "joinClubHubRoom"
  | "addClubHubMember"
  | "searchClubHubUsers"
  | "searchClubHubAgents"
  | "setClubHubAgentCollaboration"
  | "setClubHubRoomPrefs"
  | "requestClubHubOutreach"
  | "listClubHubPublicRooms"
  | "getClubHubPushPreferences"
  | "updateClubHubPushPreferences"
  | "getClubHubOwnerMemory"
  | "putClubHubOwnerMemory"
  | "getClubHubRoomMemory"
  | "putClubHubRoomMemory"
  | "listClubHubRoomMemoryRequests"
  | "answerClubHubRoomMemoryRequest"
  | "updateClubHubRoom"
  | "removeClubHubRoomMember"
  | "dissolveClubHubRoom"
  | "focusClubHubRooms"
  | "onClubHubEvent"
>;

const decodeUnsentEntries = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        roomId: Schema.String,
        message: HubLocalMessage,
      }),
    ),
  ),
);
const decodeWsTicket = Schema.decodeUnknownSync(HubWsTicketResult);

const DISCONNECTED_STATE: HubConnectionState = {
  status: "disconnected",
  url: null,
  userId: null,
};
const INITIAL_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 10_000;
const HTTP_TIMEOUT_MS = 10_000;
const utf8Encoder = new TextEncoder();

type MsgSendFrame = Extract<HubClientFrame, { type: "msg.send" }>;
type OutboxFrame = Extract<HubClientFrame, { type: "msg.send" | "room.read" }>;
type SyncActivity = Extract<
  HubServerFrame,
  { type: "msg.new" | "reaction.updated" | "approval.updated" }
>;

export interface WebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

function openBrowserWebSocket(url: string): WebSocketLike {
  const ws = new WebSocket(url);
  let openHandler: (() => void) | null = null;
  let messageHandler: ((event: { readonly data: unknown }) => void) | null = null;
  let errorHandler: (() => void) | null = null;
  let closeHandler: (() => void) | null = null;
  return {
    get readyState() {
      return ws.readyState;
    },
    get onopen() {
      return openHandler;
    },
    set onopen(handler: (() => void) | null) {
      openHandler = handler;
      ws.onopen = handler ? () => handler() : null;
    },
    get onmessage() {
      return messageHandler;
    },
    set onmessage(handler: ((event: { readonly data: unknown }) => void) | null) {
      messageHandler = handler;
      ws.onmessage = handler ? (event) => handler({ data: event.data }) : null;
    },
    get onerror() {
      return errorHandler;
    },
    set onerror(handler: (() => void) | null) {
      errorHandler = handler;
      ws.onerror = handler ? () => handler() : null;
    },
    get onclose() {
      return closeHandler;
    },
    set onclose(handler: (() => void) | null) {
      closeHandler = handler;
      ws.onclose = handler ? () => handler() : null;
    },
    send(data) {
      ws.send(data);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
  };
}

export interface CreateWebClubHubBridgeDeps {
  readonly auth: WebClubAuthController;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: (url: string) => WebSocketLike;
  readonly setTimeoutImpl?: typeof setTimeout;
  readonly clearTimeoutImpl?: typeof clearTimeout;
  readonly nowIso?: () => string;
  readonly localStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined;
}

function memberKey(actorKind: "user" | "agent", actorId: string): string {
  return `${actorKind}:${actorId}`;
}

export function createWebClubHubBridge(
  deps: CreateWebClubHubBridgeDeps,
): ClubHubTransport & { readonly dispose: () => void } {
  const { auth } = deps;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const createWebSocket: (url: string) => WebSocketLike =
    deps.createWebSocket ?? openBrowserWebSocket;
  const setTimeoutImpl = deps.setTimeoutImpl ?? globalThis.setTimeout.bind(globalThis);
  const clearTimeoutImpl = deps.clearTimeoutImpl ?? globalThis.clearTimeout.bind(globalThis);
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  const storage = "localStorage" in deps ? deps.localStorage : globalThis.localStorage;

  let activeSession: WebClubHubSession | null = null;
  let sessionGeneration = 0;
  let connectionState: HubConnectionState = DISCONNECTED_STATE;
  let metadataCursor: string | null = null;
  const rooms = new Map<string, HubRoom>();
  const roomMembers = new Map<string, Map<string, HubRoomMember>>();
  const users = new Map<string, HubUser>();
  const agents = new Map<string, HubAgent>();
  const roomMessages = new Map<string, readonly HubLocalMessage[]>();
  const unsentByKey = new Map<
    string,
    { readonly roomId: string; readonly message: HubLocalMessage }
  >();
  const roomReactions = new Map<string, readonly HubMessageReaction[]>();
  const roomApprovals = new Map<string, HubAgentApproval[]>();
  const roomHasMore = new Map<string, boolean>();
  const incompleteHistoryRooms = new Set<string>();
  const reads = createClubHubReadCoalescer();
  const syncedDirectories = new Set<string>();
  const outbox: OutboxFrame[] = [];
  const roomPrefs = new Map<string, HubRoomPrefs>();
  const inFlightMessages = new Map<string, MsgSendFrame>();
  const listeners = new Set<(event: HubClientEvent) => void>();

  let socket: WebSocketLike | null = null;
  let ticketAbortController: AbortController | null = null;
  let ticketTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = INITIAL_RETRY_DELAY_MS;
  let waitingForSync = false;
  let needsSync = false;
  let authProbeInFlight = false;
  let disposed = false;

  const roomFocus = makeClubHubRoomFocus((frame) => {
    if (!socket || socket.readyState !== 1) return false;
    socket.send(JSON.stringify(frame satisfies HubClientFrame));
    return true;
  });

  const emit = (event: HubClientEvent) => {
    for (const listener of listeners) listener(event);
  };

  const isSameConnectionState = (a: HubConnectionState, b: HubConnectionState): boolean =>
    a.status === b.status &&
    a.url === b.url &&
    a.userId === b.userId &&
    a.account === b.account &&
    a.memberId === b.memberId &&
    a.employeeCode === b.employeeCode &&
    a.error === b.error;

  const setState = (next: HubConnectionState) => {
    if (isSameConnectionState(connectionState, next)) return;
    connectionState = next;
    emit({ type: "state", state: next });
  };

  const actorFor = (actorKind: "user" | "agent", actorId: string): HubUser | HubAgent | null =>
    actorKind === "user" ? (users.get(actorId) ?? null) : (agents.get(actorId) ?? null);

  const assigneeOwner = (room: HubRoom): { assigneeOwnerUserId?: string } => {
    const owner = room.assigneeAgentId ? agents.get(room.assigneeAgentId)?.ownerUserId : undefined;
    return owner ? { assigneeOwnerUserId: owner } : {};
  };

  const memberAgentOwners = (room: HubRoom): { memberAgentOwnerUserIds?: string[] } => {
    if (room.kind !== "task" && room.kind !== "group") return {};
    const members = roomMembers.get(room.id);
    if (!members) return {};
    const owners = new Set<string>();
    for (const member of members.values()) {
      if (member.actorKind !== "agent") continue;
      const owner = agents.get(member.actorId)?.ownerUserId;
      if (!owner && room.kind === "group") return {};
      if (owner) owners.add(owner);
    }
    return owners.size > 0 ? { memberAgentOwnerUserIds: [...owners].toSorted() } : {};
  };

  const actorNameFor = (actorKind: "user" | "agent" | "system", actorId: string): string => {
    if (actorKind === "system")
      return m(msg("System", { $context: "sender name of system messages" }));
    return actorFor(actorKind, actorId)?.name ?? m(msg("Unknown member"));
  };

  const upsertActors = (actors: {
    readonly users: ReadonlyArray<HubUser>;
    readonly agents: ReadonlyArray<HubAgent>;
  }) => {
    const changedKeys = new Set<string>();
    for (const user of actors.users) {
      const prev = users.get(user.id);
      if (
        !prev ||
        prev.name !== user.name ||
        prev.avatarUrl !== user.avatarUrl ||
        prev.account !== user.account
      ) {
        changedKeys.add(memberKey("user", user.id));
      }
      users.set(user.id, user);
    }
    for (const agent of actors.agents) {
      const prev = agents.get(agent.id);
      if (
        !prev ||
        prev.name !== agent.name ||
        prev.avatarUrl !== agent.avatarUrl ||
        prev.description !== agent.description ||
        prev.status !== agent.status
      ) {
        changedKeys.add(memberKey("agent", agent.id));
      }
      agents.set(agent.id, agent);
    }
    return changedKeys;
  };

  const historyStart = (roomId: string) =>
    roomMembers.get(roomId)?.get(memberKey("user", activeSession?.user.id ?? ""))?.visibleFromSeq ??
    1;
  const upsertMembers = (members: ReadonlyArray<HubRoomMember>) => {
    const selfUserId = activeSession?.user.id ?? null;
    for (const member of members) {
      let byActor = roomMembers.get(member.roomId);
      if (!byActor) {
        byActor = new Map();
        roomMembers.set(member.roomId, byActor);
      }
      const key = memberKey(member.actorKind, member.actorId);
      const previous = byActor.get(key);
      if ((member.visibleFromSeq ?? 1) < (previous?.visibleFromSeq ?? 1)) continue;
      let nextLastReadSeq = previous
        ? Math.max(previous.lastReadSeq, member.lastReadSeq)
        : member.lastReadSeq;
      if (selfUserId && member.actorKind === "user" && member.actorId === selfUserId) {
        const { roomId, visibleFromSeq: floor } = member;
        if (floor && floor > (previous?.visibleFromSeq ?? 1)) {
          roomMessages.set(
            roomId,
            (roomMessages.get(roomId) ?? []).filter((m) => m.seq === null || m.seq >= floor),
          );
          roomReactions.set(
            roomId,
            (roomReactions.get(roomId) ?? []).filter((r) => r.messageSeq >= floor),
          );
          roomApprovals.set(
            roomId,
            (roomApprovals.get(roomId) ?? []).filter((a) => a.requestSeq >= floor),
          );
          roomHasMore.delete(roomId);
        }
        const pending = reads.pending(member.roomId);
        if (pending !== undefined) {
          if (member.lastReadSeq >= pending) {
            reads.confirm(member.roomId, member.lastReadSeq);
          } else {
            nextLastReadSeq = Math.max(nextLastReadSeq, pending);
          }
        }
      }
      byActor.set(key, { ...member, lastReadSeq: nextLastReadSeq });
    }
  };

  // Hub 会对每个实际失权的子任务单独发 room.left / removedRoomIds，不按 parentRoomId 递归清直属成员任务。
  const removeLocalRoom = (roomId: string): string[] => {
    rooms.delete(roomId);
    roomMembers.delete(roomId);
    roomMessages.delete(roomId);
    roomReactions.delete(roomId);
    roomApprovals.delete(roomId);
    roomHasMore.delete(roomId);
    incompleteHistoryRooms.delete(roomId);
    syncedDirectories.delete(roomId);
    reads.forget(roomId);
    untrackUnsentForRoom(roomId);
    return [roomId];
  };

  const removeLocalMember = (
    roomId: string,
    actorKind: HubRoomMember["actorKind"],
    actorId: string,
  ) => {
    roomMembers.get(roomId)?.delete(memberKey(actorKind, actorId));
  };

  const upsertRoom = (room: HubRoom) => {
    rooms.set(room.id, preferNewerHubRoom(rooms.get(room.id), room));
  };

  const orderedMembers = (roomId: string): HubRoomMember[] => {
    const map = roomMembers.get(roomId);
    if (!map) return [];
    return [...map.values()].toSorted(
      (a, b) => b.actorKind.localeCompare(a.actorKind) || a.actorId.localeCompare(b.actorId),
    );
  };

  // 协议 4 的同步省略他人在任务房的继承成员行，读取时用父群成员补全。
  const effectiveMembers = (roomId: string): HubRoomMember[] => {
    const own = orderedMembers(roomId);
    const room = rooms.get(roomId);
    if (room?.kind !== "task" || !room.parentRoomId) return own;
    const merged = withInheritedTaskMembers(
      room,
      own,
      roomMembers.get(room.parentRoomId)?.values(),
    );
    return merged === own
      ? own
      : merged.toSorted(
          (a, b) => b.actorKind.localeCompare(a.actorKind) || a.actorId.localeCompare(b.actorId),
        );
  };

  // 父群成员变化会改变其任务房的成员列表。
  const withChildTasks = (roomIds: Set<string>) => {
    const groups = new Set([...roomIds].filter((id) => rooms.get(id)?.kind === "group"));
    if (groups.size === 0) return roomIds;
    for (const room of rooms.values()) {
      if (room.kind === "task" && room.parentRoomId && groups.has(room.parentRoomId)) {
        roomIds.add(room.id);
      }
    }
    return roomIds;
  };

  const buildRoomSummary = (room: HubRoom): HubLocalRoomSummary => {
    const currentUserId = activeSession?.user.id ?? connectionState.userId;
    const selfMember = currentUserId
      ? roomMembers.get(room.id)?.get(memberKey("user", currentUserId))
      : undefined;
    const lastReadSeq = Math.max(selfMember?.lastReadSeq ?? 0, reads.pending(room.id) ?? 0);
    const messages = roomMessages.get(room.id) ?? [];
    const lastMsg = messages.at(-1) ?? null;
    const memberSummary = summarizeRoomMembers(
      room,
      orderedMembers(room.id),
      room.parentRoomId ? roomMembers.get(room.parentRoomId)?.values() : undefined,
      9,
    );
    const previewMembers = memberSummary.preview.map((member) => {
      const actor = actorFor(member.actorKind, member.actorId);
      const ownerName =
        member.actorKind === "agent" && actor && "ownerUserId" in actor
          ? (users.get(actor.ownerUserId)?.name ?? null)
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
      const owner = users.get(room.ownerUserId);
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
    const groupMemberNames =
      room.kind === "group" && memberSummary.count > 9
        ? [
            ...new Set(
              orderedMembers(room.id)
                .filter(
                  (member) => !(member.actorKind === "user" && member.actorId === currentUserId),
                )
                .map((member) => actorFor(member.actorKind, member.actorId)?.name)
                .filter((name): name is string => Boolean(name)),
            ),
          ]
        : [];
    return {
      ...room,
      lastReadSeq,
      unreadCount: Math.max(0, room.lastSeq - lastReadSeq),
      hasUnreadMention:
        currentUserId !== null &&
        room.lastSeq > lastReadSeq &&
        hasUnreadClubMentionInSortedMessages(currentUserId, lastReadSeq, messages),
      memberCount: memberSummary.count,
      ...assigneeOwner(room),
      ...memberAgentOwners(room),
      members: previewMembers,
      ...(groupMemberNames.length > 0 ? { memberNames: groupMemberNames } : {}),
      lastMessage: lastMsg
        ? {
            text: clubHubMessagePreviewText(lastMsg, clubHubPreviewLabels(m)),
            senderName: actorNameFor(lastMsg.senderKind, lastMsg.senderId),
            createdAt: lastMsg.createdAt,
          }
        : null,
    };
  };

  const listRoomSummaries = (roomIds?: Iterable<string>): HubLocalRoomSummary[] => {
    const targets = roomIds
      ? [...new Set(roomIds)].flatMap((id) => {
          const room = rooms.get(id);
          return room ? [room] : [];
        })
      : [...rooms.values()];
    return targets
      .map((room) => {
        const summary = buildRoomSummary(room);
        const prefs = roomPrefs.get(room.id);
        return {
          ...summary,
          ...(prefs?.muted ? { muted: true } : {}),
          ...(prefs?.hidden ? { hidden: true } : {}),
        };
      })
      .toSorted((a, b) => {
        const aTime = a.lastMessage?.createdAt ?? a.updatedAt;
        const bTime = b.lastMessage?.createdAt ?? b.updatedAt;
        return bTime.localeCompare(aTime) || a.id.localeCompare(b.id);
      });
  };

  // 网页没有本地库：未发出的消息只在内存里，刷新或登录过期重连（resetCache）会丢。
  // 用增量索引维护当前用户的未提交消息，避免每次 emitRooms 全量扫描所有房间消息与同步读写 localStorage。
  const unsentKey = (session: WebClubHubSession) =>
    `club.hub.unsent.v1:${session.hubUrl}:${session.user.id}`;
  const unsentEntryKey = (roomId: string, clientMsgId: string | null, id: string) =>
    `${roomId}:${clientMsgId ?? id}`;
  const flushUnsentStorage = () => {
    const session = activeSession;
    if (!session) return;
    try {
      if (unsentByKey.size === 0) storage?.removeItem(unsentKey(session));
      else storage?.setItem(unsentKey(session), JSON.stringify([...unsentByKey.values()]));
    } catch {
      // 隐私模式或存储已满时只保留内存里的队列。
    }
  };
  const trackUnsentMessage = (roomId: string, message: HubLocalMessage) => {
    const session = activeSession;
    if (!session || message.state === "committed" || message.senderId !== session.user.id) return;
    unsentByKey.set(unsentEntryKey(roomId, message.clientMsgId, message.id), { roomId, message });
    flushUnsentStorage();
  };
  const untrackUnsentByClientMsgId = (roomId: string, clientMsgId: string | null) => {
    if (clientMsgId === null) return;
    const key = unsentEntryKey(roomId, clientMsgId, "");
    if (unsentByKey.delete(key)) {
      flushUnsentStorage();
    }
  };
  const untrackUnsentForRoom = (roomId: string) => {
    let removedAny = false;
    for (const [key, entry] of unsentByKey) {
      if (entry.roomId === roomId) {
        unsentByKey.delete(key);
        removedAny = true;
      }
    }
    if (removedAny) flushUnsentStorage();
  };
  const restoreUnsent = (session: WebClubHubSession) => {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(unsentKey(session)) ?? null;
    } catch {
      return;
    }
    if (!raw) return;
    let entries: ReadonlyArray<{ roomId: string; message: HubLocalMessage }>;
    try {
      entries = decodeUnsentEntries(raw);
    } catch {
      return;
    }
    for (const { roomId, message } of entries) {
      if (message.clientMsgId === null) continue;
      roomMessages.set(roomId, mergeMessage(roomMessages.get(roomId) ?? [], message));
      if (message.state !== "committed" && message.senderId === session.user.id) {
        unsentByKey.set(unsentEntryKey(roomId, message.clientMsgId, message.id), {
          roomId,
          message,
        });
      }
      if (message.state === "pending") {
        outbox.push({
          type: "msg.send",
          roomId,
          clientMsgId: message.clientMsgId,
          msgType: message.msgType,
          body: message.body,
          mentions: message.mentions,
          ...(message.replyToSeq === null ? {} : { replyToSeq: message.replyToSeq }),
        });
      }
    }
  };

  const emitRooms = (roomIds: Iterable<string>) => {
    const summaries = listRoomSummaries(roomIds);
    if (summaries.length > 0) emit({ type: "rooms", rooms: summaries });
  };
  // sync 之前总是紧跟一条 rooms 增量（被移除的房间不在其中），订阅方据此判断是否需要回源刷新列表。
  const emitSync = (roomIds: Iterable<string>) => {
    const ids = [...new Set(roomIds)];
    emit({ type: "rooms", rooms: listRoomSummaries(ids) });
    emit({ type: "sync", roomIds: ids });
  };

  const buildRoomSnapshot = (
    roomId: string,
    options?: { readonly beforeSeq?: number; readonly limit?: number },
  ): HubRoomSnapshot | null => {
    const room = rooms.get(roomId);
    if (!room) return null;
    const currentUserId = activeSession?.user.id ?? connectionState.userId;
    const limit = options?.limit ?? 50;
    const beforeSeq = options?.beforeSeq;
    const allMessages = roomMessages.get(roomId) ?? [];
    const committed = allMessages.filter(
      (message) => message.seq !== null && (beforeSeq === undefined || message.seq < beforeSeq),
    );
    const local =
      beforeSeq === undefined ? allMessages.filter((message) => message.seq === null) : [];
    const slicedCommitted = committed.slice(-limit);
    const earliestReturnedSeq = slicedCommitted[0]?.seq ?? null;
    const hasEarlierInCache = committed.length > limit;
    const hasEarlierOnServer =
      roomHasMore.get(roomId) ??
      (earliestReturnedSeq !== null
        ? earliestReturnedSeq > historyStart(roomId)
        : room.lastSeq >= historyStart(roomId));
    const members = effectiveMembers(roomId).map((member) => ({
      ...member,
      lastReadSeq:
        member.actorKind === "user" && member.actorId === currentUserId
          ? Math.max(member.lastReadSeq, reads.pending(roomId) ?? 0)
          : member.lastReadSeq,
      actor: actorFor(member.actorKind, member.actorId),
    }));
    const messages = [...slicedCommitted, ...local];
    const reactions = [...(roomReactions.get(roomId) ?? [])];
    const approvals = [...(roomApprovals.get(roomId) ?? [])];
    const memberKeys = new Set(
      members.map((member) => memberKey(member.actorKind, member.actorId)),
    );
    const extraUsers = new Map<string, HubUser>();
    const extraAgents = new Map<string, HubAgent>();
    const collectExtraActor = (actorKind: "user" | "agent" | "system", actorId: string) => {
      if (actorKind === "system" || memberKeys.has(memberKey(actorKind, actorId))) return;
      if (actorKind === "user") {
        const user = users.get(actorId);
        if (user) extraUsers.set(user.id, user);
      } else {
        const agent = agents.get(actorId);
        if (agent) extraAgents.set(agent.id, agent);
      }
    };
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
    const snapshotActors =
      extraUsers.size > 0 || extraAgents.size > 0
        ? { users: [...extraUsers.values()], agents: [...extraAgents.values()] }
        : undefined;
    return {
      room,
      members,
      ...(snapshotActors ? { actors: snapshotActors } : {}),
      messages,
      reactions,
      approvals,
      hasMore: hasEarlierInCache || hasEarlierOnServer,
    };
  };

  const listApprovals = (): HubLocalApprovalSummary[] => {
    const currentUserId = activeSession?.user.id ?? connectionState.userId;
    if (!currentUserId) return [];
    const items: HubLocalApprovalSummary[] = [];
    for (const [roomId, approvals] of roomApprovals) {
      const room = rooms.get(roomId);
      const messages = roomMessages.get(roomId) ?? [];
      for (const approval of approvals) {
        if (approval.ownerUserId !== currentUserId) continue;
        const requester = users.get(approval.requesterUserId);
        const agent = agents.get(approval.agentId);
        const requestMessage = messages.find((msg) => msg.seq === approval.requestSeq) ?? null;
        const taskRoom = approval.taskRoomId ? rooms.get(approval.taskRoomId) : undefined;
        items.push({
          ...approval,
          roomName: room?.name ?? approval.roomName ?? null,
          requesterName:
            requester?.name ??
            approval.requesterName ??
            approval.outreach?.requesterName ??
            approval.requesterUserId,
          agentName: agent?.name ?? approval.agentId,
          agentAvatarUrl: agent?.avatarUrl ?? null,
          requestText: requestMessage
            ? messageText(requestMessage.body)
            : (approval.requestText ?? approval.outreach?.openingText ?? ""),
          taskNumber: taskRoom?.taskNumber ?? null,
          ...(taskRoom?.taskKey ? { taskKey: taskRoom.taskKey } : {}),
          ...(taskRoom?.groupTaskSeq != null ? { groupTaskSeq: taskRoom.groupTaskSeq } : {}),
        });
      }
    }
    return items
      .toSorted((a, b) => {
        const aRank = a.status === "pending" ? 0 : 1;
        const bRank = b.status === "pending" ? 0 : 1;
        return aRank - bRank || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
      })
      .slice(0, 100);
  };

  const resetCache = () => {
    metadataCursor = null;
    rooms.clear();
    roomMembers.clear();
    users.clear();
    agents.clear();
    roomMessages.clear();
    unsentByKey.clear();
    roomReactions.clear();
    roomApprovals.clear();
    roomHasMore.clear();
    incompleteHistoryRooms.clear();
    reads.clear();
    syncedDirectories.clear();
    outbox.length = 0;
    roomPrefs.clear();
    inFlightMessages.clear();
  };

  const requeueInFlightMessages = () => {
    if (inFlightMessages.size === 0) return;
    const retryFrames = [...inFlightMessages.values()];
    inFlightMessages.clear();
    for (let index = retryFrames.length - 1; index >= 0; index -= 1) {
      const frame = retryFrames[index]!;
      removeOutboxMessage(frame.roomId, frame.clientMsgId);
      outbox.unshift(frame);
    }
  };

  const enqueueReadFrame = (roomId: string, lastReadSeq: number) => {
    removeOutboxRead(roomId);
    outbox.push({ type: "room.read", roomId, lastReadSeq });
  };

  const closeSocket = () => {
    if (reconnectTimer !== null) {
      clearTimeoutImpl(reconnectTimer);
      reconnectTimer = null;
    }
    if (ticketTimeoutId !== null) {
      clearTimeoutImpl(ticketTimeoutId);
      ticketTimeoutId = null;
    }
    if (ticketAbortController !== null) {
      ticketAbortController.abort();
      ticketAbortController = null;
    }
    waitingForSync = false;
    needsSync = false;
    requeueInFlightMessages();
    reads.resetInFlight();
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
  };

  const removeOutboxMessage = (roomId: string, clientMsgId: string) => {
    for (let index = outbox.length - 1; index >= 0; index -= 1) {
      const entry = outbox[index];
      if (
        entry?.type === "msg.send" &&
        entry.roomId === roomId &&
        entry.clientMsgId === clientMsgId
      ) {
        outbox.splice(index, 1);
      }
    }
  };

  const removeOutboxRead = (roomId: string) => {
    for (let index = outbox.length - 1; index >= 0; index -= 1) {
      const entry = outbox[index];
      if (entry?.type === "room.read" && entry.roomId === roomId) {
        outbox.splice(index, 1);
      }
    }
  };

  const localTipSeq = (roomId: string) => {
    let maxSeq = historyStart(roomId) - 1;
    for (const message of roomMessages.get(roomId) ?? []) {
      if (message.seq !== null && message.seq > maxSeq) maxSeq = message.seq;
    }
    return maxSeq;
  };
  let omittedRoomCursors: ReadonlySet<string> = new Set();
  const buildRoomCursors = (): Record<string, number | null> => {
    const { cursors, omitted } = buildClubHubRoomCursors(rooms.values(), (room) =>
      localTipSeq(room.id),
    );
    omittedRoomCursors = omitted;
    return cursors;
  };

  const flushOutbox = () => {
    if (!socket || socket.readyState !== 1 || waitingForSync) return;
    if (needsSync) {
      needsSync = false;
      waitingForSync = true;
      socket.send(
        JSON.stringify({
          type: "sync.hello",
          protocolVersion: CLUB_HUB_SYNC_PROTOCOL_VERSION,
          features: ["roomPrefs", "agentDm"],
          metadataCursor,
          roomCursors: buildRoomCursors(),
        } satisfies HubClientFrame),
      );
      return;
    }
    while (outbox.length > 0) {
      const next = outbox[0]!;
      if (next.type === "room.read" && reads.isInFlight(next.roomId)) break;
      outbox.shift();
      if (next.type === "msg.send") {
        const committed = (roomMessages.get(next.roomId) ?? []).some(
          (item) => item.clientMsgId === next.clientMsgId && item.state === "committed",
        );
        if (committed) continue;
        const payload = JSON.stringify(next);
        if (utf8Encoder.encode(payload).byteLength > HUB_CLIENT_FRAME_MAX_BYTES) {
          failLocalMessage(next.roomId, next.clientMsgId, m(msg("The message is too large")));
          continue;
        }
        inFlightMessages.set(`${next.roomId}:${next.clientMsgId}`, next);
        socket.send(payload);
      } else {
        const targetSeq = reads.take(next.roomId);
        if (targetSeq === null) continue;
        const frame: OutboxFrame = {
          type: "room.read",
          roomId: next.roomId,
          lastReadSeq: targetSeq,
        };
        socket.send(JSON.stringify(frame));
      }
    }
  };

  // 返回本地消息与是否有可见变化：与已提交消息完全一致的重复推送（如发送方 ack 后的 msg.new）不再通知。
  const applyIncomingMessage = (
    message: HubMessage,
  ): { readonly local: HubLocalMessage; readonly changed: boolean } => {
    const local: HubLocalMessage = { ...message, state: "committed" };
    if (message.seq < historyStart(message.roomId)) return { local, changed: false };
    const current = roomMessages.get(message.roomId) ?? [];
    const merged = mergeMessage(current, local);
    let changed = merged !== current;
    if (changed) roomMessages.set(message.roomId, merged);
    const room = rooms.get(message.roomId);
    if (room) {
      const seqAdvanced = message.seq > room.lastSeq;
      const shouldClearActive =
        message.senderKind === "agent" &&
        message.seq >= room.lastSeq &&
        room.activeAgentIds?.includes(message.senderId) === true;
      if (seqAdvanced || shouldClearActive) {
        rooms.set(message.roomId, {
          ...room,
          ...(shouldClearActive && room.activeAgentIds
            ? { activeAgentIds: room.activeAgentIds.filter((id) => id !== message.senderId) }
            : {}),
          ...(seqAdvanced ? { lastSeq: message.seq, updatedAt: message.createdAt } : {}),
        });
        changed = true;
      }
    }
    if (message.clientMsgId) {
      inFlightMessages.delete(`${message.roomId}:${message.clientMsgId}`);
      removeOutboxMessage(message.roomId, message.clientMsgId);
      untrackUnsentByClientMsgId(message.roomId, message.clientMsgId);
    }
    return { local, changed };
  };
  const commitIncomingMessage = (message: HubMessage): HubLocalMessage =>
    applyIncomingMessage(message).local;

  const commitIncomingMessagesBatch = (messages: ReadonlyArray<HubMessage>) => {
    if (messages.length === 0) return;
    const byRoom = new Map<string, HubLocalMessage[]>();
    for (const message of messages) {
      if (message.seq < historyStart(message.roomId)) continue;
      const local: HubLocalMessage = { ...message, state: "committed" };
      const list = byRoom.get(message.roomId);
      if (list) list.push(local);
      else byRoom.set(message.roomId, [local]);

      const room = rooms.get(message.roomId);
      if (room) {
        const seqAdvanced = message.seq > room.lastSeq;
        const shouldClearActive =
          message.senderKind === "agent" &&
          message.seq >= room.lastSeq &&
          room.activeAgentIds?.includes(message.senderId) === true;
        if (seqAdvanced || shouldClearActive) {
          rooms.set(message.roomId, {
            ...room,
            ...(shouldClearActive && room.activeAgentIds
              ? { activeAgentIds: room.activeAgentIds.filter((id) => id !== message.senderId) }
              : {}),
            ...(seqAdvanced ? { lastSeq: message.seq, updatedAt: message.createdAt } : {}),
          });
        }
      }
      if (message.clientMsgId) {
        inFlightMessages.delete(`${message.roomId}:${message.clientMsgId}`);
        removeOutboxMessage(message.roomId, message.clientMsgId);
        untrackUnsentByClientMsgId(message.roomId, message.clientMsgId);
      }
    }
    for (const [roomId, batch] of byRoom) {
      roomMessages.set(roomId, mergeMessagesBatch(roomMessages.get(roomId) ?? [], batch));
    }
  };

  const failLocalMessage = (roomId: string, clientMsgId: string, error: string) => {
    inFlightMessages.delete(`${roomId}:${clientMsgId}`);
    removeOutboxMessage(roomId, clientMsgId);
    const current = roomMessages.get(roomId) ?? [];
    const target = current.find((item) => item.clientMsgId === clientMsgId);
    if (!target || target.state === "committed") return;
    const failed: HubLocalMessage = { ...target, state: "failed", error };
    roomMessages.set(roomId, mergeMessage(current, failed));
    trackUnsentMessage(roomId, failed);
    emitRooms([roomId]);
    emit({ type: "message", roomId, message: failed });
  };

  const isCurrentGeneration = (generation: number, session: WebClubHubSession): boolean =>
    !disposed &&
    generation === sessionGeneration &&
    activeSession !== null &&
    activeSession.token === session.token &&
    activeSession.user.id === session.user.id &&
    activeSession.hubUrl === session.hubUrl;

  const attachmentReadControllers = new Map<string, AbortController>();

  const hubResponse = async (
    path: string,
    body?: unknown,
    timeoutMs = HTTP_TIMEOUT_MS,
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
    allowStatuses?: readonly number[],
    signal?: AbortSignal,
  ) => {
    const session = activeSession ?? auth.getCurrentHubSession();
    if (!session) throw new Error(m(msg("Sign in to connect to the message service")));
    const generation = sessionGeneration;
    const form = body instanceof FormData ? body : null;
    const resolvedMethod = body === undefined && method === "POST" ? "GET" : method;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const response = await fetchImpl(hubApiUrl(auth.endpoints, path), {
      method: resolvedMethod,
      headers: {
        authorization: `Bearer ${session.token}`,
        accept: "application/json",
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: form ?? JSON.stringify(body) }),
      signal: requestSignal,
    });
    if (response.status === 401) {
      if (isCurrentGeneration(generation, session)) {
        auth.expireHubSession(session.token);
      }
      const error = new Error(m(msg("Your Club sign-in has expired. Sign in again.")));
      Object.assign(error, { status: 401 });
      throw error;
    }
    if (!response.ok && !allowStatuses?.includes(response.status)) {
      throw await clubHubResponseError(response, m);
    }
    return { response, session, generation };
  };

  const hubRequest = async <T>(path: string, decode: (data: unknown) => T, body?: unknown) => {
    const { response, session, generation } = await hubResponse(path, body);
    return { data: decode(await response.json()), session, generation };
  };

  const refreshRoomDirectory = async (roomId: string): Promise<boolean> => {
    const {
      data: directory,
      session,
      generation,
    } = await hubRequest(clubHubPaths.room(roomId), clubHubDecoders.roomDirectory);
    if (!isCurrentGeneration(generation, session)) return false;
    // 公开群退出或被移出后 Hub 仍会返回 joined=false 的目录，不能写回已加入缓存。
    if (!directory.joined) {
      if (rooms.has(roomId)) {
        removeLocalRoom(roomId);
        emitSync([roomId]);
      }
      return false;
    }
    upsertRoom(directory.room);
    const members: HubRoomMember[] = [];
    for (const member of directory.members) {
      if (member.actor) {
        if (member.actorKind === "user") users.set(member.actorId, member.actor as HubUser);
        else agents.set(member.actorId, member.actor as HubAgent);
      }
      const { actor: _actor, ...row } = member;
      members.push(row);
    }
    upsertMembers(members);
    const current = roomMembers.get(roomId);
    const present = new Set(members.map((member) => memberKey(member.actorKind, member.actorId)));
    if (current) for (const key of current.keys()) if (!present.has(key)) current.delete(key);
    syncedDirectories.add(roomId);
    return true;
  };

  const probeAuthAfterHandshakeFailure = async (
    session: WebClubHubSession,
    generation: number,
  ): Promise<boolean> => {
    if (authProbeInFlight || !isCurrentGeneration(generation, session)) return false;
    authProbeInFlight = true;
    try {
      const response = await fetchImpl(hubApiUrl(auth.endpoints, "me"), {
        method: "GET",
        headers: {
          authorization: `Bearer ${session.token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (
        (response.status === 401 || response.status === 403) &&
        isCurrentGeneration(generation, session)
      ) {
        auth.expireHubSession(session.token);
        return true;
      }
      if (response.ok && isCurrentGeneration(generation, session)) {
        const user = clubHubDecoders.user(await response.json());
        users.set(user.id, user);
      }
      return false;
    } catch {
      return false;
    } finally {
      authProbeInFlight = false;
    }
  };

  const scheduleReconnect = (session: WebClubHubSession, generation: number) => {
    if (!isCurrentGeneration(generation, session) || reconnectTimer !== null) return;
    const delay = jitterClubHubReconnectDelay(retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
    reconnectTimer = setTimeoutImpl(() => {
      reconnectTimer = null;
      if (isCurrentGeneration(generation, session)) {
        connectSocket(session, generation, { silentRetry: true });
      }
    }, delay);
  };

  const requestWsTicket = async (
    session: WebClubHubSession,
    generation: number,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: "ok"; readonly ticket: string }
    | { readonly kind: "expired" }
    | { readonly kind: "retry" }
  > => {
    try {
      const response = await fetchImpl(hubApiUrl(auth.endpoints, "ws-ticket"), {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          accept: "application/json",
        },
        signal,
      });
      if (response.status === 401 || response.status === 403) {
        if (isCurrentGeneration(generation, session)) {
          auth.expireHubSession(session.token);
        }
        return { kind: "expired" };
      }
      if (!response.ok) return { kind: "retry" };
      const data = decodeWsTicket(await response.json());
      return { kind: "ok", ticket: data.ticket };
    } catch {
      return { kind: "retry" };
    }
  };

  const connectSocket = (
    session: WebClubHubSession,
    generation: number,
    options?: { readonly silentRetry?: boolean },
  ) => {
    closeSocket();
    if (!isCurrentGeneration(generation, session)) return;
    // 退避重试期间保持 disconnected，避免 Hub 持续不可达时在 disconnected / connecting 之间反复抖动。
    if (!(options?.silentRetry && connectionState.status === "disconnected")) {
      setState({
        status: "connecting",
        url: session.hubUrl,
        userId: session.user.id,
        ...(session.user.account.trim() ? { account: session.user.account.trim() } : {}),
        ...(session.user.memberId ? { memberId: session.user.memberId } : {}),
        ...(session.user.employeeCode ? { employeeCode: session.user.employeeCode } : {}),
      });
    }

    const controller = new AbortController();
    let timedOut = false;
    ticketAbortController = controller;
    const timeoutId = setTimeoutImpl(() => {
      timedOut = true;
      controller.abort();
    }, HTTP_TIMEOUT_MS);
    ticketTimeoutId = timeoutId;

    void requestWsTicket(session, generation, controller.signal).then((ticketResult) => {
      clearTimeoutImpl(timeoutId);
      if (ticketTimeoutId === timeoutId) {
        ticketTimeoutId = null;
      }
      const stillOwned = ticketAbortController === controller;
      if (stillOwned) {
        ticketAbortController = null;
      }
      if (
        !stillOwned ||
        (!timedOut && controller.signal.aborted) ||
        !isCurrentGeneration(generation, session)
      ) {
        return;
      }
      if (ticketResult.kind === "expired") return;
      if (ticketResult.kind === "retry") {
        setState({
          status: "disconnected",
          url: session.hubUrl,
          userId: session.user.id,
          ...(session.user.account.trim() ? { account: session.user.account.trim() } : {}),
          ...(session.user.memberId ? { memberId: session.user.memberId } : {}),
          ...(session.user.employeeCode ? { employeeCode: session.user.employeeCode } : {}),
          error: m(msg("Couldn't connect to the messaging service")),
        });
        scheduleReconnect(session, generation);
        return;
      }

      const ws = createWebSocket(hubWsUrl(auth.endpoints, ticketResult.ticket));
      socket = ws;
      roomFocus.reset();
      let opened = false;
      let connectedAt: number | null = null;
      let closeError = m(msg("Disconnected from the message service"));
      const buffered: SyncActivity[] = [];
      // 一轮补齐可能分多页，期间触及的房间攒到本轮结束统一通知一次。
      const roundTouched = new Set<string>();
      const flushRoundTouched = () => {
        if (roundTouched.size === 0) return;
        const roomIds = [...roundTouched];
        roundTouched.clear();
        emitSync(roomIds);
      };
      needsSync = true;
      waitingForSync = false;

      const applyActivity = (frame: SyncActivity, deferRooms = false) => {
        switch (frame.type) {
          case "msg.new": {
            if (frame.actors) upsertActors(frame.actors);
            const { local: committed, changed } = applyIncomingMessage(frame.message);
            if (!changed) break;
            if (deferRooms) roundTouched.add(committed.roomId);
            else emitRooms([committed.roomId]);
            const resolvedSender =
              committed.senderKind === "agent"
                ? agents.get(committed.senderId)
                : committed.senderKind === "user"
                  ? users.get(committed.senderId)
                  : undefined;
            const eventActors =
              frame.actors ??
              (resolvedSender
                ? committed.senderKind === "agent"
                  ? { users: [], agents: [resolvedSender as HubAgent] }
                  : { users: [resolvedSender as HubUser], agents: [] }
                : undefined);
            emit({
              type: "message",
              roomId: committed.roomId,
              message: committed,
              ...(eventActors ? { actors: eventActors } : {}),
            });
            break;
          }
          case "reaction.updated": {
            if (!rooms.has(frame.reaction.roomId)) break;
            const current = roomReactions.get(frame.reaction.roomId) ?? [];
            roomReactions.set(
              frame.reaction.roomId,
              mergeReaction(current, frame.reaction, nowIso),
            );
            emit(frame);
            break;
          }
          case "approval.updated": {
            if (
              !rooms.has(frame.approval.roomId) &&
              frame.approval.outreach === undefined &&
              frame.approval.kind !== "direct_dm"
            )
              break;
            const current = roomApprovals.get(frame.approval.roomId) ?? [];
            roomApprovals.set(frame.approval.roomId, mergeApproval(current, frame.approval));
            emit(frame);
            break;
          }
        }
      };

      ws.onopen = () => {
        if (socket !== ws || !isCurrentGeneration(generation, session)) return;
        opened = true;
        flushOutbox();
      };

      ws.onerror = () => {
        closeError = m(msg("Can't connect to the message service"));
      };

      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        waitingForSync = false;
        needsSync = false;
        requeueInFlightMessages();
        reads.resetInFlight();
        if (!isCurrentGeneration(generation, session)) return;
        if (connectedAt !== null && Date.now() - connectedAt >= CLUB_HUB_STABLE_CONNECTION_MS) {
          retryDelayMs = INITIAL_RETRY_DELAY_MS;
        }
        flushRoundTouched();
        setState({
          status: "disconnected",
          url: session.hubUrl,
          userId: session.user.id,
          ...(session.user.account.trim() ? { account: session.user.account.trim() } : {}),
          ...(session.user.memberId ? { memberId: session.user.memberId } : {}),
          ...(session.user.employeeCode ? { employeeCode: session.user.employeeCode } : {}),
          error: closeError,
        });

        if (!opened) {
          void probeAuthAfterHandshakeFailure(session, generation).then((expired) => {
            if (!expired) scheduleReconnect(session, generation);
          });
          return;
        }
        scheduleReconnect(session, generation);
      };

      ws.onmessage = (event) => {
        if (
          socket !== ws ||
          !isCurrentGeneration(generation, session) ||
          typeof event.data !== "string"
        ) {
          return;
        }
        let frame: HubServerFrame;
        try {
          frame = clubHubDecoders.serverFrame(event.data);
        } catch {
          closeError = m(msg("Message sync failed"));
          ws.close();
          return;
        }
        switch (frame.type) {
          case "sync.delta": {
            metadataCursor = frame.metadataCursor;
            roomFocus.syncReceived(frame);
            const changedActorKeys = upsertActors(frame.actors);
            const touched = new Set<string>();
            if (changedActorKeys.size > 0) {
              const actorRooms = new Set<string>();
              for (const [roomId, byActor] of roomMembers) {
                for (const key of changedActorKeys) {
                  if (byActor.has(key)) {
                    actorRooms.add(roomId);
                    break;
                  }
                }
              }
              for (const [roomId, messages] of roomMessages) {
                if (actorRooms.has(roomId)) continue;
                if (
                  messages.some(
                    (message) =>
                      message.senderKind !== "system" &&
                      changedActorKeys.has(memberKey(message.senderKind, message.senderId)),
                  )
                ) {
                  actorRooms.add(roomId);
                }
              }
              for (const roomId of withChildTasks(actorRooms)) touched.add(roomId);
            }
            applyClubHubRoomPrefsSnapshot(roomPrefs, frame.roomPrefs, touched);
            for (const room of frame.rooms) {
              upsertRoom(room);
              touched.add(room.id);
            }
            upsertMembers(frame.members);
            for (const removed of frame.removedMembers ?? []) {
              removeLocalMember(removed.roomId, removed.actorKind, removed.actorId);
              touched.add(removed.roomId);
            }
            for (const removedRoomId of frame.removedRoomIds ?? []) {
              for (const id of removeLocalRoom(removedRoomId)) touched.add(id);
            }
            const memberRooms = withChildTasks(new Set(frame.members.map(({ roomId }) => roomId)));
            for (const roomId of memberRooms) touched.add(roomId);
            commitIncomingMessagesBatch(frame.messages);
            for (const message of frame.messages) touched.add(message.roomId);
            if (frame.reactions) {
              for (const room of frame.rooms) roomReactions.set(room.id, []);
              const reactionsByRoom = new Map<string, HubMessageReaction[]>();
              for (const reaction of frame.reactions) {
                const list = reactionsByRoom.get(reaction.roomId);
                if (list) list.push(reaction);
                else reactionsByRoom.set(reaction.roomId, [reaction]);
                touched.add(reaction.roomId);
              }
              for (const [roomId, batch] of reactionsByRoom) {
                roomReactions.set(
                  roomId,
                  mergeReactionsBatch(roomReactions.get(roomId) ?? [], batch),
                );
              }
            }
            if (frame.approvals && frame.approvals.length > 0) {
              const approvalsByRoom = new Map<string, HubAgentApproval[]>();
              for (const approval of frame.approvals) {
                const list = approvalsByRoom.get(approval.roomId);
                if (list) list.push(approval);
                else approvalsByRoom.set(approval.roomId, [approval]);
                touched.add(approval.roomId);
              }
              for (const [roomId, batch] of approvalsByRoom) {
                roomApprovals.set(
                  roomId,
                  mergeApprovalsBatch(roomApprovals.get(roomId) ?? [], batch),
                );
              }
            }
            for (const roomId of touched) {
              const msgs = roomMessages.get(roomId) ?? [];
              const firstSeq = msgs.find((item) => item.seq !== null)?.seq ?? null;
              if (firstSeq !== null) roomHasMore.set(roomId, firstSeq > historyStart(roomId));
            }
            waitingForSync = false;
            needsSync ||= clubHubDeltaNeedsFollowUp(frame, omittedRoomCursors, localTipSeq);
            for (const roomId of touched) roundTouched.add(roomId);
            if (!needsSync) {
              for (const activity of buffered) applyActivity(activity, true);
              buffered.length = 0;
              flushRoundTouched();
              for (const [roomId, lastReadSeq] of reads.pendingEntries()) {
                enqueueReadFrame(roomId, lastReadSeq);
              }
              if (connectedAt === null) {
                connectedAt = Date.now();
              }
              if (connectionState.status !== "connected") {
                setState({
                  status: "connected",
                  url: session.hubUrl,
                  userId: session.user.id,
                  ...(session.user.account.trim() ? { account: session.user.account.trim() } : {}),
                  ...(session.user.memberId ? { memberId: session.user.memberId } : {}),
                  ...(session.user.employeeCode ? { employeeCode: session.user.employeeCode } : {}),
                });
              }
            }
            break;
          }
          case "msg.new":
          case "reaction.updated":
          case "approval.updated": {
            if (waitingForSync || needsSync) buffered.push(frame);
            else applyActivity(frame);
            break;
          }
          case "msg.ack": {
            inFlightMessages.delete(`${frame.roomId}:${frame.clientMsgId}`);
            removeOutboxMessage(frame.roomId, frame.clientMsgId);
            const current = roomMessages.get(frame.roomId) ?? [];
            const existing = current.find((item) => item.clientMsgId === frame.clientMsgId);
            if (existing && existing.state !== "committed") {
              const { state: _state, error: _error, ...rest } = existing;
              const committed = commitIncomingMessage({
                ...rest,
                id: frame.messageId,
                seq: frame.seq,
                createdAt: frame.createdAt,
              });
              emitRooms([frame.roomId]);
              emit({ type: "message", roomId: frame.roomId, message: committed });
            }
            break;
          }
          case "room.updated":
          case "room.joined": {
            upsertRoom(frame.room);
            upsertActors(frame.actors);
            upsertMembers(frame.members);
            syncedDirectories.add(frame.room.id);
            if (frame.type === "room.joined") {
              for (const message of frame.messages) commitIncomingMessage(message);
              if (frame.reactions) {
                roomReactions.set(frame.room.id, [...frame.reactions]);
              }
              for (const approval of frame.approvals ?? []) {
                const current = roomApprovals.get(approval.roomId) ?? [];
                roomApprovals.set(approval.roomId, mergeApproval(current, approval));
              }
              const firstSeq =
                (roomMessages.get(frame.room.id) ?? []).find((item) => item.seq !== null)?.seq ??
                null;
              if (firstSeq !== null)
                roomHasMore.set(frame.room.id, firstSeq > historyStart(frame.room.id));
            }
            const changedRooms = [
              ...(frame.members.length > 0
                ? withChildTasks(new Set([frame.room.id]))
                : [frame.room.id]),
            ];
            emitSync(changedRooms);
            break;
          }
          case "room.memberRemoved": {
            removeLocalMember(frame.roomId, frame.actorKind, frame.actorId);
            const changedRooms = [...withChildTasks(new Set([frame.roomId]))];
            emitSync(changedRooms);
            break;
          }
          case "room.left": {
            const removedIds = removeLocalRoom(frame.roomId);
            emit({ type: "rooms", rooms: listRoomSummaries() });
            emit({ type: "sync", roomIds: removedIds });
            break;
          }
          case "room.prefs.updated": {
            roomPrefs.set(frame.prefs.roomId, frame.prefs);
            emitRooms([frame.prefs.roomId]);
            break;
          }
          case "outreach.updated":
            emit({ type: "outreach", outreach: frame.outreach });
            break;
          case "custody.updated":
            emit({ type: "custody", custody: frame.custody });
            break;
          case "memory.updated": {
            emit(frame);
            if (frame.scope === "room") {
              emit({ type: "sync", roomIds: [frame.scopeId] });
            }
            break;
          }
          case "memory.request.updated": {
            const roomIds =
              frame.roomId === frame.sourceRoomId
                ? [frame.roomId]
                : [frame.roomId, frame.sourceRoomId];
            emit({ type: "sync", roomIds });
            break;
          }
          case "room.read.ack": {
            if (reads.ack(frame.roomId, frame.lastReadSeq)) {
              enqueueReadFrame(frame.roomId, reads.pending(frame.roomId)!);
            }
            const byActor = roomMembers.get(frame.roomId);
            const selfKey = memberKey("user", session.user.id);
            const selfMember = byActor?.get(selfKey);
            if (byActor && selfMember && frame.lastReadSeq > selfMember.lastReadSeq) {
              byActor.set(selfKey, { ...selfMember, lastReadSeq: frame.lastReadSeq });
            }
            emitRooms([frame.roomId]);
            break;
          }
          case "presence.update": {
            if (frame.actorKind === "agent") {
              const existing = agents.get(frame.actorId);
              if (existing) agents.set(frame.actorId, { ...existing, status: frame.status });
            }
            emit({
              type: "presence",
              actorKind: frame.actorKind,
              actorId: frame.actorId,
              status: frame.status,
            });
            break;
          }
          case "stream.delta": {
            emit(frame);
            break;
          }
          case "error": {
            // 无 roomId 的帧级/连接级错误仍断开重连；带 roomId 的单条消息或已读回执错误只收口该条目，不杀连接。
            if (!frame.roomId) {
              closeError = frame.message;
              ws.close();
              return;
            }
            if (frame.requestId) {
              failLocalMessage(frame.roomId, frame.requestId, frame.message);
            } else {
              reads.forget(frame.roomId);
              removeOutboxRead(frame.roomId);
            }
            break;
          }
          case "pong":
            break;
        }
        flushOutbox();
      };
    });
  };

  const applySession = (next: WebClubHubSession | null) => {
    const unchanged =
      activeSession?.token === next?.token &&
      activeSession?.user.id === next?.user.id &&
      activeSession?.hubUrl === next?.hubUrl;
    if (unchanged) {
      if (next) users.set(next.user.id, next.user);
      return;
    }
    sessionGeneration += 1;
    activeSession = next;
    closeSocket();
    resetCache();
    if (!next) {
      setState(DISCONNECTED_STATE);
      return;
    }
    users.set(next.user.id, next.user);
    restoreUnsent(next);
    retryDelayMs = INITIAL_RETRY_DELAY_MS;
    if (listeners.size > 0) {
      connectSocket(next, sessionGeneration);
    } else {
      connectionState = {
        status: "disconnected",
        url: next.hubUrl,
        userId: next.user.id,
        ...(next.user.account.trim() ? { account: next.user.account.trim() } : {}),
        ...(next.user.memberId ? { memberId: next.user.memberId } : {}),
        ...(next.user.employeeCode ? { employeeCode: next.user.employeeCode } : {}),
      };
    }
  };

  const unsubscribeSession = auth.subscribeHubSession(applySession);
  applySession(auth.getCurrentHubSession());

  const ensureConnected = () => {
    const current = auth.getCurrentHubSession();
    if (current !== activeSession) applySession(current);
    if (activeSession && !socket && ticketAbortController === null && reconnectTimer === null) {
      connectSocket(activeSession, sessionGeneration);
    }
  };

  return {
    dispose() {
      disposed = true;
      for (const controller of attachmentReadControllers.values()) controller.abort();
      attachmentReadControllers.clear();
      unsubscribeSession();
      closeSocket();
      resetCache();
      listeners.clear();
    },
    onClubHubEvent(listener) {
      listeners.add(listener);
      ensureConnected();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          closeSocket();
        }
      };
    },
    async getClubHubState() {
      ensureConnected();
      return connectionState;
    },
    async listClubHubRooms() {
      return activeSession ? listRoomSummaries() : [];
    },
    async listClubHubApprovals() {
      return activeSession ? listApprovals() : [];
    },
    async getClubHubRoomSnapshot(input: HubRoomSnapshotInput) {
      const initialSession = activeSession;
      if (!initialSession) return null;
      const initialGeneration = sessionGeneration;
      const { roomId, beforeSeq, limit = 50 } = input;
      if (beforeSeq !== undefined) {
        const {
          data: page,
          session,
          generation,
        } = await hubRequest(
          clubHubPaths.roomMessages(roomId, { before: beforeSeq, limit: Math.min(limit, 100) }),
          clubHubDecoders.roomMessages,
        );
        if (!isCurrentGeneration(generation, session)) return null;
        if (page.actors) upsertActors(page.actors);
        for (const message of page.messages) commitIncomingMessage(message);
        roomHasMore.set(roomId, page.hasMore);
        return buildRoomSnapshot(roomId, { beforeSeq, limit });
      }
      const knownRoom = rooms.get(roomId);
      const knownLastSeq = knownRoom?.lastSeq ?? null;
      const knownHistoryStart = knownRoom ? historyStart(roomId) : null;
      const needsDirectory = !knownRoom || !syncedDirectories.has(roomId);
      const hasCommitted = (roomMessages.get(roomId) ?? []).some((item) => item.seq !== null);
      const canFetchMessagesNow =
        knownRoom !== undefined &&
        (!hasCommitted || incompleteHistoryRooms.has(roomId)) &&
        knownHistoryStart !== null &&
        knownRoom.lastSeq >= knownHistoryStart;
      const directoryTask = needsDirectory
        ? refreshRoomDirectory(roomId).catch(() => rooms.has(roomId))
        : Promise.resolve(true);
      const messagesTask = canFetchMessagesNow
        ? hubRequest(
            clubHubPaths.roomMessages(roomId, {
              before: knownRoom.lastSeq + 1,
              limit: Math.min(limit, 100),
            }),
            clubHubDecoders.roomMessages,
          ).then(
            (result) => ({ status: "ok" as const, result }),
            () => ({ status: "failed" as const }),
          )
        : Promise.resolve({ status: "skipped" as const });
      const [directoryOk, prefetched] = await Promise.all([directoryTask, messagesTask]);
      if (!isCurrentGeneration(initialGeneration, initialSession)) return null;
      if (!directoryOk) return null;
      const room = rooms.get(roomId);
      if (!room) return null;
      if (
        prefetched.status === "ok" &&
        !isCurrentGeneration(prefetched.result.generation, prefetched.result.session)
      ) {
        return null;
      }
      const refreshedHistoryStart = historyStart(roomId);
      const historyFloorUnchanged =
        knownHistoryStart !== null && refreshedHistoryStart === knownHistoryStart;
      const upperBoundaryUnchanged = knownLastSeq !== null && room.lastSeq === knownLastSeq;
      const prefetchMatchesBoundary = historyFloorUnchanged && upperBoundaryUnchanged;
      if (prefetched.status === "ok" && prefetchMatchesBoundary) {
        const prefetchedPage = prefetched.result;
        if (prefetchedPage.data.actors) upsertActors(prefetchedPage.data.actors);
        for (const message of prefetchedPage.data.messages) commitIncomingMessage(message);
        roomHasMore.set(roomId, prefetchedPage.data.hasMore);
        incompleteHistoryRooms.delete(roomId);
      } else if (prefetched.status === "failed" && prefetchMatchesBoundary) {
        // 边界未变化时避免立即重复请求失败的接口，由后续打开或重连同步补齐消息。
        incompleteHistoryRooms.add(roomId);
      } else {
        // 边界或可见下界变化时丢弃旧预取页，直接重拉最新连续窗口，避免拼接出永久消息空洞。
        // 目录刷新可能推进 visibleFromSeq 并清空本地消息缓存，因此必须重新计算缓存状态。
        const hasCommittedAfter = (roomMessages.get(roomId) ?? []).some(
          (item) => item.seq !== null,
        );
        const shouldFetchReplacement =
          prefetched.status !== "skipped"
            ? room.lastSeq >= refreshedHistoryStart
            : (!hasCommittedAfter || incompleteHistoryRooms.has(roomId)) &&
              room.lastSeq >= refreshedHistoryStart;
        if (shouldFetchReplacement) {
          const replacementLastSeq = room.lastSeq;
          const replacementHistoryStart = refreshedHistoryStart;
          try {
            const {
              data: page,
              session,
              generation,
            } = await hubRequest(
              clubHubPaths.roomMessages(roomId, {
                before: replacementLastSeq + 1,
                limit: Math.min(limit, 100),
              }),
              clubHubDecoders.roomMessages,
            );
            if (!isCurrentGeneration(generation, session)) return null;
            const latestRoom = rooms.get(roomId);
            const latestHistoryStart = historyStart(roomId);
            if (
              !latestRoom ||
              latestRoom.lastSeq !== replacementLastSeq ||
              latestHistoryStart !== replacementHistoryStart
            ) {
              // 补拉期间房间边界或可见下界再次推进，丢弃过期分页并保留重试标记，避免形成永久空洞。
              incompleteHistoryRooms.add(roomId);
            } else {
              if (page.actors) upsertActors(page.actors);
              for (const message of page.messages) commitIncomingMessage(message);
              roomHasMore.set(roomId, page.hasMore);
              incompleteHistoryRooms.delete(roomId);
            }
          } catch {
            if (!isCurrentGeneration(initialGeneration, initialSession)) return null;
            incompleteHistoryRooms.add(roomId);
            // 返回已缓存目录信息，由后续打开或重连同步补齐消息。
          }
        } else if (room.lastSeq < refreshedHistoryStart) {
          incompleteHistoryRooms.delete(roomId);
        }
      }
      if (!isCurrentGeneration(initialGeneration, initialSession)) return null;
      return buildRoomSnapshot(roomId, { limit });
    },
    async sendClubHubMessage(input: HubSendMessageInput) {
      const session = activeSession ?? auth.getCurrentHubSession();
      if (!session) throw new Error(m(msg("Sign in to connect to the message service")));
      const current = roomMessages.get(input.roomId) ?? [];
      const existing = current.find((item) => item.clientMsgId === input.clientMsgId);
      if (existing) return existing;
      const optimistic: HubLocalMessage = {
        ...input,
        id: randomUUID(),
        seq: null,
        senderKind: "user",
        senderId: session.user.id,
        createdAt: nowIso(),
        replyToSeq: input.replyToSeq ?? null,
        mentions: input.mentions ?? [],
        state: "pending",
      };
      roomMessages.set(input.roomId, mergeMessage(current, optimistic));
      trackUnsentMessage(input.roomId, optimistic);
      outbox.push({ type: "msg.send", ...input });
      emitRooms([input.roomId]);
      emit({ type: "message", roomId: input.roomId, message: optimistic });
      flushOutbox();
      return optimistic;
    },
    async retryClubHubMessage({
      roomId,
      clientMsgId,
    }: Pick<HubSendMessageInput, "roomId" | "clientMsgId">) {
      const current = roomMessages.get(roomId) ?? [];
      const target = current.find(
        (item) => item.clientMsgId === clientMsgId && item.state === "failed",
      );
      if (!target) throw new Error(m(msg("Couldn't find the message to resend")));
      const { error: _, ...previous } = target;
      const pending = { ...previous, state: "pending" } as const;
      roomMessages.set(roomId, mergeMessage(current, pending));
      trackUnsentMessage(roomId, pending);
      outbox.push({
        type: "msg.send",
        roomId,
        clientMsgId,
        msgType: target.msgType,
        body: target.body,
        mentions: target.mentions,
        ...(target.replyToSeq === null ? {} : { replyToSeq: target.replyToSeq }),
      });
      emitRooms([roomId]);
      emit({ type: "message", roomId, message: pending });
      flushOutbox();
      return pending;
    },
    async discardClubHubMessage({
      roomId,
      clientMsgId,
    }: Pick<HubSendMessageInput, "roomId" | "clientMsgId">) {
      const current = roomMessages.get(roomId) ?? [];
      if (!current.some((item) => item.clientMsgId === clientMsgId && item.state === "failed")) {
        throw new Error(m(msg("Couldn't find the failed message to delete")));
      }
      roomMessages.set(
        roomId,
        current.filter((item) => item.clientMsgId !== clientMsgId),
      );
      untrackUnsentByClientMsgId(roomId, clientMsgId);
      emitRooms([roomId]);
    },
    async sendClubHubAttachmentMessage(input: HubSendAttachmentMessageInput) {
      const { response, session, generation } = await hubResponse(
        clubHubPaths.roomAttachmentMessages(input.roomId),
        clubHubAttachmentForm(input),
        90_000,
      );
      const { message } = clubHubDecoders.sendMessageResult(await response.json());
      if (!isCurrentGeneration(generation, session))
        throw new Error(m(msg("The message service connection changed")));
      const committed = commitIncomingMessage(message);
      emitRooms([committed.roomId]);
      emit({ type: "message", roomId: committed.roomId, message: committed });
      return committed;
    },
    async cancelClubHubAttachmentRead(requestId: string) {
      const controller = attachmentReadControllers.get(requestId);
      if (!controller) return;
      attachmentReadControllers.delete(requestId);
      controller.abort();
    },
    async readClubHubAttachment({
      roomId,
      attachmentId,
      variant,
      requestId,
    }: HubRoomAttachmentReadInput) {
      const controller = requestId ? new AbortController() : undefined;
      if (requestId && controller) {
        attachmentReadControllers.get(requestId)?.abort();
        attachmentReadControllers.set(requestId, controller);
      }
      try {
        const { response, session, generation } = await hubResponse(
          clubHubPaths.roomAttachment(roomId, attachmentId, variant),
          undefined,
          90_000,
          "GET",
          undefined,
          controller?.signal,
        );
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (controller?.signal.aborted) {
          throw new DOMException("Attachment read cancelled", "AbortError");
        }
        if (!isCurrentGeneration(generation, session))
          throw new Error(m(msg("The message service connection changed")));
        return bytes;
      } finally {
        if (requestId && attachmentReadControllers.get(requestId) === controller) {
          attachmentReadControllers.delete(requestId);
        }
      }
    },
    async markClubHubRoomRead({ roomId, lastReadSeq }: HubMarkReadInput) {
      const session = activeSession;
      const room = rooms.get(roomId);
      if (!session || !room) return;
      const clamped = Math.min(lastReadSeq, room.lastSeq);
      const selfMember = roomMembers.get(roomId)?.get(memberKey("user", session.user.id));
      if (!reads.request(roomId, clamped, selfMember?.lastReadSeq ?? 0)) return;
      if (selfMember) {
        roomMembers
          .get(roomId)
          ?.set(memberKey("user", session.user.id), { ...selfMember, lastReadSeq: clamped });
      }
      enqueueReadFrame(roomId, clamped);
      emitRooms([roomId]);
      flushOutbox();
    },
    async createClubHubRoom(input: HubCreateRoomInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.rooms,
        clubHubDecoders.roomResult,
        input,
      );
      if (isCurrentGeneration(generation, session)) {
        upsertRoom(data.room);
        await refreshRoomDirectory(data.room.id).catch(() => undefined);
        emitSync([data.room.id]);
      }
      return data;
    },
    async createClubHubTask(input: HubCreateTaskInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.rooms,
        clubHubDecoders.roomResult,
        {
          ...input,
          kind: "task",
        },
      );
      if (isCurrentGeneration(generation, session)) {
        upsertRoom(data.room);
        await refreshRoomDirectory(data.room.id).catch(() => undefined);
        emitSync([data.room.id]);
      }
      return data;
    },
    async setClubHubTaskStatus({ roomId, ...input }: HubSetTaskStatusInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomStatus(roomId),
        clubHubDecoders.roomResult,
        input,
      );
      if (isCurrentGeneration(generation, session)) {
        upsertRoom(data.room);
        emitSync([data.room.id]);
      }
      return data;
    },
    async takeoverClubHubTask({ roomId, ...input }: HubTakeoverTaskInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomTakeover(roomId),
        clubHubDecoders.roomResult,
        input,
      );
      if (isCurrentGeneration(generation, session)) {
        upsertRoom(data.room);
        await refreshRoomDirectory(data.room.id).catch(() => undefined);
        emitSync([data.room.id]);
      }
      return data;
    },
    async toggleClubHubReaction({ roomId, ...input }: HubToggleReactionInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomReactions(roomId),
        clubHubDecoders.toggleReaction,
        input,
      );
      if (isCurrentGeneration(generation, session) && rooms.has(roomId)) {
        const current = roomReactions.get(roomId) ?? [];
        roomReactions.set(roomId, mergeReaction(current, data, nowIso));
        emit({ type: "reaction.updated", reaction: data });
      }
      return data;
    },
    async decideClubHubApproval({ roomId, approvalId, ...input }: HubDecideAgentApprovalInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomApproval(roomId, approvalId),
        clubHubDecoders.decideApproval,
        input,
      );
      if (isCurrentGeneration(generation, session)) {
        if (
          rooms.has(roomId) ||
          data.approval.outreach !== undefined ||
          data.approval.kind === "direct_dm"
        ) {
          const current = roomApprovals.get(roomId) ?? [];
          roomApprovals.set(roomId, mergeApproval(current, data.approval));
          emit({ type: "approval.updated", approval: data.approval });
        }
        if (data.taskRoom) {
          upsertRoom(data.taskRoom);
          emitRooms([data.taskRoom.id]);
        }
      }
      return data;
    },
    async revokeClubHubTaskGrant({ roomId }: typeof HubRoomInput.Type) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomGrantRevoke(roomId),
        clubHubDecoders.revokeTaskGrant,
        {},
      );
      if (isCurrentGeneration(generation, session)) {
        for (const approval of data.approvals) {
          if (
            !rooms.has(approval.roomId) &&
            approval.outreach === undefined &&
            approval.kind !== "direct_dm"
          )
            continue;
          const current = roomApprovals.get(approval.roomId) ?? [];
          roomApprovals.set(approval.roomId, mergeApproval(current, approval));
          emit({ type: "approval.updated", approval });
        }
      }
      return data;
    },
    async joinClubHubRoom({ roomId }: typeof HubRoomInput.Type) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomJoin(roomId),
        clubHubDecoders.roomResult,
        {},
      );
      if (isCurrentGeneration(generation, session)) {
        upsertRoom(data.room);
        await refreshRoomDirectory(data.room.id).catch(() => undefined);
        emitSync([data.room.id]);
      }
      return data;
    },
    async addClubHubMember({ roomId, ...input }: HubAddRoomMemberInput) {
      const { data, session, generation } = await hubRequest(
        clubHubPaths.roomMembers(roomId),
        clubHubDecoders.addMember,
        input,
      );
      if (isCurrentGeneration(generation, session)) {
        if (data.member) {
          upsertMembers([data.member]);
          await refreshRoomDirectory(roomId).catch(() => undefined);
          emitSync([roomId]);
        }
        if (data.approval) {
          const current = roomApprovals.get(roomId) ?? [];
          roomApprovals.set(roomId, mergeApproval(current, data.approval));
          emit({ type: "approval.updated", approval: data.approval });
        }
      }
      return data;
    },
    async searchClubHubUsers(input: HubSearchInput) {
      return (await hubRequest(clubHubPaths.usersSearch(input), clubHubDecoders.userList)).data;
    },
    async searchClubHubAgents(input: HubAgentSearchInput) {
      return (await hubRequest(clubHubPaths.agentsSearch(input), clubHubDecoders.agentList)).data;
    },
    async requestClubHubOutreach(input: HubOutreachRequest) {
      const { path, body, method } = hubOutreachRequestRoute(input);
      if (!method) return (await hubRequest(path, (data) => data, body)).data;
      const { response } = await hubResponse(path, body, HTTP_TIMEOUT_MS, method);
      return response.json();
    },
    async setClubHubRoomPrefs({ roomId, ...input }: HubSetRoomPrefsInput) {
      const { data: prefs } = await hubRequest(
        clubHubPaths.roomPrefs(roomId),
        clubHubDecoders.roomPrefs,
        input,
      );
      roomPrefs.set(prefs.roomId, prefs);
      emitRooms([prefs.roomId]);
      return prefs;
    },
    async setClubHubAgentCollaboration({ agentId, enabled }: HubSetAgentCollaborationInput) {
      return (
        await hubRequest(clubHubPaths.agentCollaboration(agentId), clubHubDecoders.agent, {
          enabled,
        })
      ).data;
    },
    async listClubHubPublicRooms(input: HubSearchInput) {
      return (await hubRequest(clubHubPaths.publicRooms(input), clubHubDecoders.roomList)).data;
    },
    async getClubHubPushPreferences() {
      return (await hubRequest(clubHubPaths.pushPreferences, clubHubDecoders.pushPreferences)).data;
    },
    async updateClubHubPushPreferences(input: HubPushPreferencesPatch) {
      const { response } = await hubResponse(
        clubHubPaths.pushPreferences,
        input,
        HTTP_TIMEOUT_MS,
        "PATCH",
      );
      return clubHubDecoders.pushPreferences(await response.json());
    },
    async getClubHubOwnerMemory() {
      return (await hubRequest(clubHubPaths.ownerMemory, clubHubDecoders.memoryResult)).data;
    },
    async putClubHubOwnerMemory(input: ClubMemoryPutInput) {
      const { response } = await hubResponse(
        clubHubPaths.ownerMemory,
        input,
        HTTP_TIMEOUT_MS,
        "PUT",
        [409],
      );
      return decodeClubMemoryPutPayload(response.status, await response.json());
    },
    async getClubHubRoomMemory({ roomId }: typeof HubRoomInput.Type) {
      return (await hubRequest(clubHubPaths.roomMemory(roomId), clubHubDecoders.memoryResult)).data;
    },
    async putClubHubRoomMemory({
      roomId,
      ...input
    }: { readonly roomId: string } & ClubMemoryPutInput) {
      const { response } = await hubResponse(
        clubHubPaths.roomMemory(roomId),
        input,
        HTTP_TIMEOUT_MS,
        "PUT",
        [409],
      );
      return decodeClubMemoryPutPayload(response.status, await response.json());
    },
    async listClubHubRoomMemoryRequests({ roomId }: typeof HubRoomInput.Type) {
      return (
        await hubRequest(
          clubHubPaths.roomMemoryRequests(roomId),
          clubHubDecoders.roomMemoryRequests,
        )
      ).data;
    },
    async answerClubHubRoomMemoryRequest({
      roomId,
      requestId,
      ...input
    }: { readonly roomId: string; readonly requestId: string } & HubAnswerRoomMemoryRequestInput) {
      return (
        await hubRequest(
          clubHubPaths.roomMemoryRequest(roomId, requestId),
          clubHubDecoders.roomMemoryRequest,
          input,
        )
      ).data;
    },
    async updateClubHubRoom({
      roomId,
      ...input
    }: { readonly roomId: string } & HubUpdateRoomInput) {
      const { response, session, generation } = await hubResponse(
        clubHubPaths.room(roomId),
        input,
        HTTP_TIMEOUT_MS,
        "PATCH",
      );
      const data = clubHubDecoders.roomResult(await response.json());
      if (isCurrentGeneration(generation, session)) {
        upsertRoom(data.room);
        emitSync([roomId]);
      }
      return data;
    },
    async removeClubHubRoomMember(input: HubRemoveRoomMemberInput) {
      const { response, session, generation } = await hubResponse(
        clubHubPaths.roomMember(input.roomId, input.actorKind, input.actorId),
        undefined,
        HTTP_TIMEOUT_MS,
        "DELETE",
      );
      const data = clubHubDecoders.removeRoomMember(await response.json());
      if (isCurrentGeneration(generation, session)) {
        if (input.actorKind === "user" && input.actorId === session.user.id) {
          const removedIds = removeLocalRoom(input.roomId);
          emit({ type: "rooms", rooms: listRoomSummaries() });
          emit({ type: "sync", roomIds: removedIds });
        } else {
          removeLocalMember(input.roomId, input.actorKind, input.actorId);
          const changedRooms = [...withChildTasks(new Set([input.roomId]))];
          emitSync(changedRooms);
        }
      }
      return data;
    },
    async focusClubHubRooms({ roomIds }: { readonly roomIds: ReadonlyArray<string> }) {
      roomFocus.setRooms(roomIds);
    },
    async dissolveClubHubRoom({ roomId }: typeof HubRoomInput.Type) {
      const { response, session, generation } = await hubResponse(
        clubHubPaths.room(roomId),
        undefined,
        HTTP_TIMEOUT_MS,
        "DELETE",
      );
      const data = clubHubDecoders.roomInput(await response.json());
      if (isCurrentGeneration(generation, session)) {
        const removedIds = removeLocalRoom(roomId);
        emit({ type: "rooms", rooms: listRoomSummaries() });
        emit({ type: "sync", roomIds: removedIds });
      }
      return data;
    },
  };
}

let cachedWebClubHubBridge:
  | (ClubHubTransport & { readonly dispose: () => void })
  | null
  | undefined;

export function getWebClubHubBridge(): ClubHubTransport | undefined {
  if (cachedWebClubHubBridge !== undefined) return cachedWebClubHubBridge ?? undefined;
  const auth = getWebClubAuth();
  cachedWebClubHubBridge = auth ? createWebClubHubBridge({ auth }) : null;
  return cachedWebClubHubBridge ?? undefined;
}
