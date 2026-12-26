// @effect-diagnostics nodeBuiltinImport:off -- 桌面缓存以本地账号和 Hub 地址隔离，心跳超时由客户端生命周期清理。
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  clubHubAttachmentForm,
  clubHubAttachmentLimitMessage,
} from "@t3tools/client-runtime/club-hub-attachments";
import {
  buildClubHubSearchQuery,
  clubHubDecoders,
  clubHubPaths,
  decodeClubMemoryPutPayload,
} from "@t3tools/client-runtime/club-hub-protocol";
import {
  CLUB_HUB_STABLE_CONNECTION_MS,
  CLUB_HUB_SYNC_PROTOCOL_VERSION,
  makeClubHubRoomFocus,
  clubHubDeltaNeedsFollowUp,
} from "@t3tools/client-runtime/club-hub-sync";
import {
  type ClubMemoryPutInput,
  type ClubToolHostAction,
  type ClubToolHostResult,
  HUB_CLIENT_FRAME_MAX_BYTES,
  type HubAnswerRoomMemoryRequestInput,
  type HubRemoveRoomMemberInput,
  type HubUpdateRoomInput,
  type HubAddRoomMemberInput,
  type HubAgentSearchInput,
  type HubClientEvent,
  HubComputerEnrollmentResult,
  HubComputerListResult,
  type HubConnectInput,
  type HubConnectionState,
  type HubCreateRoomInput,
  type HubCreateTaskInput,
  type HubDecideAgentApprovalInput,
  type HubToggleReactionInput,
  type HubLocalMessage,
  type HubMarkReadInput,
  type HubRoomSnapshotInput,
  type HubSearchInput,
  type HubSendMessageInput,
  type HubSendAttachmentMessageInput,
  type HubRoomAttachmentReadInput,
  type HubSetTaskStatusInput,
  type HubServerFrame,
  type HubTakeoverTaskInput,
  type HubUser,
  type HubPushPreferencesPatch,
  type HubSetAgentCollaborationInput,
  type HubSetRoomPrefsInput,
  type HubClientFrame,
  hubOutreachRequestRoute,
  type HubOutreachRequest,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

import { DesktopClubAuth } from "../app/DesktopClubAuth.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronPowerSaveBlocker from "../electron/ElectronPowerSaveBlocker.ts";
import { resolveClubHubRuntimeConfig } from "./ClubHubBundledConfig.ts";
import { openClubLocalSyncStore } from "./ClubLocalSyncStore.ts";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

const decodeFrame = clubHubDecoders.serverFrame;
const decodeComputerList = Schema.decodeUnknownSync(HubComputerListResult);
const decodeComputerEnrollment = Schema.decodeUnknownSync(HubComputerEnrollmentResult);
const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

type Store = ReturnType<typeof openClubLocalSyncStore>;
type Cache = { url: string; userId: string; credential: string; dynamic?: true };
type Session = {
  url: string;
  getToken: (forceRefresh?: boolean) => Promise<string>;
  dynamic: boolean;
  invalidate: () => void;
  userId?: string;
  credential: string;
  abort: AbortController;
};
const OUTBOX_WINDOW = 32;
const DESKTOP_HUB_HEARTBEAT_INTERVAL_MS = 20_000;
const DESKTOP_HUB_PONG_TIMEOUT_MS = 10_000;
const DESKTOP_HUB_WAKE_PROBE_TIMEOUT_MS = 4_000;

class HubHttpError extends Schema.TaggedError<HubHttpError, { readonly brand: unique symbol }>()(
  "HubHttpError",
  {
    status: Schema.Number,
    serverMessage: Schema.optionalKey(Schema.String),
  },
) {
  override get message() {
    return m(
      msg("Message service request failed (HTTP {status})", { status: String(this.status) }),
    );
  }
}

const isHubHttpError = Schema.is(HubHttpError);

export function hubEndpointUrl(baseUrl: string, pathAndQuery: string): URL {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(pathAndQuery.replace(/^\/+/, ""), normalized);
}

async function requestResponse(
  session: Session,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  options?: {
    readonly handleUnauthorized?: boolean;
    readonly timeoutMs?: number;
    readonly method?: "PATCH" | "PUT" | "DELETE";
    readonly allowStatuses?: readonly number[];
  },
) {
  const handleUnauthorized = options?.handleUnauthorized ?? true;
  const form = body instanceof FormData ? body : null;
  const send = async (forceRefresh?: boolean) => {
    const token = await session.getToken(forceRefresh);
    // @effect-diagnostics-next-line globalFetch:off -- Hub HTTP 与桌面 WS 共用经验证的会话。
    return fetch(hubEndpointUrl(session.url, "api/hub/" + path.replace(/^\/+/, "")), {
      headers: {
        authorization: "Bearer " + token,
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? options?.method
          ? { method: options.method }
          : {}
        : { method: options?.method ?? "POST", body: form ?? JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([
        session.abort.signal,
        AbortSignal.timeout(options?.timeoutMs ?? 10_000),
        ...(signal ? [signal] : []),
      ]),
    });
  };
  let response = await send();
  if (response.status === 401 && session.dynamic && handleUnauthorized) {
    await response.body?.cancel();
    response = await send(true);
  }
  if (!response.ok && !options?.allowStatuses?.includes(response.status)) {
    let serverMessage: string | undefined;
    try {
      const text = await response.text();
      if (text.length > 0 && text.length <= 4_096) {
        const parsed = JSON.parse(text) as { readonly message?: unknown };
        if (typeof parsed.message === "string") {
          const trimmed = parsed.message.trim();
          if (trimmed.length > 0) serverMessage = trimmed.slice(0, 500);
        }
      }
    } catch {
      // Ignore non-JSON or unreadable error bodies; HTTP status stays authoritative.
    }
    if (response.status === 401 && session.dynamic && handleUnauthorized) session.invalidate();
    throw new HubHttpError({
      status: response.status,
      ...(serverMessage === undefined ? {} : { serverMessage }),
    });
  }
  return response;
}

async function requestMemoryPut(session: Session, path: string, body: ClubMemoryPutInput) {
  const response = await requestResponse(session, path, body, undefined, {
    method: "PUT",
    allowStatuses: [409],
  });
  return decodeClubMemoryPutPayload(response.status, await response.json());
}

async function request<T>(
  session: Session,
  path: string,
  decode: (data: unknown) => T,
  body?: unknown,
  signal?: AbortSignal,
  options?: Parameters<typeof requestResponse>[4],
) {
  const response = await requestResponse(session, path, body, signal, options);
  return decode(await response.json());
}

function makeClient(
  directory: string,
  openSocket: Socket.WebSocketConstructor["Service"],
  context: Context.Context<never>,
  options?: { readonly wakeProbeTimeoutMs?: number; readonly expectedHubUrl?: string },
) {
  const wakeProbeTimeoutMs = options?.wakeProbeTimeoutMs ?? DESKTOP_HUB_WAKE_PROBE_TIMEOUT_MS;
  const runCallback = Effect.runCallbackWith(context);
  const runSync = Effect.runSyncWith(context);
  const cachePath = NodePath.join(directory, "active.json");
  const rawCache = NodeFS.existsSync(cachePath)
    ? (JSON.parse(NodeFS.readFileSync(cachePath, "utf8")) as Cache)
    : undefined;
  const expectedUrl = options?.expectedHubUrl
    ? options.expectedHubUrl.trim().replace(/\/+$/, "")
    : undefined;
  let cache = rawCache && (!expectedUrl || rawCache.url === expectedUrl) ? rawCache : undefined;
  const openCache = ({ url, userId }: Cache) =>
    openClubLocalSyncStore(
      NodePath.join(directory, hash(JSON.stringify([url, userId])) + ".sqlite"),
      userId,
    );
  let store = cache && openCache(cache);
  let state: HubConnectionState = {
    status: "disconnected",
    url: cache?.url ?? null,
    userId: cache?.dynamic ? null : (cache?.userId ?? null),
  };
  let session: Session | undefined;
  let socket: Socket.WebSocketLike | undefined;
  let cancelRetry: (() => void) | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let pongWatchdogTimer: NodeJS.Timeout | undefined;
  let pongWatchdogDeadlineMs = 0;
  let retryDelay = 250;
  const inFlightReads = new Map<string, number>();
  const changedRoomIds = new Set<string>();
  const verifiedAgents = new Map<string, number>();
  const staleRoomDirectories = new Set<string>();
  /** 已被 Hub 明确返回 403/404 拒绝访问的房间，从本地缓存索引中排除，直到重新同步确认权限。 */
  const revokedRoomIds = new Set<string>();
  const userSearchCache = new Map<string, { users: ReadonlyArray<HubUser>; expiresAt: number }>();
  const verifiedHistoryRooms = new Map<string, { expiresAt: number }>();
  const backfilledActorRooms = new Set<string>();
  let flush: (() => void) | undefined;
  // 渲染进程报告的查看中房间，Hub 声明支持后转报，只为这些房间推送流式正文。
  const roomFocus = makeClubHubRoomFocus((frame) => {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(frame satisfies HubClientFrame));
    return true;
  });

  const clearPongWatchdog = () => {
    if (pongWatchdogTimer !== undefined) {
      NodeTimers.clearTimeout(pongWatchdogTimer);
      pongWatchdogTimer = undefined;
    }
    pongWatchdogDeadlineMs = 0;
  };
  const clearHeartbeatTimers = () => {
    if (heartbeatTimer !== undefined) {
      NodeTimers.clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    clearPongWatchdog();
  };

  const listeners = new Set<(event: HubClientEvent) => void>();
  const emit = (event: HubClientEvent) => {
    for (const listener of listeners) listener(event);
  };
  const setState = (next: HubConnectionState) => {
    state = next;
    emit({ type: "state", state });
  };
  const emitRooms = (roomIds: Iterable<string>) => {
    const scheduled = changedRoomIds.size > 0;
    for (const roomId of roomIds) changedRoomIds.add(roomId);
    if (scheduled || changedRoomIds.size === 0) return;
    const database = store!;
    queueMicrotask(() => {
      if (store !== database || changedRoomIds.size === 0) return;
      const ids = [...changedRoomIds];
      changedRoomIds.clear();
      emit({ type: "rooms", rooms: database.listRoomSummaries(ids) });
    });
  };
  const emitMessage = (
    message: HubLocalMessage,
    actors?: Extract<HubClientEvent, { type: "message" }>["actors"],
  ) => {
    const resolvedActors = actors ?? store?.readMessageActors(message);
    emitRooms([message.roomId]);
    emit({
      type: "message",
      roomId: message.roomId,
      message,
      ...(resolvedActors ? { actors: resolvedActors } : {}),
    });
  };
  // sync 之前同步推送这些房间（以及尚未推送的）摘要，渲染层据紧邻的 rooms 增量判断是否还需回源刷新列表；
  // 被移除的房间不在摘要里，渲染层会回源刷新。
  const emitSync = (roomIds: Set<string>) => {
    if (roomIds.size > 0) {
      for (const roomId of roomIds) {
        staleRoomDirectories.delete(roomId);
        if (store?.hasRoom(roomId)) revokedRoomIds.delete(roomId);
        changedRoomIds.add(roomId);
      }
      const ids = [...changedRoomIds];
      changedRoomIds.clear();
      emit({ type: "rooms", rooms: store!.listRoomSummaries(ids) });
      emit({ type: "sync", roomIds: [...roomIds] });
    }
  };
  // 群成员变化会改变其任务房的继承成员（协议 4 不再单独下发）。
  const withChildTasks = (database: Store, roomIds: Iterable<string>) =>
    new Set([...roomIds, ...database.childTaskRoomIds(roomIds)]);
  const resetConnection = () => {
    clearHeartbeatTimers();
    roomFocus.reset();
    flush = undefined;
    inFlightReads.clear();
    verifiedHistoryRooms.clear();
    backfilledActorRooms.clear();
    store?.coalesceReads();
  };
  const abandonDeadSocket = (target: Socket.WebSocketLike, current: Session, reason: string) => {
    if (socket !== target || session !== current) return;
    socket = undefined;
    resetConnection();
    retryDelay = 250;
    try {
      target.close();
    } catch {
      // 半开死链立即切入重连，不等待底层 close 握手完成。
    }
    retry(current, reason);
  };
  const sendPingWithWatchdog = (
    target: Socket.WebSocketLike,
    current: Session,
    timeoutMs: number,
    reason: string,
  ) => {
    if (socket !== target || target.readyState !== WebSocket.OPEN) return;
    // @effect-diagnostics-next-line globalDate:off -- 本地看门狗截止时间比较不依赖 Effect Clock。
    const nextDeadline = Date.now() + timeoutMs;
    if (pongWatchdogTimer === undefined || nextDeadline < pongWatchdogDeadlineMs) {
      clearPongWatchdog();
      pongWatchdogDeadlineMs = nextDeadline;
      // @effect-diagnostics-next-line globalTimers:off -- 桌面 Hub WS 心跳看门狗由连接关闭或 pong 清理。
      pongWatchdogTimer = NodeTimers.setTimeout(() => {
        pongWatchdogTimer = undefined;
        pongWatchdogDeadlineMs = 0;
        abandonDeadSocket(target, current, reason);
      }, timeoutMs);
      pongWatchdogTimer.unref?.();
    }
    try {
      target.send(JSON.stringify({ type: "ping" }));
    } catch {
      abandonDeadSocket(target, current, reason);
    }
  };

  function stop() {
    session?.abort.abort();
    session = undefined;
    dialingSession = undefined;
    cancelRetry?.();
    cancelRetry = undefined;
    verifiedAgents.clear();
    staleRoomDirectories.clear();
    revokedRoomIds.clear();
    userSearchCache.clear();
    resetConnection();
    const previous = socket;
    socket = undefined;
    previous?.close();
  }

  function selectCache(next: Cache) {
    if (cache?.url !== next.url || cache.userId !== next.userId || !store) {
      changedRoomIds.clear();
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const nextStore = openCache(next);
      store?.close();
      store = nextStore;
    }
    if (
      cache?.url !== next.url ||
      cache.userId !== next.userId ||
      cache.credential !== next.credential ||
      cache.dynamic !== next.dynamic
    ) {
      const temporary = cachePath + ".tmp";
      NodeFS.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
      NodeFS.renameSync(temporary, cachePath);
      cache = next;
    }
    return store;
  }

  function preservedIdentityFields() {
    return {
      ...(state.account === undefined ? {} : { account: state.account }),
      ...(state.memberId === undefined ? {} : { memberId: state.memberId }),
      ...(state.employeeCode === undefined ? {} : { employeeCode: state.employeeCode }),
    };
  }

  function connectingState(current: Session): HubConnectionState {
    return {
      status: "connecting",
      url: current.url,
      userId: state.userId,
      ...(state.userId === null ? {} : preservedIdentityFields()),
    };
  }

  function retry(current: Session, error: string) {
    if (session !== current) return;
    setState({ ...state, status: "disconnected", error });
    const delay = retryDelay;
    retryDelay = Math.min(delay * 2, 10_000);
    cancelRetry = runCallback(
      Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.sync(() => {
            cancelRetry = undefined;
            if (session !== current) return;
            // 退避重试期间保持 disconnected，避免 Hub 持续不可达时在 disconnected / connecting 之间反复抖动。
            void dial(current);
          }),
        ),
      ),
    );
  }

  function attach(current: Session, database: Store, token: string) {
    const url = hubEndpointUrl(current.url, "ws/client");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = openSocket(url.href, { headers: { authorization: "Bearer " + token } });
    socket = ws;
    let error = m(msg("Disconnected from the message service"));
    let connectedAt: number | null = null;
    let waitingForSync = false;
    let needsSync = true;
    const inFlightMessages = new Map<string, number>();
    let lastSentId = 0;
    type SyncActivity = Extract<
      HubServerFrame,
      { type: "msg.new" | "reaction.updated" | "approval.updated" }
    >;
    const buffered: SyncActivity[] = [];
    let omittedRoomCursors: ReadonlySet<string> = new Set();
    const applyActivity = (frame: SyncActivity) => {
      switch (frame.type) {
        case "msg.new": {
          // 发送方在 ack 之后还会收到同一条 msg.new：内容一致时不写库也不通知。
          const message = database.applyIncomingMessageIfChanged(frame.message, frame.actors);
          if (message) emitMessage(message, frame.actors);
          break;
        }
        case "reaction.updated":
          if (database.applyReaction(frame.reaction)) emit(frame);
          break;
        case "approval.updated":
          if (database.applyApproval(frame.approval)) emit(frame);
          break;
      }
    };
    const messageKey = (roomId: string, clientMsgId: string) => roomId + ":" + clientMsgId;
    const rejectMessage = ({ roomId, clientMsgId }: HubSendMessageInput, message: string) => {
      const failed = database.failMessage(roomId, clientMsgId, message);
      if (failed) emitMessage(failed);
    };

    const advance = () => {
      if (socket !== ws || ws.readyState !== WebSocket.OPEN || waitingForSync) return;
      if (needsSync) {
        needsSync = false;
        waitingForSync = true;
        const { omitted, ...hello } = database.getSyncHello();
        omittedRoomCursors = omitted;
        ws.send(
          JSON.stringify({
            ...hello,
            protocolVersion: CLUB_HUB_SYNC_PROTOCOL_VERSION,
            features: ["roomPrefs", "agentDm"],
          } satisfies HubClientFrame),
        );
        return;
      }
      let capacity = OUTBOX_WINDOW - inFlightMessages.size - inFlightReads.size;
      while (capacity > 0) {
        const items = database.listOutbox(lastSentId, capacity);
        if (items.length === 0) break;
        for (const { id, frame } of items) {
          if (frame.type === "room.read" && inFlightReads.has(frame.roomId)) return;
          lastSentId = id;
          const payload = JSON.stringify(frame);
          if (frame.type === "msg.send") {
            if (Buffer.byteLength(payload) > HUB_CLIENT_FRAME_MAX_BYTES) {
              rejectMessage(frame, m(msg("The message is too large")));
              continue;
            }
            inFlightMessages.set(messageKey(frame.roomId, frame.clientMsgId), id);
          } else {
            inFlightReads.set(frame.roomId, id);
          }
          ws.send(payload);
          capacity--;
        }
      }
    };
    flush = advance;

    ws.addEventListener("open", () => {
      if (socket !== ws) {
        ws.close();
        return;
      }
      clearHeartbeatTimers();
      // @effect-diagnostics-next-line globalTimers:off -- 桌面 Hub WS 定期保活由连接关闭回调清理。
      heartbeatTimer = NodeTimers.setInterval(() => {
        sendPingWithWatchdog(
          ws,
          current,
          DESKTOP_HUB_PONG_TIMEOUT_MS,
          m(msg("The message service stopped responding")),
        );
      }, DESKTOP_HUB_HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();
      advance();
    });
    ws.addEventListener("error", () => {
      error = m(msg("Can't connect to the message service"));
    });
    ws.addEventListener("close", () => {
      if (socket !== ws) return;
      socket = undefined;
      if (
        connectedAt !== null &&
        runSync(Clock.currentTimeMillis) - connectedAt >= CLUB_HUB_STABLE_CONNECTION_MS
      ) {
        retryDelay = 250;
      }
      resetConnection();
      retry(current, error);
    });

    const receive = (frame: HubServerFrame) => {
      switch (frame.type) {
        case "sync.delta":
          roomFocus.syncReceived(frame);
          emitSync(database.applySyncDelta(frame));
          waitingForSync = false;
          needsSync ||= clubHubDeltaNeedsFollowUp(frame, omittedRoomCursors, (roomId) =>
            database.localTipSeq(roomId),
          );
          if (!needsSync) {
            for (const activity of buffered) applyActivity(activity);
            buffered.length = 0;
            if (connectedAt === null) {
              connectedAt = runSync(Clock.currentTimeMillis);
            }
            if (state.status !== "connected") {
              const { error: _cleared, ...rest } = state;
              setState({ ...rest, status: "connected" });
            }
          }
          break;
        case "msg.new":
        case "reaction.updated":
        case "approval.updated":
          // 实时动态可能先于房间快照到达。
          if (waitingForSync || needsSync) buffered.push(frame);
          else applyActivity(frame);
          break;
        case "msg.ack": {
          const message = database.ackMessage(frame);
          if (message) emitMessage(message);
          inFlightMessages.delete(messageKey(frame.roomId, frame.clientMsgId));
          break;
        }
        case "room.updated":
        case "room.joined":
          database.applyRoomUpdated(frame);
          emitSync(
            frame.members.length > 0
              ? withChildTasks(database, [frame.room.id])
              : new Set([frame.room.id]),
          );
          break;
        case "room.memberRemoved":
          database.removeRoomMember(frame.roomId, frame.actorKind, frame.actorId);
          staleRoomDirectories.add(frame.roomId);
          emitSync(withChildTasks(database, [frame.roomId]));
          break;
        case "room.left": {
          const removedIds = database.removeRoom(frame.roomId);
          emitSync(new Set(removedIds));
          emit({ type: "rooms", rooms: database.listRoomSummaries() });
          break;
        }
        case "memory.updated":
          emit(frame);
          if (frame.scope === "room") emitSync(new Set([frame.scopeId]));
          break;
        case "memory.request.updated":
          emitSync(new Set([frame.roomId, frame.sourceRoomId]));
          break;
        case "room.prefs.updated":
          database.applyRoomPrefs(frame.prefs);
          emit({ type: "rooms", rooms: database.listRoomSummaries([frame.prefs.roomId]) });
          break;
        case "outreach.updated":
          emit({ type: "outreach", outreach: frame.outreach });
          break;
        case "custody.updated":
          emit({ type: "custody", custody: frame.custody });
          break;
        case "room.read.ack": {
          const id = inFlightReads.get(frame.roomId);
          inFlightReads.delete(frame.roomId);
          database.ackRead(frame.roomId, frame.lastReadSeq, id);
          emitRooms([frame.roomId]);
          break;
        }
        case "presence.update":
          database.applyPresence(frame.actorKind, frame.actorId, frame.status);
          emit({ ...frame, type: "presence" });
          break;
        case "stream.delta":
          emit(frame);
          break;
        case "error":
          // 无 roomId 的帧级/连接级错误仍断开重连；带 roomId 的单条消息或已读回执错误只收口该条目，不杀连接。
          if (!frame.roomId) {
            error = frame.message;
            ws.close();
            return;
          }
          if (frame.requestId) {
            inFlightMessages.delete(messageKey(frame.roomId, frame.requestId));
            const failed = database.failMessage(frame.roomId, frame.requestId, frame.message);
            if (failed) emitMessage(failed);
          } else {
            const outboxId = inFlightReads.get(frame.roomId);
            inFlightReads.delete(frame.roomId);
            if (outboxId !== undefined) database.removeOutbox(outboxId);
          }
          break;
        case "pong":
          clearPongWatchdog();
          break;
      }
      advance();
    };

    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      try {
        receive(decodeFrame(event.data));
      } catch (cause) {
        error = m(msg("Message sync failed"));
        runSync(Effect.logError(error, cause instanceof Error ? cause.name : typeof cause));
        ws.close();
      }
    });
  }

  let dialingSession: Session | undefined;

  async function dial(current: Session) {
    if (dialingSession === current) return;
    dialingSession = current;
    try {
      const user = await request(current, "me", clubHubDecoders.user);
      if (session !== current) return;
      if (current.userId !== undefined && current.userId !== user.id) {
        stop();
        setState({
          status: "disconnected",
          url: current.url,
          userId: null,
          error: m(msg("The Club Hub sign-in doesn't match the selected account")),
        });
        return;
      }
      current.userId = user.id;
      const database = selectCache({
        url: current.url,
        userId: user.id,
        credential: current.credential,
        ...(current.dynamic ? { dynamic: true } : {}),
      });
      const nextStatus = state.status === "disconnected" ? "disconnected" : "connecting";
      setState({
        status: nextStatus,
        url: current.url,
        userId: user.id,
        ...(user.account.trim() ? { account: user.account.trim() } : {}),
        ...(user.memberId === undefined ? {} : { memberId: user.memberId }),
        ...(user.employeeCode === undefined ? {} : { employeeCode: user.employeeCode }),
        ...(nextStatus === "disconnected" && state.error !== undefined
          ? { error: state.error }
          : {}),
      });
      const token = await current.getToken();
      if (session === current) {
        attach(current, database, token);
      }
    } catch (cause) {
      if (session !== current) return;
      if (isHubHttpError(cause) && (cause.status === 401 || cause.status === 403)) {
        stop();
        setState({
          status: "disconnected",
          url: current.url,
          userId: null,
          error: m(msg("Your message service sign-in has expired")),
        });
      } else {
        retry(
          current,
          isHubHttpError(cause) ? cause.message : m(msg("Can't connect to the message service")),
        );
      }
    } finally {
      if (dialingSession === current) {
        dialingSession = undefined;
      }
    }
  }

  function connect(input: HubConnectInput) {
    return connectSession(input, async () => input.token, hash(input.token), false);
  }

  function connectWithTokenProvider(input: {
    url: string;
    credential: string;
    getToken: Session["getToken"];
  }) {
    return connectSession(input, input.getToken, hash(input.credential), true);
  }

  function connectSession(
    input: { url: string; userId?: string },
    getToken: Session["getToken"],
    credential: string,
    dynamic: boolean,
  ) {
    const endpoint = URL.parse(input.url);
    if (
      !endpoint ||
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password
    ) {
      setState({ ...state, error: m(msg("The Club Hub address must use HTTP or HTTPS")) });
      return state;
    }
    const url = endpoint.origin + endpoint.pathname.replace(/\/+$/u, "");
    stop();
    retryDelay = 250;
    const current: Session = {
      url,
      ...(input.userId === undefined ? {} : { userId: input.userId }),
      credential,
      getToken,
      dynamic,
      abort: new AbortController(),
      invalidate: () => {
        if (session !== current) return;
        stop();
        setState({
          status: "disconnected",
          url,
          userId: null,
          error: m(msg("Your Club Hub sign-in has expired")),
        });
      },
    };
    session = current;
    const cachedUser =
      !dynamic &&
      !cache?.dynamic &&
      cache?.url === url &&
      cache.credential === credential &&
      (input.userId === undefined || input.userId === cache.userId)
        ? cache.userId
        : null;
    setState({ status: "connecting", url, userId: cachedUser });
    void dial(current);
    return state;
  }

  function activeStore() {
    if (state.userId === null || !store)
      throw new Error(m(msg("Sign in to connect to the message service")));
    return store;
  }

  function activeSession() {
    if (!session || state.userId === null)
      throw new Error(m(msg("Sign in to connect to the message service")));
    return session;
  }

  async function requestRoom(path: string, body: unknown) {
    const current = activeSession();
    const { room } = await request(current, path, clubHubDecoders.roomResult, body);
    if (session === current && state.status !== "disconnected" && !activeStore().hasRoom(room.id)) {
      // HTTP 响应与房间事件走不同连接，打开新房间前等目录落入本地缓存。
      await new Promise<void>((resolve) => {
        const ready = (event: HubClientEvent) => {
          if (
            session !== current ||
            (event.type === "state" && event.state.status === "disconnected") ||
            (event.type === "sync" && event.roomIds.includes(room.id))
          ) {
            listeners.delete(ready);
            current.abort.signal.removeEventListener("abort", canceled);
            resolve();
          }
        };
        const canceled = () => {
          listeners.delete(ready);
          resolve();
        };
        listeners.add(ready);
        current.abort.signal.addEventListener("abort", canceled, { once: true });
      });
    }
    return { room };
  }

  const VERIFIED_AGENT_TTL_MS = 10 * 60_000;
  const USER_SEARCH_CACHE_TTL_MS = 60_000;
  const USER_SEARCH_CACHE_MAX_ENTRIES = 100;
  const HISTORY_MEMBERSHIP_TTL_MS = 30_000;

  const runToolAction = Effect.fn("ClubHubClient.runToolAction")(
    function* (action: Extract<ClubToolHostAction, { kind: "hub" }>) {
      const current = session;
      if (action.request.operation === "has_session") {
        return { status: "hub_result", data: current !== undefined } as const;
      }
      if (!current || state.userId === null) return { status: "unavailable" } as const;
      const perform = <A>(run: (signal: AbortSignal) => Promise<A>, revokableRoomId?: string) =>
        Effect.tryPromise({
          try: run,
          catch: (error): ClubToolHostResult => {
            if (isHubHttpError(error)) {
              if (error.status === 401 || error.status === 403) {
                verifiedAgents.delete(action.agentId);
              }
              if (error.status === 401 && session === current) verifiedHistoryRooms.clear();
              if (
                revokableRoomId !== undefined &&
                (error.status === 403 || error.status === 404) &&
                session === current
              ) {
                revokedRoomIds.add(revokableRoomId);
                verifiedHistoryRooms.delete(revokableRoomId);
              }
              return {
                status: "hub_error",
                httpStatus: error.status,
                ...(error.serverMessage === undefined ? {} : { message: error.serverMessage }),
              };
            }
            return { status: "unavailable" };
          },
        });
      const operation = action.request;
      const database = store;
      const connectedLocalStore = state.status === "connected" ? database : undefined;
      const scopedLocalStore =
        database && cache?.url === current.url && cache.userId === state.userId
          ? database
          : undefined;
      const taskIndexLocalStore =
        operation.operation === "task_index"
          ? (connectedLocalStore ?? scopedLocalStore)
          : undefined;
      const agentCheckTime = yield* Clock.currentTimeMillis;
      // send_message 已由 Hub writeMessage 直接校验 agentId 归属；已同步本地缓存确认归属时也无需再往返 Hub。
      // task_index 是只读查询：WS 重连期间若本地同步库已验证归属，直接走缓存兜底避免被 10s+ 远端超时拖死。
      const localOwnedAgent =
        (connectedLocalStore ?? taskIndexLocalStore)?.isOwnedAgent(action.agentId) === true;
      if (operation.operation !== "send_message" && !localOwnedAgent) {
        const cachedUntil = verifiedAgents.get(action.agentId);
        if (cachedUntil === undefined || cachedUntil <= agentCheckTime) {
          yield* perform((signal) =>
            request(
              current,
              `agents/${action.agentId}`,
              clubHubDecoders.agent,
              undefined,
              signal,
              operation.operation === "task_index" ? { timeoutMs: 2_500 } : undefined,
            ),
          );
          if (session !== current) return { status: "unavailable" } as const;
          verifiedAgents.set(action.agentId, agentCheckTime + VERIFIED_AGENT_TTL_MS);
        }
      }
      if (session !== current) return { status: "unavailable" } as const;
      const nowMs = yield* Clock.currentTimeMillis;
      const fetchDirectoryUsers = async (
        input: { readonly q?: string; readonly limit?: number },
        signal: AbortSignal,
        useCache: boolean,
      ) => {
        const cacheKey = `${input.q ?? ""}\0${input.limit ?? ""}`;
        const cached = userSearchCache.get(cacheKey);
        if (useCache && cached && cached.expiresAt > nowMs) {
          return { users: cached.users };
        }
        const remote = await request(
          current,
          clubHubPaths.usersSearch(input),
          clubHubDecoders.userList,
          undefined,
          signal,
        );
        if (session === current) {
          if (userSearchCache.size >= USER_SEARCH_CACHE_MAX_ENTRIES) {
            userSearchCache.clear();
          }
          userSearchCache.set(cacheKey, {
            users: remote.users,
            expiresAt: nowMs + USER_SEARCH_CACHE_TTL_MS,
          });
        }
        return remote;
      };
      const isRoomRevoked = (room: {
        readonly id: string;
        readonly parentRoomId?: string | null;
      }) =>
        revokedRoomIds.has(room.id) ||
        (room.parentRoomId != null && revokedRoomIds.has(room.parentRoomId));
      const revokableRoomId =
        operation.operation === "room" ||
        operation.operation === "messages" ||
        operation.operation === "send_message"
          ? operation.roomId
          : undefined;
      const data = yield* perform(async (signal) => {
        switch (operation.operation) {
          case "users": {
            const { source, ...searchInput } = operation.input;
            if (source === "local") {
              return {
                users: connectedLocalStore
                  ? connectedLocalStore.listLocalUsers(searchInput.q, searchInput.limit)
                  : [],
              };
            }
            if (source === "cache_first" && connectedLocalStore) {
              const localUsers = connectedLocalStore.listLocalUsers(
                searchInput.q,
                searchInput.limit,
              );
              if (localUsers.length > 0) {
                return { users: localUsers };
              }
            }
            return fetchDirectoryUsers(searchInput, signal, source !== "directory");
          }
          case "agents":
            return request(
              current,
              clubHubPaths.agentsSearch(operation.input),
              clubHubDecoders.agentList,
              undefined,
              signal,
            );
          case "rooms": {
            const roomKind = operation.input.kind ?? "group";
            if (operation.input.view === "joined" && connectedLocalStore) {
              const rooms = connectedLocalStore
                .listJoinedRooms(roomKind, operation.input.q, operation.input.limit)
                .filter((room) => !isRoomRevoked(room));
              if (!operation.input.includeMembers) {
                return { rooms };
              }
              const enriched = await Promise.all(
                rooms.map(async (room) => {
                  if (!staleRoomDirectories.has(room.id)) {
                    const localDirectory = connectedLocalStore.getRoomDirectory(room.id);
                    if (localDirectory) {
                      return { ...room, members: localDirectory.members };
                    }
                  }
                  try {
                    const remote = await request(
                      current,
                      clubHubPaths.room(room.id),
                      clubHubDecoders.roomDirectory,
                      undefined,
                      signal,
                    );
                    if (session === current && database && store === database && remote.joined) {
                      database.applyRoomDirectory(remote);
                      staleRoomDirectories.delete(room.id);
                    }
                    return { ...room, members: remote.members };
                  } catch {
                    const fallback = connectedLocalStore.getRoomDirectory(room.id);
                    return fallback ? { ...room, members: fallback.members } : room;
                  }
                }),
              );
              return { rooms: enriched };
            }
            const remote = await request(
              current,
              buildClubHubSearchQuery(clubHubPaths.rooms, operation.input, {
                view: operation.input.view,
                ...(roomKind === "group" ? { kind: "group" as const } : {}),
              }),
              clubHubDecoders.roomList,
              undefined,
              signal,
            );
            if (roomKind === "task") {
              return { rooms: remote.rooms.filter((room) => room.kind === "task") };
            }
            if (roomKind === "all") {
              return {
                rooms: remote.rooms.filter((room) => room.kind === "group" || room.kind === "task"),
              };
            }
            return remote;
          }
          case "task_index": {
            const currentUserId = state.userId!;
            const readLocalTaskIndex = (localStore: Store) => {
              const rooms = localStore
                .listRoomSummaries()
                .filter(
                  (room) => (room.kind === "group" || room.kind === "task") && !isRoomRevoked(room),
                );
              const visibleRoomIds = new Set(rooms.map((room) => room.id));
              const pendingApprovalTaskRoomIds = [
                ...new Set(
                  localStore
                    .listApprovals()
                    .filter(
                      (approval) =>
                        approval.status === "pending" &&
                        approval.ownerUserId === currentUserId &&
                        !revokedRoomIds.has(approval.roomId) &&
                        (approval.taskRoomId == null || !revokedRoomIds.has(approval.taskRoomId)),
                    )
                    .flatMap((approval) =>
                      approval.taskRoomId
                        ? [approval.roomId, approval.taskRoomId]
                        : [approval.roomId],
                    )
                    .filter((roomId) => visibleRoomIds.has(roomId)),
                ),
              ];
              return { currentUserId, rooms, pendingApprovalTaskRoomIds };
            };
            if (connectedLocalStore) {
              return readLocalTaskIndex(connectedLocalStore);
            }
            // WS 重连或抖动期间优先用本机已同步缓存兜底，避免每次查询等待远端 HTTP 超时。
            if (taskIndexLocalStore && taskIndexLocalStore.isOwnedAgent(action.agentId)) {
              return readLocalTaskIndex(taskIndexLocalStore);
            }
            try {
              const remote = await request(
                current,
                buildClubHubSearchQuery(clubHubPaths.rooms, { limit: 100 }, { view: "joined" }),
                clubHubDecoders.roomList,
                undefined,
                signal,
                { timeoutMs: 2_500 },
              );
              const rooms = remote.rooms
                .filter((room) => room.kind === "group" || room.kind === "task")
                .map((room) => ({
                  ...room,
                  lastReadSeq: room.lastSeq,
                  unreadCount: 0,
                  memberCount: 0,
                  members: [],
                  lastMessage: null,
                }));
              return { currentUserId, rooms, pendingApprovalTaskRoomIds: [] };
            } catch (error) {
              if (taskIndexLocalStore) {
                return readLocalTaskIndex(taskIndexLocalStore);
              }
              throw error;
            }
          }
          case "room": {
            if (
              connectedLocalStore &&
              !staleRoomDirectories.has(operation.roomId) &&
              !revokedRoomIds.has(operation.roomId)
            ) {
              const localDirectory = connectedLocalStore.getRoomDirectory(operation.roomId);
              if (localDirectory) return localDirectory;
            }
            const remote = await request(
              current,
              clubHubPaths.room(operation.roomId),
              clubHubDecoders.roomDirectory,
              undefined,
              signal,
            );
            if (session === current && database && store === database && remote.joined) {
              database.applyRoomDirectory(remote);
              staleRoomDirectories.delete(operation.roomId);
              revokedRoomIds.delete(operation.roomId);
            }
            return remote;
          }
          case "verify_group_binding": {
            const directory = await request(
              current,
              clubHubPaths.room(operation.roomId),
              clubHubDecoders.roomDirectory,
              undefined,
              signal,
            );
            const agents = new Set(
              directory.members.filter((m) => m.actorKind === "agent").map((m) => m.actorId),
            );
            return (
              directory.joined &&
              directory.room.kind === "group" &&
              directory.room.ownerUserId === state.userId &&
              directory.localGroupRequestId === operation.requestId &&
              operation.agentIds.every((id) => agents.has(id))
            );
          }
          case "create_room": {
            const created = await request(
              current,
              clubHubPaths.rooms,
              clubHubDecoders.roomResult,
              operation.input,
              signal,
            );
            if (created.room.kind === "group") {
              staleRoomDirectories.add(created.room.id);
            }
            return created;
          }
          case "add_members": {
            const added = await request(
              current,
              clubHubPaths.roomMembersBatch(operation.roomId),
              clubHubDecoders.addMembers,
              { members: operation.members },
              signal,
            );
            staleRoomDirectories.add(operation.roomId);
            return added;
          }
          case "send_message": {
            const result =
              operation.attachments && operation.attachments.length > 0
                ? await (async () => {
                    const preStats = await Promise.all(
                      operation.attachments!.map(async (attachment) => {
                        let stat: NodeFS.Stats;
                        try {
                          stat = await NodeFS.promises.stat(attachment.path);
                        } catch {
                          throw new HubHttpError({
                            status: 400,
                            serverMessage: `找不到要发送的附件文件：${attachment.name}`,
                          });
                        }
                        if (!stat.isFile()) {
                          throw new HubHttpError({
                            status: 400,
                            serverMessage: `附件路径不是普通文件：${attachment.name}`,
                          });
                        }
                        return { attachment, sizeBytes: stat.size };
                      }),
                    );
                    const preReadLimitError = clubHubAttachmentLimitMessage(
                      preStats.map(({ sizeBytes }) => ({ sizeBytes })),
                    );
                    if (preReadLimitError) {
                      throw new HubHttpError({
                        status: 400,
                        serverMessage: m(preReadLimitError),
                      });
                    }
                    const files = await Promise.all(
                      preStats.map(async ({ attachment }) => {
                        let buffer: Buffer;
                        try {
                          buffer = await NodeFS.promises.readFile(attachment.path);
                        } catch {
                          throw new HubHttpError({
                            status: 400,
                            serverMessage: `无法读取附件文件：${attachment.name}`,
                          });
                        }
                        return {
                          name: attachment.name,
                          mimeType: attachment.mimeType,
                          data: new Uint8Array(buffer),
                        };
                      }),
                    );
                    // 读完后复核实际字节数，防止 stat 与 readFile 之间文件被替换或增长（TOCTOU）。
                    const postReadLimitError = clubHubAttachmentLimitMessage(
                      files.map(({ data }) => ({ sizeBytes: data.byteLength })),
                    );
                    if (postReadLimitError) {
                      throw new HubHttpError({
                        status: 400,
                        serverMessage: m(postReadLimitError),
                      });
                    }
                    const bodyRecord =
                      typeof operation.input.body === "object" && operation.input.body !== null
                        ? (operation.input.body as Record<string, unknown>)
                        : null;
                    const text = typeof bodyRecord?.text === "string" ? bodyRecord.text : "";
                    return request(
                      current,
                      clubHubPaths.roomAttachmentMessages(operation.roomId),
                      clubHubDecoders.sendMessageResult,
                      clubHubAttachmentForm({
                        roomId: operation.roomId,
                        clientMsgId: operation.input.clientMsgId,
                        text,
                        ...(operation.input.replyToSeq === undefined
                          ? {}
                          : { replyToSeq: operation.input.replyToSeq }),
                        ...(operation.input.mentions === undefined
                          ? {}
                          : { mentions: operation.input.mentions }),
                        agentId: action.agentId,
                        files,
                      }),
                      signal,
                      { timeoutMs: 90_000 },
                    );
                  })()
                : await request(
                    current,
                    clubHubPaths.roomMessages(operation.roomId),
                    clubHubDecoders.sendMessageResult,
                    { ...operation.input, agentId: action.agentId },
                    signal,
                  );
            if (session === current && database && store === database) {
              const message = database.applyIncomingMessageIfChanged(result.message);
              if (message) emitMessage(message);
              for (const approval of result.approvals) {
                if (database.applyApproval(approval)) {
                  emit({ type: "approval.updated", approval });
                }
              }
            }
            return result;
          }
          case "messages": {
            const { roomId, before } = operation;
            const limit = operation.limit ?? 30;
            const syncedStore =
              state.status === "connected" && socket?.readyState === WebSocket.OPEN
                ? database
                : undefined;
            if (
              syncedStore &&
              before !== undefined &&
              (verifiedHistoryRooms.get(roomId)?.expiresAt ?? 0) > nowMs
            ) {
              const localPage = syncedStore.readRoomMessages(roomId, before, limit);
              if (localPage !== null) return localPage;
            }
            // Only a successful Hub read on this connection authorizes subsequent cached pages.
            const verification = { expiresAt: 0 };
            if (syncedStore?.hasRoom(roomId)) {
              verifiedHistoryRooms.set(roomId, verification);
            }
            const remote = await request(
              current,
              clubHubPaths.roomMessages(roomId, {
                before: before ?? Number.MAX_SAFE_INTEGER,
                limit,
              }),
              clubHubDecoders.roomMessages,
              undefined,
              signal,
            );
            if (session === current && database && store === database && database.hasRoom(roomId)) {
              const floor = database.historyStart(roomId);
              if (remote.messages.some((message) => message.seq < floor)) {
                const messages = remote.messages.filter((message) => message.seq >= floor);
                database.applyRoomHistory(messages);
                return { messages, hasMore: false };
              }
              if (remote.messages.length > 0) database.applyRoomHistory(remote.messages);
              revokedRoomIds.delete(roomId);
              verification.expiresAt = nowMs + HISTORY_MEMBERSHIP_TTL_MS;
            }
            return remote;
          }
          case "set_task_status":
            return request(
              current,
              clubHubPaths.roomStatus(operation.roomId),
              clubHubDecoders.roomResult,
              { taskStatus: operation.taskStatus },
              signal,
            );
        }
      }, revokableRoomId);
      return session === current
        ? ({ status: "hub_result", data } satisfies ClubToolHostResult)
        : ({ status: "unavailable" } as const);
    },
    Effect.catch((result) => Effect.succeed(result)),
  );

  return {
    runToolAction,
    connect,
    connectWithTokenProvider,
    notifyWake() {
      const current = session;
      if (!current) return;
      retryDelay = 250;
      if (cancelRetry) {
        cancelRetry();
        cancelRetry = undefined;
        setState(connectingState(current));
        void dial(current);
        return;
      }
      const activeSocket = socket;
      if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
        if (!activeSocket && dialingSession !== current) {
          setState(connectingState(current));
          void dial(current);
        }
        return;
      }
      sendPingWithWatchdog(
        activeSocket,
        current,
        wakeProbeTimeoutMs,
        m(msg("The message service didn't respond after the system woke")),
      );
    },
    disconnect() {
      const userId = session?.dynamic ? null : state.userId;
      const identity = userId === null ? {} : preservedIdentityFields();
      stop();
      setState({ status: "disconnected", url: state.url, userId, ...identity });
      return state;
    },
    close() {
      stop();
      changedRoomIds.clear();
      store?.close();
    },
    subscribe(listener: (event: HubClientEvent) => void) {
      return Effect.acquireRelease(
        Effect.sync(() => {
          listeners.add(listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(listener);
          }),
      );
    },
    getState: () => state,
    hasActiveSession: () => session !== undefined,
    listRoomSummaries: () => (state.userId ? activeStore().listRoomSummaries() : []),
    listApprovals: () => (state.userId ? activeStore().listApprovals() : []),
    async getRoomSnapshot(input: HubRoomSnapshotInput) {
      if (state.userId === null) return null;
      const database = activeStore();
      const local = database.getRoomSnapshot(input);
      const { roomId, beforeSeq, limit = 50 } = input;
      const current = session;
      if (beforeSeq === undefined) {
        if (local && current && state.status === "connected" && !backfilledActorRooms.has(roomId)) {
          const knownKeys = new Set<string>();
          for (const member of local.members) {
            if (member.actor) knownKeys.add(`${member.actorKind}:${member.actorId}`);
          }
          for (const user of local.actors?.users ?? []) knownKeys.add(`user:${user.id}`);
          for (const agent of local.actors?.agents ?? []) knownKeys.add(`agent:${agent.id}`);
          const hasMissingSenderActor = local.messages.some(
            (message) =>
              message.senderKind !== "system" &&
              !knownKeys.has(`${message.senderKind}:${message.senderId}`),
          );
          if (hasMissingSenderActor) {
            backfilledActorRooms.add(roomId);
            const maxSeq = local.messages.reduce(
              (acc, message) => (message.seq !== null && message.seq > acc ? message.seq : acc),
              0,
            );
            if (maxSeq > 0) {
              try {
                const fetchLimit = Math.min(Math.max(limit, local.messages.length), 100);
                const page = await request(
                  current,
                  clubHubPaths.roomMessages(roomId, { before: maxSeq + 1, limit: fetchLimit }),
                  clubHubDecoders.roomMessages,
                );
                if (session === current && store === database) {
                  database.applyRoomHistory(page.messages, page.actors);
                  return database.getRoomSnapshot(input);
                }
              } catch {
                // 网络瞬断时先回退返回本地缓存，待下次重连后可重试。
                backfilledActorRooms.delete(roomId);
              }
            }
          }
        }
        return local;
      }
      if (
        !local?.hasMore ||
        local.messages.length >= limit ||
        !current ||
        state.status !== "connected"
      )
        return local;

      const earliest = database.earliestSyncedSeq(roomId);
      const contiguous = earliest !== null && beforeSeq - earliest === local.messages.length;
      let before = contiguous ? earliest : beforeSeq;
      let remaining = contiguous ? limit - local.messages.length : limit;
      while (remaining > 0) {
        let page;
        try {
          page = await request(
            current,
            clubHubPaths.roomMessages(roomId, { before, limit: Math.min(remaining, 100) }),
            clubHubDecoders.roomMessages,
          );
        } catch (error) {
          if (session !== current) return null;
          if (
            error instanceof TypeError ||
            (error instanceof DOMException && error.name === "TimeoutError")
          )
            return database.getRoomSnapshot(input);
          throw error;
        }
        if (session !== current) return null;
        database.applyRoomHistory(page.messages, page.actors);
        if (!page.hasMore) break;
        remaining -= page.messages.length;
        before = page.messages[0]!.seq;
      }
      return database.getRoomSnapshot(input);
    },
    sendMessage(input: HubSendMessageInput) {
      const message = activeStore().enqueueMessage(input);
      emitMessage(message);
      queueMicrotask(() => flush?.());
      return message;
    },
    retryMessage(roomId: string, clientMsgId: string) {
      const message = activeStore().retryMessage(roomId, clientMsgId);
      emitMessage(message);
      queueMicrotask(() => flush?.());
      return message;
    },
    discardMessage(roomId: string, clientMsgId: string) {
      activeStore().discardMessage(roomId, clientMsgId);
      emitRooms([roomId]);
    },
    async sendAttachmentMessage(input: HubSendAttachmentMessageInput): Promise<HubLocalMessage> {
      // The renderer checks the same limits first and shows them translated; this is a backstop.
      const error = clubHubAttachmentLimitMessage(
        input.files.map(({ data }) => ({ sizeBytes: data.byteLength })),
      );
      if (error) throw new Error(m(error));
      const current = activeSession();
      const database = activeStore();
      const result = await request(
        current,
        clubHubPaths.roomAttachmentMessages(input.roomId),
        clubHubDecoders.sendMessageResult,
        clubHubAttachmentForm(input),
        undefined,
        { timeoutMs: 90_000 },
      );
      if (session !== current || store !== database)
        throw new Error(m(msg("The message service connection changed")));
      const message = database.applyIncomingMessage(result.message);
      emitMessage(message);
      return message;
    },
    async readAttachment(
      { roomId, attachmentId, variant }: HubRoomAttachmentReadInput,
      signal?: AbortSignal,
    ) {
      const current = activeSession();
      const response = await requestResponse(
        current,
        clubHubPaths.roomAttachment(roomId, attachmentId, variant),
        undefined,
        signal,
        { timeoutMs: 90_000 },
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (session !== current) throw new Error(m(msg("The message service connection changed")));
      return bytes;
    },
    markRead({ roomId, lastReadSeq }: HubMarkReadInput) {
      if (activeStore().enqueueRead(roomId, lastReadSeq, inFlightReads.get(roomId))) {
        emitRooms([roomId]);
        queueMicrotask(() => flush?.());
      }
    },
    createRoom: (input: HubCreateRoomInput) => requestRoom(clubHubPaths.rooms, input),
    createTask: (input: HubCreateTaskInput) =>
      requestRoom(clubHubPaths.rooms, { ...input, kind: "task" }),
    setTaskStatus: ({ roomId, ...input }: HubSetTaskStatusInput) =>
      request(activeSession(), clubHubPaths.roomStatus(roomId), clubHubDecoders.roomResult, input),
    takeoverTask: ({ roomId, ...input }: HubTakeoverTaskInput) =>
      request(
        activeSession(),
        clubHubPaths.roomTakeover(roomId),
        clubHubDecoders.roomResult,
        input,
      ),
    toggleReaction: ({ roomId, ...input }: HubToggleReactionInput) =>
      request(
        activeSession(),
        clubHubPaths.roomReactions(roomId),
        clubHubDecoders.toggleReaction,
        input,
      ),
    async decideApproval({ roomId, approvalId, ...input }: HubDecideAgentApprovalInput) {
      const currentSession = activeSession();
      const database = activeStore();
      const result = await request(
        currentSession,
        clubHubPaths.roomApproval(roomId, approvalId),
        clubHubDecoders.decideApproval,
        input,
      );
      if (store === database && database.applyApproval(result.approval)) {
        emit({ type: "approval.updated", approval: result.approval });
      }
      return result;
    },
    async revokeTaskGrant(roomId: string) {
      const database = activeStore();
      const result = await request(
        activeSession(),
        clubHubPaths.roomGrantRevoke(roomId),
        clubHubDecoders.revokeTaskGrant,
        {},
      );
      for (const approval of result.approvals) {
        if (store === database && database.applyApproval(approval)) {
          emit({ type: "approval.updated", approval });
        }
      }
      return result;
    },
    joinRoom: (roomId: string) => requestRoom(clubHubPaths.roomJoin(roomId), {}),
    addMember: async ({ roomId, ...input }: HubAddRoomMemberInput) => {
      const database = activeStore();
      const result = await request(
        activeSession(),
        clubHubPaths.roomMembers(roomId),
        clubHubDecoders.addMember,
        input,
      );
      staleRoomDirectories.add(roomId);
      if (result.approval && store === database && database.applyApproval(result.approval)) {
        emit({ type: "approval.updated", approval: result.approval });
      }
      return result;
    },
    searchUsers: (input: HubSearchInput) =>
      request(activeSession(), clubHubPaths.usersSearch(input), clubHubDecoders.userList),
    searchAgents: (input: HubAgentSearchInput) =>
      request(activeSession(), clubHubPaths.agentsSearch(input), clubHubDecoders.agentList),
    focusRooms(roomIds: ReadonlyArray<string>) {
      roomFocus.setRooms(roomIds);
    },
    requestOutreach: (input: HubOutreachRequest) => {
      const { path, body, method } = hubOutreachRequestRoute(input);
      return request(
        activeSession(),
        path,
        (data) => data,
        body,
        undefined,
        method ? { method } : undefined,
      );
    },
    async setRoomPrefs({ roomId, ...input }: HubSetRoomPrefsInput) {
      const database = activeStore();
      const prefs = await request(
        activeSession(),
        clubHubPaths.roomPrefs(roomId),
        clubHubDecoders.roomPrefs,
        input,
      );
      if (store === database) {
        database.applyRoomPrefs(prefs);
        emit({ type: "rooms", rooms: database.listRoomSummaries([roomId]) });
      }
      return prefs;
    },
    setAgentCollaboration: ({ agentId, enabled }: HubSetAgentCollaborationInput) =>
      request(activeSession(), clubHubPaths.agentCollaboration(agentId), clubHubDecoders.agent, {
        enabled,
      }),
    listPublicRooms: (input: HubSearchInput) =>
      request(activeSession(), clubHubPaths.publicRooms(input), clubHubDecoders.roomList),
    listComputers: () => request(activeSession(), "computers", decodeComputerList),
    createComputerEnrollment: () =>
      request(activeSession(), "computers/enrollments", decodeComputerEnrollment, {}),
    getPushPreferences: () =>
      request(activeSession(), clubHubPaths.pushPreferences, clubHubDecoders.pushPreferences),
    updatePushPreferences: (input: HubPushPreferencesPatch) =>
      request(
        activeSession(),
        clubHubPaths.pushPreferences,
        clubHubDecoders.pushPreferences,
        input,
        undefined,
        {
          method: "PATCH",
        },
      ),
    getOwnerMemory: () =>
      request(activeSession(), clubHubPaths.ownerMemory, clubHubDecoders.memoryResult),
    putOwnerMemory: (input: ClubMemoryPutInput) =>
      requestMemoryPut(activeSession(), clubHubPaths.ownerMemory, input),
    getRoomMemory: (roomId: string) =>
      request(activeSession(), clubHubPaths.roomMemory(roomId), clubHubDecoders.memoryResult),
    putRoomMemory: ({ roomId, ...input }: { readonly roomId: string } & ClubMemoryPutInput) =>
      requestMemoryPut(activeSession(), clubHubPaths.roomMemory(roomId), input),
    listRoomMemoryRequests: (roomId: string) =>
      request(
        activeSession(),
        clubHubPaths.roomMemoryRequests(roomId),
        clubHubDecoders.roomMemoryRequests,
      ),
    answerRoomMemoryRequest: ({
      roomId,
      requestId,
      ...input
    }: { readonly roomId: string; readonly requestId: string } & HubAnswerRoomMemoryRequestInput) =>
      request(
        activeSession(),
        clubHubPaths.roomMemoryRequest(roomId, requestId),
        clubHubDecoders.roomMemoryRequest,
        input,
      ),
    updateRoom: async ({ roomId, ...input }: { readonly roomId: string } & HubUpdateRoomInput) => {
      const result = await request(
        activeSession(),
        clubHubPaths.room(roomId),
        clubHubDecoders.roomResult,
        input,
        undefined,
        { method: "PATCH" },
      );
      staleRoomDirectories.add(roomId);
      if (store) {
        store.applyRoomUpdated({
          type: "room.updated",
          room: result.room,
          members: [],
          actors: { users: [], agents: [] },
        });
        emitSync(new Set([roomId]));
      }
      return result;
    },
    removeRoomMember: async (input: HubRemoveRoomMemberInput) => {
      const result = await request(
        activeSession(),
        clubHubPaths.roomMember(input.roomId, input.actorKind, input.actorId),
        clubHubDecoders.removeRoomMember,
        undefined,
        undefined,
        { method: "DELETE" },
      );
      if (store) {
        if (input.actorKind === "user" && input.actorId === state.userId) {
          const removedIds = store.removeRoom(input.roomId);
          emitSync(new Set(removedIds));
          emit({ type: "rooms", rooms: store.listRoomSummaries() });
        } else {
          store.removeRoomMember(input.roomId, input.actorKind, input.actorId);
          staleRoomDirectories.add(input.roomId);
          emitSync(withChildTasks(store, [input.roomId]));
        }
      }
      return result;
    },
    dissolveRoom: async (roomId: string) => {
      const result = await request(
        activeSession(),
        clubHubPaths.room(roomId),
        clubHubDecoders.roomInput,
        undefined,
        undefined,
        { method: "DELETE" },
      );
      if (store) {
        const removedIds = store.removeRoom(roomId);
        emitSync(new Set(removedIds));
        emit({ type: "rooms", rooms: store.listRoomSummaries() });
      }
      return result;
    },
  };
}

export class ClubHubClient extends Context.Service<
  ClubHubClient,
  Omit<ReturnType<typeof makeClient>, "close">
>()("@t3tools/desktop/club/ClubHubClient") {}

const make = Effect.fn("ClubHubClient.make")(function* (
  directory: string,
  initial?: HubConnectInput,
  options?: {
    readonly openSocket?: Socket.WebSocketConstructor["Service"];
    readonly wakeProbeTimeoutMs?: number;
    readonly expectedHubUrl?: string;
  },
) {
  const openSocket = options?.openSocket ?? (yield* Socket.WebSocketConstructor);
  const context = yield* Effect.context<never>();
  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const client = makeClient(directory, openSocket, context, options);
      if (initial) client.connect(initial);
      return client;
    }),
    (client) => Effect.sync(() => client.close()),
  );
});

