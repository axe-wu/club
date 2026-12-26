// @effect-diagnostics nodeBuiltinImport:off -- 外派与房间 ID 使用 Node 的随机 UUID。
import * as NodeCrypto from "node:crypto";
import type * as PgClient from "@effect/sql-pg/PgClient";
import {
  clubPushSummary,
  HUB_CUSTODY_DEFAULT_GRACE_SECONDS,
  HUB_CUSTODY_DEFAULT_MAX_TURNS,
  HUB_OUTREACH_CLOSING_TIMEOUT_MS,
  HUB_OUTREACH_CONTEXT_LIMIT,
  HUB_OUTREACH_MAX_OPEN_PER_OWNER,
  type HubCreateOutreachInput,
  type HubCustodyConfig,
  type HubCustodyResult,
  type HubMessage,
  type HubOutreach,
  type HubOutreachAttachment,
  type HubOutreachBlockResult,
  type HubOutreachDispatch,
  type HubOutreachEnd,
  type HubOutreachEndReason,
  type HubOutreachListResult,
  type HubOutreachMessagesInput,
  type HubOutreachMessagesResult,
  type HubOutreachMode,
  type HubOutreachPublic,
  type HubOutreachPublicResult,
  type HubOutreachResult,
  type HubOutreachState,
  type HubOutreachTargetKind,
  type HubRoom,
  type HubStartCustodyInput,
  type HubUpdateOutreachInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import type { PushNotice } from "./apns.ts";
import { HUB_REALTIME_CHANNEL } from "./broker.ts";
import { HubError } from "./store.ts";

// Agent 外派私聊的 Hub 侧：外派记录、同事发言准入与合并派发、轮次与结束状态机、到期扫描。
// Hub 是外派的唯一权威；节点只按派发帧里的 phase 生成回复或告别，并在回复里声明是否结束。

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const OPEN_STATES = ["pending_approval", "active", "closing"];
const OPEN_DISPATCH = ["queued", "sent", "acked"];
const MESSAGE_PAGE = 200;
const PENDING_APPROVAL_TIMEOUT_SECONDS = 24 * 60 * 60;
/** 推送给 Owner 的终态：Owner 自己终止的不推送。 */
const PUSH_REASONS: ReadonlySet<HubOutreachEndReason> = new Set([
  "goal",
  "abuse",
  "exhausted",
  "expired",
  "blocked",
  "target_ended",
  "rejected",
  "revoked",
]);

const ENDED = "对话已结束";

type OutreachRow = Omit<
  HubOutreach,
  | "startSeq"
  | "endSeq"
  | "expiresAt"
  | "createdAt"
  | "endedAt"
  | "updatedAt"
  | "modelSelection"
  | "targetKind"
  | "targetAgentId"
  | "targetAgentName"
  | "targetOwnerName"
  | "approvalId"
  | "mode"
> & {
  targetKind: HubOutreachTargetKind;
  targetAgentId: string | null;
  approvalId: string | null;
  mode: HubOutreachMode;
  ttlMs: number | null;
  startSeq: bigint | string;
  endSeq: bigint | string | null;
  expiresAt: Date;
  createdAt: Date;
  endedAt: Date | null;
  updatedAt: Date;
  modelSelection: HubOutreach["modelSelection"] | null;
};

type CustodyConfigRow = {
  ownerUserId: string;
  agentId: string;
  agentName: string;
  greeting: string;
  maxTurns: number;
  graceSeconds: number;
  expiresAt: Date | null;
  active: boolean;
  activeSessionCount: bigint | number | string;
  startedAt: Date;
  updatedAt: Date;
};

const custodyConfigFromRow = (row: CustodyConfigRow): HubCustodyConfig => ({
  ownerUserId: row.ownerUserId,
  agentId: row.agentId,
  agentName: row.agentName,
  greeting: row.greeting,
  maxTurns: row.maxTurns,
  graceSeconds: row.graceSeconds,
  expiresAt: row.expiresAt?.toISOString() ?? null,
  active: row.active,
  activeSessionCount: Number(row.activeSessionCount ?? 0),
  startedAt: row.startedAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const outreachFromRow = (
  row: OutreachRow,
  attachments?: ReadonlyArray<HubOutreachAttachment>,
  viewerUserId?: string,
  meta?: { readonly targetAgentName?: string | null; readonly targetOwnerName?: string | null },
): HubOutreach => {
  const isInitiator = viewerUserId === undefined || viewerUserId === row.ownerUserId;
  return {
    id: row.id,
    roomId: row.roomId,
    ownerUserId: row.ownerUserId,
    agentId: row.agentId,
    targetKind: row.targetKind,
    targetUserId: row.targetUserId,
    ...(row.targetAgentId !== null ? { targetAgentId: row.targetAgentId } : {}),
    ...(meta?.targetAgentName ? { targetAgentName: meta.targetAgentName } : {}),
    ...(meta?.targetOwnerName ? { targetOwnerName: meta.targetOwnerName } : {}),
    ...(row.approvalId !== null ? { approvalId: row.approvalId } : {}),
    mode: row.mode,
    state: row.state,
    // 发起方私密结论（summary）与内部风控原因（abuse）绝不泄露给接收方 Owner。
    endReason: isInitiator ? row.endReason : row.endReason === "abuse" ? null : row.endReason,
    goal: isInitiator ? row.goal : "",
    openingText: row.openingText,
    maxTurns: row.maxTurns,
    usedTurns: row.usedTurns,
    expiresAt: row.expiresAt.toISOString(),
    modelSelection: isInitiator ? (row.modelSelection ?? null) : null,
    summary: isInitiator ? row.summary : null,
    flagged: isInitiator ? row.flagged : null,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    startSeq: Number(row.startSeq),
    ...(row.endSeq !== null ? { endSeq: Number(row.endSeq) } : {}),
    createdAt: row.createdAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
};

/** 同事视图只保留轮次、时限与托管公开状态，目标、结论、标记、模型与结束原因一律不出 Owner。 */
export const outreachPublicFromRow = (
  row: OutreachRow,
  agentName?: string | null,
): HubOutreachPublic => ({
  id: row.id,
  ownerUserId: row.ownerUserId,
  agentId: row.agentId,
  open: row.state === "active",
  ...(row.mode === "custody"
    ? {
        mode: row.mode,
        ...(agentName ? { agentName } : {}),
        ...(row.openingText ? { greeting: row.openingText } : {}),
      }
    : {}),
  maxTurns: row.maxTurns,
  usedTurns: row.usedTurns,
  expiresAt: row.expiresAt.toISOString(),
});

/** 事务内产生的外派变化，提交后再通知 Owner、刷新同事房间并按需推送。 */
export interface OutreachChange {
  readonly row: OutreachRow;
  readonly push?: { readonly userId: string; readonly notice: PushNotice };
}

type StoreError = SqlError | HubError;

export interface OutreachStoreDeps {
  readonly sql: PgClient.PgClient;
  readonly readRoom: (roomId: string) => Effect.Effect<HubRoom | undefined, StoreError>;
  readonly publishRoomUpdate: (room: HubRoom) => Effect.Effect<void, StoreError>;
  readonly publishCreatedRoom: (
    roomId: string,
    recipients: ReadonlyArray<string>,
  ) => Effect.Effect<void, StoreError>;
  readonly requireSameSandboxUser: (
    userId: string,
    peerUserId: string,
  ) => Effect.Effect<unknown, StoreError>;
  readonly appendMessage: (input: {
    readonly roomId: string;
    readonly senderKind: "agent";
    readonly senderId: string;
    readonly clientMsgId: string;
    readonly msgType: "text";
    readonly body: HubMessage["body"];
    readonly replyToSeq: null;
    readonly mentions: HubMessage["mentions"];
  }) => Effect.Effect<HubMessage, StoreError>;
  readonly readMessages: (
    roomId: string,
    fromSeq: number,
    toSeq: number,
    limit: number,
    /** 超出上限时保留最早还是最新的一段；结果总是按序号升序。 */
    keep: "oldest" | "newest",
  ) => Effect.Effect<ReadonlyArray<HubMessage>, StoreError>;
}

export const makeOutreachStore = ({
  sql,
  readRoom,
  publishRoomUpdate,
  publishCreatedRoom,
  requireSameSandboxUser,
  appendMessage,
  readMessages,
}: OutreachStoreDeps) => {
  const columns = sql`o.id, o.room_id, o.owner_user_id, o.agent_id, o.target_kind, o.target_user_id,
    o.target_agent_id, o.approval_id, o.mode, o.ttl_ms, o.state,
    o.end_reason, o.goal, o.opening_text, o.max_turns, o.used_turns, o.expires_at,
    o.model_selection, o.summary, o.flagged, o.start_seq, o.end_seq, o.created_at, o.ended_at, o.updated_at`;

  const notifyCustody = (userId: string) =>
    sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL}, json_build_object('type', 'custody',
        'userId', ${userId}::text)::text)
    `.pipe(Effect.asVoid);

  const notifyOwner = Effect.fn("HubOutreach.notifyOwner")(function* (row: OutreachRow) {
    yield* sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL}, json_build_object('type', 'outreach',
        'userId', ${row.ownerUserId}::text, 'outreachId', ${row.id}::text)::text)
    `;
    if (row.mode === "custody") {
      yield* notifyCustody(row.ownerUserId);
    }
    if (row.targetKind === "agent" && row.targetUserId !== row.ownerUserId) {
      yield* sql`
        SELECT pg_notify(${HUB_REALTIME_CHANNEL}, json_build_object('type', 'outreach',
          'userId', ${row.targetUserId}::text, 'outreachId', ${row.id}::text)::text)
      `;
    }
  });

  const notifyApproval = (userId: string, approvalId: string) =>
    sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL}, json_build_object('type', 'approval',
        'userId', ${userId}::text, 'approvalId', ${approvalId}::text)::text)
    `.pipe(Effect.asVoid);

  const notifyDispatch = (nodeId: string) =>
    sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL},
        json_build_object('type', 'dispatch', 'nodeId', ${nodeId}::text)::text)
    `.pipe(Effect.asVoid);

  /** 外派视图挂在房间元数据上，断线重连的增量同步据此重新下发房间。 */
  const touchRoom = (roomId: string) =>
    sql`UPDATE hub_rooms SET meta_xid = pg_current_xact_id() WHERE id = ${roomId}`.pipe(
      Effect.asVoid,
    );

  const cancelDispatches = (roomId: string, agentId?: string) =>
    agentId !== undefined
      ? sql`
          UPDATE hub_node_dispatches SET status = 'failed'
          WHERE room_id = ${roomId} AND agent_id = ${agentId} AND status = ANY(${OPEN_DISPATCH}::text[])
        `.pipe(Effect.asVoid)
      : sql`
          UPDATE hub_node_dispatches SET status = 'failed'
          WHERE room_id = ${roomId} AND status = ANY(${OPEN_DISPATCH}::text[])
        `.pipe(Effect.asVoid);

  /**
   * 排一条外派派发。同一触发消息上已失败（被取消）的旧行换新 ID 重新排队，
   * 在途旧派发的提交因此作废；仍未收口的行保持不动。
   */
  const queueDispatch = Effect.fn("HubOutreach.queueDispatch")(function* (
    roomId: string,
    agentId: string,
    triggerSeq: bigint | number | string,
  ) {
    const [row] = yield* sql<{ nodeId: string }>`
      INSERT INTO hub_node_dispatches (id, node_id, agent_id, room_id, trigger_seq, status)
      SELECT gen_random_uuid()::text, a.node_id, a.id, ${roomId}, ${BigInt(triggerSeq)}, 'queued'
      FROM hub_agents a WHERE a.id = ${agentId}
      ON CONFLICT (room_id, agent_id, trigger_seq) DO UPDATE SET id = EXCLUDED.id,
        node_id = EXCLUDED.node_id, status = 'queued', commit_error_count = 0, created_at = now()
      WHERE hub_node_dispatches.status <> ALL(${OPEN_DISPATCH}::text[])
      RETURNING node_id
    `;
    if (row) yield* notifyDispatch(row.nodeId);
  });

  const readNode = Effect.fn("HubOutreach.readNode")(function* (agentId: string) {
    const [node] = yield* sql<{
      nodeId: string;
      agentName: string;
      ownerUserId: string;
      removed: boolean;
      capable: boolean;
      online: boolean;
    }>`
      SELECT a.node_id, a.name AS agent_name, a.owner_user_id, a.removed_at IS NOT NULL AS removed,
        n.outreach_capability AS capable, n.connection_id IS NOT NULL AS online
      FROM hub_agents a JOIN hub_nodes n ON n.id = a.node_id WHERE a.id = ${agentId}
    `;
    return node;
  });

  const endNotice = Effect.fn("HubOutreach.endNotice")(function* (row: OutreachRow) {
    if (OPEN_STATES.includes(row.state) || row.endReason === null) return undefined;
    if (!PUSH_REASONS.has(row.endReason)) return undefined;
    const [names] = yield* sql<{ agentName: string; targetName: string; nodeId: string }>`
      SELECT a.name AS agent_name,
        COALESCE(ta.name, u.name) AS target_name,
        a.node_id
      FROM hub_agents a
      JOIN hub_users u ON u.id = ${row.targetUserId}
      LEFT JOIN hub_agents ta ON ta.id = ${row.targetAgentId}
      WHERE a.id = ${row.agentId}
    `;
    if (!names) return undefined;
    const summary = row.summary ? clubPushSummary(row.summary) : "";
    const body =
      row.endReason === "goal"
        ? "已达成目标" + (summary ? "：" + summary : "")
        : row.endReason === "abuse"
          ? "对话已中止" + (summary ? "：" + summary : "")
          : row.endReason === "exhausted"
            ? `已用完 ${row.maxTurns} 轮对话` + (summary ? "：" + summary : "")
            : row.endReason === "expired"
              ? "对话已到期" + (summary ? "：" + summary : "")
              : row.endReason === "target_ended"
                ? "对方已主动结束对话"
                : row.endReason === "rejected"
                  ? "对方 Owner 已拒绝此次协作"
                  : row.endReason === "revoked"
                    ? "对方 Owner 已中止并撤回授权"
                    : "对方已不再接收该 Agent 的外派";
    return {
      userId: row.ownerUserId,
      notice: {
        kind: "completed",
        title: clubPushSummary(`${names.agentName} 与 ${names.targetName} 的对话已结束`, 80),
        body,
        environmentId: names.nodeId,
        threadId: `club-outreach:${row.id}`,
      },
    } satisfies OutreachChange["push"];
  });

  const changeOf = Effect.fn("HubOutreach.changeOf")(function* (row: OutreachRow) {
    yield* touchRoom(row.roomId);
    const push = yield* endNotice(row);
    return push ? ({ row, push } satisfies OutreachChange) : ({ row } satisfies OutreachChange);
  });

  /** 事务提交后：通知 Owner 的所有连接、刷新同事看到的房间，返回需要发的推送。 */
  const announce = Effect.fn("HubOutreach.announce")(function* (
    changes: ReadonlyArray<OutreachChange>,
  ) {
    for (const { row } of changes) {
      yield* notifyOwner(row);
      const room = yield* readRoom(row.roomId);
      if (room) yield* publishRoomUpdate(room);
    }
    return changes.flatMap(({ push }) => (push ? [push] : []));
  });

  const endCustodyOutreach = Effect.fn("HubOutreach.endCustodyOutreach")(function* (
    row: OutreachRow,
    reason: "owner_takeover" | "expired" | "terminated" | "note_only",
  ) {
    const state =
      reason === "owner_takeover" ? "done" : reason === "expired" ? "expired" : "terminated";
    const [room] = yield* sql<{ lastSeq: bigint }>`
      SELECT last_seq FROM hub_rooms WHERE id = ${row.roomId}
    `;
    yield* cancelDispatches(row.roomId, row.agentId);
    const [ended] = yield* sql<OutreachRow>`
      UPDATE hub_outreaches o
      SET state = ${state}, end_reason = ${reason},
          end_seq = COALESCE(o.end_seq, ${room?.lastSeq ?? BigInt(row.startSeq)}),
          ended_at = now(), updated_at = now()
      WHERE o.id = ${row.id}
      RETURNING ${columns}
    `;
    return ended;
  });

  const endOutreach = (
    where: Statement.Fragment,
    state: HubOutreachState,
    reason: HubOutreachEndReason,
  ) => sql<OutreachRow>`
    UPDATE hub_outreaches o SET state = ${state}, end_reason = ${reason}, ended_at = now(),
      updated_at = now()
    WHERE ${where}
    RETURNING ${columns}
  `;

  /** 先排好告别派发再进入 closing；节点离线或不支持时静默结束。 */
  const closeOutreach = Effect.fn("HubOutreach.closeOutreach")(function* (
    row: OutreachRow,
    reason: "terminated" | "expired",
    farewell: boolean,
  ) {
    yield* cancelDispatches(row.roomId, row.mode === "custody" ? row.agentId : undefined);
    const node = farewell ? yield* readNode(row.agentId) : undefined;
    if (node?.capable && node.online && !node.removed) {
      const [closing] = yield* sql<OutreachRow>`
        UPDATE hub_outreaches o SET state = 'closing', end_reason = ${reason}, closing_at = now(),
          updated_at = now()
        WHERE o.id = ${row.id} RETURNING ${columns}
      `;
      const [room] = yield* sql<{ lastSeq: bigint }>`
        SELECT last_seq FROM hub_rooms WHERE id = ${row.roomId}
      `;
      yield* queueDispatch(row.roomId, row.agentId, room!.lastSeq);
      return closing!;
    }
    const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, reason, reason);
    return ended!;
  });

  const createOutreach = Effect.fn("HubOutreach.createOutreach")(function* (
    ownerUserId: string,
    input: HubCreateOutreachInput,
  ) {
    const targetKind: HubOutreachTargetKind = input.targetKind ?? "user";
    const mode: HubOutreachMode = input.mode ?? "outreach";
    const modelSelection =
      input.modelSelection === undefined ? null : encodeJson(input.modelSelection);
    if (modelSelection !== null && modelSelection.length > 4096) {
      return yield* new HubError({ code: "invalid_request", message: "模型选择过大" });
    }
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        const node = yield* readNode(input.agentId);
        if (!node || node.ownerUserId !== ownerUserId) {
          return yield* new HubError({ code: "not_found", message: "找不到该 Agent" });
        }
        if (node.removed) {
          return yield* new HubError({ code: "forbidden", message: "该 Agent 已删除" });
        }

        let targetUserId: string;
        let targetAgentId: string | null = null;
        let targetAgentName: string | null = null;
        let targetOwnerName: string | null = null;

        if (targetKind === "agent") {
          if (!input.targetAgentId) {
            return yield* new HubError({ code: "invalid_request", message: "请指定目标 Agent" });
          }
          const [targetAgent] = yield* sql<{
            id: string;
            name: string;
            ownerUserId: string;
            ownerName: string;
            mentionable: boolean;
            removed: boolean;
          }>`
            SELECT a.id, a.name, a.owner_user_id, u.name AS owner_name, a.mentionable,
              a.removed_at IS NOT NULL AS removed
            FROM hub_agents a
            JOIN hub_users u ON u.id = a.owner_user_id
            WHERE a.id = ${input.targetAgentId}
          `;
          if (!targetAgent || targetAgent.removed) {
            return yield* new HubError({ code: "not_found", message: "找不到该目标 Agent" });
          }
          if (targetAgent.ownerUserId === ownerUserId) {
            return yield* new HubError({
              code: "invalid_request",
              message: "同 Owner 自有 Agent 外派请走本机协作通道",
            });
          }
          if (!targetAgent.mentionable) {
            return yield* new HubError({
              code: "forbidden",
              message: "该 Agent 未开放跨 Owner 协同",
            });
          }
          targetUserId = targetAgent.ownerUserId;
          targetAgentId = targetAgent.id;
          targetAgentName = targetAgent.name;
          targetOwnerName = targetAgent.ownerName;
          yield* requireSameSandboxUser(ownerUserId, targetUserId);
          const [blocked] = yield* sql`
            SELECT 1 FROM hub_outreach_blocks
            WHERE user_id = ${targetUserId} AND agent_id = ${input.agentId}
          `;
          if (blocked) {
            return yield* new HubError({
              code: "forbidden",
              message: "对方已不再接收该 Agent 的私聊",
            });
          }
          // 单轮问答（mode=once）发起方 0 追问，无需本机无工具外派沙箱；多轮外派仍要求发起方支持安全外派回合。
          if (mode === "outreach" && !node.capable) {
            return yield* new HubError({
              code: "forbidden",
              message: "该 Agent 所在机器版本过旧，暂不支持外派",
            });
          }
        } else {
          if (!input.targetUserId) {
            return yield* new HubError({ code: "invalid_request", message: "请指定外派同事" });
          }
          if (input.targetUserId === ownerUserId) {
            return yield* new HubError({
              code: "invalid_request",
              message: "请选择另一位同事",
            });
          }
          targetUserId = input.targetUserId;
          yield* requireSameSandboxUser(ownerUserId, targetUserId);
          const [blocked] = yield* sql`
            SELECT 1 FROM hub_outreach_blocks
            WHERE user_id = ${targetUserId} AND agent_id = ${input.agentId}
          `;
          if (blocked) {
            return yield* new HubError({
              code: "forbidden",
              message: "对方已不再接收该 Agent 的私聊",
            });
          }
          if (!node.capable) {
            return yield* new HubError({
              code: "forbidden",
              message: "该 Agent 所在机器版本过旧，暂不支持外派",
            });
          }
        }

        // 同一 Owner 的并发创建按 Owner 串行，计数与上限检查才可靠。
        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('hub:outreach-owner:' || ${ownerUserId}, 0))`;
        const [open] = yield* sql<{ count: bigint }>`
          SELECT count(*) AS count FROM hub_outreaches
          WHERE owner_user_id = ${ownerUserId} AND state = ANY(${OPEN_STATES}::text[])
        `;
        if (Number(open!.count) >= HUB_OUTREACH_MAX_OPEN_PER_OWNER) {
          return yield* new HubError({
            code: "conflict",
            message: `进行中的外派最多 ${HUB_OUTREACH_MAX_OPEN_PER_OWNER} 个`,
          });
        }

        const pairKey =
          targetKind === "agent"
            ? `agent_pair:${input.agentId}:${targetAgentId}`
            : `agent:${input.agentId}:${targetUserId}`;
        const [room] = yield* sql<{ id: string }>`
          INSERT INTO hub_rooms (id, kind, visibility, owner_user_id, dm_pair_key)
          VALUES (${NodeCrypto.randomUUID()}, 'dm_agent', 'private', ${ownerUserId}, ${pairKey})
          ON CONFLICT (dm_pair_key) DO UPDATE SET dm_pair_key = EXCLUDED.dm_pair_key
          RETURNING id
        `;
        const roomId = room!.id;
        yield* sql`SELECT 1 FROM hub_rooms WHERE id = ${roomId} FOR NO KEY UPDATE`;
        const [busy] = yield* sql`
          SELECT 1 FROM hub_outreaches
          WHERE room_id = ${roomId} AND state = ANY(${OPEN_STATES}::text[])
        `;
        if (busy) {
          return yield* new HubError({
            code: "conflict",
            message:
              targetKind === "agent"
                ? "该 Agent 正在与对方 Agent 协作中"
                : "该 Agent 正在与这位同事对话",
          });
        }
        const joined =
          targetKind === "agent"
            ? yield* sql<{ actorKind: string }>`
                INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
                VALUES (${roomId}, 'agent', ${input.agentId}), (${roomId}, 'agent', ${targetAgentId!})
                ON CONFLICT DO NOTHING RETURNING actor_kind
              `
            : yield* sql<{ actorKind: string }>`
                INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
                VALUES (${roomId}, 'user', ${targetUserId}), (${roomId}, 'agent', ${input.agentId})
                ON CONFLICT DO NOTHING RETURNING actor_kind
              `;
        const id = NodeCrypto.randomUUID();
        const opening = yield* appendMessage({
          roomId,
          senderKind: "agent",
          senderId: input.agentId,
          clientMsgId: `outreach-${id}`,
          msgType: "text",
          body: { text: input.openingText },
          replyToSeq: null,
          mentions: [],
        });
        const initialState: HubOutreachState =
          targetKind === "agent" ? "pending_approval" : "active";
        const effectiveMaxTurns = mode === "once" ? 1 : input.maxTurns;
        let approvalId: string | null = null;
        if (targetKind === "agent") {
          approvalId = NodeCrypto.randomUUID();
          yield* sql`
            INSERT INTO hub_agent_approvals (
              id, room_id, request_seq, requester_user_id, agent_id, owner_user_id, status
            )
            VALUES (
              ${approvalId}, ${roomId}, ${BigInt(opening.seq)}, ${ownerUserId},
              ${targetAgentId!}, ${targetUserId}, 'pending'
            )
          `;
        }
        const [row] = yield* sql<OutreachRow>`
          INSERT INTO hub_outreaches AS o (
            id, room_id, owner_user_id, agent_id, target_kind, target_user_id, target_agent_id,
            approval_id, mode, ttl_ms, state, goal, opening_text, max_turns, expires_at,
            model_selection, start_seq
          )
          VALUES (
            ${id}, ${roomId}, ${ownerUserId}, ${input.agentId}, ${targetKind}, ${targetUserId},
            ${targetAgentId}, ${approvalId}, ${mode}, ${input.ttlMs}, ${initialState},
            ${input.goal}, ${input.openingText}, ${effectiveMaxTurns},
            now() + make_interval(secs => ${
              targetKind === "agent" ? PENDING_APPROVAL_TIMEOUT_SECONDS : input.ttlMs / 1000
            }),
            ${modelSelection}::jsonb, ${BigInt(opening.seq)}
          )
          RETURNING ${columns}
        `;
        yield* touchRoom(roomId);
        if (approvalId !== null) {
          yield* notifyApproval(targetUserId, approvalId);
        }
        return {
          row: row!,
          joined: targetKind === "user" && joined.some(({ actorKind }) => actorKind === "user"),
          meta: { targetAgentName, targetOwnerName },
        };
      }),
    );
    if (result.joined) {
      yield* publishCreatedRoom(result.row.roomId, [result.row.targetUserId]);
      yield* notifyOwner(result.row);
    } else {
      yield* announce([{ row: result.row }]);
    }
    return {
      outreach: outreachFromRow(result.row, undefined, ownerUserId, result.meta),
    } satisfies HubOutreachResult;
  });

  /** 批量加载本次外派范围内同事发来的附件，供 Owner 进度卡与详情页直接预览下载。 */
  const loadAttachmentsByOutreach = Effect.fn("HubOutreach.loadAttachmentsByOutreach")(function* (
    rows: ReadonlyArray<OutreachRow>,
  ) {
    const byId = new Map<string, HubOutreachAttachment[]>();
    if (rows.length === 0) return byId;
    const ids = rows.map(({ id }) => id);
    const matched = yield* sql<{
      outreachId: string;
      attachmentsJson: ReadonlyArray<HubOutreachAttachment> | null;
    }>`
      WITH boundaries AS (
        SELECT
          room_id,
          start_seq,
          LEAD(start_seq) OVER (PARTITION BY room_id ORDER BY start_seq) AS next_start_seq
        FROM (
          SELECT DISTINCT room_id, start_seq
          FROM hub_outreaches
          WHERE room_id IN (SELECT DISTINCT room_id FROM hub_outreaches WHERE id = ANY(${ids}::text[]))
        ) distinct_starts
      )
      SELECT o.id AS outreach_id, m.attachments_json
      FROM hub_outreaches o
      JOIN boundaries b ON b.room_id = o.room_id AND b.start_seq = o.start_seq
      JOIN hub_messages m ON m.room_id = o.room_id
        AND m.seq >= o.start_seq
        AND m.seq < COALESCE(b.next_start_seq, 9223372036854775807)
        AND (
          m.sender_kind = 'user'
          OR (o.target_kind = 'agent' AND m.sender_kind = 'agent' AND m.sender_id <> o.agent_id)
        )
        AND m.attachments_json IS NOT NULL
      WHERE o.id = ANY(${ids}::text[])
      ORDER BY o.id, m.seq ASC
    `;
    for (const entry of matched) {
      if (!entry.attachmentsJson?.length) continue;
      const bucket = byId.get(entry.outreachId) ?? [];
      bucket.push(...entry.attachmentsJson);
      byId.set(entry.outreachId, bucket);
    }
    return byId;
  });

  const loadTargetMetaByOutreach = Effect.fn("HubOutreach.loadTargetMetaByOutreach")(function* (
    rows: ReadonlyArray<OutreachRow>,
  ) {
    const agentRows = rows.filter(
      (row) => row.targetKind === "agent" && row.targetAgentId !== null,
    );
    const metaById = new Map<
      string,
      { readonly targetAgentName: string | null; readonly targetOwnerName: string | null }
    >();
    if (agentRows.length === 0) return metaById;
    const agentIds = [...new Set(agentRows.map((row) => row.targetAgentId!))];
    const fetched = yield* sql<{
      id: string;
      name: string;
      ownerName: string;
    }>`
      SELECT a.id, a.name, u.name AS owner_name
      FROM hub_agents a
      JOIN hub_users u ON u.id = a.owner_user_id
      WHERE a.id = ANY(${agentIds}::text[])
    `;
    const byAgentId = new Map(fetched.map((item) => [item.id, item]));
    for (const row of agentRows) {
      const info = byAgentId.get(row.targetAgentId!);
      if (info) {
        metaById.set(row.id, { targetAgentName: info.name, targetOwnerName: info.ownerName });
      }
    }
    return metaById;
  });

  const hydrateOutreach = Effect.fn("HubOutreach.hydrateOutreach")(function* (
    row: OutreachRow,
    viewerUserId?: string,
  ) {
    const [byId, metaById] = yield* Effect.all([
      loadAttachmentsByOutreach([row]),
      loadTargetMetaByOutreach([row]),
    ]);
    return outreachFromRow(row, byId.get(row.id), viewerUserId, metaById.get(row.id));
  });

  const listOutreaches = Effect.fn("HubOutreach.listOutreaches")(function* (viewerUserId: string) {
    const rows = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.owner_user_id = ${viewerUserId}
        OR (o.target_kind = 'agent' AND o.target_user_id = ${viewerUserId})
      ORDER BY o.created_at DESC, o.id LIMIT 200
    `;
    const [byId, metaById] = yield* Effect.all([
      loadAttachmentsByOutreach(rows),
      loadTargetMetaByOutreach(rows),
    ]);
    return {
      outreaches: rows.map((row) =>
        outreachFromRow(row, byId.get(row.id), viewerUserId, metaById.get(row.id)),
      ),
    } satisfies HubOutreachListResult;
  });

  const readVisible = Effect.fn("HubOutreach.readVisible")(function* (
    viewerUserId: string,
    outreachId: string,
  ) {
    const [row] = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.id = ${outreachId}
        AND (
          o.owner_user_id = ${viewerUserId}
          OR (o.target_kind = 'agent' AND o.target_user_id = ${viewerUserId})
        )
    `;
    if (!row) return yield* new HubError({ code: "not_found", message: "找不到该外派" });
    return row;
  });

  const readOutreach = Effect.fn("HubOutreach.readOutreach")(function* (
    viewerUserId: string,
    outreachId: string,
  ) {
    return {
      outreach: yield* hydrateOutreach(yield* readVisible(viewerUserId, outreachId), viewerUserId),
    } satisfies HubOutreachResult;
  });

  /** 双方 Owner 读本次外派的记录：开场白起，到同一房间下一次外派的开场白前为止。 */
  const readOutreachMessages = Effect.fn("HubOutreach.readOutreachMessages")(function* (
    viewerUserId: string,
    { outreachId, afterSeq }: HubOutreachMessagesInput,
  ) {
    const row = yield* readVisible(viewerUserId, outreachId);
    const [next] = yield* sql<{ startSeq: bigint | null }>`
      SELECT min(start_seq) AS start_seq FROM hub_outreaches
      WHERE room_id = ${row.roomId} AND start_seq > ${BigInt(row.startSeq)}
    `;
    const from = Math.max(Number(row.startSeq), (afterSeq ?? 0) + 1);
    const nextLimit = next?.startSeq == null ? Number.MAX_SAFE_INTEGER : Number(next.startSeq) - 1;
    const endLimit = row.endSeq == null ? Number.MAX_SAFE_INTEGER : Number(row.endSeq);
    const to = Math.min(nextLimit, endLimit);
    if (from > to) {
      return {
        messages: [],
        hasMore: false,
      } satisfies typeof HubOutreachMessagesResult.Type;
    }
    const messages = yield* readMessages(row.roomId, from, to, MESSAGE_PAGE + 1, "oldest");
    return {
      messages: messages.slice(0, MESSAGE_PAGE),
      hasMore: messages.length > MESSAGE_PAGE,
    } satisfies typeof HubOutreachMessagesResult.Type;
  });

  const terminateOutreach = Effect.fn("HubOutreach.terminateOutreach")(function* (
    actorUserId: string,
    outreachId: string,
  ) {
    const change = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<OutreachRow>`
          SELECT ${columns} FROM hub_outreaches o
          WHERE o.id = ${outreachId}
            AND (
              o.owner_user_id = ${actorUserId}
              OR (o.target_kind = 'agent' AND o.target_user_id = ${actorUserId})
            )
          FOR UPDATE
        `;
        if (!row) return yield* new HubError({ code: "not_found", message: "找不到该外派" });
        if (row.state !== "active" && row.state !== "pending_approval") {
          return yield* new HubError({ code: "conflict", message: "外派已结束" });
        }
        const isReceiverOwner =
          row.targetKind === "agent" &&
          row.targetUserId === actorUserId &&
          row.ownerUserId !== actorUserId;
        if (isReceiverOwner) {
          yield* cancelDispatches(row.roomId);
          if (row.approvalId !== null) {
            yield* sql`
              UPDATE hub_agent_approvals
              SET status = CASE WHEN status = 'pending' THEN 'rejected' ELSE status END,
                  revoked_at = COALESCE(revoked_at, now())
              WHERE id = ${row.approvalId}
            `;
            yield* notifyApproval(row.targetUserId, row.approvalId);
          }
          const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "terminated", "revoked");
          return yield* changeOf(ended!);
        }
        if (row.state === "pending_approval" || row.targetKind === "agent") {
          yield* cancelDispatches(row.roomId);
          if (row.approvalId !== null) {
            yield* sql`
              UPDATE hub_agent_approvals
              SET status = CASE WHEN status = 'pending' THEN 'rejected' ELSE status END,
                  revoked_at = CASE WHEN status = 'approved' THEN COALESCE(revoked_at, now()) ELSE revoked_at END
              WHERE id = ${row.approvalId}
            `;
            yield* notifyApproval(row.targetUserId, row.approvalId);
          }
          const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "terminated", "terminated");
          return yield* changeOf(ended!);
        }
        if (row.mode === "custody") {
          const ended = yield* endCustodyOutreach(row, "owner_takeover");
          return yield* changeOf(ended!);
        }
        return yield* changeOf(yield* closeOutreach(row, "terminated", true));
      }),
    );
    const pushes = yield* announce([change]);
    return {
      result: {
        outreach: yield* hydrateOutreach(change.row, actorUserId),
      } satisfies HubOutreachResult,
      pushes,
    };
  });

  /** 接收方 Owner 在私聊审批卡中处理关联外派/单轮审批时的状态联动（在 decideApproval 事务内调用）。 */
  const handleApprovalDecision = Effect.fn("HubOutreach.handleApprovalDecision")(function* (
    approvalId: string,
    decision: "approved" | "rejected",
    scope: "once" | "thread" = "thread",
  ) {
    const [row] = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.approval_id = ${approvalId}
      FOR UPDATE
    `;
    if (!row) return undefined;
    if (row.state !== "pending_approval") {
      return yield* new HubError({ code: "conflict", message: "该外派请求已结束或失效" });
    }
    if (decision === "rejected") {
      yield* cancelDispatches(row.roomId);
      const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "terminated", "rejected");
      return { handled: true as const, change: yield* changeOf(ended!) };
    }
    const ttlSeconds = Math.max(60, Math.round((row.ttlMs ?? 60 * 60_000) / 1000));
    // 若旧客户端或直接调用方仅授予 scope=once，则强制收紧为单轮 1 次答复，严禁借 once 越权放行多轮。
    const clampToOnce = row.mode === "outreach" && scope === "once";
    const [activated] = yield* sql<OutreachRow>`
      UPDATE hub_outreaches o
      SET state = 'active',
          mode = CASE WHEN ${clampToOnce} THEN 'once' ELSE o.mode END,
          max_turns = CASE WHEN ${clampToOnce} THEN 1 ELSE o.max_turns END,
          expires_at = now() + make_interval(secs => ${ttlSeconds}),
          updated_at = now()
      WHERE o.id = ${row.id}
      RETURNING ${columns}
    `;
    if (activated?.targetAgentId) {
      yield* queueDispatch(activated.roomId, activated.targetAgentId, activated.startSeq);
    }
    return { handled: true as const, change: yield* changeOf(activated!) };
  });

  /** 被外派的同事主动结束本次对话：不拉黑 Agent，直接收口并通知 Owner，且只返回公开视图。 */
  const endOutreachByTarget = Effect.fn("HubOutreach.endOutreachByTarget")(function* (
    targetUserId: string,
    outreachId: string,
  ) {
    const change = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<OutreachRow>`
          SELECT ${columns} FROM hub_outreaches o
          WHERE o.id = ${outreachId} AND o.target_kind = 'user' AND o.target_user_id = ${targetUserId}
          FOR UPDATE
        `;
        if (!row) return yield* new HubError({ code: "not_found", message: "找不到该外派" });
        if (row.state !== "active") {
          return yield* new HubError({ code: "conflict", message: "外派已结束" });
        }
        yield* cancelDispatches(row.roomId);
        const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "terminated", "target_ended");
        return yield* changeOf(ended!);
      }),
    );
    return {
      result: { outreach: outreachPublicFromRow(change.row) } satisfies HubOutreachPublicResult,
      pushes: yield* announce([change]),
    };
  });

  /** 外派进行中 Owner 调整目标、轮数上限或剩余时限，同时刷新同事端可见的轮次与倒计时。 */
  const updateOutreach = Effect.fn("HubOutreach.updateOutreach")(function* (
    ownerUserId: string,
    outreachId: string,
    input: HubUpdateOutreachInput,
  ) {
    const outcome = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<
          OutreachRow & { readonly expired: boolean; readonly nowMs: number }
        >`
          SELECT ${columns}, o.expires_at <= now() AS expired,
            (EXTRACT(EPOCH FROM now()) * 1000)::double precision AS now_ms
          FROM hub_outreaches o
          WHERE o.id = ${outreachId} AND o.owner_user_id = ${ownerUserId} FOR UPDATE
        `;
        if (!row) return yield* new HubError({ code: "not_found", message: "找不到该外派" });
        if (row.state !== "active" || row.expired) {
          return yield* new HubError({ code: "conflict", message: "外派已结束，无法修改" });
        }
        if (row.mode === "once") {
          return yield* new HubError({
            code: "invalid_request",
            message: "单轮询问不支持调整轮数或时限",
          });
        }
        if (input.maxTurns !== undefined && input.maxTurns <= row.usedTurns) {
          return yield* new HubError({
            code: "invalid_request",
            message: `对话轮数必须大于已聊轮数（当前已聊 ${row.usedTurns} 轮）`,
          });
        }
        if (row.targetKind === "agent") {
          if (input.maxTurns !== undefined && input.maxTurns > row.maxTurns) {
            return yield* new HubError({
              code: "forbidden",
              message: `不能超过对方已批准的轮数上限（${row.maxTurns} 轮）`,
            });
          }
          if (
            input.ttlMs !== undefined &&
            row.nowMs + input.ttlMs > row.expiresAt.getTime() + 1_000
          ) {
            return yield* new HubError({
              code: "forbidden",
              message: "不能延长对方已批准的时限上限",
            });
          }
        }
        if (input.goal === undefined && input.maxTurns === undefined && input.ttlMs === undefined) {
          return { row, change: undefined as OutreachChange | undefined };
        }
        const [updated] = yield* sql<OutreachRow>`
          UPDATE hub_outreaches o SET
            goal = COALESCE(${input.goal ?? null}, o.goal),
            max_turns = COALESCE(${input.maxTurns ?? null}, o.max_turns),
            expires_at = CASE
              WHEN ${input.ttlMs !== undefined}
                THEN now() + make_interval(secs => ${(input.ttlMs ?? 0) / 1000})
              ELSE o.expires_at
            END,
            updated_at = now()
          WHERE o.id = ${row.id}
          RETURNING ${columns}
        `;
        const change = yield* changeOf(updated!);
        return { row: change.row, change };
      }),
    );
    if (outcome.change) {
      yield* announce([outcome.change]);
    }
    return { outreach: yield* hydrateOutreach(outcome.row) } satisfies HubOutreachResult;
  });

  const blockAgent = Effect.fn("HubOutreach.blockAgent")(function* (
    userId: string,
    agentId: string,
  ) {
    const changes = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [agent] = yield* sql`SELECT 1 FROM hub_agents WHERE id = ${agentId}`;
        if (!agent) return yield* new HubError({ code: "not_found", message: "找不到该 Agent" });
        yield* sql`
          INSERT INTO hub_outreach_blocks (user_id, agent_id) VALUES (${userId}, ${agentId})
          ON CONFLICT DO NOTHING
        `;
        const rows = yield* endOutreach(
          sql`o.agent_id = ${agentId} AND o.target_user_id = ${userId}
            AND o.state = ANY(${OPEN_STATES}::text[])`,
          "terminated",
          "blocked",
        );
        for (const row of rows) {
          yield* cancelDispatches(row.roomId, row.mode === "custody" ? row.agentId : undefined);
          if (row.approvalId !== null) {
            yield* sql`
              UPDATE hub_agent_approvals
              SET status = CASE WHEN status = 'pending' THEN 'rejected' ELSE status END,
                  revoked_at = CASE WHEN status = 'approved' THEN COALESCE(revoked_at, now()) ELSE revoked_at END
              WHERE id = ${row.approvalId}
            `;
            yield* notifyApproval(row.targetUserId, row.approvalId);
          }
        }
        // 同事屏蔽该 Agent 时同步收口跨 Owner 直连私聊（direct_dm）的待审批单、整条授权与排队派发。
        const directDmRoomKey = `direct_agent:${agentId}:${userId}`;
        const directDmApprovals = yield* sql<{ id: string; ownerUserId: string; roomId: string }>`
          UPDATE hub_agent_approvals
          SET status = CASE WHEN status = 'pending' THEN 'rejected' ELSE status END,
              revoked_at = CASE WHEN status = 'approved' THEN COALESCE(revoked_at, now()) ELSE revoked_at END
          WHERE kind = 'direct_dm'
            AND agent_id = ${agentId}
            AND requester_user_id = ${userId}
            AND (status = 'pending' OR (status = 'approved' AND revoked_at IS NULL))
          RETURNING id, owner_user_id, room_id
        `;
        yield* sql`
          UPDATE hub_node_dispatches SET status = 'failed'
          WHERE agent_id = ${agentId}
            AND status IN ('queued', 'sent', 'acked')
            AND room_id IN (
              SELECT id FROM hub_rooms WHERE kind = 'dm_agent' AND dm_pair_key = ${directDmRoomKey}
            )
        `;
        for (const approval of directDmApprovals) {
          yield* notifyApproval(approval.ownerUserId, approval.id);
        }
        return yield* Effect.forEach(rows, changeOf);
      }),
    );
    return {
      result: { agentId, blocked: true } satisfies HubOutreachBlockResult,
      pushes: yield* announce(changes),
    };
  });

  const unblockAgent = Effect.fn("HubOutreach.unblockAgent")(function* (
    userId: string,
    agentId: string,
  ) {
    yield* sql`
      DELETE FROM hub_outreach_blocks WHERE user_id = ${userId} AND agent_id = ${agentId}
    `;
    return { agentId, blocked: false } satisfies HubOutreachBlockResult;
  });

  // 客户端刷新或换设备后据此恢复「不再接收」开关。
  const readAgentBlock = Effect.fn("HubOutreach.readAgentBlock")(function* (
    userId: string,
    agentId: string,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM hub_outreach_blocks WHERE user_id = ${userId} AND agent_id = ${agentId}
    `;
    return { agentId, blocked: rows.length > 0 } satisfies HubOutreachBlockResult;
  });

  const lockRoomOutreach = (roomId: string, agentId?: string) =>
    agentId
      ? sql<OutreachRow & { expired: boolean }>`
          SELECT ${columns}, o.expires_at <= now() AS expired FROM hub_outreaches o
          WHERE o.room_id = ${roomId} AND (o.agent_id = ${agentId} OR o.target_agent_id = ${agentId})
          ORDER BY (o.state IN ('active', 'closing')) DESC, o.created_at DESC, o.id DESC
          LIMIT 1 FOR UPDATE
        `.pipe(Effect.map(([row]) => row))
      : sql<OutreachRow & { expired: boolean }>`
          SELECT ${columns}, o.expires_at <= now() AS expired FROM hub_outreaches o
          WHERE o.room_id = ${roomId}
          ORDER BY (o.state IN ('active', 'closing')) DESC, o.created_at DESC, o.id DESC
          LIMIT 1 FOR UPDATE
        `.pipe(Effect.map(([row]) => row));

  /** 同事发言准入：只有被外派的同事、且外派仍在进行、未到期未用尽时可以发言。在 writeMessage 事务内调用。 */
  const admitTargetMessage = Effect.fn("HubOutreach.admitTargetMessage")(function* (
    roomId: string,
    senderUserId: string,
  ) {
    const row = yield* lockRoomOutreach(roomId);
    if (!row || row.targetUserId !== senderUserId) {
      return yield* new HubError({ code: "forbidden", message: "只有房间成员可以执行此操作" });
    }
    if (row.state !== "active" || row.expired || row.usedTurns >= row.maxTurns) {
      return yield* new HubError({ code: "forbidden", message: ENDED });
    }
    return row.agentId;
  });

  /**
   * 同事发言后派给 Agent：已有排队未取走的派发就把触发点挪到最新一条，合并成一轮；
   * 有派发在途时先不排，等 Agent 提交后再补一轮。
   */
  const queueTargetReply = Effect.fn("HubOutreach.queueTargetReply")(function* (
    roomId: string,
    agentId: string,
    seq: number,
  ) {
    const open = yield* sql<{ id: string; status: string }>`
      SELECT id, status FROM hub_node_dispatches
      WHERE room_id = ${roomId} AND agent_id = ${agentId} AND status = ANY(${OPEN_DISPATCH}::text[]) FOR UPDATE
    `;
    const queued = open.find(({ status }) => status === "queued");
    if (queued) {
      const moved = yield* sql`
        UPDATE hub_node_dispatches SET trigger_seq = ${BigInt(seq)}
        WHERE id = ${queued.id} AND status = 'queued' RETURNING id
      `;
      if (moved.length > 0) return;
    }
    if (open.length > 0) return;
    yield* queueDispatch(roomId, agentId, seq);
  });

  /**
   * 同事发来新消息时刷新外派的 updatedAt 并通知 Owner：Owner 端据此增量拉取记录，不用定时轮询。
   * 在 writeMessage 事务内调用，pg_notify 随事务提交才发出。
   */
  const noteTargetMessage = Effect.fn("HubOutreach.noteTargetMessage")(function* (
    roomId: string,
    outreachId?: string,
  ) {
    const [row] = yield* sql<OutreachRow>`
      UPDATE hub_outreaches o SET updated_at = now()
      WHERE o.id = ${
        outreachId !== undefined
          ? sql`${outreachId}`
          : sql`(SELECT id FROM hub_outreaches WHERE room_id = ${roomId} ORDER BY created_at DESC LIMIT 1)`
      }
      RETURNING ${columns}
    `;
    if (row) yield* notifyOwner(row);
  });

  /**
   * Agent 提交外派派发的回复：closing 中的是告别，按结束原因收口；进行中的计一轮，
   * 并按节点声明的结束、轮次上限决定终态，否则为提交期间同事新发的消息补排一轮。
   */
  const commitAgentReply = Effect.fn("HubOutreach.commitAgentReply")(function* (
    roomId: string,
    triggerSeq: bigint,
    end: HubOutreachEnd | undefined,
    farewellSummary?: string,
    dispatchCreatedAt?: Date,
    committingAgentId?: string,
    committedSeq?: number,
    committedText?: string,
  ) {
    const row = yield* lockRoomOutreach(roomId, committingAgentId);
    if (!row || (row.state !== "active" && row.state !== "closing")) {
      return yield* new HubError({ code: "forbidden", message: ENDED });
    }
    if (
      row.targetKind === "agent" &&
      committingAgentId !== undefined &&
      committingAgentId === row.targetAgentId
    ) {
      if (row.state !== "active") {
        return yield* new HubError({ code: "forbidden", message: ENDED });
      }
      if (row.mode === "once") {
        const replySummary = committedText
          ? Array.from(committedText.trim()).slice(0, 2000).join("")
          : null;
        const [ended] = yield* sql<OutreachRow>`
          UPDATE hub_outreaches o
          SET used_turns = 1, state = 'done', end_reason = 'goal',
              summary = ${replySummary}, ended_at = now(), updated_at = now()
          WHERE o.id = ${row.id}
          RETURNING ${columns}
        `;
        yield* cancelDispatches(roomId);
        return yield* changeOf(ended!);
      }
      const [touched] = yield* sql<OutreachRow>`
        UPDATE hub_outreaches o SET updated_at = now()
        WHERE o.id = ${row.id}
        RETURNING ${columns}
      `;
      if (committedSeq !== undefined) {
        yield* queueDispatch(roomId, row.agentId, committedSeq);
      }
      return yield* changeOf(touched!);
    }
    if (row.state === "closing") {
      const reason = row.endReason === "expired" ? "expired" : "terminated";
      const summary = farewellSummary?.trim() || null;
      const endSeqValue =
        row.mode === "custody" && committedSeq !== undefined ? BigInt(committedSeq) : null;
      const [ended] = yield* sql<OutreachRow>`
        UPDATE hub_outreaches o SET state = ${reason}, end_reason = ${reason},
          summary = COALESCE(${summary}, o.summary),
          end_seq = COALESCE(o.end_seq, ${endSeqValue}),
          ended_at = now(), updated_at = now()
        WHERE o.id = ${row.id}
        RETURNING ${columns}
      `;
      return yield* changeOf(ended!);
    }
    const usedTurns = row.usedTurns + 1;
    // 只有最后一轮能以 exhausted 收口；若 Owner 在本轮派发后动态调高了 maxTurns，则忽略已过期的 exhausted 结束信号并继续对话，避免在途提交回滚死锁。
    const updatedAfterDispatch =
      dispatchCreatedAt !== undefined && row.updatedAt.getTime() > dispatchCreatedAt.getTime();
    if (end?.reason === "exhausted" && usedTurns < row.maxTurns && !updatedAfterDispatch) {
      return yield* new HubError({
        code: "invalid_request",
        message: "只有最后一轮可以按轮次用尽结束",
      });
    }
    const effectiveEnd = end?.reason === "exhausted" && usedTurns < row.maxTurns ? undefined : end;
    const custodyEndSeq =
      row.mode === "custody" && committedSeq !== undefined ? BigInt(committedSeq) : null;
    const [next] = effectiveEnd
      ? yield* sql<OutreachRow>`
          UPDATE hub_outreaches o SET used_turns = ${usedTurns},
            state = ${effectiveEnd.reason === "goal" ? "done" : effectiveEnd.reason === "exhausted" ? "exhausted" : "aborted"},
            end_reason = ${effectiveEnd.reason},
            summary = ${effectiveEnd.summary}, flagged = ${effectiveEnd.flagged ?? null},
            end_seq = COALESCE(o.end_seq, ${custodyEndSeq}),
            ended_at = now(), updated_at = now()
          WHERE o.id = ${row.id} RETURNING ${columns}
        `
      : usedTurns >= row.maxTurns
        ? yield* sql<OutreachRow>`
            UPDATE hub_outreaches o SET used_turns = ${usedTurns}, state = 'exhausted',
              end_reason = 'exhausted', end_seq = COALESCE(o.end_seq, ${custodyEndSeq}),
              ended_at = now(), updated_at = now()
            WHERE o.id = ${row.id} RETURNING ${columns}
          `
        : yield* sql<OutreachRow>`
            UPDATE hub_outreaches o SET used_turns = ${usedTurns}, updated_at = now()
            WHERE o.id = ${row.id} RETURNING ${columns}
          `;
    if (next!.state === "active") {
      if (row.targetKind === "agent" && row.targetAgentId && committedSeq !== undefined) {
        yield* queueDispatch(roomId, row.targetAgentId, committedSeq);
      } else {
        const [newer] = yield* sql<{ seq: bigint | null }>`
          SELECT max(seq) AS seq FROM hub_messages
          WHERE room_id = ${roomId} AND sender_kind = 'user' AND sender_id = ${row.targetUserId}
            AND seq > ${triggerSeq}
        `;
        if (newer?.seq != null) yield* queueDispatch(roomId, row.agentId, newer.seq);
      }
    } else {
      yield* cancelDispatches(roomId, row.mode === "custody" ? row.agentId : undefined);
    }
    return yield* changeOf(next!);
  });

  /** 派发帧的外派上下文；外派已结束的派发返回 undefined，不再交给节点。 */
  const readDispatchOutreach = Effect.fn("HubOutreach.readDispatchOutreach")(function* (
    roomId: string,
    triggerSeq: bigint,
    dispatchingAgentId?: string,
  ) {
    const agentFilter = dispatchingAgentId
      ? sql`AND (o.agent_id = ${dispatchingAgentId} OR o.target_agent_id = ${dispatchingAgentId})`
      : sql``;
    const [row] = yield* sql<
      OutreachRow & {
        ownerName: string;
        targetName: string;
        sourceAgentName: string;
        targetAgentName: string | null;
      }
    >`
      SELECT ${columns}, owner.name AS owner_name, target.name AS target_name,
        sa.name AS source_agent_name, ta.name AS target_agent_name
      FROM hub_outreaches o
      JOIN hub_users owner ON owner.id = o.owner_user_id
      JOIN hub_users target ON target.id = o.target_user_id
      JOIN hub_agents sa ON sa.id = o.agent_id
      LEFT JOIN hub_agents ta ON ta.id = o.target_agent_id
      WHERE o.room_id = ${roomId} AND o.state IN ('active', 'closing')
        ${agentFilter}
      ORDER BY o.created_at DESC
      LIMIT 1
    `;
    if (!row) return undefined;
    const isTargetAgent =
      row.targetKind === "agent" &&
      dispatchingAgentId !== undefined &&
      dispatchingAgentId === row.targetAgentId;
    const startSeq = Number(row.startSeq);
    const outreach: HubOutreachDispatch = {
      id: row.id,
      role: isTargetAgent ? "target_agent" : "source_agent",
      mode: row.mode,
      phase:
        row.state === "closing"
          ? "farewell"
          : row.usedTurns + 1 >= row.maxTurns
            ? "final"
            : "reply",
      ...(row.state === "closing" && (row.endReason === "terminated" || row.endReason === "expired")
        ? { endReason: row.endReason }
        : {}),
      // 发起方私密 goal 绝不泄露给对方 Agent。
      goal: isTargetAgent ? "" : row.goal,
      ownerUserId: row.ownerUserId,
      ownerName: row.ownerName,
      targetUserId: row.targetUserId,
      targetName: row.targetAgentName ?? row.targetName,
      sourceAgentId: row.agentId,
      sourceAgentName: row.sourceAgentName,
      ...(row.targetAgentId !== null ? { targetAgentId: row.targetAgentId } : {}),
      maxTurns: row.maxTurns,
      usedTurns: row.usedTurns,
      expiresAt: row.expiresAt.toISOString(),
      ...(!isTargetAgent && row.modelSelection ? { modelSelection: row.modelSelection } : {}),
      startSeq,
    };
    const contextMessages = yield* readMessages(
      roomId,
      startSeq,
      Number(triggerSeq),
      HUB_OUTREACH_CONTEXT_LIMIT,
      "newest",
    );
    return { outreach, contextMessages };
  });

  /** 房间列表上的同事视图：dm_agent 取最近一次外派；dm_human 仅返回进行中的托管会话。 */
  const readPublicViews = Effect.fn("HubOutreach.readPublicViews")(function* (
    roomIds: ReadonlyArray<string>,
  ) {
    if (roomIds.length === 0) return new Map<string, HubOutreachPublic>();
    const rows = yield* sql<OutreachRow & { agentName: string; roomKind: string }>`
      SELECT DISTINCT ON (o.room_id) ${columns}, a.name AS agent_name, r.kind AS room_kind
      FROM hub_outreaches o
      JOIN hub_agents a ON a.id = o.agent_id
      JOIN hub_rooms r ON r.id = o.room_id
      WHERE o.room_id = ANY(${roomIds}::text[])
        AND (r.kind = 'dm_agent' OR (r.kind = 'dm_human' AND o.mode = 'custody' AND o.state = 'active'))
      ORDER BY o.room_id, o.created_at DESC
    `;
    return new Map(rows.map((row) => [row.roomId, outreachPublicFromRow(row, row.agentName)]));
  });

  const readCustodyRow = Effect.fn("HubOutreach.readCustodyRow")(function* (ownerUserId: string) {
    const [row] = yield* sql<CustodyConfigRow>`
      SELECT c.owner_user_id, c.agent_id, a.name AS agent_name, c.greeting,
        c.max_turns, c.grace_seconds, c.expires_at, c.active, c.started_at, c.updated_at,
        (
          SELECT count(*) FROM hub_outreaches o
          WHERE o.owner_user_id = c.owner_user_id AND o.mode = 'custody' AND o.state = 'active'
        ) AS active_session_count
      FROM hub_custody_configs c
      JOIN hub_agents a ON a.id = c.agent_id
      WHERE c.owner_user_id = ${ownerUserId}
    `;
    return row;
  });

  const readCustody = Effect.fn("HubOutreach.readCustody")(function* (ownerUserId: string) {
    const row = yield* readCustodyRow(ownerUserId);
    if (!row || !row.active) {
      return { custody: null } satisfies HubCustodyResult;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (row.expiresAt !== null && row.expiresAt.getTime() <= nowMs) {
      return { custody: null } satisfies HubCustodyResult;
    }
    return { custody: custodyConfigFromRow(row) } satisfies HubCustodyResult;
  });

  const startCustody = Effect.fn("HubOutreach.startCustody")(function* (
    ownerUserId: string,
    input: HubStartCustodyInput,
  ) {
    const maxTurns = input.maxTurns ?? HUB_CUSTODY_DEFAULT_MAX_TURNS;
    const graceSeconds = input.graceSeconds ?? HUB_CUSTODY_DEFAULT_GRACE_SECONDS;
    const durationSeconds = input.durationMinutes > 0 ? input.durationMinutes * 60 : null;
    const row = yield* sql.withTransaction(
      Effect.gen(function* () {
        const node = yield* readNode(input.agentId);
        if (!node || node.ownerUserId !== ownerUserId) {
          return yield* new HubError({ code: "not_found", message: "找不到该 Agent" });
        }
        if (node.removed) {
          return yield* new HubError({ code: "forbidden", message: "该 Agent 已删除" });
        }
        if (!node.capable) {
          return yield* new HubError({
            code: "forbidden",
            message: "该 Agent 所在机器暂不支持托管值守（需要支持外派沙箱）",
          });
        }
        yield* sql`
          INSERT INTO hub_custody_configs (
            owner_user_id, agent_id, greeting, max_turns, grace_seconds, expires_at, active, started_at, updated_at
          )
          VALUES (
            ${ownerUserId}, ${input.agentId}, ${input.greeting}, ${maxTurns}, ${graceSeconds},
            CASE WHEN ${durationSeconds}::int IS NULL THEN NULL
                 ELSE now() + make_interval(secs => ${durationSeconds}::int) END,
            true, now(), now()
          )
          ON CONFLICT (owner_user_id) DO UPDATE SET
            agent_id = EXCLUDED.agent_id,
            greeting = EXCLUDED.greeting,
            max_turns = EXCLUDED.max_turns,
            grace_seconds = EXCLUDED.grace_seconds,
            expires_at = EXCLUDED.expires_at,
            active = true,
            started_at = CASE WHEN hub_custody_configs.active THEN hub_custody_configs.started_at ELSE now() END,
            updated_at = now()
        `;
        yield* notifyCustody(ownerUserId);
        return (yield* readCustodyRow(ownerUserId))!;
      }),
    );
    return { custody: custodyConfigFromRow(row) } satisfies HubCustodyResult;
  });

  const stopCustody = Effect.fn("HubOutreach.stopCustody")(function* (ownerUserId: string) {
    const changes = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          UPDATE hub_custody_configs
          SET active = false, updated_at = now()
          WHERE owner_user_id = ${ownerUserId}
        `;
        yield* sql`
          DELETE FROM hub_custody_pending
          WHERE owner_user_id = ${ownerUserId}
        `;
        const openCustodies = yield* sql<OutreachRow>`
          SELECT ${columns} FROM hub_outreaches o
          WHERE o.owner_user_id = ${ownerUserId} AND o.mode = 'custody' AND o.state IN ('active', 'closing')
          FOR UPDATE
        `;
        const changed: OutreachChange[] = [];
        for (const row of openCustodies) {
          const ended = yield* endCustodyOutreach(row, "terminated");
          if (ended) changed.push(yield* changeOf(ended));
        }
        yield* notifyCustody(ownerUserId);
        return changed;
      }),
    );
    yield* announce(changes);
    return { custody: null } satisfies HubCustodyResult;
  });

  /** 同事点击「仅留言」：停止本段管家自动回复，原 dm_human 聊天完全保持开放。 */
  const noteOnlyOutreach = Effect.fn("HubOutreach.noteOnlyOutreach")(function* (
    targetUserId: string,
    outreachId: string,
  ) {
    const change = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<OutreachRow>`
          SELECT ${columns} FROM hub_outreaches o
          WHERE o.id = ${outreachId} AND o.mode = 'custody' AND o.target_user_id = ${targetUserId}
          FOR UPDATE
        `;
        if (!row) return yield* new HubError({ code: "not_found", message: "找不到该接待记录" });
        if (row.state !== "active" && row.state !== "closing") {
          return yield* new HubError({ code: "conflict", message: "本次代班已结束" });
        }
        const ended = yield* endCustodyOutreach(row, "note_only");
        return yield* changeOf(ended!);
      }),
    );
    yield* announce([change]);
    return {
      outreach: outreachPublicFromRow(change.row),
    } satisfies HubOutreachPublicResult;
  });

  const promotePendingRow = Effect.fn("HubOutreach.promotePendingRow")(function* (pending: {
    readonly roomId: string;
    readonly roomKind: string;
    readonly ownerUserId: string;
    readonly agentId: string;
    readonly targetUserId: string;
    readonly triggerSeq: bigint;
    readonly greeting: string;
    readonly maxTurns: number;
    readonly expiresAt: Date | null;
  }) {
    // 宽限期内如果 Owner 已经在该房间发过消息，则静默放弃代班。
    const [ownerReplied] = yield* sql`
      SELECT 1 FROM hub_messages
      WHERE room_id = ${pending.roomId}
        AND sender_kind = 'user'
        AND sender_id = ${pending.ownerUserId}
        AND seq > ${pending.triggerSeq}
      LIMIT 1
    `;
    if (ownerReplied) return undefined;
    const node = yield* readNode(pending.agentId);
    if (!node || node.removed || !node.capable || !node.online) return undefined;
    const [existing] = yield* sql`
      SELECT 1 FROM hub_outreaches
      WHERE room_id = ${pending.roomId}
        AND owner_user_id = ${pending.ownerUserId}
        AND state = ANY(${OPEN_STATES}::text[])
    `;
    if (existing) return undefined;
    const [latestTarget] = yield* sql<{ seq: bigint | null }>`
      SELECT max(seq) AS seq FROM hub_messages
      WHERE room_id = ${pending.roomId}
        AND sender_kind = 'user'
        AND sender_id = ${pending.targetUserId}
        AND seq >= ${pending.triggerSeq}
    `;
    const dispatchSeq = latestTarget?.seq ?? pending.triggerSeq;
    const id = NodeCrypto.randomUUID();
    const maxTurns = pending.roomKind === "group" ? 1 : pending.maxTurns;
    const expiresExpr =
      pending.expiresAt !== null ? sql`${pending.expiresAt}` : sql`now() + interval '24 hours'`;
    const [row] = yield* sql<OutreachRow>`
      INSERT INTO hub_outreaches AS o (
        id, room_id, owner_user_id, agent_id, target_kind, target_user_id,
        mode, state, goal, opening_text, max_turns, expires_at, start_seq
      )
      VALUES (
        ${id}, ${pending.roomId}, ${pending.ownerUserId}, ${pending.agentId}, 'user',
        ${pending.targetUserId}, 'custody', 'active', ${pending.greeting}, ${pending.greeting},
        ${maxTurns}, ${expiresExpr}, ${pending.triggerSeq}
      )
      RETURNING ${columns}
    `;
    yield* queueDispatch(pending.roomId, pending.agentId, dispatchSeq);
    return yield* changeOf(row!);
  });

  /**
   * 人类在 dm_human 或 group 发消息时调用（位于 writeMessage 事务内）：
   * 1. 若发言者是正在托管的 Owner：取消该房间的宽限期，并立即结束该房间的代班切片（owner_takeover）；
   * 2. 若发言者是来访同事：已有代班会话直接合并派发，否则按宽限期登记（grace=0 时立即激活）。
   */
  const onHumanMessage = Effect.fn("HubOutreach.onHumanMessage")(function* (input: {
    readonly room: Pick<HubRoom, "id" | "kind">;
    readonly senderUserId: string;
    readonly messageSeq: number;
    readonly mentions: HubMessage["mentions"];
  }) {
    const { room, senderUserId, messageSeq, mentions } = input;
    if (room.kind !== "dm_human" && room.kind !== "group") return undefined;

    // 1. Owner 本人发言 -> 立刻取消宽限期并静默结束该房间进行中的托管代班。
    yield* sql`
      DELETE FROM hub_custody_pending
      WHERE room_id = ${room.id} AND owner_user_id = ${senderUserId}
    `;
    const [ownActive] = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.room_id = ${room.id}
        AND o.owner_user_id = ${senderUserId}
        AND o.mode = 'custody'
        AND o.state IN ('active', 'closing')
      FOR UPDATE
    `;
    if (ownActive) {
      yield* cancelDispatches(room.id, ownActive.agentId);
      const endSeq = Math.max(Number(ownActive.startSeq), messageSeq - 1);
      const [ended] = yield* sql<OutreachRow>`
        UPDATE hub_outreaches o
        SET state = 'done', end_reason = 'owner_takeover',
            end_seq = COALESCE(o.end_seq, ${BigInt(endSeq)}),
            ended_at = now(), updated_at = now()
        WHERE o.id = ${ownActive.id}
        RETURNING ${columns}
      `;
      return ended ? yield* changeOf(ended) : undefined;
    }

    // 2. 来访同事发言 -> 确定可能处于托管中的目标 Owner。
    const candidateOwners: string[] = [];
    if (room.kind === "dm_human") {
      const peers = yield* sql<{ actorId: string }>`
        SELECT actor_id FROM hub_room_members
        WHERE room_id = ${room.id} AND actor_kind = 'user' AND actor_id <> ${senderUserId}
      `;
      for (const peer of peers) candidateOwners.push(peer.actorId);
    } else if (room.kind === "group") {
      for (const mention of mentions) {
        if (mention.actorKind === "user" && mention.actorId !== senderUserId) {
          candidateOwners.push(mention.actorId);
        }
      }
    }
    if (candidateOwners.length === 0) return undefined;

    for (const ownerUserId of candidateOwners) {
      // dm_human 若该 Owner 已有进行中的托管会话，直接合并派发下一轮（同外派）。
      const [active] = yield* sql<OutreachRow>`
        SELECT ${columns} FROM hub_outreaches o
        WHERE o.room_id = ${room.id}
          AND o.owner_user_id = ${ownerUserId}
          AND o.mode = 'custody'
          AND o.state = 'active'
        FOR UPDATE
      `;
      if (active) {
        const nowMs = yield* Clock.currentTimeMillis;
        if (active.usedTurns < active.maxTurns && active.expiresAt.getTime() > nowMs) {
          yield* queueTargetReply(room.id, active.agentId, messageSeq);
          yield* noteTargetMessage(room.id, active.id);
        }
        continue;
      }

      const [config] = yield* sql<{
        agentId: string;
        greeting: string;
        maxTurns: number;
        graceSeconds: number;
        expiresAt: Date | null;
      }>`
        SELECT agent_id, greeting, max_turns, grace_seconds, expires_at
        FROM hub_custody_configs
        WHERE owner_user_id = ${ownerUserId}
          AND active = true
          AND (expires_at IS NULL OR expires_at > now())
      `;
      if (!config) continue;

      // 群聊防刷屏：同一群 30 分钟内已简短承接过则静默不重复触发。
      if (room.kind === "group") {
        const [recentGroup] = yield* sql`
          SELECT 1 FROM hub_outreaches
          WHERE room_id = ${room.id}
            AND owner_user_id = ${ownerUserId}
            AND mode = 'custody'
            AND created_at > now() - interval '30 minutes'
          LIMIT 1
        `;
        if (recentGroup) continue;
      }

      // 若同事已对本段点过「仅留言」（最近 30 分钟内），不再重新打扰。
      const [recentNoteOnly] = yield* sql`
        SELECT 1 FROM hub_outreaches
        WHERE room_id = ${room.id}
          AND owner_user_id = ${ownerUserId}
          AND mode = 'custody'
          AND end_reason = 'note_only'
          AND ended_at > now() - interval '30 minutes'
        LIMIT 1
      `;
      if (recentNoteOnly) continue;

      if (config.graceSeconds <= 0) {
        const promoted = yield* promotePendingRow({
          roomId: room.id,
          roomKind: room.kind,
          ownerUserId,
          agentId: config.agentId,
          targetUserId: senderUserId,
          triggerSeq: BigInt(messageSeq),
          greeting: config.greeting,
          maxTurns: config.maxTurns,
          expiresAt: config.expiresAt,
        });
        if (promoted) return promoted;
      } else {
        yield* sql`
          INSERT INTO hub_custody_pending (room_id, owner_user_id, agent_id, target_user_id, trigger_seq, fire_at)
          VALUES (
            ${room.id}, ${ownerUserId}, ${config.agentId}, ${senderUserId},
            ${BigInt(messageSeq)}, now() + make_interval(secs => ${config.graceSeconds})
          )
          ON CONFLICT (room_id, owner_user_id) DO NOTHING
        `;
      }
    }
    return undefined;
  });

  /** 扫描到期的托管配置与到点的宽限期触发队列。 */
  const sweepCustody = Effect.fn("HubOutreach.sweepCustody")(function* () {
    const { changes, expiredOwners } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const changed: OutreachChange[] = [];
        // 1. 到期的托管配置自动关闭。
        const expiredConfigs = yield* sql<{ ownerUserId: string }>`
          UPDATE hub_custody_configs
          SET active = false, updated_at = now()
          WHERE active = true AND expires_at IS NOT NULL AND expires_at <= now()
          RETURNING owner_user_id
        `;
        const expiredOwnerIds = expiredConfigs.map((c) => c.ownerUserId);
        if (expiredOwnerIds.length > 0) {
          yield* sql`
            DELETE FROM hub_custody_pending
            WHERE owner_user_id = ANY(${expiredOwnerIds}::text[])
          `;
          for (const ownerId of expiredOwnerIds) {
            yield* notifyCustody(ownerId);
          }
        }
        // 2. 宽限期已到的来访消息提升为 mode=custody 接待会话并派发给管家。
        const duePending = yield* sql<{
          roomId: string;
          roomKind: string;
          ownerUserId: string;
          agentId: string;
          targetUserId: string;
          triggerSeq: bigint;
          greeting: string;
          maxTurns: number;
          expiresAt: Date | null;
        }>`
          DELETE FROM hub_custody_pending p
          USING hub_custody_configs c, hub_rooms r
          WHERE p.fire_at <= now()
            AND c.owner_user_id = p.owner_user_id
            AND c.active = true
            AND (c.expires_at IS NULL OR c.expires_at > now())
            AND r.id = p.room_id
          RETURNING p.room_id, r.kind AS room_kind, p.owner_user_id, p.agent_id,
            p.target_user_id, p.trigger_seq, c.greeting, c.max_turns, c.expires_at
        `;
        // 清理已停用或失效的孤立宽限记录。
        yield* sql`
          DELETE FROM hub_custody_pending p
          WHERE p.fire_at <= now()
            AND NOT EXISTS (
              SELECT 1 FROM hub_custody_configs c
              WHERE c.owner_user_id = p.owner_user_id AND c.active = true
                AND (c.expires_at IS NULL OR c.expires_at > now())
            )
        `;
        for (const pending of duePending) {
          const change = yield* promotePendingRow(pending);
          if (change) changed.push(change);
        }
        return { changes: changed, expiredOwners: expiredOwnerIds };
      }),
    );
    void expiredOwners;
    return yield* announce(changes);
  });

  const listActiveCustodyKeys = Effect.fn("HubOutreach.listActiveCustodyKeys")(function* (
    roomIds: ReadonlyArray<string>,
  ) {
    if (roomIds.length === 0) return new Set<string>();
    const rows = yield* sql<{ roomId: string; agentId: string }>`
      SELECT DISTINCT room_id, agent_id FROM hub_outreaches
      WHERE room_id = ANY(${[...new Set(roomIds)]}::text[])
        AND mode = 'custody'
        AND state IN ('active', 'closing')
    `;
    return new Set(rows.map((row) => `${row.roomId}\0${row.agentId}`));
  });

  const hasActiveCustodyForAgent = Effect.fn("HubOutreach.hasActiveCustodyForAgent")(function* (
    roomId: string,
    agentId: string,
  ) {
    const [row] = yield* sql`
      SELECT 1 FROM hub_outreaches
      WHERE room_id = ${roomId}
        AND agent_id = ${agentId}
        AND mode = 'custody'
        AND state IN ('active', 'closing')
      LIMIT 1
    `;
    return row !== undefined;
  });

  /** 到期：同事回过话就进入告别，否则静默结束；closing 超时未收到告别的强制结束。 */
  const sweepOutreaches = Effect.fn("HubOutreach.sweepOutreaches")(function* () {
    const changes = yield* sql.withTransaction(
      Effect.gen(function* () {
        const expiredPending = yield* sql<OutreachRow>`
          SELECT ${columns} FROM hub_outreaches o
          WHERE o.state = 'pending_approval' AND o.expires_at <= now()
          FOR UPDATE OF o SKIP LOCKED
        `;
        const changed: OutreachChange[] = [];
        for (const row of expiredPending) {
          if (row.approvalId !== null) {
            yield* sql`
              UPDATE hub_agent_approvals SET status = 'rejected'
              WHERE id = ${row.approvalId} AND status = 'pending'
            `;
            yield* notifyApproval(row.targetUserId, row.approvalId);
          }
          const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "expired", "expired");
          changed.push(yield* changeOf(ended!));
        }
        const due = yield* sql<OutreachRow & { replied: boolean }>`
          SELECT ${columns}, EXISTS (
            SELECT 1 FROM hub_messages m WHERE m.room_id = o.room_id AND m.seq > o.start_seq
              AND (
                (o.target_kind = 'user' AND m.sender_kind = 'user' AND m.sender_id = o.target_user_id)
                OR (o.target_kind = 'agent' AND m.sender_kind = 'agent' AND m.sender_id = o.target_agent_id)
              )
          ) AS replied
          FROM hub_outreaches o
          WHERE o.state = 'active' AND o.expires_at <= now()
          FOR UPDATE OF o SKIP LOCKED
        `;
        for (const row of due) {
          if (row.mode === "custody") {
            const ended = yield* endCustodyOutreach(row, "expired");
            if (ended) changed.push(yield* changeOf(ended));
            continue;
          }
          const sendFarewell = row.targetKind === "user" && row.replied;
          changed.push(yield* changeOf(yield* closeOutreach(row, "expired", sendFarewell)));
        }
        const stuck = yield* sql<OutreachRow>`
          WITH due AS (
            SELECT id FROM hub_outreaches
            WHERE state = 'closing' AND closing_at <= now() - make_interval(secs => ${HUB_OUTREACH_CLOSING_TIMEOUT_MS / 1000})
            FOR UPDATE SKIP LOCKED
          )
          UPDATE hub_outreaches o SET
            state = CASE WHEN o.end_reason = 'expired' THEN 'expired' ELSE 'terminated' END,
            end_seq = CASE
              WHEN o.mode = 'custody' THEN COALESCE(o.end_seq, (SELECT r.last_seq FROM hub_rooms r WHERE r.id = o.room_id))
              ELSE o.end_seq
            END,
            ended_at = now(), updated_at = now()
          FROM due WHERE o.id = due.id
          RETURNING ${columns}
        `;
        for (const row of stuck) {
          yield* cancelDispatches(row.roomId, row.mode === "custody" ? row.agentId : undefined);
          changed.push(yield* changeOf(row));
        }
        return changed;
      }),
    );
    return yield* announce(changes);
  });

  const readOwnerOutreach = Effect.fn("HubOutreach.readOwnerOutreach")(function* (
    viewerUserId: string,
    outreachId: string,
  ) {
    const [row] = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.id = ${outreachId}
        AND (
          o.owner_user_id = ${viewerUserId}
          OR (o.target_kind = 'agent' AND o.target_user_id = ${viewerUserId})
        )
    `;
    return row ? yield* hydrateOutreach(row, viewerUserId) : undefined;
  });

  /** 目标 Agent 关闭跨 Owner 协同开关时，在同一事务内中止其全部未结案的跨 Owner 外派。 */
  const revokeByTargetAgent = Effect.fn("HubOutreach.revokeByTargetAgent")(function* (
    targetAgentId: string,
  ) {
    const rows = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.target_kind = 'agent'
        AND o.target_agent_id = ${targetAgentId}
        AND o.state = ANY(${OPEN_STATES}::text[])
      FOR UPDATE
    `;
    const changes: OutreachChange[] = [];
    for (const row of rows) {
      yield* cancelDispatches(row.roomId);
      const endReason: HubOutreachEndReason =
        row.state === "pending_approval" ? "rejected" : "revoked";
      const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "terminated", endReason);
      if (ended) changes.push(yield* changeOf(ended));
    }
    return changes;
  });

  /** 事务内执行双 Agent 外派失败收口，返回需在事务提交后广播的 OutreachChange。 */
  const abortOnDispatchFailureInTx = Effect.fn("HubOutreach.abortOnDispatchFailureInTx")(function* (
    roomId: string,
  ) {
    const [row] = yield* sql<OutreachRow>`
      SELECT ${columns} FROM hub_outreaches o
      WHERE o.room_id = ${roomId} AND o.target_kind = 'agent' AND o.state = 'active'
      FOR UPDATE
    `;
    if (!row) return undefined;
    yield* cancelDispatches(row.roomId);
    if (row.approvalId !== null) {
      yield* sql`
        UPDATE hub_agent_approvals
        SET revoked_at = COALESCE(revoked_at, now())
        WHERE id = ${row.approvalId}
      `;
      yield* notifyApproval(row.targetUserId, row.approvalId);
    }
    const [ended] = yield* endOutreach(sql`o.id = ${row.id}`, "aborted", "terminated");
    return ended ? yield* changeOf(ended) : undefined;
  });

  /** 双 Agent 外派中任一方节点执行失败（dispatch.failed）时立即收口，避免无人类续发导致外派永久卡死。 */
  const abortOnDispatchFailure = Effect.fn("HubOutreach.abortOnDispatchFailure")(function* (
    roomId: string,
  ) {
    const change = yield* sql.withTransaction(abortOnDispatchFailureInTx(roomId));
    return change ? yield* announce([change]) : [];
  });

  return {
    createOutreach,
    listOutreaches,
    readOutreach,
    readOutreachMessages,
    terminateOutreach,
    endOutreachByTarget,
    updateOutreach,
    blockAgent,
    unblockAgent,
    readAgentBlock,
    admitTargetMessage,
    queueTargetReply,
    noteTargetMessage,
    commitAgentReply,
    handleApprovalDecision,
    revokeByTargetAgent,
    abortOnDispatchFailureInTx,
    abortOnDispatchFailure,
    readDispatchOutreach,
    readPublicViews,
    sweepOutreaches,
    sweepCustody,
    readCustody,
    startCustody,
    stopCustody,
    noteOnlyOutreach,
    onHumanMessage,
    hasActiveCustodyForAgent,
    listActiveCustodyKeys,
    readOwnerOutreach,
    announceOutreach: announce,
  };
};