export const layer = (
  directory: string,
  initial?: HubConnectInput,
  options?: {
    readonly openSocket?: Socket.WebSocketConstructor["Service"];
    readonly wakeProbeTimeoutMs?: number;
    readonly expectedHubUrl?: string;
  },
) =>
  Layer.effect(ClubHubClient, make(directory, initial, options)).pipe(
    Layer.provide(NodeSocket.layerWebSocketConstructor),
  );

export const layerDesktop = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir, path } = yield* DesktopEnvironment.DesktopEnvironment;
    const clubHubConfig = yield* resolveClubHubRuntimeConfig();
    const powerMonitor = yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor);
    const powerSaveBlocker = yield* Effect.serviceOption(
      ElectronPowerSaveBlocker.ElectronPowerSaveBlocker,
    );
    const url = clubHubConfig.hubUrl;
    const token = Option.getOrUndefined(yield* Config.option(Config.String("CLUB_HUB_TOKEN")));
    const directory = path.join(stateDir, "club-hub");

    const attachPowerLifecycle = Effect.fn("ClubHubClient.attachPowerLifecycle")(function* (
      client: ClubHubClient["Service"],
    ) {
      if (Option.isSome(powerMonitor)) {
        yield* powerMonitor.value.onSimpleEvent("resume", () => client.notifyWake());
        yield* powerMonitor.value.onSimpleEvent("unlock-screen", () => client.notifyWake());
      }
      if (Option.isSome(powerSaveBlocker)) {
        const blocker = powerSaveBlocker.value;
        const runSync = Effect.runSyncWith(yield* Effect.context<never>());
        let blockerId: number | null = null;
        const syncBlocker = () => {
          const shouldHold = client.hasActiveSession();
          if (shouldHold && blockerId === null) {
            blockerId = runSync(blocker.start("prevent-app-suspension"));
          } else if (!shouldHold && blockerId !== null) {
            const id = blockerId;
            blockerId = null;
            runSync(blocker.stop(id));
          }
        };
        syncBlocker();
        yield* client.subscribe((event) => {
          if (event.type === "state") syncBlocker();
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (blockerId !== null) {
              const id = blockerId;
              blockerId = null;
              runSync(blocker.stop(id));
            }
          }),
        );
      }
    });

    if (url && token) {
      return layer(directory, { url, token }).pipe(
        Layer.tap((context) => attachPowerLifecycle(Context.get(context, ClubHubClient))),
      );
    }
    const resource = clubHubConfig.hubResource;
    if (!url || !resource) return layer(directory);
    const auth = yield* Effect.serviceOption(DesktopClubAuth);
    if (Option.isNone(auth) || !auth.value.exchangeHubToken) return layer(directory);
    const exchange = auth.value.exchangeHubToken;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const scope = clubHubConfig.hubScope;
    return layer(directory, undefined, { expectedHubUrl: url }).pipe(
      Layer.tap((context) => {
        const client = Context.get(context, ClubHubClient);
        let active = false;
        return attachPowerLifecycle(client).pipe(
          Effect.andThen(
            auth.value.subscribe((session) => {
              if (session.status === "authenticated") {
                if (!active) {
                  active = true;
                  client.connectWithTokenProvider({
                    url,
                    credential: "club:" + resource,
                    getToken: (forceRefresh) =>
                      runPromise(
                        exchange({
                          resource,
                          scope,
                          ...(forceRefresh === undefined ? {} : { forceRefresh }),
                        }),
                      ),
                  });
                }
              } else {
                if (active) {
                  active = false;
                  client.disconnect();
                }
              }
            }),
          ),
          Effect.andThen(Effect.forkScoped(auth.value.getSession)),
          Effect.asVoid,
        );
      }),
    );
  }),
);
