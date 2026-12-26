import type * as Statement from "effect/sql/Statement";
import { clubDirectoryPinyin, clubDirectoryPinyinQuery } from "@t3tools/shared/clubPinyin";
// @effect-diagnostics nodeBuiltinImport:off -- Session 使用 Node 的同步随机字节和 SHA-256。
import * as NodeCrypto from "node:crypto";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  applyClubMemoryEdit,
  CLUB_PRIVATE_MEMORY_MAX_BYTES,
  CLUB_ROOM_MEMORY_MAX_BYTES,
  EMPTY_CLUB_MEMORY,
  HubMemoryVersionConflictResult,
  buildClubTaskRecap,
  buildTaskRecapClientMsgId,
  clubPushSummary,
  hubReplyExtras,
  HUB_MESSAGE_MAX_ATTACHMENTS,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  HUB_GROUP_AGENT_RELAY_MAX_HOPS,
  HUB_TASK_AGENT_RELAY_MAX_HOPS,
  HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES,
  isRetiredClubTunnelHost,
  isRetiredClubTunnelUrl,
  readHubSkillShareCard,
} from "@t3tools/contracts";
import type {
  ClubMemory,
  ClubMemoryPutInput,
  HubAnswerRoomMemoryRequestInput,
  HubCreateRoomMemoryRequestInput,
  HubOwnerMemoryPutInput,
  HubRemoveRoomMemberInput,
  HubRoomMemoryRequest,
  HubUpdateRoomInput,
  HubAddMemberInput,
  HubAgent,
  HubAgentApproval,
  HubAgentApprovalKind,
  HubDecideAgentApprovalInput,
  HubAgentListInput,
  HubClientFrame,
  HubComputer,
  HubComputerRegisterInput,
  HubCreateRoomInput,
  HubDevSessionInput,
  HubDevSessionResult,
  HubMessage,
  HubMessageReaction,
  HubToggleReactionInput,
  HubToggleReactionResult,
  HubNodeFrame,
  HubNodeServerFrame,
  HubRoom,
  HubRoomListInput,
  HubRoomMember,
  HubRoomMessagesInput,
  HubRoomAttachmentReadInput,
  HubSendAttachmentMessageInput,
  HubSetAgentCollaborationInput,
  HubSetRoomPrefsInput,
  HubRoomPrefs,
  HubSetTaskStatusInput,
  HubTakeoverTaskInput,
  HubPostTaskRecapInput,
  HubPushDevice,
  HubPushDeviceRegisterInput,
  HubPushNotificationKind,
  HubPushPreferences,
  HubPushPreferencesPatch,
  HubPushPreferencesResult,
  HubServerFrame,
  HubUpdateProfileInput,
  HubUser,
  HubUserListInput,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import {
  deriveClubGroupTaskKeyBase,
  formatClubHubTaskDisplayCode,
  generateClubGroupTaskKeyCandidate,
  normalizeClubGroupTaskKey,
} from "@t3tools/shared/clubTaskCode";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";

import type { ApnsTarget, PushNotice } from "./apns.ts";
import { HUB_REALTIME_CHANNEL, type HubBroker, type HubRealtimeNotice } from "./broker.ts";
import { makeOutreachStore, type OutreachChange } from "./outreach.ts";
import type { FanoutFrame, makeStreamFanout } from "./streamFanout.ts";

export class HubError extends Schema.TaggedError<HubError, { readonly brand: unique symbol }>()(
  "HubError",
  {
    code: Schema.Literals([
      "invalid_request",
      "unauthorized",
      "forbidden",
      "not_found",
      "disabled",
      "conflict",
      "rate_limited",
    ]),
    message: Schema.String,
  },
) {}

export class HubMemoryVersionConflict extends Schema.TaggedError<
  HubMemoryVersionConflict,
  { readonly brand: unique symbol }
>()("HubMemoryVersionConflict", HubMemoryVersionConflictResult.fields) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isHubError = Schema.is(HubError);

export const hubSessionTokenHash = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");
const REVIEW_SUB_PREFIX = "review:";
export const HUB_SESSION_REVOKED_CHANNEL = "hub_session_revoked";

export interface SessionProfile {
  readonly identityKey: string;
  readonly name: string;
  readonly account: string;
  readonly employeeCode?: string;
  readonly avatarUrl?: string | null;
}

function normalizeHttpUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HubError({ code: "invalid_request", message: "电脑连接地址无效" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HubError({ code: "invalid_request", message: "电脑连接地址只支持 HTTP 或 HTTPS" });
  }
  return isRetiredClubTunnelHost(parsed.hostname) ? null : parsed.href;
}

function normalizeEndpoints(endpoints: ReadonlyArray<string> | undefined): string[] | undefined {
  if (endpoints === undefined) return undefined;
  return [...new Set(endpoints.map(normalizeHttpUrl).filter((url) => url !== null))];
}

function normalizePairingUrl(pairingUrl: string | null | undefined): string | null | undefined {
  if (pairingUrl === undefined) return undefined;
  if (pairingUrl === null) return null;
  return normalizeHttpUrl(pairingUrl);
}

type UserRow = Omit<HubUser, "createdAt" | "description" | "employeeCode"> & {
  employeeCode: string | null;
  createdAt: Date;
  description: string;
};
type ComputerRow = {
  id: string;
  name: string;
  status: HubComputer["status"];
  lastSeenAt: Date;
  endpointsJson: string[];
  pairingUrl: string | null;
};
type PushDeviceRow = Omit<HubPushDevice, "updatedAt"> & { updatedAt: Date };
type PushTarget = ApnsTarget & { registrationVersion: string };
const pushDeviceFromRow = (row: PushDeviceRow): HubPushDevice => ({
  ...row,
  updatedAt: row.updatedAt.toISOString(),
});

type AgentRow = Omit<HubAgent, "updatedAt" | "removedAt"> & {
  updatedAt: Date;
  removedAt: Date | null;
};
type RoomRow = Omit<
  HubRoom,
  | "createdAt"
  | "updatedAt"
  | "lastSeq"
  | "taskNumber"
  | "groupTaskSeq"
  | "taskKey"
  | "previousTaskKeys"
  | "sourceSeq"
> & {
  createdAt: Date;
  updatedAt: Date;
  lastSeq: bigint;
  taskNumber: bigint | null;
  taskKey: string | null;
  groupTaskSeq: bigint | null;
  previousTaskKeys: ReadonlyArray<string> | null;
  sourceSeq: bigint | null;
  dmPairKey: string | null;
  /** 历史库中可能仍存在旧租借房间，仅内部防误写/防派发，不对外暴露。 */
  leaseId: string | null;
};
type MemoryRow = Omit<ClubMemory, "updatedAt"> & { updatedAt: Date };
type MemoryRequestRow = Omit<HubRoomMemoryRequest, "createdAt" | "oldContent" | "sourceSeq"> & {
  createdAt: Date;
  oldContent: string | null;
  sourceSeq: bigint;
};

const memoryFromRow = (row: MemoryRow | undefined): ClubMemory =>
  row ? { ...row, updatedAt: row.updatedAt.toISOString() } : EMPTY_CLUB_MEMORY;

const memoryRequestFromRow = ({ oldContent, ...row }: MemoryRequestRow): HubRoomMemoryRequest => ({
  ...row,
  sourceSeq: Number(row.sourceSeq),
  createdAt: row.createdAt.toISOString(),
  ...(oldContent === null ? {} : { oldContent }),
});

type MemberRow = Omit<HubRoomMember, "joinedAt" | "lastReadSeq" | "visibleFromSeq"> & {
  joinedAt: Date;
  lastReadSeq: bigint;
  visibleFromSeq: bigint;
};
type MessageRow = Omit<
  HubMessage,
  "createdAt" | "seq" | "replyToSeq" | "mentions" | "attachments"
> & {
  createdAt: Date;
  seq: bigint;
  replyToSeq: bigint | null;
  mentionsJson: HubMessage["mentions"];
  attachmentsJson?: HubMessage["attachments"] | null;
};

type ReactionRow = Omit<HubMessageReaction, "messageSeq" | "createdAt"> & {
  messageSeq: bigint;
  createdAt: Date;
};
type ApprovalRow = Omit<
  HubAgentApproval,
  | "kind"
  | "requestSeq"
  | "decisionSeq"
  | "revokedAt"
  | "createdAt"
  | "outreach"
  | "requestText"
  | "requesterName"
  | "roomName"
> & {
  kind: HubAgentApprovalKind;
  requestSeq: bigint;
  decisionSeq: bigint | null;
  revokedAt: Date | null;
  createdAt: Date;
};
const reactionFromRow = (row: ReactionRow): HubMessageReaction => ({
  ...row,
  messageSeq: Number(row.messageSeq),
  createdAt: row.createdAt.toISOString(),
});
const approvalFromRow = ({ kind, ...row }: ApprovalRow): HubAgentApproval => ({
  ...row,
  ...(kind !== "collaboration" ? { kind } : {}),
  requestSeq: Number(row.requestSeq),
  decisionSeq: row.decisionSeq === null ? null : Number(row.decisionSeq),
  revokedAt: row.revokedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});
function hasTaskReplyExtension(
  { body, replyToSeq }: Pick<HubMessage, "body" | "replyToSeq">,
  field: "taskRequest" | "followUp",
): boolean {
  return (
    replyToSeq !== null &&
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    field in body
  );
}
// 「转为任务」锚到被回复消息；旧客户端或 Agent 以请求作 sourceSeq 时同样改锚。
const isTaskRequest = (message: Pick<HubMessage, "body" | "replyToSeq">) =>
  hasTaskReplyExtension(message, "taskRequest");
// 明确的建任务请求（选中消息「转为任务」或回告卡待处理项），由 Hub 直接建任务。
const isExplicitTaskRequest = (message: Pick<HubMessage, "body" | "replyToSeq">) =>
  isTaskRequest(message) || hasTaskReplyExtension(message, "followUp");
const messageText = (body: HubMessage["body"]): string => {
  if (typeof body === "string") return body;
  if (body && typeof body === "object" && "text" in body && typeof body.text === "string") {
    if (body.text.trim().length > 0) return body.text;
    const skillShare = readHubSkillShareCard(body);
    if (skillShare) return `[Skill] ${skillShare.displayName ?? skillShare.skillName}`;
    return body.text;
  }
  return encodeJson(body);
};
const flatText = (text: string) => text.replace(/\s+/g, " ").trim();
/**
 * 群任务种子只留一份原文：正文（任务说明）在前，随后是来源引用。正文已含来源原文时只写引用编号，
 * 没有正文时以来源原文作正文。来源发起人不是负责 Agent 的 Owner 时注明发起人。
 */
const taskSeedText = (
  body: string | undefined,
  anchor: Pick<HubMessage, "seq" | "body"> | undefined,
  anchorOwnerId: string | null,
  agentOwnerUserId: string,
): string => {
  if (!anchor) return body ?? "";
  const original = messageText(anchor.body).trim();
  const reference = `引用群消息 #${anchor.seq}${anchorOwnerId && anchorOwnerId !== agentOwnerUserId ? `（发起人 ${anchorOwnerId}）` : ""}`;
  if (!body) return original ? `${original}\n${reference}` : reference;
  if (!original || flatText(body).includes(flatText(original))) return `${body}\n${reference}`;
  return `${body}\n${reference}：${original}`;
};

const userFromRow = ({ employeeCode, ...row }: UserRow): HubUser => ({
  ...row,
  ...(employeeCode === null ? {} : { employeeCode }),
  createdAt: row.createdAt.toISOString(),
});
const computerFromRow = (row: ComputerRow): HubComputer => ({
  id: row.id,
  name: row.name,
  status: row.status,
  lastSeenAt: row.lastSeenAt.toISOString(),
  endpoints: Array.isArray(row.endpointsJson)
    ? row.endpointsJson.filter((url) => !isRetiredClubTunnelUrl(url))
    : [],
  pairingUrl: row.pairingUrl && isRetiredClubTunnelUrl(row.pairingUrl) ? null : row.pairingUrl,
});
const agentFromRow = ({ removedAt, ...row }: AgentRow): HubAgent => ({
  ...row,
  ...(removedAt ? { removedAt: removedAt.toISOString() } : {}),
  updatedAt: row.updatedAt.toISOString(),
});
const roomFromRow = ({
  leaseId: _leaseId,
  dmPairKey: _dmPairKey,
  taskKey,
  groupTaskSeq,
  previousTaskKeys,
  ...row
}: RoomRow): HubRoom => ({
  ...row,
  ...(taskKey ? { taskKey } : {}),
  ...(groupTaskSeq !== null ? { groupTaskSeq: Number(groupTaskSeq) } : {}),
  ...(previousTaskKeys && previousTaskKeys.length > 0 ? { previousTaskKeys } : {}),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  lastSeq: Number(row.lastSeq),
  taskNumber: row.taskNumber === null ? null : Number(row.taskNumber),
  sourceSeq: row.sourceSeq === null ? null : Number(row.sourceSeq),
});
const memberFromRow = (row: MemberRow): HubRoomMember => ({
  roomId: row.roomId,
  actorKind: row.actorKind,
  actorId: row.actorId,
  joinedAt: row.joinedAt.toISOString(),
  lastReadSeq: Number(row.lastReadSeq),
  ...(row.visibleFromSeq > 0n ? { visibleFromSeq: Number(row.visibleFromSeq) } : {}),
});
const messageFromRow = ({ mentionsJson, attachmentsJson, ...row }: MessageRow): HubMessage => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  seq: Number(row.seq),
  replyToSeq: row.replyToSeq === null ? null : Number(row.replyToSeq),
  mentions: mentionsJson,
  ...(attachmentsJson ? { attachments: attachmentsJson } : {}),
});

type Commit = Extract<HubNodeFrame, { type: "msg.commit" }>;
type MessageInput =
  | (Extract<HubClientFrame, { type: "msg.send" }> & {
      senderId: string;
      ownerSource?: { readonly nodeId: string; readonly agentId: string };
      agentId?: string;
      files?: HubSendAttachmentMessageInput["files"];
    })
  | (Omit<Commit, "files"> & {
      nodeId: string;
      files?: HubSendAttachmentMessageInput["files"];
    });
type DispatchInput = Extract<HubNodeServerFrame, { type: "input.dispatch" }>;
type DispatchRef = Pick<Commit, "agentId" | "roomId"> & { dispatchId: string };

const SYNC_PAGE_SIZE = 200;
const OUTREACH_OWNER_SILENT = "Owner 不能在代理私聊中发言";
const DIRECT_AGENT_DM_PREFIX = "direct_agent:";
const isDirectAgentDmKey = (dmPairKey: string | null | undefined) =>
  typeof dmPairKey === "string" && dmPairKey.startsWith(DIRECT_AGENT_DM_PREFIX);
const RECENT_MESSAGES = 50;
const PRUNE_BATCH_SIZE = 1000;
const PRUNE_LOCK_KEY = "hub:prune-expired-records";
export const HUB_DISPATCH_MAX_COMMIT_ERRORS = 3;
type SyncHello = Extract<HubClientFrame, { type: "sync.hello" }>;

export interface LocalRoomFrameBarrier {
  readonly enqueue: (roomId: string, frame: FanoutFrame) => string;
  readonly cancel: (id: string) => void;
}

export const make = Effect.fn("HubStore.make")(function* (
  broker: HubBroker,
  streamFanout?: Pick<ReturnType<typeof makeStreamFanout>, "encode">,
  localRoomFrames?: LocalRoomFrameBarrier,
) {
  const sql = yield* PgClient.PgClient;
  const roomWrites = yield* KeyedLock.make<string>();
  const userColumns = sql`id, member_id, employee_code,
    CASE WHEN NOT profile_name_set AND name = identity_key AND left(name, 4) = 'ogu_'
      THEN 'Club 成员' ELSE name END AS name,
    CASE WHEN account = identity_key AND left(account, 4) = 'ogu_'
      THEN '' ELSE account END AS account,
    avatar_url, description, created_at`;
  const agentColumns = sql`id, owner_user_id, node_id, name, description, avatar_url, mentionable,
    status, removed_at, updated_at`;
  const memberColumns = sql`room_id, actor_kind, actor_id, last_read_seq, joined_at, visible_from_seq`;
  const roomColumns = sql`id, kind, visibility, name, description, parent_room_id, owner_user_id,
    assignee_agent_id, task_number, task_key, group_task_seq, previous_task_keys, task_status,
    source_seq, dm_pair_key, lease_id, last_seq, created_at, updated_at`;

  const allocateUniqueGroupTaskKey = Effect.fn("HubStore.allocateUniqueGroupTaskKey")(function* (
    groupName: string | null | undefined,
  ) {
    yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('hub:group-task-key', 0))`;
    const base = deriveClubGroupTaskKeyBase(groupName);
    const rows = yield* sql<{ taskKey: string }>`
      SELECT task_key FROM hub_rooms WHERE kind = 'group' AND task_key IS NOT NULL
    `;
    const used = new Set(rows.map((row) => row.taskKey));
    let attempt = 0;
    let candidate = generateClubGroupTaskKeyCandidate(base, attempt);
    while (used.has(candidate)) {
      attempt += 1;
      candidate = generateClubGroupTaskKeyCandidate(base, attempt);
    }
    return candidate;
  });

  // 多实例时房间帧经加密通知发给所有实例（含本机）；单实例流式片段直接扇出，
  // 其余状态帧（approval/room/reaction）经 PG 屏障通知排入同房间通道，避免抢跑 joined / msg.new。
  const publishRoom = (roomId: string, frame: FanoutFrame) => {
    if (streamFanout) {
      return sql`
        SELECT pg_notify(${HUB_REALTIME_CHANNEL}, payload)
        FROM jsonb_array_elements_text(${encodeJson(streamFanout.encode(roomId, frame))}::jsonb)
          WITH ORDINALITY AS parts(payload, ordinal)
        ORDER BY ordinal
      `.pipe(Effect.asVoid);
    }
    if (localRoomFrames && frame.type !== "stream.delta") {
      return Effect.suspend(() => {
        const id = localRoomFrames.enqueue(roomId, frame);
        return notifyRealtime({ type: "local.frame", id }).pipe(
          Effect.onError(() => Effect.sync(() => localRoomFrames.cancel(id))),
        );
      });
    }
    return deliverRoomFrame(roomId, frame);
  };

  // 默认不订阅的已结束任务房被重新打开或改动时，先唤醒本机在线成员的订阅再投递。
  const deliverRoomFrame = Effect.fn("HubStore.deliverRoomFrame")(function* (
    roomId: string,
    frame: FanoutFrame,
  ) {
    if (frame.type === "room.updated") {
      revokeStreamGrants(roomId);
      // 状态更新没有成员行。成员变化中的新订阅继续由 room.joined 建立。
      if (
        frame.room.kind === "task" &&
        (frame.members.length === 0 || !broker.hasRoomSubscriber(roomId))
      ) {
        yield* wakeDormantRoom(roomId);
      }
    }
    broker.publish(roomId, frame);
  });

  const notifyRealtime = (notice: HubRealtimeNotice) =>
    sql`SELECT pg_notify(${HUB_REALTIME_CHANNEL}, ${encodeJson(notice)})`.pipe(Effect.asVoid);

  const memoryColumns = sql`content, version, updated_at, updated_by`;
  const memoryRequestColumns = sql`
    id, room_id, source_room_id, source_seq, requester_user_id, agent_id, summary,
    old_content, new_content, status, created_at
  `;

  const readMemory = Effect.fn("HubStore.readMemory")(function* (
    scope: "owner" | "room",
    scopeId: string,
  ) {
    const [row] = yield* sql<MemoryRow>`
      SELECT ${memoryColumns} FROM hub_memories WHERE scope_type = ${scope} AND scope_id = ${scopeId}
    `;
    return memoryFromRow(row);
  });

  const saveMemory = Effect.fn("HubStore.saveMemory")(function* (
    scope: "owner" | "room",
    scopeId: string,
    userId: string,
    { content, expectedVersion }: ClubMemoryPutInput,
  ) {
    const limit = scope === "owner" ? CLUB_PRIVATE_MEMORY_MAX_BYTES : CLUB_ROOM_MEMORY_MAX_BYTES;
    if (Buffer.byteLength(content) > limit || content.includes("\0")) {
      return yield* new HubError({ code: "invalid_request", message: "记忆过长或包含无效字符" });
    }
    const [row] = yield* expectedVersion === 0
      ? sql<MemoryRow>`
          INSERT INTO hub_memories (scope_type, scope_id, content, version, updated_by)
          VALUES (${scope}, ${scopeId}, ${content}, 1, ${userId})
          ON CONFLICT (scope_type, scope_id) DO NOTHING RETURNING ${memoryColumns}
        `
      : sql<MemoryRow>`
          UPDATE hub_memories SET content = ${content}, version = version + 1,
            updated_at = clock_timestamp(), updated_by = ${userId}
          WHERE scope_type = ${scope} AND scope_id = ${scopeId} AND version = ${expectedVersion}
          RETURNING ${memoryColumns}
        `;
    if (!row) {
      return yield* new HubMemoryVersionConflict({
        code: "conflict",
        message: "记忆已更新，请合并后再保存",
        memory: yield* readMemory(scope, scopeId),
      });
    }
    yield* notifyRealtime({ type: "memory", scope, scopeId });
    return memoryFromRow(row);
  });

  const readOwnerMemory = Effect.fn("HubStore.readOwnerMemory")(function* (userId: string) {
    return { memory: yield* readMemory("owner", userId) };
  });

  const putOwnerMemory = Effect.fn("HubStore.putOwnerMemory")(function* (
    userId: string,
    input: HubOwnerMemoryPutInput,
  ) {
    yield* sql`SELECT id FROM hub_users WHERE id = ${userId} FOR NO KEY UPDATE`;
    if (!("operationId" in input)) {
      return { memory: yield* saveMemory("owner", userId, userId, input) };
    }
    const [receipt] = yield* sql`
      INSERT INTO hub_owner_memory_operations (owner_user_id, operation_id)
      VALUES (${userId}, ${input.operationId}) ON CONFLICT DO NOTHING RETURNING operation_id
    `;
    const current = yield* readMemory("owner", userId);
    if (!receipt) return { memory: current };
    const content = applyClubMemoryEdit(current.content, input);
    if (content === null) {
      return yield* new HubError({
        code: "conflict",
        message: "找不到唯一的原文，请重新读取记忆后再提议",
      });
    }
    if (content === current.content) return { memory: current };
    return {
      memory: yield* saveMemory("owner", userId, userId, {
        content,
        expectedVersion: current.version,
      }),
    };
  }, sql.withTransaction);

  const pushDeviceColumns = sql`device_id, user_id, platform, bundle_id, aps_environment, updated_at`;

  const registerPushDevice = Effect.fn("HubStore.registerPushDevice")(function* (
    userId: string,
    input: HubPushDeviceRegisterInput,
  ) {
    const { deviceId, platform, bundleId, apsEnvironment } = input;
    const pushToken = input.pushToken.toLowerCase();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // 串行化设备换绑，保证并发跨设备换绑同一个 token 时不会死锁且只有最后一次绑定生效。
        yield* sql`LOCK TABLE hub_push_devices IN SHARE ROW EXCLUSIVE MODE`;
        yield* sql`
          DELETE FROM hub_push_devices WHERE push_token = ${pushToken} AND device_id <> ${deviceId}
        `;
        // 旧版 App 每次注册都带本机开关，可能是很久以前的副本，已有账号范围时不能覆盖。
        yield* sql`
          INSERT INTO hub_push_preferences (
            user_id, notify_on_approval, notify_on_completion, notify_on_mention
          )
          VALUES (${userId}, ${input.notifyOnApproval ?? true}, ${input.notifyOnCompletion ?? true},
            ${input.notifyOnMention ?? true})
          ON CONFLICT (user_id) DO NOTHING
        `;
        const [row] = yield* sql<PushDeviceRow>`
          INSERT INTO hub_push_devices (
            device_id, user_id, platform, push_token, bundle_id, aps_environment
          )
          VALUES (${deviceId}, ${userId}, ${platform}, ${pushToken}, ${bundleId}, ${apsEnvironment})
          ON CONFLICT (device_id) DO UPDATE SET
            user_id = EXCLUDED.user_id,
            platform = EXCLUDED.platform,
            push_token = EXCLUDED.push_token,
            bundle_id = EXCLUDED.bundle_id,
            aps_environment = EXCLUDED.aps_environment,
            updated_at = clock_timestamp()
          RETURNING ${pushDeviceColumns}
        `;
        return pushDeviceFromRow(row!);
      }),
    );
  });

  const getPushPreferences = Effect.fn("HubStore.getPushPreferences")(function* (userId: string) {
    const [row] = yield* sql<HubPushPreferences & { deviceCount: number }>`
      SELECT COALESCE(p.notify_on_approval, true) AS notify_on_approval,
        COALESCE(p.notify_on_completion, true) AS notify_on_completion,
        COALESCE(p.notify_on_mention, true) AS notify_on_mention,
        (SELECT count(*)::int FROM hub_push_devices d WHERE d.user_id = ${userId}) AS device_count
      FROM (SELECT ${userId}::text AS user_id) u
      LEFT JOIN hub_push_preferences p ON p.user_id = u.user_id
    `;
    const { deviceCount, ...preferences } = row!;
    return { preferences, deviceCount } satisfies HubPushPreferencesResult;
  });

  const updatePushPreferences = Effect.fn("HubStore.updatePushPreferences")(function* (
    userId: string,
    patch: HubPushPreferencesPatch,
  ) {
    const approval = patch.notifyOnApproval ?? null;
    const completion = patch.notifyOnCompletion ?? null;
    const mention = patch.notifyOnMention ?? null;
    yield* sql`
      INSERT INTO hub_push_preferences (
        user_id, notify_on_approval, notify_on_completion, notify_on_mention
      )
      VALUES (${userId}, ${approval ?? true}, ${completion ?? true}, ${mention ?? true})
      ON CONFLICT (user_id) DO UPDATE SET
        notify_on_approval = COALESCE(${approval}::boolean, hub_push_preferences.notify_on_approval),
        notify_on_completion =
          COALESCE(${completion}::boolean, hub_push_preferences.notify_on_completion),
        notify_on_mention = COALESCE(${mention}::boolean, hub_push_preferences.notify_on_mention),
        updated_at = clock_timestamp()
    `;
    return yield* getPushPreferences(userId);
  });

  const listPushDevices = Effect.fn("HubStore.listPushDevices")(function* (userId: string) {
    const rows = yield* sql<PushDeviceRow>`
      SELECT ${pushDeviceColumns} FROM hub_push_devices WHERE user_id = ${userId}
      ORDER BY updated_at DESC, device_id
    `;
    return rows.map(pushDeviceFromRow);
  });

  const unregisterPushDevice = Effect.fn("HubStore.unregisterPushDevice")(function* (
    userId: string,
    deviceId: string,
  ) {
    yield* sql`DELETE FROM hub_push_devices WHERE user_id = ${userId} AND device_id = ${deviceId}`;
  });

  const deletePushDeviceById = Effect.fn("HubStore.deletePushDeviceById")(function* (
    deviceId: string,
    registrationVersion: string,
  ) {
    // APNs 回执到达时，设备可能已经重新注册。
    yield* sql`
      DELETE FROM hub_push_devices WHERE device_id = ${deviceId} AND xmin::text = ${registrationVersion}
    `;
  });

  const listPushTargetsForUsers = Effect.fn("HubStore.listPushTargetsForUsers")(function* (
    userIds: readonly string[],
    kind: HubPushNotificationKind,
  ) {
    const preference =
      kind === "approval"
        ? sql`p.notify_on_approval`
        : kind === "mention" || kind === "message"
          ? sql`p.notify_on_mention`
          : sql`p.notify_on_completion`;
    return yield* sql<PushTarget>`
      SELECT d.device_id, d.push_token, d.bundle_id, d.aps_environment, d.xmin::text AS registration_version
      FROM hub_push_devices d
      LEFT JOIN hub_push_preferences p ON p.user_id = d.user_id
      WHERE d.user_id = ANY(${userIds}::text[]) AND COALESCE(${preference}, true)
    `;
  });

  const getAgentPushIdentity = Effect.fn("HubStore.getAgentPushIdentity")(function* (
    agentId: string,
  ) {
    const [row] = yield* sql<{ name: string; avatarUrl: string | null }>`
      SELECT name, avatar_url FROM hub_agents WHERE id = ${agentId}
    `;
    return row ?? null;
  });

  const isEffectiveRoomMember = Effect.fn("HubStore.isEffectiveRoomMember")(function* (
    userId: string,
    roomId: string,
  ) {
    const [row] = yield* sql`
      SELECT 1 FROM hub_effective_room_members
      WHERE room_id = ${roomId} AND actor_kind = 'user' AND actor_id = ${userId}
    `;
    return row !== undefined;
  });

  const authenticateSession = Effect.fn("HubStore.authenticateSession")(function* (
    token: string,
    options?: { readonly allowNodeScope?: boolean },
  ) {
    const [session] = yield* sql<{ userId: string; sessionScope: string; remainingMs: number }>`
      SELECT
        user_id,
        session_scope,
        GREATEST(0, EXTRACT(EPOCH FROM (expires_at - now())) * 1000)::double precision AS remaining_ms
      FROM hub_sessions
      WHERE token_hash = ${hubSessionTokenHash(token)} AND expires_at > now()
    `;
    if (!session)
      return yield* new HubError({ code: "unauthorized", message: "登录会话无效或已过期" });
    if (session.sessionScope === "node" && options?.allowNodeScope !== true) {
      return yield* new HubError({
        code: "forbidden",
        message: "无界面机器凭据仅限连接节点与下载运行时，不能用于用户会话接口",
      });
    }
    return {
      userId: session.userId,
      sessionScope: session.sessionScope,
      remainingMs: Number(session.remainingMs),
    };
  });

  const authenticate = Effect.fn("HubStore.authenticate")(function* (
    token: string,
    options?: { readonly allowNodeScope?: boolean },
  ) {
    return (yield* authenticateSession(token, options)).userId;
  });

  const revokeSessionToken = Effect.fn("HubStore.revokeSessionToken")(function* (token: string) {
    const tokenHash = hubSessionTokenHash(token);
    yield* sql`
      WITH revoked AS (DELETE FROM hub_sessions WHERE token_hash = ${tokenHash} RETURNING token_hash)
      SELECT pg_notify(${HUB_SESSION_REVOKED_CHANNEL}, token_hash) FROM revoked
    `;
  }, sql.withTransaction);

  const hasActiveSessionHash = Effect.fn("HubStore.hasActiveSessionHash")(function* (
    tokenHash: string,
  ) {
    const [session] = yield* sql<{ userId: string }>`
      SELECT user_id FROM hub_sessions WHERE token_hash = ${tokenHash} AND expires_at > now()
    `;
    return session !== undefined;
  });

  const createComputerEnrollment = Effect.fn("HubStore.createComputerEnrollment")(function* (
    userId: string,
    ttlSeconds = 15 * 60,
  ) {
    yield* sql`
      DELETE FROM hub_computer_enrollments
      WHERE user_id = ${userId}
        AND (expires_at <= now() OR consumed_at IS NOT NULL)
    `;
    const code = `cme_${NodeCrypto.randomBytes(24).toString("base64url")}`;
    const [row] = yield* sql<{ expiresAt: Date }>`
      INSERT INTO hub_computer_enrollments (code_hash, user_id, expires_at)
      VALUES (
        ${hubSessionTokenHash(code)},
        ${userId},
        now() + (${ttlSeconds} * interval '1 second')
      )
      RETURNING expires_at
    `;
    return {
      code,
      expiresAt: row!.expiresAt.toISOString(),
    };
  }, sql.withTransaction);

  const consumeComputerEnrollment = Effect.fn("HubStore.consumeComputerEnrollment")(function* (
    code: string,
    sessionTtlDays = 365,
  ) {
    const trimmed = code.trim();
    if (!trimmed) {
      return yield* new HubError({
        code: "unauthorized",
        message: "接入命令已失效或已被使用，请回到 Club 的「添加机器」重新生成",
      });
    }
    const codeHash = hubSessionTokenHash(trimmed);
    const [candidate] = yield* sql<{ userId: string; identityKey: string }>`
      SELECT e.user_id, u.identity_key
      FROM hub_computer_enrollments e
      JOIN hub_users u ON u.id = e.user_id
      WHERE e.code_hash = ${codeHash}
        AND e.consumed_at IS NULL
        AND e.expires_at > now()
    `;
    if (!candidate) {
      return yield* new HubError({
        code: "unauthorized",
        message: "接入命令已失效或已被使用，请回到 Club 的「添加机器」重新生成",
      });
    }
    yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${"hub:sub:" + candidate.identityKey}, 0))`;
    const [enrollment] = yield* sql<{ userId: string; createdAtEpoch: number }>`
      UPDATE hub_computer_enrollments
      SET consumed_at = now()
      WHERE code_hash = ${codeHash}
        AND consumed_at IS NULL
        AND expires_at > now()
      RETURNING user_id, EXTRACT(EPOCH FROM created_at)::double precision AS created_at_epoch
    `;
    if (!enrollment) {
      return yield* new HubError({
        code: "unauthorized",
        message: "接入命令已失效或已被使用，请回到 Club 的「添加机器」重新生成",
      });
    }
    const [revoked] = yield* sql`
      SELECT 1 FROM hub_account_revocations
      WHERE expires_at > now()
        AND kind = 'sub'
        AND target = ${candidate.identityKey}
        AND issued_at >= ${enrollment.createdAtEpoch}
      LIMIT 1
    `;
    if (revoked) {
      return yield* new HubError({
        code: "unauthorized",
        message: "Club 会话已退出，请重新登录后再生成接入命令",
      });
    }
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const [session] = yield* sql<{ expiresAt: Date }>`
      INSERT INTO hub_sessions (token_hash, user_id, expires_at, session_scope)
      VALUES (
        ${hubSessionTokenHash(token)},
        ${enrollment.userId},
        now() + (${sessionTtlDays} * interval '1 day'),
        'node'
      )
      RETURNING expires_at
    `;
    return {
      token,
      expiresAt: session!.expiresAt.toISOString(),
      userId: enrollment.userId,
    };
  }, sql.withTransaction);

  const issueWsTicket = Effect.fn("HubStore.issueWsTicket")(function* (
    token: string,
    ttlSeconds = 30,
  ) {
    const tokenHash = hubSessionTokenHash(token);
    const [session] = yield* sql<{ userId: string; sessionScope: string }>`
      SELECT user_id, session_scope
      FROM hub_sessions
      WHERE token_hash = ${tokenHash} AND expires_at > now()
    `;
    if (!session) {
      return yield* new HubError({ code: "unauthorized", message: "登录会话无效或已过期" });
    }
    if (session.sessionScope === "node") {
      return yield* new HubError({
        code: "forbidden",
        message: "无界面机器凭据不能签发客户端 WebSocket 票据",
      });
    }
    yield* sql`DELETE FROM hub_ws_tickets WHERE expires_at <= now()`;
    const ticket = NodeCrypto.randomBytes(32).toString("base64url");
    const [row] = yield* sql<{ expiresAt: Date }>`
      INSERT INTO hub_ws_tickets (ticket_hash, user_id, token_hash, expires_at)
      VALUES (${hubSessionTokenHash(ticket)}, ${session.userId}, ${tokenHash},
        now() + (${ttlSeconds} * interval '1 second'))
      RETURNING expires_at
    `;
    return {
      ticket,
      expiresAt: row!.expiresAt.toISOString(),
    };
  }, sql.withTransaction);

  const consumeWsTicket = Effect.fn("HubStore.consumeWsTicket")(function* (ticket: string) {
    const [row] = yield* sql<{ userId: string; tokenHash: string }>`
      DELETE FROM hub_ws_tickets t
      USING hub_sessions s
      WHERE t.ticket_hash = ${hubSessionTokenHash(ticket)}
        AND t.expires_at > now()
        AND s.token_hash = t.token_hash
        AND s.expires_at > now()
      RETURNING t.user_id, t.token_hash
    `;
    if (!row) {
      return yield* new HubError({ code: "unauthorized", message: "WebSocket 票据无效或已过期" });
    }
    return row;
  });

  const issueSession = Effect.fn("HubStore.issueSession")(function* (input: SessionProfile) {
    const avatarUrl = input.avatarUrl ?? null;
    const [user] = yield* sql<UserRow>`
        INSERT INTO hub_users (id, identity_key, name, name_pinyin, account, employee_code, avatar_url)
        VALUES (${NodeCrypto.randomUUID()}, ${input.identityKey}, ${input.name}, ${clubDirectoryPinyin(input.name)},
          ${input.employeeCode ?? input.account}, ${input.employeeCode ?? null}, ${avatarUrl})
        ON CONFLICT (identity_key) DO UPDATE SET
          name = CASE WHEN hub_users.profile_name_set OR EXCLUDED.name = EXCLUDED.identity_key
            THEN hub_users.name ELSE EXCLUDED.name END,
          name_pinyin = CASE WHEN hub_users.profile_name_set OR EXCLUDED.name = EXCLUDED.identity_key
            THEN hub_users.name_pinyin ELSE EXCLUDED.name_pinyin END,
          account = COALESCE(EXCLUDED.employee_code, hub_users.employee_code, EXCLUDED.account),
          employee_code = COALESCE(EXCLUDED.employee_code, hub_users.employee_code),
          avatar_url = CASE WHEN hub_users.profile_avatar_set THEN hub_users.avatar_url
            ELSE COALESCE(EXCLUDED.avatar_url, hub_users.avatar_url) END
        RETURNING ${userColumns}
      `;
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const [session] = yield* sql<{ expiresAt: Date }>`
        INSERT INTO hub_sessions (token_hash, user_id, expires_at)
        VALUES (${hubSessionTokenHash(token)}, ${user!.id}, now() + interval '30 days')
        RETURNING expires_at
      `;
    return {
      token,
      expiresAt: session!.expiresAt.toISOString(),
      user: userFromRow(user!),
    } satisfies HubDevSessionResult;
  }, sql.withTransaction);

  const passwordAccount = Effect.fn("HubStore.passwordAccount")(function* (username: string) {
    const [entry] = yield* sql<{ salt: string; passwordHash: string }>`
      SELECT salt, password_hash FROM hub_password_accounts WHERE username = ${username}
    `;
    return entry;
  });

  const passwordSession = Effect.fn("HubStore.passwordSession")(function* (
    username: string,
    registration?: { salt: string; passwordHash: string },
  ) {
    if (registration) {
      const created = yield* sql`
        INSERT INTO hub_password_accounts (username, salt, password_hash)
        VALUES (${username}, ${registration.salt}, ${registration.passwordHash})
        ON CONFLICT DO NOTHING RETURNING username
      `;
      if (!created.length)
        return yield* new HubError({ code: "invalid_request", message: "账号已存在，请直接登录" });
    }
    return yield* issueSession({
      identityKey: "account:" + username,
      account: username,
      name: username,
    });
  }, sql.withTransaction);

  const devSession = Effect.fn("HubStore.devSession")(function* (input: HubDevSessionInput) {
    return yield* issueSession(input);
  });

  const getUser = Effect.fn("HubStore.getUser")(function* (userId: string) {
    const [user] = yield* sql<UserRow>`SELECT ${userColumns} FROM hub_users WHERE id = ${userId}`;
    if (!user) return yield* new HubError({ code: "not_found", message: "找不到用户" });
    return userFromRow(user);
  });

  const updateUserProfile = Effect.fn("HubStore.updateUserProfile")(function* (
    userId: string,
    input: HubUpdateProfileInput,
  ) {
    const { name, avatarUrl, description } = input;
    if (typeof avatarUrl === "string" && !/^\/avatars\/v1\/[\w-]+\/[\w-]+\.svg$/.test(avatarUrl)) {
      const url = URL.parse(avatarUrl);
      if (!/^https?:\/\//i.test(avatarUrl) || !url || url.username || url.password) {
        return yield* new HubError({ code: "invalid_request", message: "头像地址无效" });
      }
    }
    if (name === undefined && avatarUrl === undefined && description === undefined)
      return yield* getUser(userId);
    const [user] = yield* sql<UserRow>`
      UPDATE hub_users SET
        name = COALESCE(${name ?? null}, name),
        name_pinyin = COALESCE(${name === undefined ? null : clubDirectoryPinyin(name)}, name_pinyin),
        profile_name_set = profile_name_set OR ${name !== undefined},
        avatar_url = CASE WHEN ${avatarUrl !== undefined} THEN ${avatarUrl ?? null} ELSE avatar_url END,
        profile_avatar_set = profile_avatar_set OR ${avatarUrl !== undefined},
        description = COALESCE(${description ?? null}, description)
      WHERE id = ${userId}
      RETURNING ${userColumns}
    `;
    if (!user) return yield* new HubError({ code: "not_found", message: "找不到用户" });
    return userFromRow(user);
  });

  const isUserInReviewSandbox = Effect.fn("HubStore.isUserInReviewSandbox")(function* (
    userId: string,
  ) {
    const [row] = yield* sql<{ isReview: boolean }>`
      SELECT identity_key LIKE ${REVIEW_SUB_PREFIX + "%"} AS is_review
      FROM hub_users WHERE id = ${userId}
    `;
    if (!row) return yield* new HubError({ code: "not_found", message: "找不到用户" });
    return row.isReview;
  });

  const requireSameSandboxUser = Effect.fn("HubStore.requireSameSandboxUser")(function* (
    callerUserId: string,
    targetUserId: string,
  ) {
    const callerIsReview = yield* isUserInReviewSandbox(callerUserId);
    const [target] = yield* sql<UserRow & { isReview: boolean }>`
      SELECT ${userColumns}, identity_key LIKE ${REVIEW_SUB_PREFIX + "%"} AS is_review
      FROM hub_users WHERE id = ${targetUserId}
    `;
    if (!target) return yield* new HubError({ code: "not_found", message: "找不到用户" });
    if (target.isReview !== callerIsReview) {
      return yield* new HubError({ code: "forbidden", message: "不能跨演示空间交互" });
    }
    const { isReview: _, ...user } = target;
    return userFromRow(user);
  });

  // 先在数据库按原有顺序查字面结果，再补拼音。仅无匹配时对同首字母、相近长度的全拼容错。
  const searchDirectory = Effect.fn("HubStore.searchDirectory")(function* <
    Row extends UserRow | AgentRow,
  >(
    q: string,
    limit: number,
    columns: Statement.Fragment,
    directory: Statement.Fragment,
    literal: Statement.Fragment,
    order: Statement.Fragment,
  ) {
    const query = clubDirectoryPinyinQuery(q);
    if (!query)
      return yield* sql<Row>`
      SELECT ${columns} FROM ${directory} AND ${literal} ORDER BY ${order} LIMIT ${limit}
    `;
    const { key, edits, fuzzy } = query;
    const rows = yield* sql<Row>`
      SELECT ${columns} FROM ${directory} AND (${literal} OR strpos(name_pinyin, ${key}) > 0)
      ORDER BY CASE WHEN ${literal} THEN 0
                    WHEN strpos(' ' || name_pinyin || ' ', ${" " + key + " "}) > 0 THEN 1 ELSE 2 END,
               ${order} LIMIT ${limit}
    `;
    if (rows.length || !edits) return rows;
    const spelling = sql`split_part(name_pinyin, ' ', 1)`;
    const candidates = yield* sql<{ pinyin: string }>`
      SELECT DISTINCT ${spelling} AS pinyin FROM ${directory}
      AND name_pinyin LIKE ${key[0] + "%"}
      AND length(${spelling}) BETWEEN ${key.length - edits} AND ${key.length + edits}
    `;
    const matches = candidates.map((row) => row.pinyin).filter(fuzzy);
    if (!matches.length) return [];
    return yield* sql<Row>`
      SELECT ${columns} FROM ${directory} AND ${spelling} = ANY(${matches}::text[])
      ORDER BY name, id LIMIT ${limit}
    `;
  });

  const listUsers = Effect.fn("HubStore.listUsers")(function* (
    callerUserId: string,
    { q = "", limit = 50 }: HubUserListInput,
  ) {
    const callerIsReview = yield* isUserInReviewSandbox(callerUserId);
    const directory = sql`hub_users WHERE (identity_key LIKE ${REVIEW_SUB_PREFIX + "%"}) = ${callerIsReview}`;
    const literal = sql`(id = ${q} OR member_id = upper(${q}) OR employee_code = ${q}
          OR strpos(lower(name), lower(${q})) > 0 OR strpos(lower(account), lower(${q})) > 0)`;
    const rows = yield* searchDirectory<UserRow>(
      q,
      limit,
      userColumns,
      directory,
      literal,
      sql`(id = ${q}) DESC, (member_id = upper(${q}) OR COALESCE(employee_code = ${q}, false)) DESC, name, id`,
    );
    return { users: rows.map(userFromRow) };
  });

  const listAgents = Effect.fn("HubStore.listAgents")(function* (
    userId: string,
    { q = "", limit = 50, owner }: HubAgentListInput,
  ) {
    const callerIsReview = yield* isUserInReviewSandbox(userId);
    const directory = sql`hub_agents WHERE removed_at IS NULL AND EXISTS (
          SELECT 1 FROM hub_users owner
          WHERE owner.id = hub_agents.owner_user_id
            AND (owner.identity_key LIKE ${REVIEW_SUB_PREFIX + "%"}) = ${callerIsReview}
        )
        ${owner === "me" ? sql`AND owner_user_id = ${userId}` : sql``}`;
    const literal = sql`(strpos(lower(name), lower(${q})) > 0 OR strpos(lower(description), lower(${q})) > 0)`;
    const rows = yield* searchDirectory<AgentRow>(
      q,
      limit,
      agentColumns,
      directory,
      literal,
      sql`name, id`,
    );
    return { agents: rows.map(agentFromRow) };
  });

  const requireAgentOwner = Effect.fn("HubStore.requireAgentOwner")(function* (
    userId: string,
    agentId: string,
  ) {
    const [agent] = yield* sql<AgentRow>`
      SELECT ${agentColumns} FROM hub_agents
      WHERE id = ${agentId} AND owner_user_id = ${userId} AND removed_at IS NULL
    `;
    if (!agent)
      return yield* new HubError({ code: "forbidden", message: "只能使用自己拥有的 Agent" });
    return agentFromRow(agent);
  });

  const setAgentCollaboration = Effect.fn("HubStore.setAgentCollaboration")(function* (
    userId: string,
    { agentId, enabled }: HubSetAgentCollaborationInput,
  ) {
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [agent] = yield* sql<AgentRow>`
          UPDATE hub_agents SET mentionable = ${enabled}, updated_at = now()
          WHERE id = ${agentId} AND owner_user_id = ${userId}
          RETURNING ${agentColumns}
        `;
        if (!agent)
          return yield* new HubError({ code: "forbidden", message: "只能设置自己拥有的 Agent" });
        // 先锁定关联的跨 Owner 外派（与 terminateOutreach/sweepOutreaches 保持 hub_outreaches → hub_agent_approvals 同一锁顺序防死锁）。
        const outreachChanges = enabled ? [] : yield* outreach.revokeByTargetAgent(agentId);
        // 关闭后待处理的协作与直连私聊申请一并拒绝（不影响群入群邀请），已同意的整条线程授权也撤回：协作方 Owner 没有其他入口停止别人任务里的授权。
        const rejected = enabled
          ? []
          : yield* sql<ApprovalRow>`
              UPDATE hub_agent_approvals SET status = 'rejected'
              WHERE agent_id = ${agentId} AND status = 'pending' AND kind <> 'invite'
              RETURNING ${approvalColumns}
            `;
        const revoked = enabled
          ? []
          : yield* sql<ApprovalRow>`
              UPDATE hub_agent_approvals SET revoked_at = now()
              WHERE agent_id = ${agentId} AND status = 'approved' AND scope = 'thread'
                AND kind <> 'invite'
                AND revoked_at IS NULL AND requester_user_id <> ${userId}
              RETURNING ${approvalColumns}
            `;
        if (!enabled) {
          yield* sql`
            UPDATE hub_node_dispatches SET status = 'failed'
            WHERE agent_id = ${agentId}
              AND status IN ('queued', 'sent', 'acked')
              AND room_id IN (
                SELECT id FROM hub_rooms
                WHERE kind = 'dm_agent' AND dm_pair_key LIKE ${DIRECT_AGENT_DM_PREFIX + "%"}
              )
          `;
        }
        const outreachApprovalIds = new Set(
          outreachChanges
            .map((change) => change.row.approvalId)
            .filter((id): id is string => id !== null),
        );
        return {
          agent: agentFromRow(agent),
          rejected: [...rejected, ...revoked],
          outreachChanges,
          outreachApprovalIds,
        };
      }),
    );
    if (result.outreachChanges.length > 0) {
      yield* outreach.announceOutreach(result.outreachChanges);
    }
    const hydratedRejected =
      result.rejected.length > 0 ? yield* hydrateApprovals(result.rejected) : [];
    for (const approval of hydratedRejected) {
      if (result.outreachApprovalIds.has(approval.id) || approval.kind === "direct_dm") {
        yield* notifyRealtime({
          type: "approval",
          userId: approval.ownerUserId,
          approvalId: approval.id,
        });
      }
      if (!result.outreachApprovalIds.has(approval.id)) {
        yield* publishRoom(approval.roomId, {
          type: "approval.updated",
          approval,
        });
      }
    }
    return result.agent;
  });

  // 在线状态变化经通知发给所有实例，各实例只向本机订阅者扇出。
  const publishPresence = Effect.fn("HubStore.publishPresence")(function* (
    actorKind: HubRoomMember["actorKind"],
    changes: ReadonlyArray<{ id: string; status: "online" | "offline" }>,
  ) {
    if (changes.length === 0) return;
    yield* sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL}, json_build_object(
        'type', 'presence', 'actorKind', ${actorKind}::text, 'actorId', change ->> 'id',
        'status', change ->> 'status')::text)
      FROM jsonb_array_elements(${encodeJson(changes)}::jsonb) AS change
    `;
  });

  const deliverPresence = Effect.fn("HubStore.deliverPresence")(function* (
    notice: Extract<HubRealtimeNotice, { type: "presence" }>,
  ) {
    if (!broker.hasSubscribers()) return;
    const audience = yield* sql<{ roomId: string }>`
      SELECT room_id FROM hub_effective_room_members
      WHERE actor_kind = ${notice.actorKind} AND actor_id = ${notice.actorId}
    `;
    broker.publishPresence(audience, {
      type: "presence.update",
      actorKind: notice.actorKind,
      actorId: notice.actorId,
      status: notice.status,
    });
  });

  // 同一用户可能同时连到多个实例：每个实例登记自己承载的在线用户，首个上线和最后一个下线才发通知。
  const instanceId = NodeCrypto.randomUUID();
  const PRESENCE_STALE = "3 minutes";
  const lockUserPresence = (userId: string) =>
    sql`SELECT pg_advisory_xact_lock(hashtextextended('hub:presence:' || ${userId}, 0))`;
  const countLivePresence = (userId: string) =>
    sql<{ hosts: number }>`
      SELECT count(*)::int AS hosts FROM hub_user_presence
      WHERE user_id = ${userId} AND seen_at > now() - ${PRESENCE_STALE}::interval
    `.pipe(Effect.map((rows) => rows[0]!.hosts));
  const setUserPresence = Effect.fn("HubStore.setUserPresence")(function* (
    userId: string,
    status: "online" | "offline",
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lockUserPresence(userId);
        if (status === "online") {
          yield* sql`
            INSERT INTO hub_user_presence (user_id, instance_id) VALUES (${userId}, ${instanceId})
            ON CONFLICT (user_id, instance_id) DO UPDATE SET seen_at = now()
          `;
        } else {
          yield* sql`
            DELETE FROM hub_user_presence WHERE user_id = ${userId} AND instance_id = ${instanceId}
          `;
        }
        const hosts = yield* countLivePresence(userId);
        if (hosts === (status === "online" ? 1 : 0)) {
          yield* publishPresence("user", [{ id: userId, status }]);
        }
      }),
    );
  });

  // 过期登录会话与过期/已消费无界面机器登记记录定期分批删除，否则只增不减；会话留一天余量，便于排查刚过期的登录。
  // 多实例部署下通过会话级咨询锁互斥，抢不到锁直接跳过，避免同时扫描或与上线流量竞争数据库。
  const pruneExpiredRecords = Effect.fn("HubStore.pruneExpiredRecords")(function* (options?: {
    readonly batchSize?: number;
  }) {
    const rawBatchSize = options?.batchSize;
    const batchSize =
      rawBatchSize !== undefined && Number.isFinite(rawBatchSize) && rawBatchSize >= 1
        ? Math.floor(rawBatchSize)
        : PRUNE_BATCH_SIZE;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* sql.reserve;
        const run = (statement: string, params: ReadonlyArray<unknown> = []) =>
          connection.execute(statement, params, undefined);
        const acquired = yield* Effect.acquireRelease(
          run("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired", [
            PRUNE_LOCK_KEY,
          ]).pipe(Effect.map((rows) => rows[0]?.acquired === true)),
          (locked) =>
            locked
              ? run("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [PRUNE_LOCK_KEY]).pipe(
                  Effect.ignore,
                )
              : Effect.void,
        );
        if (!acquired) return { acquired: false, sessionsDeleted: 0, enrollmentsDeleted: 0 };
        const deleteInBatches = Effect.fn("HubStore.pruneBatch")(function* (
          statement: string,
          params: ReadonlyArray<unknown>,
        ) {
          let deleted = 0;
          for (;;) {
            const rows = yield* run(statement, params);
            const count = Number(rows[0]?.count ?? 0);
            deleted += count;
            if (count < batchSize) return deleted;
          }
        });
        const sessionsDeleted = yield* deleteInBatches(
          `WITH deleted AS (
             DELETE FROM hub_sessions
             WHERE ctid IN (
               SELECT ctid FROM hub_sessions WHERE expires_at < now() - interval '1 day' LIMIT $1
             )
             RETURNING 1
           )
           SELECT count(*)::int AS count FROM deleted`,
          [batchSize],
        );
        const enrollmentsDeleted = yield* deleteInBatches(
          `WITH deleted AS (
             DELETE FROM hub_computer_enrollments
             WHERE ctid IN (
               SELECT ctid FROM hub_computer_enrollments
               WHERE expires_at < now() - interval '1 hour'
                 OR (consumed_at IS NOT NULL AND consumed_at < now() - interval '1 hour')
               LIMIT $1
             )
             RETURNING 1
           )
           SELECT count(*)::int AS count FROM deleted`,
          [batchSize],
        );
        return { acquired: true, sessionsDeleted, enrollmentsDeleted };
      }),
    );
  });

  // 定期续期本实例登记，并清理异常退出实例遗留的登记。

  const sweepPresence = Effect.fn("HubStore.sweepPresence")(function* () {
    yield* sql`UPDATE hub_user_presence SET seen_at = now() WHERE instance_id = ${instanceId}`;
    const candidates = yield* sql<{ userId: string }>`
      SELECT DISTINCT user_id FROM hub_user_presence
      WHERE seen_at <= now() - ${PRESENCE_STALE}::interval
    `;
    if (candidates.length === 0) return;
    const candidateIds = candidates.map((row) => row.userId).sort();
    // 分批加锁清理，避免大面积实例失联时单事务占用过多 PG advisory lock 槽位。
    const PRESENCE_SWEEP_BATCH = 256;
    for (let offset = 0; offset < candidateIds.length; offset += PRESENCE_SWEEP_BATCH) {
      const batch = candidateIds.slice(offset, offset + PRESENCE_SWEEP_BATCH);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            SELECT pg_advisory_xact_lock(hashtextextended('hub:presence:' || u.id, 0))
            FROM unnest(${batch}::text[]) WITH ORDINALITY AS u(id, ord)
            ORDER BY u.ord
          `;
          const expired = yield* sql<{ userId: string }>`
            DELETE FROM hub_user_presence
            WHERE user_id = ANY(${batch}::text[])
              AND seen_at <= now() - ${PRESENCE_STALE}::interval
            RETURNING user_id
          `;
          if (expired.length === 0) return;
          const expiredIds = [...new Set(expired.map((row) => row.userId))];
          const live = yield* sql<{ userId: string }>`
            SELECT DISTINCT user_id FROM hub_user_presence
            WHERE user_id = ANY(${expiredIds}::text[])
              AND seen_at > now() - ${PRESENCE_STALE}::interval
          `;
          const liveSet = new Set(live.map((row) => row.userId));
          const offlineIds = expiredIds.filter((id) => !liveSet.has(id));
          if (offlineIds.length > 0) {
            yield* publishPresence(
              "user",
              offlineIds.map((id) => ({ id, status: "offline" as const })),
            );
          }
        }),
      );
    }
  });

  const releasePresence = Effect.fn("HubStore.releasePresence")(function* () {
    const released = yield* sql<{ userId: string }>`
      DELETE FROM hub_user_presence WHERE instance_id = ${instanceId} RETURNING user_id
    `;
    for (const { userId } of released) yield* setUserPresence(userId, "offline");
  });

  const registerNode = Effect.fn("HubStore.registerNode")(function* (
    ownerUserId: string,
    {
      nodeId,
      name,
      endpoints,
      pairingUrl,
      agents,
      outreachCapability,
      knownAgentIds,
    }: Extract<HubNodeFrame, { type: "node.register" }>,
    connectionId: string,
    peerOrigin?: string,
    // 同一连接上的重新注册（续发配对链接等）：已确认的派发仍在本连接执行，不退回待重放。
    refresh = false,
  ) {
    const normalizedEndpoints = normalizeEndpoints(endpoints);
    const normalizedPairingUrl = normalizePairingUrl(pairingUrl);
    const registered = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [node] = yield* sql`
        INSERT INTO hub_nodes (id, owner_user_id, name, status, endpoints_json, pairing_url, connection_id, peer_origin, outreach_capability)
        VALUES (
          ${nodeId},
          ${ownerUserId},
          ${name},
          'online',
          ${encodeJson(normalizedEndpoints ?? [])}::jsonb,
          ${normalizedPairingUrl ?? null},
          ${connectionId},
          ${peerOrigin ?? null},
          ${(outreachCapability?.runtimes.length ?? 0) > 0}
        )
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          status = 'online',
          connection_id = EXCLUDED.connection_id,
          peer_origin = EXCLUDED.peer_origin,
          last_seen_at = now(),
          outreach_capability = EXCLUDED.outreach_capability,
          endpoints_json = CASE
            WHEN ${normalizedEndpoints !== undefined} THEN EXCLUDED.endpoints_json
            ELSE hub_nodes.endpoints_json
          END,
          pairing_url = CASE
            WHEN ${normalizedPairingUrl !== undefined} THEN EXCLUDED.pairing_url
            ELSE hub_nodes.pairing_url
          END
        WHERE hub_nodes.owner_user_id = EXCLUDED.owner_user_id
        RETURNING id
      `;
        if (!node)
          return yield* new HubError({ code: "forbidden", message: "该 Node 属于其他用户" });

        const offline = yield* sql<Pick<HubAgent, "id" | "status">>`
        UPDATE hub_agents SET status = 'offline', updated_at = now()
        WHERE node_id = ${nodeId} AND status = 'online' AND NOT (id = ANY(${agents.map(({ id }) => id)}::text[]))
        RETURNING id, status
      `;
        // 本机配置里已经没有的 Agent 是被 Owner 删除了，不是离线；未配置完的仍在 knownAgentIds 里，不受影响。
        const removedAgents =
          knownAgentIds !== undefined
            ? yield* sql<{ id: string; name: string }>`
                UPDATE hub_agents SET removed_at = now(), status = 'offline', updated_at = now()
                WHERE node_id = ${nodeId} AND removed_at IS NULL
                  AND NOT (id = ANY(${knownAgentIds}::text[]))
                RETURNING id, name
              `
            : [];
        // 协同开关只由 Owner 在 Hub 设置（新 Agent 默认关闭），不采用节点上报的 mentionable：旧版节点恒报 true。
        // 已登记在其他机器上的 Agent（如复制配置到新机器）只拒绝这一个，不连累本机其他 Agent 和整台机器下线。
        const accepted: Array<string> = [];
        const rejected: Array<string> = [];
        for (const agent of agents) {
          const [saved] = yield* sql`
          INSERT INTO hub_agents (id, owner_user_id, node_id, name, name_pinyin, description, avatar_url, mentionable, status)
          VALUES (${agent.id}, ${ownerUserId}, ${nodeId}, ${agent.name}, ${clubDirectoryPinyin(agent.name)}, ${agent.description}, ${agent.avatarUrl}, false, 'online')
          ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, name_pinyin = EXCLUDED.name_pinyin, description = EXCLUDED.description,
            avatar_url = EXCLUDED.avatar_url, status = 'online', removed_at = NULL, updated_at = now()
          WHERE hub_agents.node_id = EXCLUDED.node_id
          RETURNING id
        `;
          if (saved) accepted.push(agent.id);
          else rejected.push(agent.id);
        }
        // 收到 ACK 的执行仍需在重连时恢复结果交付。
        if (!refresh) {
          yield* sql`
            UPDATE hub_node_dispatches SET status = 'sent' WHERE node_id = ${nodeId} AND status = 'acked'
          `;
        }
        const removedAgentIds = removedAgents.map(({ id }) => id);
        const rejectedRemovedApprovals =
          removedAgentIds.length > 0
            ? yield* sql<ApprovalRow>`
                UPDATE hub_agent_approvals SET status = 'rejected'
                WHERE agent_id = ANY(${removedAgentIds}::text[])
                  AND status = 'pending'
                  AND kind IN ('invite', 'direct_dm')
                RETURNING ${approvalColumns}
              `
            : [];
        yield* sql`
          SELECT pg_notify(${HUB_REALTIME_CHANNEL},
            json_build_object('type', 'node.connected', 'nodeId', ${nodeId}::text)::text)
        `;
        return {
          accepted,
          rejected,
          removedAgents,
          rejectedRemovedApprovals,
          changes: [...offline, ...accepted.map((id) => ({ id, status: "online" as const }))],
        };
      }),
    );
    yield* publishPresence("agent", registered.changes);
    if (registered.rejectedRemovedApprovals.length > 0) {
      const hydrated = yield* hydrateApprovals(registered.rejectedRemovedApprovals);
      for (const approval of hydrated) {
        yield* publishRoom(approval.roomId, { type: "approval.updated", approval });
        yield* notifyRealtime({
          type: "approval",
          userId: approval.ownerUserId,
          approvalId: approval.id,
        });
      }
    }
    if (registered.removedAgents.length > 0) {
      yield* orphanTasksForRemovedAgents(registered.removedAgents, null, "removed");
    }
    return { acceptedAgentIds: registered.accepted, rejectedAgentIds: registered.rejected };
  });

  const isNodeConnectionCurrent = Effect.fn("HubStore.isNodeConnectionCurrent")(function* (
    nodeId: string,
    connectionId: string,
  ) {
    const [row] = yield* sql`
      SELECT 1 FROM hub_nodes WHERE id = ${nodeId} AND connection_id = ${connectionId}
    `;
    return row !== undefined;
  });

  const readNodeRelayRoute = Effect.fn("HubStore.readNodeRelayRoute")(function* (nodeId: string) {
    const [route] = yield* sql<{ connectionId: string; peerOrigin: string | null }>`
      SELECT connection_id, peer_origin FROM hub_nodes
      WHERE id = ${nodeId} AND status = 'online' AND connection_id IS NOT NULL
    `;
    return route;
  });

  const lockNodeConnection = Effect.fn("HubStore.lockNodeConnection")(function* (
    nodeId: string,
    connectionId: string,
  ) {
    // 与注册串行化，同时允许任务入队取得外键所需的 KEY SHARE 锁。
    const [row] = yield* sql`
      SELECT 1 FROM hub_nodes WHERE id = ${nodeId} AND connection_id = ${connectionId}
      FOR NO KEY UPDATE
    `;
    if (!row) return yield* new HubError({ code: "forbidden", message: "电脑连接已被替换" });
  });

  // 仅用于内部纯数据库读取/轻量单表写入；禁止包裹含 roomWrites 或提交后旁路逻辑的复合方法。
  const withNodeConnection = <A, E>(
    nodeId: string,
    connectionId: string,
    effect: Effect.Effect<A, E>,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* lockNodeConnection(nodeId, connectionId);
        return yield* effect;
      }),
    );

  const resolveNodePushContext = Effect.fn("HubStore.resolveNodePushContext")(function* (input: {
    readonly nodeId: string;
    readonly connectionId: string;
    readonly ownerUserId: string;
    readonly roomId?: string;
    readonly agentId?: string;
  }) {
    return yield* withNodeConnection(
      input.nodeId,
      input.connectionId,
      Effect.gen(function* () {
        const effectiveRoomId =
          input.roomId !== undefined &&
          (yield* isEffectiveRoomMember(input.ownerUserId, input.roomId))
            ? input.roomId
            : undefined;
        const storedAgent =
          input.agentId !== undefined ? yield* getAgentPushIdentity(input.agentId) : null;
        return { roomId: effectiveRoomId, storedAgent };
      }),
    );
  });

  const disconnectNode = Effect.fn("HubStore.disconnectNode")(function* (
    nodeId: string,
    connectionId: string,
  ) {
    const changes = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [node] = yield* sql`
          UPDATE hub_nodes SET status = 'offline', last_seen_at = now(),
            connection_id = NULL, peer_origin = NULL
          WHERE id = ${nodeId} AND connection_id = ${connectionId} RETURNING id
        `;
        if (!node) return [];
        return yield* sql<Pick<HubAgent, "id" | "status">>`
        UPDATE hub_agents SET status = 'offline', updated_at = now()
        WHERE node_id = ${nodeId} AND status = 'online' RETURNING id, status
      `;
      }),
    );
    yield* publishPresence("agent", changes);
    if (changes.length > 0) {
      const offlineAgentIds = new Set(changes.map((agent) => agent.id));
      for (const stream of broker.activeStreamsForAgents(offlineAgentIds)) {
        yield* publishRoom(stream.roomId, {
          type: "stream.delta",
          roomId: stream.roomId,
          runId: stream.runId,
          ...(stream.triggerSeq === undefined ? {} : { triggerSeq: stream.triggerSeq }),
          agentId: stream.agentId,
          delta: "",
          done: true,
        });
      }
    }
  });

  const attachActiveAgents = Effect.fn("HubStore.attachActiveAgents")(function* (
    input: ReadonlyArray<HubRoom>,
  ): Effect.fn.Return<Array<HubRoom>, SqlError> {
    const outreachRoomIds = input
      .filter((room) => room.kind === "dm_agent" || room.kind === "dm_human")
      .map((room) => room.id);
    const views =
      outreachRoomIds.length > 0 ? yield* outreach.readPublicViews(outreachRoomIds) : undefined;
    const rooms = views
      ? input.map((room) => {
          const view = views.get(room.id);
          return view ? { ...room, outreach: view } : room;
        })
      : input;
    const taskRoomIds = rooms.filter((room) => room.kind === "task").map((room) => room.id);
    if (taskRoomIds.length === 0) return [...rooms];
    const rows = yield* sql<{ roomId: string; agentId: string }>`
      SELECT DISTINCT room_id, agent_id FROM hub_node_dispatches
      WHERE room_id = ANY(${taskRoomIds}::text[]) AND status IN ('queued', 'sent', 'acked')
      ORDER BY room_id, agent_id
    `;
    const byRoom = new Map<string, string[]>();
    for (const row of rows) {
      const list = byRoom.get(row.roomId);
      if (list) list.push(row.agentId);
      else byRoom.set(row.roomId, [row.agentId]);
    }
    return rooms.map((room) =>
      room.kind === "task" ? { ...room, activeAgentIds: byRoom.get(room.id) ?? [] } : room,
    );
  });

  const readRoomWithActiveAgents = (row: RoomRow) =>
    attachActiveAgents([roomFromRow(row)]).pipe(Effect.map((rooms) => rooms[0]!));

  const readRoomsWithActiveAgents = (rows: ReadonlyArray<RoomRow>) =>
    attachActiveAgents(rows.map(roomFromRow));

  // 该 Agent 在本房间会话里提交的回复（派发回复或续跑回复）已在它的会话里，不再作为此前消息重发。
  // 它从别的会话（私聊里用工具）发到本房间的消息不在本房间会话里，照常带上。
  const isRoomSessionReply = (alias: string, agentId: string) => sql`(
    ${sql(alias)}.sender_kind = 'agent' AND ${sql(alias)}.sender_id = ${agentId}
    AND (COALESCE(starts_with(${sql(alias)}.client_msg_id, 'cont_'), false) OR COALESCE(starts_with(${sql(alias)}.client_msg_id, 'send_'), false)
      OR COALESCE(starts_with(${sql(alias)}.client_msg_id, 'run_'), false) OR EXISTS (
      SELECT 1 FROM hub_node_dispatches own_dispatch
      WHERE own_dispatch.id = ${sql(alias)}.client_msg_id
        AND own_dispatch.room_id = ${sql(alias)}.room_id AND own_dispatch.agent_id = ${agentId}
    ))
  )`;

  const wasAgentDispatchHandled = (alias: string, agentId: string) => sql`EXISTS (
    SELECT 1 FROM hub_node_dispatches handled
    WHERE handled.room_id = ${sql(alias)}.room_id AND handled.trigger_seq = ${sql(alias)}.seq
      AND handled.agent_id = ${agentId} AND handled.status = 'done'
  )`;

  const listDispatches = Effect.fn("HubStore.listDispatches")(function* (
    nodeId: string,
    replay: boolean,
    includeMemory: boolean,
  ) {
    const rows = yield* sql<{
      dispatchId: string;
      agentId: string;
      roomId: string;
      roomName: HubRoom["name"];
      roomKind: HubRoom["kind"];
      dmPairKey: string | null;
      assigneeAgentId: string | null;
      triggerSeq: bigint;
      relayDepth: number;
      lastReadSeq: bigint;
      senderName: string;
      senderAvatarUrl: string | null;
      triggerFromAgentOwner: boolean;
      ownerApproved: boolean;
      ownerTriggered: boolean;
      memoryRoomId: string | null;
      memoryContent: string | null;
      memoryVersion: number | null;
      memoryUpdatedAt: Date | null;
      memoryUpdatedBy: string | null;
      taskSourceRoomId: string | null;
      taskSourceSeq: bigint | null;
    }>`
      SELECT d.id AS dispatch_id, d.agent_id, d.room_id, r.name AS room_name, r.kind AS room_kind,
        r.dm_pair_key,
        CASE WHEN r.kind = 'task' AND r.assignee_agent_id = d.agent_id AND r.source_seq IS NOT NULL
          THEN r.parent_room_id END AS task_source_room_id,
        CASE WHEN r.kind = 'task' AND r.assignee_agent_id = d.agent_id AND r.parent_room_id IS NOT NULL
          THEN r.source_seq END AS task_source_seq,
        r.assignee_agent_id, d.trigger_seq, d.relay_depth, COALESCE(m.last_read_seq, 0) AS last_read_seq,
        COALESCE(u.name, ag.name, '') AS sender_name,
        COALESCE(u.avatar_url, ag.avatar_url) AS sender_avatar_url,
        COALESCE(
          (tm.sender_kind = 'user' AND tm.sender_id = target.owner_user_id)
            OR (
              tm.sender_kind = 'agent'
              AND ag.owner_user_id = target.owner_user_id
              AND NOT EXISTS (
                SELECT 1 FROM hub_agent_approvals ap
                WHERE ap.room_id = d.room_id
                  AND ap.request_seq = d.trigger_seq
                  AND ap.agent_id = d.agent_id
                  AND ap.kind = 'collaboration'
              )
            ),
          false
        ) AS trigger_from_agent_owner,
        (
          r.kind IN ('group', 'task')
          AND NOT COALESCE(
            (tm.sender_kind = 'user' AND tm.sender_id = target.owner_user_id)
              OR (
                tm.sender_kind = 'agent'
                AND ag.owner_user_id = target.owner_user_id
                AND NOT EXISTS (
                  SELECT 1 FROM hub_agent_approvals ap
                  WHERE ap.room_id = d.room_id
                    AND ap.request_seq = d.trigger_seq
                    AND ap.agent_id = d.agent_id
                    AND ap.kind = 'collaboration'
                )
              ),
            false
          )
          AND EXISTS (
            SELECT 1 FROM hub_agent_approvals ap
            WHERE ap.agent_id = d.agent_id
              AND ap.owner_user_id = target.owner_user_id
              AND ap.kind = 'collaboration'
              AND ap.status = 'approved'
              AND ap.revoked_at IS NULL
              AND (
                (ap.room_id = d.room_id AND ap.request_seq = d.trigger_seq)
                OR (
                  r.kind = 'task'
                  AND d.trigger_seq = 1
                  AND ap.task_room_id = d.room_id
                  AND ap.room_id = r.parent_room_id
                )
              )
          )
        ) AS owner_approved,
        COALESCE(tm.sender_kind = 'user' AND tm.sender_id = target.owner_user_id, false) AS owner_triggered,
        notebook.id AS memory_room_id,
        memory.content AS memory_content, memory.version AS memory_version,
        memory.updated_at AS memory_updated_at, memory.updated_by AS memory_updated_by
      FROM hub_node_dispatches d
      JOIN hub_rooms r ON r.id = d.room_id
      JOIN hub_nodes node ON node.id = d.node_id
      LEFT JOIN hub_room_members m ON m.room_id = d.room_id AND m.actor_kind = 'agent' AND m.actor_id = d.agent_id
      JOIN hub_agents target ON target.id = d.agent_id
      LEFT JOIN hub_rooms notebook ON notebook.id = COALESCE(r.parent_room_id, r.id)
        AND ${includeMemory} AND notebook.kind = 'group' AND notebook.dissolved_at IS NULL AND EXISTS (
          SELECT 1 FROM hub_effective_room_members gm
          WHERE gm.room_id = notebook.id AND gm.actor_kind = 'user' AND gm.actor_id = target.owner_user_id
        )
      LEFT JOIN hub_memories memory ON memory.scope_type = 'room' AND memory.scope_id = notebook.id
      LEFT JOIN hub_messages tm ON tm.room_id = d.room_id AND tm.seq = d.trigger_seq
      LEFT JOIN hub_users u ON tm.sender_kind = 'user' AND u.id = tm.sender_id
      LEFT JOIN hub_agents ag ON tm.sender_kind = 'agent' AND ag.id = tm.sender_id
      WHERE d.node_id = ${nodeId} AND (d.status = 'queued' OR (${replay} AND d.status = 'sent'))
        AND r.dissolved_at IS NULL AND (r.kind <> 'task' OR r.task_status = 'open')
        AND (
          (m.room_id IS NOT NULL AND d.trigger_seq >= m.visible_from_seq)
          OR (
            node.outreach_capability
            AND EXISTS (
              SELECT 1 FROM hub_outreaches o
              WHERE o.room_id = r.id
                AND o.agent_id = d.agent_id
                AND o.mode = 'custody'
                AND o.state IN ('active', 'closing')
            )
          )
        )
        -- 外派私聊对发起方只派给通过外派沙箱自检的节点；跨 Owner 被外派目标 Agent 与跨 Owner 直连私聊 Agent 走原生工作区沙箱，无需 macOS 外派沙箱自检。
        -- 注意直连 direct_dm 单独分流，不能被 node.outreach_capability 短路绕过 mentionable 与撤权校验。
        AND (
          r.kind <> 'dm_agent'
          OR (
            r.dm_pair_key LIKE ${DIRECT_AGENT_DM_PREFIX + "%"}
            AND target.mentionable
            AND EXISTS (
              SELECT 1 FROM hub_agent_approvals a
              WHERE a.room_id = r.id
                AND a.agent_id = d.agent_id
                AND a.kind = 'direct_dm'
                AND a.status = 'approved'
                AND a.revoked_at IS NULL
                AND (a.request_seq = d.trigger_seq OR a.scope = 'thread')
            )
          )
          OR (
            COALESCE(r.dm_pair_key, '') NOT LIKE ${DIRECT_AGENT_DM_PREFIX + "%"}
            AND (
              node.outreach_capability
              OR EXISTS (
                SELECT 1 FROM hub_outreaches o
                JOIN hub_agent_approvals a ON a.id = o.approval_id
                WHERE o.room_id = r.id
                  AND o.target_kind = 'agent'
                  AND o.target_agent_id = d.agent_id
                  AND o.state = 'active'
                  AND target.mentionable
                  AND a.status = 'approved'
                  AND a.revoked_at IS NULL
              )
            )
          )
        )
        -- 租借功能已下线，历史库中遗留的租借房间绝不派发给节点。
        AND r.lease_id IS NULL
      ORDER BY d.room_id, d.trigger_seq, d.agent_id
      -- 外派合并会挪动排队派发的触发点，先锁住再读，免得把挪动前的上下文发给节点。
      FOR UPDATE OF d
    `;
    // 批量预取托管状态与群/任务 Agent 成员，避免在持有 FOR UPDATE 行锁时执行 2N 次往返查询。
    const custodyCandidateRoomIds = [
      ...new Set(
        rows
          .filter((row) => row.roomKind === "dm_human" || row.roomKind === "group")
          .map((row) => row.roomId),
      ),
    ];
    const activeCustodyKeys =
      custodyCandidateRoomIds.length > 0
        ? yield* outreach.listActiveCustodyKeys(custodyCandidateRoomIds)
        : new Set<string>();
    const agentRoomIds = [
      ...new Set(
        rows
          .filter((row) => row.roomKind === "task" || row.roomKind === "group")
          .map((row) => row.roomId),
      ),
    ];
    const roomAgentsByRoom = new Map<
      string,
      Array<{ id: string; name: string; ownerUserId: string }>
    >();
    if (agentRoomIds.length > 0) {
      const agentMemberRows = yield* sql<{
        roomId: string;
        id: string;
        name: string;
        ownerUserId: string;
      }>`
        SELECT rm.room_id, a.id, a.name, a.owner_user_id
        FROM hub_room_members rm
        JOIN hub_agents a ON a.id = rm.actor_id
        WHERE rm.room_id = ANY(${agentRoomIds}::text[])
          AND rm.actor_kind = 'agent'
          AND a.removed_at IS NULL
        ORDER BY rm.room_id, a.id
      `;
      for (const row of agentMemberRows) {
        let list = roomAgentsByRoom.get(row.roomId);
        if (!list) {
          list = [];
          roomAgentsByRoom.set(row.roomId, list);
        }
        list.push({ id: row.id, name: row.name, ownerUserId: row.ownerUserId });
      }
    }
    const dispatches = yield* Effect.forEach(
      rows,
      ({
        dispatchId,
        agentId,
        roomId,
        roomName,
        roomKind,
        dmPairKey,
        assigneeAgentId,
        triggerSeq,
        relayDepth,
        lastReadSeq,
        senderName,
        senderAvatarUrl,
        triggerFromAgentOwner,
        ownerApproved,
        ownerTriggered,
        memoryRoomId,
        memoryContent,
        memoryVersion,
        memoryUpdatedAt,
        memoryUpdatedBy,
        taskSourceRoomId,
        taskSourceSeq,
      }) =>
        Effect.gen(function* () {
          const isDirectAgentDm = roomKind === "dm_agent" && isDirectAgentDmKey(dmPairKey);
          if (roomKind === "dm_agent" || roomKind === "dm_human" || roomKind === "group") {
            const context =
              (roomKind === "dm_agent" && !isDirectAgentDm) ||
              activeCustodyKeys.has(`${roomId}\0${agentId}`)
                ? yield* outreach.readDispatchOutreach(roomId, triggerSeq, agentId)
                : undefined;
            if (roomKind === "dm_agent" && !isDirectAgentDm && !context) return undefined;
            if (context) {
              const frame: DispatchInput = {
                type: "input.dispatch",
                dispatchId,
                agentId,
                assigneeAgentId,
                ...(senderName ? { senderName } : {}),
                ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
                roomName,
                roomKind,
                message: context.contextMessages.at(-1)!,
                contextMessages: [...context.contextMessages],
                triggerFromAgentOwner: false,
                outreach: context.outreach,
              };
              return frame;
            }
          }
          const rows = yield* sql<MessageRow & { senderDisplayName: string | null }>`
        SELECT m.*, COALESCE(u.name, a.name) AS sender_display_name
        FROM hub_messages m
        LEFT JOIN hub_users u ON m.sender_kind = 'user' AND u.id = m.sender_id
        LEFT JOIN hub_agents a ON m.sender_kind = 'agent' AND a.id = m.sender_id
        WHERE m.room_id = ${roomId}
          AND ((m.seq > ${lastReadSeq} AND m.seq < ${triggerSeq}
              AND NOT ${isRoomSessionReply("m", agentId)}
              AND NOT (${roomKind === "group" || roomKind === "task"} AND ${wasAgentDispatchHandled("m", agentId)})
              AND NOT (
                ${roomKind === "task" && assigneeAgentId === agentId}
                AND m.sender_kind = 'user'
                AND COALESCE(m.client_msg_id, '') ~ '^owner_[0-9a-f]{64}$'
                AND m.sender_id = (SELECT owner_user_id FROM hub_agents WHERE id = ${agentId})
              )
              AND NOT EXISTS (
                SELECT 1 FROM hub_agent_approvals ap
                WHERE ap.room_id = m.room_id
                  AND ap.request_seq = m.seq
                  AND ap.agent_id = ${agentId}
                  AND ap.kind <> 'invite'
                  AND (ap.status <> 'approved' OR ap.revoked_at IS NOT NULL)
              ))
            OR m.seq = ${triggerSeq})
        ORDER BY m.seq DESC LIMIT 20
      `;
          const contextSenderNames: Record<string, string> = {};
          for (const { senderId, senderDisplayName } of rows) {
            if (senderDisplayName) contextSenderNames[senderId] = senderDisplayName;
          }
          const contextMessages = rows
            .toReversed()
            .map(({ senderDisplayName: _name, ...row }) => messageFromRow(row));
          const taskAgents =
            roomKind === "task" || roomKind === "group"
              ? (roomAgentsByRoom.get(roomId) ?? [])
                  .toSorted((left, right) => {
                    const leftPrimary = left.id === (assigneeAgentId ?? "") ? 0 : 1;
                    const rightPrimary = right.id === (assigneeAgentId ?? "") ? 0 : 1;
                    return leftPrimary - rightPrimary;
                  })
                  .map((row) => ({
                    id: row.id,
                    name: row.name,
                    ownerUserId: row.ownerUserId,
                    role: (roomKind === "task" && row.id === assigneeAgentId
                      ? "primary"
                      : "collaborator") as "primary" | "collaborator",
                  }))
              : undefined;
          const relayMaxHops =
            roomKind === "group" ? HUB_GROUP_AGENT_RELAY_MAX_HOPS : HUB_TASK_AGENT_RELAY_MAX_HOPS;
          const frame: DispatchInput = {
            type: "input.dispatch",
            dispatchId,
            agentId,
            assigneeAgentId,
            ...(senderName ? { senderName } : {}),
            ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
            roomName,
            roomKind,
            message: contextMessages.at(-1)!,
            contextMessages,
            ...(Object.keys(contextSenderNames).length > 0 ? { contextSenderNames } : {}),
            ...(taskSourceRoomId !== null && taskSourceSeq !== null
              ? { taskSource: { roomId: taskSourceRoomId, seq: Number(taskSourceSeq) } }
              : {}),
            triggerFromAgentOwner,
            ...(ownerApproved ? { ownerApproved: true } : {}),
            ...(ownerTriggered ? { ownerTriggered } : {}),
            ...(taskAgents && taskAgents.length > 0
              ? {
                  taskAgents,
                  relayDepth,
                  relayMaxHops,
                }
              : {}),
            ...(memoryRoomId === null
              ? {}
              : {
                  roomMemory: {
                    roomId: memoryRoomId,
                    memory:
                      memoryVersion === null
                        ? EMPTY_CLUB_MEMORY
                        : {
                            content: memoryContent!,
                            version: memoryVersion,
                            updatedAt: memoryUpdatedAt?.toISOString() ?? null,
                            updatedBy: memoryUpdatedBy,
                          },
                  },
                }),
          };
          return frame;
        }),
    );
    return dispatches.filter((dispatch) => dispatch !== undefined);
  });

  const claimDispatches = Effect.fn("HubStore.claimDispatches")(function* (
    nodeId: string,
    connectionId: string,
    replay: boolean,
    includeMemory: boolean,
  ) {
    return yield* withNodeConnection(
      nodeId,
      connectionId,
      Effect.gen(function* () {
        const dispatches = yield* listDispatches(nodeId, replay, includeMemory);
        if (dispatches.length > 0) {
          yield* sql`
          UPDATE hub_node_dispatches SET status = 'sent'
          WHERE id = ANY(${dispatches.map(({ dispatchId }) => dispatchId)}::text[]) AND status = 'queued'
        `;
        }
        return dispatches;
      }),
    );
  });

  const ackDispatch = Effect.fn("HubStore.ackDispatch")(function* (
    nodeId: string,
    connectionId: string,
    dispatchId: string,
  ) {
    yield* withNodeConnection(
      nodeId,
      connectionId,
      sql`
        UPDATE hub_node_dispatches SET status = 'acked'
        WHERE id = ${dispatchId} AND node_id = ${nodeId} AND status IN ('queued', 'sent')
      `.pipe(Effect.asVoid),
    );
  });

  const isTaskSourceReaction = (
    roomId: string,
    seq: bigint | Statement.Fragment,
    agentId: string,
  ) => sql`EXISTS (
    SELECT 1 FROM hub_rooms
    WHERE kind = 'task' AND parent_room_id = ${roomId}
      AND source_seq = ${seq} AND assignee_agent_id = ${agentId}
  )`;

  const clearDispatchEyes = Effect.fn("HubStore.clearDispatchEyes")(function* (
    roomId: string,
    agentId: string,
    dispatchIds: ReadonlyArray<string>,
  ) {
    const removed = yield* sql<ReactionRow>`
      DELETE FROM hub_message_reactions
      WHERE room_id = ${roomId} AND actor_kind = 'agent' AND actor_id = ${agentId} AND emoji = '👀'
        AND message_seq IN (
          SELECT trigger_seq FROM hub_node_dispatches WHERE id = ANY(${dispatchIds}::text[])
        )
        AND NOT ${isTaskSourceReaction(roomId, sql`hub_message_reactions.message_seq`, agentId)}
      RETURNING ${reactionColumns}
    `;
    if (removed.length === 0) return;
    yield* sql`UPDATE hub_rooms SET meta_xid = pg_current_xact_id() WHERE id = ${roomId}`;
    for (const row of removed) {
      yield* sql.afterCommit(
        publishRoom(roomId, {
          type: "reaction.updated",
          reaction: { ...reactionFromRow(row), active: false },
        }).pipe(
          Effect.catch((error) => Effect.logWarning("Hub 派发状态广播失败", { roomId, error })),
        ),
      );
    }
  });

  const failDispatch = Effect.fn("HubStore.failDispatch")(
    function* (nodeId: string, connectionId: string, { dispatchId, agentId, roomId }: DispatchRef) {
      const { updated, outreachChange } = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lockNodeConnection(nodeId, connectionId);
          const updated = yield* sql<{ id: string }>`
            UPDATE hub_node_dispatches SET status = 'failed'
            WHERE id = ${dispatchId} AND node_id = ${nodeId} AND agent_id = ${agentId}
              AND room_id = ${roomId} AND status IN ('queued', 'sent', 'acked')
            RETURNING id
          `;
          if (updated.length > 0) yield* clearDispatchEyes(roomId, agentId, [dispatchId]);
          const outreachChange =
            updated.length > 0 ? yield* outreach.abortOnDispatchFailureInTx(roomId) : undefined;
          return { updated, outreachChange };
        }),
      );
      if (outreachChange) {
        yield* outreach.announceOutreach([outreachChange]).pipe(
          Effect.catch((error) =>
            Effect.logWarning("派发失败后广播外派收口失败", {
              roomId,
              dispatchId,
              error,
            }).pipe(Effect.as([])),
          ),
        );
      }
      return updated;
    },
    (effect, _nodeId, _connectionId, { roomId }) => roomWrites.withLock(roomId, effect),
  );

  // 外层 msg.commit 事务回滚后由网关单独调用：在独立事务中跨实例持久化累加失败次数，达到上限即熔断为 failed。
  const recordDispatchCommitError = Effect.fn("HubStore.recordDispatchCommitError")(function* (
    nodeId: string,
    { dispatchId, agentId, roomId }: DispatchRef,
    maxErrors = HUB_DISPATCH_MAX_COMMIT_ERRORS,
  ) {
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [updated] = yield* sql<{ commitErrorCount: number; status: string }>`
          UPDATE hub_node_dispatches
          SET commit_error_count = commit_error_count + 1,
              status = CASE WHEN commit_error_count + 1 >= ${maxErrors} THEN 'failed' ELSE status END
          WHERE id = ${dispatchId}
            AND node_id = ${nodeId}
            AND agent_id = ${agentId}
            AND room_id = ${roomId}
            AND status IN ('queued', 'sent', 'acked')
          RETURNING commit_error_count, status
        `;
        if (!updated) return undefined;
        return {
          commitErrorCount: updated.commitErrorCount,
          tripped: updated.status === "failed",
        };
      }),
    );
    if (result?.tripped) {
      yield* roomWrites
        .withLock(roomId, sql.withTransaction(clearDispatchEyes(roomId, agentId, [dispatchId])))
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("派发熔断后清理表情失败", { roomId, dispatchId, error }),
          ),
        );
      yield* outreach.abortOnDispatchFailure(roomId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("派发熔断后收口双 Agent 外派失败", {
            roomId,
            dispatchId,
            error,
          }).pipe(Effect.as([])),
        ),
      );
    }
    return result;
  });

  // 一轮流式输出每秒数帧，成员与派发校验按连接和轮次缓存数秒，省掉逐帧两次查库。
  // 换连接即换键；房间状态或成员变化（任一实例广播的 room.updated）立即作废该房间的缓存。
  const streamGrants = new Map<
    string,
    { roomId: string; expiresAt: number; triggerSeq: number | undefined }
  >();
  const revokeStreamGrants = (roomId: string) => {
    for (const [key, grant] of streamGrants) if (grant.roomId === roomId) streamGrants.delete(key);
  };
  const STREAM_GRANT_TTL_MS = 5_000;
  const STREAM_GRANT_LIMIT = 10_000;
  const streamDelta = Effect.fn("HubStore.streamDelta")(function* (
    nodeId: string,
    { dispatchId, ...frame }: Extract<HubNodeFrame, { type: "stream.delta" }>,
    connectionId: string,
  ) {
    const grantKey = [connectionId, frame.roomId, frame.agentId, frame.runId, dispatchId].join(
      "\n",
    );
    const now = yield* Clock.currentTimeMillis;
    const cached = streamGrants.get(grantKey);
    let triggerSeq = cached?.triggerSeq;
    if (!cached || cached.expiresAt <= now) {
      const [room] = yield* sql<{ kind: HubRoom["kind"]; taskStatus: HubRoom["taskStatus"] }>`
          SELECT r.kind, r.task_status FROM hub_rooms r
          JOIN hub_room_members m ON m.room_id = r.id AND m.actor_kind = 'agent'
          JOIN hub_agents a ON a.id = m.actor_id
          JOIN hub_nodes n ON n.id = a.node_id AND n.connection_id = ${connectionId}
          WHERE r.id = ${frame.roomId} AND r.dissolved_at IS NULL AND a.id = ${frame.agentId} AND a.node_id = ${nodeId}
        `;
      if (!room)
        return yield* new HubError({ code: "forbidden", message: "只有房间成员可以发消息" });
      if (room.kind === "task" && room.taskStatus !== "open") {
        return yield* new HubError({ code: "forbidden", message: "任务已结束" });
      }
      if (dispatchId !== undefined) {
        const [dispatch] = yield* sql<{ triggerSeq: bigint }>`
            SELECT trigger_seq FROM hub_node_dispatches WHERE id = ${dispatchId} AND node_id = ${nodeId}
              AND agent_id = ${frame.agentId} AND room_id = ${frame.roomId}
          `;
        if (!dispatch) return yield* new HubError({ code: "forbidden", message: "找不到派发记录" });
        if (room.kind === "group") triggerSeq = Number(dispatch.triggerSeq);
      }
      if (streamGrants.size >= STREAM_GRANT_LIMIT) {
        for (const [key, grant] of streamGrants) {
          if (grant.expiresAt <= now) streamGrants.delete(key);
        }
      }
      streamGrants.set(grantKey, {
        roomId: frame.roomId,
        triggerSeq,
        expiresAt: now + STREAM_GRANT_TTL_MS,
      });
    }
    if (frame.done) streamGrants.delete(grantKey);
    // 不占房间写锁：节点网关按节点串行处理帧，同一轮片段与其最终消息的先后顺序不变。
    // 所有实例（含本机）走同一条投递路径。
    yield* publishRoom(frame.roomId, triggerSeq === undefined ? frame : { ...frame, triggerSeq });
  });

  // 过滤已下线的历史租借房，避免旧数据在各端呈现为无法操作/无法关闭的僵尸任务；
  // 未声明 agentDm 的旧客户端同样过滤 dm_agent，避免解码失败。
  const joinedRooms = (userId: string, agentDm = true) => sql`
    SELECT e.room_id FROM hub_effective_room_members e
    WHERE e.actor_kind = 'user' AND e.actor_id = ${userId} AND NOT EXISTS (
      SELECT 1 FROM hub_rooms r
      WHERE r.id = e.room_id
        AND (r.lease_id IS NOT NULL ${agentDm ? sql`` : sql`OR r.kind = 'dm_agent'`})
    )
  `;

  const listRooms = Effect.fn("HubStore.listRooms")(function* (
    userId: string,
    { q = "", view = "joined", limit = 50, kind }: HubRoomListInput,
  ) {
    const callerIsReview = view === "public" ? yield* isUserInReviewSandbox(userId) : false;
    const scope =
      view === "public"
        ? sql`visibility = 'public' AND kind = 'group' AND dissolved_at IS NULL AND EXISTS (
            SELECT 1 FROM hub_users owner
            WHERE owner.id = hub_rooms.owner_user_id
              AND (owner.identity_key LIKE ${REVIEW_SUB_PREFIX + "%"}) = ${callerIsReview}
          )`
        : // HTTP 列表不知道客户端能力，dm_agent 只经声明 agentDm 的实时同步下发。
          sql`id IN (${joinedRooms(userId, false)})`;
    const rows = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms
      WHERE ${scope} AND ${kind === "group" ? sql`kind = 'group'` : sql`TRUE`} AND (${q} = '' OR strpos(lower(name), lower(${q})) > 0)
      ORDER BY updated_at DESC, id LIMIT ${limit}
    `;
    return { rooms: yield* readRoomsWithActiveAgents(rows) };
  });

  // 已结束任务房默认不订阅：大群累积上千个任务房后，每条连接逐个订阅会占满实例内存。
  // 这类房间有新消息或重新打开时再唤醒在线成员的订阅。
  const joinedSubscriptions = Effect.fn("HubStore.joinedSubscriptions")(function* (userId: string) {
    const rows = yield* sql<{ roomId: string; visibleFromSeq: bigint }>`
      SELECT joined.room_id, joined.visible_from_seq FROM hub_effective_room_members joined
      JOIN hub_rooms r ON r.id = joined.room_id
      WHERE joined.actor_kind = 'user' AND joined.actor_id = ${userId} AND r.lease_id IS NULL
      -- dm_agent 等客户端在 sync.hello 声明 agentDm 后再订阅。
      AND r.kind <> 'dm_agent' AND (r.kind <> 'task' OR r.task_status = 'open')
    `;
    return rows;
  });

  const joinedAgentDmRoomIds = Effect.fn("HubStore.joinedAgentDmRoomIds")(function* (
    userId: string,
  ) {
    const rows = yield* sql<{ roomId: string }>`
      SELECT joined.room_id FROM (${joinedRooms(userId)}) joined
      JOIN hub_rooms r ON r.id = joined.room_id
      WHERE r.kind = 'dm_agent'
    `;
    return rows.map(({ roomId }) => roomId);
  });

  const wakeDormantRoom = Effect.fn("HubStore.wakeDormantRoom")(function* (roomId: string) {
    if (!broker.hasSubscribers()) return;
    const members = yield* sql<{ actorId: string }>`
      SELECT actor_id FROM hub_effective_room_members WHERE room_id = ${roomId} AND actor_kind = 'user'
    `;
    for (const { actorId } of members) {
      if (broker.isUserConnected(actorId)) broker.wakeRoom(actorId, roomId);
    }
  });

  const historyFloor = (
    room: string | ReturnType<typeof sql>,
    actorId: string,
    kind = "user",
  ) => sql`(
    SELECT visible_from_seq FROM hub_effective_room_members access
    WHERE access.room_id = ${room} AND access.actor_kind = ${kind} AND access.actor_id = ${actorId}
  )`;

  const insertMember = (
    roomId: string,
    { actorKind, actorId }: HubAddMemberInput,
    initial = false,
  ) =>
    sql<MemberRow>`
      INSERT INTO hub_room_members (room_id, actor_kind, actor_id, visible_from_seq, last_read_seq, joined_at)
      SELECT id, ${actorKind}, ${actorId}, CASE WHEN kind = 'group' AND NOT ${initial} THEN last_seq + 1 ELSE 0 END,
        CASE WHEN kind = 'group' AND NOT ${initial} THEN last_seq ELSE 0 END, clock_timestamp()
      FROM hub_rooms WHERE id = ${roomId}
      ON CONFLICT DO NOTHING RETURNING ${memberColumns}
    `;

  const recordMembership = Effect.fn("HubStore.recordMembership")(function* (
    roomId: string,
    actor: HubAddMemberInput,
  ) {
    const [inserted] = yield* insertMember(roomId, actor);
    if (inserted) return { member: memberFromRow(inserted), added: true };
    const [existing] = yield* sql<MemberRow>`
      SELECT ${memberColumns} FROM hub_room_members
      WHERE room_id = ${roomId} AND actor_kind = ${actor.actorKind} AND actor_id = ${actor.actorId}
    `;
    return { member: memberFromRow(existing!), added: false };
  });

  const readRoomMembers = Effect.fn("HubStore.readRoomMembers")(function* (roomId: string) {
    const members = yield* sql<MemberRow>`
      SELECT ${memberColumns} FROM hub_effective_room_members WHERE room_id = ${roomId}
      ORDER BY actor_kind, actor_id
    `;
    // 外派私聊里同事看到的是「某某的代理」，Owner 不是成员，单独带上他的用户资料。
    const users = yield* sql<UserRow>`
      SELECT ${userColumns} FROM hub_users
      WHERE id = ANY(${members.filter((m) => m.actorKind === "user").map((m) => m.actorId)}::text[])
        OR id IN (SELECT owner_user_id FROM hub_rooms WHERE id = ${roomId} AND kind = 'dm_agent')
    `;
    const agents = yield* sql<AgentRow>`
      SELECT ${agentColumns} FROM hub_agents
      WHERE id = ANY(${members.filter((m) => m.actorKind === "agent").map((m) => m.actorId)}::text[])
    `;
    return {
      members: members.map(memberFromRow),
      actors: { users: users.map(userFromRow), agents: agents.map(agentFromRow) },
    };
  });

  const reactionColumns = sql`room_id, message_seq, actor_kind, actor_id, emoji, created_at`;
  const approvalColumns = sql`id, room_id, request_seq, requester_user_id, agent_id, owner_user_id,
    kind, status, decision_seq, task_room_id, scope, revoked_at, created_at`;

  const publishJoined = Effect.fn("HubStore.publishJoined")(function* (
    roomId: string,
    recipients: ReadonlyArray<string>,
  ) {
    if (recipients.length === 0) return;
    yield* sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL},
        json_build_object('type', 'joined', 'roomId', ${roomId}::text, 'userId', recipient)::text)
      FROM unnest(${[...new Set(recipients)]}::text[]) AS recipient
    `;
  });

  const readMessageActors = Effect.fn("HubStore.readMessageActors")(function* (
    messages: ReadonlyArray<Pick<HubMessage, "senderKind" | "senderId">>,
    known?: {
      readonly userIds?: ReadonlySet<string>;
      readonly agentIds?: ReadonlySet<string>;
    },
  ) {
    const userIds = [
      ...new Set(
        messages
          .filter(
            (message) => message.senderKind === "user" && !known?.userIds?.has(message.senderId),
          )
          .map((message) => message.senderId),
      ),
    ];
    const agentIds = [
      ...new Set(
        messages
          .filter(
            (message) => message.senderKind === "agent" && !known?.agentIds?.has(message.senderId),
          )
          .map((message) => message.senderId),
      ),
    ];
    const users =
      userIds.length === 0
        ? []
        : (yield* sql<UserRow>`
              SELECT ${userColumns} FROM hub_users WHERE id = ANY(${userIds}::text[])
            `).map(userFromRow);
    const agents =
      agentIds.length === 0
        ? []
        : (yield* sql<AgentRow>`
              SELECT ${agentColumns} FROM hub_agents WHERE id = ANY(${agentIds}::text[])
            `).map(agentFromRow);
    return { users, agents };
  });

  const readJoinedFrame = Effect.fn("HubStore.readJoinedFrame")(function* (
    userId: string,
    roomId: string,
  ) {
    const [roomRow] = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms
      WHERE id = ${roomId} AND id IN (${joinedRooms(userId)})
    `;
    if (!roomRow) return;
    const room = yield* readRoomWithActiveAgents(roomRow);
    const directory = yield* readRoomMembers(room.id);
    const rows = yield* sql<MessageRow>`
      SELECT * FROM hub_messages WHERE room_id = ${room.id} AND seq <= ${BigInt(room.lastSeq)} AND seq >= ${historyFloor(room.id, userId)}
      ORDER BY seq DESC LIMIT ${RECENT_MESSAGES}
    `;
    const messages = rows.toReversed().map(messageFromRow);
    const approvals = yield* hydrateApprovals(
      yield* sql<ApprovalRow>`
        SELECT ${approvalColumns} FROM hub_agent_approvals WHERE room_id = ${room.id} AND request_seq >= ${historyFloor(room.id, userId)}
      `,
    );
    const knownUserIds = new Set(directory.actors.users.map((user) => user.id));
    const knownAgentIds = new Set(directory.actors.agents.map((agent) => agent.id));
    const approvalActors: Array<Pick<HubMessage, "senderKind" | "senderId">> = [
      ...messages,
      ...(room.ownerUserId !== null
        ? [{ senderKind: "user" as const, senderId: room.ownerUserId }]
        : []),
      ...approvals.flatMap((approval) => [
        { senderKind: "user" as const, senderId: approval.requesterUserId },
        { senderKind: "user" as const, senderId: approval.ownerUserId },
        { senderKind: "agent" as const, senderId: approval.agentId },
      ]),
    ];
    const extraActors = yield* readMessageActors(approvalActors, {
      userIds: knownUserIds,
      agentIds: knownAgentIds,
    });
    return {
      type: "room.joined",
      room,
      members: directory.members,
      actors: {
        users: [...directory.actors.users, ...extraActors.users],
        agents: [...directory.actors.agents, ...extraActors.agents],
      },
      messages,
      reactions: (yield* sql<ReactionRow>`
        SELECT ${reactionColumns} FROM hub_message_reactions WHERE room_id = ${room.id} AND message_seq >= ${historyFloor(room.id, userId)}
      `).map(reactionFromRow),
      approvals,
    } as const;
  }, sql.withTransaction);

  const readRoomDirectory = Effect.fn("HubStore.readRoomDirectory")(function* (
    userId: string,
    roomId: string,
  ) {
    const callerIsReview = yield* isUserInReviewSandbox(userId);
    const [row] = yield* sql<RoomRow & { joined: boolean; requestId: string | null }>`
      SELECT ${roomColumns}, request_id, id IN (${joinedRooms(userId)}) AS joined FROM hub_rooms
      WHERE id = ${roomId} AND dissolved_at IS NULL AND (
        (visibility = 'public' AND EXISTS (
          SELECT 1 FROM hub_users owner
          WHERE owner.id = hub_rooms.owner_user_id
            AND (owner.identity_key LIKE ${REVIEW_SUB_PREFIX + "%"}) = ${callerIsReview}
        ))
        OR id IN (${joinedRooms(userId)})
      )
    `;
    if (!row) return yield* new HubError({ code: "not_found", message: "找不到房间" });
    const { joined, requestId, ...roomRow } = row;
    const room = yield* readRoomWithActiveAgents(roomRow);
    if (!joined) return { room, joined, members: [] };
    const { members, actors } = yield* readRoomMembers(roomId);
    const usersById = new Map(actors.users.map((user) => [user.id, user]));
    const agentsById = new Map(actors.agents.map((agent) => [agent.id, agent]));
    return {
      room,
      joined,
      ...(room.kind === "group" && room.ownerUserId === userId && requestId?.startsWith("group-")
        ? { localGroupRequestId: requestId }
        : {}),
      members: members.map((member) => ({
        ...member,
        actor: (member.actorKind === "user" ? usersById : agentsById).get(member.actorId) ?? null,
      })),
    };
  });

  const requireMemberActor = (userId: string, actor: HubAddMemberInput) =>
    actor.actorKind === "user"
      ? requireSameSandboxUser(userId, actor.actorId)
      : requireAgentOwner(userId, actor.actorId);

  const insertMessage = Effect.fn("HubStore.insertMessage")(function* ({
    roomId,
    sequence,
    senderKind,
    senderId,
    clientMsgId,
    body,
    msgType,
    replyToSeq,
    mentions,
    attachments,
  }: Pick<
    HubMessage,
    | "roomId"
    | "senderKind"
    | "senderId"
    | "clientMsgId"
    | "body"
    | "msgType"
    | "replyToSeq"
    | "mentions"
    | "attachments"
  > & { sequence: bigint }) {
    const reply = replyToSeq === null ? null : BigInt(replyToSeq);
    const [inserted] = yield* sql<MessageRow>`
      INSERT INTO hub_messages (room_id, seq, id, client_msg_id, sender_kind, sender_id, msg_type, body, reply_to_seq, mentions_json, attachments_json)
      SELECT ${roomId}, ${sequence}, ${NodeCrypto.randomUUID()}, ${clientMsgId}, ${senderKind}, ${senderId},
        ${msgType}, COALESCE(${sql.json(body)}, 'null'::jsonb), ${reply}, ${sql.json(mentions)}, ${attachments ? sql.json(attachments) : null}
      WHERE ${reply}::bigint IS NULL OR EXISTS (
        SELECT 1 FROM hub_messages WHERE room_id = ${roomId} AND seq = ${reply}
      )
      RETURNING *
    `;
    if (!inserted)
      return yield* new HubError({ code: "invalid_request", message: "找不到要回复的消息" });
    return messageFromRow(inserted);
  });

  const queueDispatches = Effect.fn("HubStore.queueDispatches")(function* (
    { id: roomId, assigneeAgentId, kind, taskStatus }: RoomRow,
    { seq, senderId, senderKind, mentions }: HubMessage,
  ) {
    if (senderKind !== "user" || (kind === "task" && taskStatus !== "open")) return;
    const agentIds = mentions
      .filter(({ actorKind }) => actorKind === "agent")
      .map(({ actorId }) => actorId);
    if (assigneeAgentId === null && agentIds.length === 0) return;
    yield* sql`
      INSERT INTO hub_node_dispatches (id, node_id, agent_id, room_id, trigger_seq, status)
      SELECT gen_random_uuid()::text, a.node_id, a.id, ${roomId}, ${BigInt(seq)}, 'queued'
      FROM hub_agents a
      JOIN hub_room_members m ON m.actor_kind = 'agent' AND m.actor_id = a.id AND m.room_id = ${roomId}
      WHERE a.removed_at IS NULL AND CASE WHEN ${assigneeAgentId}::text IS NOT NULL THEN a.id = ${assigneeAgentId}
        ELSE a.id = ANY(${agentIds}::text[]) AND (a.owner_user_id = ${senderId} OR a.mentionable) END
      ON CONFLICT (room_id, agent_id, trigger_seq) DO NOTHING
    `;
  });

  const queueAgentDispatch = Effect.fn("HubStore.queueAgentDispatch")(function* (
    roomId: string,
    agentId: string,
    triggerSeq: number,
    relay?: { readonly rootSeq: number; readonly depth: number },
  ) {
    const relayRootSeq = relay ? BigInt(relay.rootSeq) : BigInt(triggerSeq);
    const relayDepth = relay ? relay.depth : 0;
    const inserted = yield* sql<{ id: string }>`
      INSERT INTO hub_node_dispatches (
        id, node_id, agent_id, room_id, trigger_seq, status, relay_root_seq, relay_depth
      )
      SELECT gen_random_uuid()::text, a.node_id, a.id, ${roomId}, ${BigInt(triggerSeq)}, 'queued',
        ${relayRootSeq}, ${relayDepth}
      FROM hub_agents a
      JOIN hub_room_members m ON m.actor_kind = 'agent' AND m.actor_id = a.id AND m.room_id = ${roomId}
      WHERE a.id = ${agentId} AND a.removed_at IS NULL
      ON CONFLICT (room_id, agent_id, trigger_seq) DO NOTHING
      RETURNING id
    `;
    return inserted.length > 0;
  });

  const approvalNotice = (
    room: Pick<RoomRow, "id" | "name" | "kind">,
    agentName: string,
    requesterName: string,
    message: HubMessage,
    kind: HubAgentApprovalKind = "collaboration",
    directDmRoute?: { readonly environmentId: string; readonly threadId: string },
  ): PushNotice => {
    const summary = clubPushSummary(messageText(message.body));
    if (kind === "invite") {
      return {
        kind: "approval",
        title: room.name ?? "群聊",
        subtitle: "待确认 · 邀请 " + agentName + " 进群",
        body: clubPushSummary(
          requesterName + " 邀请「" + agentName + "」加入群聊「" + (room.name ?? "群聊") + "」",
        ),
        focusSeq: message.seq,
        roomId: room.id,
      };
    }
    if (kind === "direct_dm") {
      return {
        kind: "approval",
        title: requesterName,
        subtitle: "待审批 · 私聊 " + agentName,
        body: clubPushSummary(
          summary ? requesterName + "：" + summary : requesterName + " 申请私聊 " + agentName,
        ),
        ...(directDmRoute
          ? { environmentId: directDmRoute.environmentId, threadId: directDmRoute.threadId }
          : { focusSeq: message.seq, roomId: room.id }),
      };
    }
    return {
      kind: "approval",
      title: room.name ?? (room.kind === "task" ? "任务" : "群聊"),
      subtitle: "待审批 · @" + agentName,
      body: clubPushSummary(
        summary
          ? requesterName + "：" + summary
          : requesterName +
              (room.kind === "task" ? " 申请在任务中使用 " : " 申请在群聊中使用 ") +
              agentName,
      ),
      focusSeq: message.seq,
      roomId: room.id,
    };
  };

  // 群聊和任务只提醒被 @ 的真人成员，真人私聊提醒对方；发送者本人与同条消息已收到审批推送的人不重复提醒。
  const roomPrefsFromRow = (row: { roomId: string; muted: boolean; hiddenSeq: unknown }) =>
    ({
      roomId: row.roomId,
      muted: row.muted,
      hidden: row.hiddenSeq !== null,
    }) satisfies HubRoomPrefs;
  const notifyRoomPrefs = (roomId: string, userId: string) =>
    sql`
      SELECT pg_notify(${HUB_REALTIME_CHANNEL}, json_build_object(
        'type', 'prefs', 'roomId', ${roomId}::text, 'userId', ${userId}::text)::text)
    `.pipe(Effect.asVoid);

  const listRoomPrefs = Effect.fn("HubStore.listRoomPrefs")(function* (userId: string) {
    const rows = yield* sql<{ roomId: string; muted: boolean; hiddenSeq: unknown }>`
      SELECT room_id, muted, hidden_seq FROM hub_room_prefs
      WHERE user_id = ${userId} AND (muted OR hidden_seq IS NOT NULL)
    `;
    return rows.map(roomPrefsFromRow);
  });

  const setRoomPrefs = Effect.fn("HubStore.setRoomPrefs")(function* (
    userId: string,
    { roomId, muted, hidden }: HubSetRoomPrefsInput,
  ) {
    if (!(yield* isEffectiveRoomMember(userId, roomId))) {
      return yield* new HubError({ code: "forbidden", message: "只有房间成员可以设置该会话" });
    }
    const [row] = yield* sql<{ roomId: string; muted: boolean; hiddenSeq: unknown }>`
      INSERT INTO hub_room_prefs AS p (room_id, user_id, muted, hidden_seq)
      SELECT ${roomId}, ${userId}, ${muted ?? false},
        CASE WHEN ${hidden === true} THEN r.last_seq END
      FROM hub_rooms r WHERE r.id = ${roomId}
      ON CONFLICT (room_id, user_id) DO UPDATE SET
        muted = CASE WHEN ${muted === undefined} THEN p.muted ELSE EXCLUDED.muted END,
        hidden_seq = CASE WHEN ${hidden === undefined} THEN p.hidden_seq ELSE EXCLUDED.hidden_seq END,
        updated_at = now()
      RETURNING room_id, muted, hidden_seq
    `;
    yield* notifyRoomPrefs(roomId, userId);
    return roomPrefsFromRow(row!);
  });

  const deliverRoomPrefs = Effect.fn("HubStore.deliverRoomPrefs")(function* (
    notice: Extract<HubRealtimeNotice, { type: "prefs" }>,
  ) {
    const [row] = yield* sql<{ roomId: string; muted: boolean; hiddenSeq: unknown }>`
      SELECT room_id, muted, hidden_seq FROM hub_room_prefs
      WHERE room_id = ${notice.roomId} AND user_id = ${notice.userId}
    `;
    broker.publishUser(notice.userId, {
      type: "room.prefs.updated",
      prefs: row ? roomPrefsFromRow(row) : { roomId: notice.roomId, muted: false, hidden: false },
    });
  });

  // 移出列表的会话有新消息就回到列表；免打扰的只在 @ 到本人时回来。多端由 Hub 统一取消，状态一致。
  const unhideRoomForNewMessage = Effect.fn("HubStore.unhideRoomForNewMessage")(function* (
    message: HubMessage,
  ) {
    const mentioned = message.mentions
      .filter(({ actorKind }) => actorKind === "user")
      .map(({ actorId }) => actorId);
    const unhidden = yield* sql<{ userId: string }>`
      UPDATE hub_room_prefs SET hidden_seq = NULL, updated_at = now()
      WHERE room_id = ${message.roomId} AND hidden_seq IS NOT NULL
        AND (NOT muted OR user_id = ANY(${mentioned}::text[]))
      RETURNING user_id
    `;
    for (const { userId } of unhidden) yield* notifyRoomPrefs(message.roomId, userId);
  });

  const mentionPushes = Effect.fn("HubStore.mentionPushes")(function* (
    message: HubMessage,
    excludedUserIds: ReadonlySet<string>,
  ) {
    const userIds = [
      ...new Set(
        message.mentions
          .filter(({ actorKind, actorId }) => actorKind === "user" && !excludedUserIds.has(actorId))
          .map(({ actorId }) => actorId),
      ),
    ];
    const [room] = yield* sql<Pick<RoomRow, "name" | "kind">>`
      SELECT name, kind FROM hub_rooms
      WHERE id = ${message.roomId} AND kind IN ('group', 'task', 'dm_human', 'dm_agent')
    `;
    // Agent 外派私聊对同事就是一次普通私聊，按私聊推送。
    const direct = room?.kind === "dm_human" || room?.kind === "dm_agent";
    if (!room || (!direct && userIds.length === 0)) return [];
    // 私聊不需要 @：除发送者（Agent 代发时为其 Owner）外的成员都收到。
    const senderOwner =
      direct && message.senderKind === "agent"
        ? (yield* sql<{ ownerUserId: string }>`
            SELECT owner_user_id FROM hub_agents WHERE id = ${message.senderId}
          `)[0]?.ownerUserId
        : undefined;
    const recipients = direct
      ? yield* sql<{ actorId: string }>`
          SELECT DISTINCT actor_id FROM hub_effective_room_members m
          WHERE room_id = ${message.roomId} AND actor_kind = 'user'
            -- 免打扰的私聊不推送普通消息，@ 到本人时照常推送。
            AND NOT EXISTS (
              SELECT 1 FROM hub_room_prefs p
              WHERE p.room_id = m.room_id AND p.user_id = m.actor_id AND p.muted
                AND NOT (m.actor_id = ANY(${userIds}::text[]))
            )
            AND actor_id <> ALL(${[
              ...excludedUserIds,
              ...(message.senderKind === "user" ? [message.senderId] : []),
              ...(senderOwner ? [senderOwner] : []),
            ]}::text[])
        `
      : yield* sql<{ actorId: string }>`
          SELECT DISTINCT actor_id FROM hub_effective_room_members
          WHERE room_id = ${message.roomId} AND actor_kind = 'user'
            AND actor_id = ANY(${userIds}::text[])
        `;
    if (recipients.length === 0) return [];
    const [agent] =
      message.senderKind === "agent"
        ? yield* sql<{ name: string; avatarUrl: string | null }>`
            SELECT name, avatar_url FROM hub_agents WHERE id = ${message.senderId}
          `
        : [];
    const senderUser = message.senderKind === "user" ? yield* getUser(message.senderId) : undefined;
    const senderName = message.senderKind === "user" ? senderUser?.name : agent?.name;
    const senderAvatarUrl =
      message.senderKind === "user" ? senderUser?.avatarUrl : agent?.avatarUrl;
    const summary = clubPushSummary(messageText(message.body));
    if (direct) {
      const displayName = clubPushSummary(senderName ?? "", 80) || "私聊";
      const notice: PushNotice = {
        kind: "message",
        title: displayName,
        body: summary || "[消息]",
        sender: {
          id: `${message.senderKind}:${message.senderId}`,
          name: displayName,
          ...(senderAvatarUrl ? { avatarUrl: senderAvatarUrl } : {}),
        },
        focusSeq: message.seq,
        roomId: message.roomId,
      };
      return recipients.map(({ actorId }) => ({ userId: actorId, notice }));
    }
    const notice: PushNotice = {
      kind: "mention",
      title: room.name ?? (room.kind === "task" ? "任务" : "群聊"),
      subtitle: "有人@我",
      body: clubPushSummary(
        senderName ? senderName + "：" + (summary || "[消息]") : summary || "[消息]",
      ),
      focusSeq: message.seq,
      roomId: message.roomId,
    };
    return recipients.map(({ actorId }) => ({ userId: actorId, notice }));
  });

  // 发起人在任务线程内补充：未点名时沿用主责（Owner 或整条线程授权直接派发，否则申请审批）；
  // 点名协作者时只唤醒被 @ 的协作者：自己的直接派发，他人的查线程授权或发审批卡。
  type CollaborationAgent = Pick<AgentRow, "id" | "name" | "ownerUserId" | "mentionable">;
  /**
   * 跨 Owner 协作申请：Agent 开启协同时待 Owner 审批并推送提醒；关闭时直接记为已拒绝，
   * 申请人立即看到结果，不打扰 Owner。
   */
  const requestCollaboration = Effect.fn("HubStore.requestCollaboration")(function* (
    room: RoomRow,
    message: HubMessage,
    actorUserId: string,
    agent: CollaborationAgent,
    requesterName: string,
    taskRoomId: string | null,
    kind: HubAgentApprovalKind = "collaboration",
  ) {
    const [approval] = yield* sql<ApprovalRow>`
      INSERT INTO hub_agent_approvals (id, room_id, request_seq, requester_user_id, agent_id,
        owner_user_id, kind, task_room_id, status)
      VALUES (${NodeCrypto.randomUUID()}, ${room.id}, ${message.seq}, ${actorUserId}, ${agent.id},
        ${agent.ownerUserId}, ${kind}, ${taskRoomId}, ${agent.mentionable ? "pending" : "rejected"})
      RETURNING ${approvalColumns}
    `;
    const [hydrated] = yield* hydrateApprovals([approval!]);
    let directDmRoute: { readonly environmentId: string; readonly threadId: string } | undefined;
    if (kind === "direct_dm" && agent.mentionable) {
      const [agentNode] = yield* sql<{ nodeId: string }>`
        SELECT node_id FROM hub_agents WHERE id = ${agent.id}
      `;
      if (agentNode) {
        directDmRoute = { environmentId: agentNode.nodeId, threadId: agent.id };
      }
    }
    return {
      approval: hydrated!,
      push: agent.mentionable
        ? {
            userId: agent.ownerUserId,
            notice: approvalNotice(room, agent.name, requesterName, message, kind, directDmRoute),
          }
        : undefined,
    };
  });

  const relayAgentIds = (message: HubMessage, senderAgentId?: string) => [
    ...new Set(
      message.mentions
        .filter(({ actorKind, actorId }) => actorKind === "agent" && actorId !== senderAgentId)
        .map(({ actorId }) => actorId),
    ),
  ];

  const taskFollowUp = Effect.fn("HubStore.taskFollowUp")(function* (
    room: RoomRow,
    message: HubMessage,
    actorUserId: string,
    sourceAgentId?: string,
  ) {
    const approvals: HubAgentApproval[] = [];
    const approvalPushes: Array<{ userId: string; notice: PushNotice }> = [];
    const addedMembers: Array<{ member: HubRoomMember; agent: HubAgent }> = [];
    const result = { message, approvals, approvalPushes, addedMembers };
    if (room.taskStatus !== "open") return result;

    const mentionedAgentIds = relayAgentIds(message, sourceAgentId);
    if (mentionedAgentIds.length === 0) {
      if (sourceAgentId !== undefined) return result;
      if (room.assigneeAgentId === null) return result;
      const [agent] = yield* sql<CollaborationAgent>`
        SELECT id, name, owner_user_id, mentionable FROM hub_agents
        WHERE id = ${room.assigneeAgentId} AND removed_at IS NULL
      `;
      if (!agent) return result;
      const isTaskInitiatorPrimary = agent.ownerUserId === room.ownerUserId;
      const [grant] =
        agent.ownerUserId === actorUserId || isTaskInitiatorPrimary
          ? [true]
          : yield* sql`
              SELECT 1 FROM hub_agent_approvals
              WHERE task_room_id = ${room.id} AND agent_id = ${agent.id} AND status = 'approved'
                AND scope = 'thread' AND revoked_at IS NULL
              LIMIT 1
            `;
      if (grant) {
        yield* queueAgentDispatch(room.id, agent.id, message.seq);
        return result;
      }
      const { approval, push } = yield* requestCollaboration(
        room,
        message,
        actorUserId,
        agent,
        agent.mentionable ? (yield* getUser(actorUserId)).name : "",
        room.id,
      );
      approvals.push(approval);
      if (push) approvalPushes.push(push);
      return result;
    }

    const agents = yield* sql<CollaborationAgent>`
      SELECT DISTINCT a.id, a.name, a.owner_user_id, a.mentionable FROM hub_agents a
      WHERE a.id = ANY(${mentionedAgentIds}::text[])
        AND a.removed_at IS NULL
        AND (
          a.owner_user_id = ${actorUserId}
          OR a.id = ${room.assigneeAgentId}
          OR EXISTS (
            SELECT 1 FROM hub_room_members m
            WHERE m.actor_kind = 'agent' AND m.actor_id = a.id
              AND (m.room_id = ${room.id} OR m.room_id = ${room.parentRoomId})
          )
        )
      ORDER BY a.id
    `;
    const requesterName = agents.some((agent) => agent.ownerUserId !== actorUserId)
      ? (yield* getUser(actorUserId)).name
      : "";
    for (const agent of agents) {
      const [grant] =
        agent.ownerUserId === actorUserId
          ? [true]
          : yield* sql`
              SELECT 1 FROM hub_agent_approvals
              WHERE task_room_id = ${room.id} AND agent_id = ${agent.id} AND status = 'approved'
                AND scope = 'thread' AND revoked_at IS NULL
              LIMIT 1
            `;
      if (grant) {
        const [inserted] = yield* insertMember(room.id, { actorKind: "agent", actorId: agent.id });
        if (inserted) {
          const [profile] = yield* sql<AgentRow>`
            SELECT ${agentColumns} FROM hub_agents WHERE id = ${agent.id}
          `;
          if (profile) {
            addedMembers.push({ member: memberFromRow(inserted), agent: agentFromRow(profile) });
          }
        }
        yield* queueAgentDispatch(room.id, agent.id, message.seq);
      } else {
        const { approval, push } = yield* requestCollaboration(
          room,
          message,
          actorUserId,
          agent,
          requesterName,
          room.id,
        );
        approvals.push(approval);
        if (push) approvalPushes.push(push);
      }
    }
    return result;
  });

  /**
   * 群任务内多方 Agent 受控互调：仅当 Agent 回复显式声明 agentRelay 且任务处于进行中（非租赁）时触发。
   * 强制校验跨 Owner 授权边界、同链总跳数上限、单 Agent 唤醒上限；超限时记录系统收敛提示并停机。
   */
  const taskAgentRelay = Effect.fn("HubStore.taskAgentRelay")(function* (
    room: RoomRow,
    message: HubMessage,
    senderAgentId: string,
    sourceRelay: { readonly rootSeq: number | null; readonly depth: number } | undefined,
  ) {
    const approvals: HubAgentApproval[] = [];
    const approvalPushes: Array<{ userId: string; notice: PushNotice }> = [];
    const addedMembers: Array<{ member: HubRoomMember; agent: HubAgent }> = [];
    const empty = { approvals, approvalPushes, addedMembers };
    if (room.kind !== "task" || room.taskStatus !== "open" || room.leaseId !== null) return empty;
    const targetIds = relayAgentIds(message, senderAgentId);
    if (targetIds.length === 0) return empty;

    const [senderAgent] = yield* sql<Pick<AgentRow, "id" | "name" | "ownerUserId">>`
      SELECT id, name, owner_user_id FROM hub_agents
      WHERE id = ${senderAgentId} AND removed_at IS NULL
    `;
    if (!senderAgent) return empty;

    const [senderInTask] = yield* sql`
      SELECT 1 FROM hub_room_members m
      WHERE m.room_id = ${room.id} AND m.actor_kind = 'agent' AND m.actor_id = ${senderAgentId}
        AND (
          ${room.parentRoomId}::text IS NULL
          OR EXISTS (
            SELECT 1 FROM hub_room_members pm
            WHERE pm.room_id = ${room.parentRoomId}
              AND pm.actor_kind = 'agent'
              AND pm.actor_id = m.actor_id
          )
        )
    `;
    if (!senderInTask) return empty;

    // 仅主责 Agent、发起人/主责方自有 Agent、正在回复合法已消费派发的 Agent、
    // 或持有本任务房未撤回 thread 授权的协办 Agent 可发起互调，
    // 防止仅获 once 授权或已撤权的外部 Agent 借无 dispatchId 的续跑帧持续轰炸审批与派发。
    const assigneeOwnerUserId =
      room.assigneeAgentId !== null
        ? ((yield* sql<{ ownerUserId: string }>`
              SELECT owner_user_id FROM hub_agents
              WHERE id = ${room.assigneeAgentId} AND removed_at IS NULL
            `)[0]?.ownerUserId ?? null)
        : null;
    const senderAuthorized =
      senderAgentId === room.assigneeAgentId ||
      senderAgent.ownerUserId === room.ownerUserId ||
      (assigneeOwnerUserId !== null && senderAgent.ownerUserId === assigneeOwnerUserId) ||
      sourceRelay !== undefined ||
      (yield* sql`
        SELECT 1 FROM hub_agent_approvals ap
        WHERE ap.task_room_id = ${room.id} AND ap.agent_id = ${senderAgentId}
          AND ap.status = 'approved' AND ap.scope = 'thread' AND ap.revoked_at IS NULL
        LIMIT 1
      `).length > 0;
    if (!senderAuthorized) return empty;

    const targets = yield* sql<CollaborationAgent>`
      SELECT DISTINCT a.id, a.name, a.owner_user_id, a.mentionable FROM hub_agents a
      WHERE a.id = ANY(${targetIds}::text[])
        AND a.removed_at IS NULL
        AND (
          a.id = ${room.assigneeAgentId}
          OR EXISTS (
            SELECT 1 FROM hub_room_members m
            WHERE m.actor_kind = 'agent' AND m.actor_id = a.id
              AND (m.room_id = ${room.id} OR m.room_id = ${room.parentRoomId})
          )
        )
      ORDER BY a.id
    `;
    if (targets.length === 0) return empty;

    // 锚定最近一条人类消息作为本轮互调链根，人类再次发言自动重置配额。
    let relayRootSeq = sourceRelay?.rootSeq ?? null;
    if (relayRootSeq === null) {
      const [latestUser] = yield* sql<{ seq: bigint }>`
        SELECT seq FROM hub_messages
        WHERE room_id = ${room.id} AND sender_kind = 'user' AND seq < ${BigInt(message.seq)}
        ORDER BY seq DESC LIMIT 1
      `;
      relayRootSeq = latestUser ? Number(latestUser.seq) : 0;
    }
    const nextDepth = (sourceRelay?.depth ?? 0) + 1;

    const existingRelayCounts = yield* sql<{ agentId: string; count: number }>`
      SELECT agent_id, COUNT(*)::int AS count
      FROM hub_node_dispatches
      WHERE room_id = ${room.id} AND relay_root_seq = ${BigInt(relayRootSeq)} AND relay_depth > 0
      GROUP BY agent_id
    `;
    // 同步统计同根链上由 Agent 发起的审批请求，避免走审批分支绕过轮次上限无限刷审批与推送。
    const existingApprovalCounts = yield* sql<{
      agentId: string;
      count: number;
      hasPending: boolean;
    }>`
      SELECT ap.agent_id,
        COUNT(*)::int AS count,
        BOOL_OR(ap.status = 'pending') AS has_pending
      FROM hub_agent_approvals ap
      JOIN hub_messages req ON req.room_id = ap.room_id AND req.seq = ap.request_seq
      WHERE ap.room_id = ${room.id} AND ap.task_room_id = ${room.id}
        AND ap.request_seq > ${BigInt(relayRootSeq)}
        AND req.sender_kind = 'agent'
      GROUP BY ap.agent_id
    `;
    let totalRelays = 0;
    const wakesByAgent = new Map<string, number>();
    const pendingApprovalAgentIds = new Set<string>();
    for (const row of existingRelayCounts) {
      totalRelays += row.count;
      wakesByAgent.set(row.agentId, (wakesByAgent.get(row.agentId) ?? 0) + row.count);
    }
    for (const row of existingApprovalCounts) {
      totalRelays += row.count;
      wakesByAgent.set(row.agentId, (wakesByAgent.get(row.agentId) ?? 0) + row.count);
      if (row.hasPending) pendingApprovalAgentIds.add(row.agentId);
    }

    let hitLimit = false;
    let requesterName: string | undefined;
    for (const target of targets) {
      const targetWakes = wakesByAgent.get(target.id) ?? 0;
      if (
        nextDepth > HUB_TASK_AGENT_RELAY_MAX_HOPS ||
        totalRelays >= HUB_TASK_AGENT_RELAY_MAX_HOPS ||
        targetWakes >= HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES
      ) {
        hitLimit = true;
        continue;
      }

      const isSameOwner = target.ownerUserId === senderAgent.ownerUserId;
      const isTaskInitiatorPrimary =
        target.id === room.assigneeAgentId && target.ownerUserId === room.ownerUserId;
      const [threadGrant] =
        isSameOwner || isTaskInitiatorPrimary
          ? [true]
          : yield* sql`
              SELECT 1 FROM hub_agent_approvals
              WHERE task_room_id = ${room.id} AND agent_id = ${target.id}
                AND status = 'approved' AND scope = 'thread' AND revoked_at IS NULL
              LIMIT 1
            `;

      if (threadGrant) {
        const [inserted] = yield* insertMember(room.id, { actorKind: "agent", actorId: target.id });
        if (inserted) {
          const [profile] = yield* sql<AgentRow>`
            SELECT ${agentColumns} FROM hub_agents WHERE id = ${target.id}
          `;
          if (profile) {
            addedMembers.push({ member: memberFromRow(inserted), agent: agentFromRow(profile) });
          }
        }
        const queued = yield* queueAgentDispatch(room.id, target.id, message.seq, {
          rootSeq: relayRootSeq,
          depth: nextDepth,
        });
        if (queued) {
          totalRelays += 1;
          wakesByAgent.set(target.id, targetWakes + 1);
        }
      } else {
        // 同根链对该目标已有待审批请求时去重，避免重复生成审批卡与推送。
        if (pendingApprovalAgentIds.has(target.id)) continue;
        if (requesterName === undefined) {
          requesterName = (yield* getUser(senderAgent.ownerUserId)).name;
        }
        const { approval, push } = yield* requestCollaboration(
          room,
          message,
          senderAgent.ownerUserId,
          target,
          requesterName,
          room.id,
        );
        approvals.push(approval);
        if (push) approvalPushes.push(push);
        totalRelays += 1;
        wakesByAgent.set(target.id, targetWakes + 1);
        if (approval.status === "pending") pendingApprovalAgentIds.add(target.id);
      }
    }

    if (hitLimit) {
      yield* appendMessage({
        roomId: room.id,
        senderKind: "system",
        senderId: "system",
        clientMsgId: `relay-limit-${message.seq}`,
        msgType: "text",
        body: {
          text: `多方 Agent 自动协作已达本轮上限（最多 ${HUB_TASK_AGENT_RELAY_MAX_HOPS} 轮互调），已自动暂停流转；请群成员确认或发送新消息继续。`,
          systemKind: "agent_relay_limit",
          relayRootSeq,
          maxHops: HUB_TASK_AGENT_RELAY_MAX_HOPS,
        },
        replyToSeq: message.seq,
        mentions: [],
      });
    }

    return { approvals, approvalPushes, addedMembers };
  });

  /**
   * 群聊内 Agent 单轮互调：仅在人类触发后的首跳（depth === 0）放行最多 1 轮直接对话。
   * 同 Owner 直接派发（depth=1），跨 Owner 走对方 Owner 审批卡；多轮讨论由 Agent 建群任务承接。
   */
  const groupAgentRelay = Effect.fn("HubStore.groupAgentRelay")(function* (
    room: RoomRow,
    message: HubMessage,
    senderAgentId: string,
    sourceRelay: { readonly rootSeq: number | null; readonly depth: number } | undefined,
  ) {
    const approvals: HubAgentApproval[] = [];
    const approvalPushes: Array<{ userId: string; notice: PushNotice }> = [];
    const empty = { approvals, approvalPushes };
    if (room.kind !== "group" || room.leaseId !== null) return empty;
    // 严格限制单轮：仅接受人类触发后的首次派发（depth === 0），第 1 跳回复不再继续互调。
    if (sourceRelay === undefined || sourceRelay.depth >= HUB_GROUP_AGENT_RELAY_MAX_HOPS) {
      return empty;
    }
    const targetIds = relayAgentIds(message, senderAgentId);
    if (targetIds.length === 0) return empty;

    const [senderAgent] = yield* sql<Pick<AgentRow, "id" | "name" | "ownerUserId">>`
      SELECT a.id, a.name, a.owner_user_id FROM hub_agents a
      JOIN hub_room_members m ON m.room_id = ${room.id} AND m.actor_kind = 'agent' AND m.actor_id = a.id
      WHERE a.id = ${senderAgentId} AND a.removed_at IS NULL
    `;
    if (!senderAgent) return empty;

    const targets = yield* sql<CollaborationAgent>`
      SELECT DISTINCT a.id, a.name, a.owner_user_id, a.mentionable FROM hub_agents a
      JOIN hub_room_members m ON m.room_id = ${room.id} AND m.actor_kind = 'agent' AND m.actor_id = a.id
      WHERE a.id = ANY(${targetIds}::text[]) AND a.removed_at IS NULL
      ORDER BY a.id
    `;
    if (targets.length === 0) return empty;

    const relayRootSeq = sourceRelay.rootSeq ?? message.seq;
    // 同 Owner 的 Agent 互调仅当根触发消息本身来自该 Owner 真人时直接放行；
    // 若由外部同事触发，再借 Agent A 点名同 Owner 的 Agent B，必须按外部协作审批与 mentionable 边界处理。
    const [rootSender] =
      sourceRelay.rootSeq !== null
        ? yield* sql<{ senderKind: string; senderId: string }>`
            SELECT sender_kind, sender_id FROM hub_messages
            WHERE room_id = ${room.id} AND seq = ${BigInt(sourceRelay.rootSeq)}
          `
        : [];
    const rootIsSameOwnerHuman =
      rootSender !== undefined &&
      rootSender.senderKind === "user" &&
      rootSender.senderId === senderAgent.ownerUserId;
    const requesterUserId =
      rootSender !== undefined && rootSender.senderKind === "user"
        ? rootSender.senderId
        : senderAgent.ownerUserId;
    const needsApproval = targets.some(
      (target) => target.ownerUserId !== senderAgent.ownerUserId || !rootIsSameOwnerHuman,
    );
    const requesterName = needsApproval ? (yield* getUser(requesterUserId)).name : "";
    for (const target of targets) {
      if (target.ownerUserId === senderAgent.ownerUserId && rootIsSameOwnerHuman) {
        yield* queueAgentDispatch(room.id, target.id, message.seq, {
          rootSeq: relayRootSeq,
          depth: HUB_GROUP_AGENT_RELAY_MAX_HOPS,
        });
      } else {
        const { approval, push } = yield* requestCollaboration(
          room,
          message,
          requesterUserId,
          target,
          requesterName,
          null,
        );
        approvals.push(approval);
        if (push) approvalPushes.push(push);
      }
    }
    return { approvals, approvalPushes };
  });

  const rejectOutreachOwner = Effect.fn("HubStore.rejectOutreachOwner")(function* (
    roomId: string,
    userId: string,
  ) {
    const [owned] = yield* sql`
      SELECT 1 FROM hub_rooms r
      JOIN hub_room_members m ON m.room_id = r.id AND m.actor_kind = 'agent'
      JOIN hub_agents a ON a.id = m.actor_id
      WHERE r.id = ${roomId} AND r.kind = 'dm_agent' AND a.owner_user_id = ${userId}
    `;
    if (owned) return yield* new HubError({ code: "forbidden", message: OUTREACH_OWNER_SILENT });
  });

  const lockRoomMember = Effect.fn("HubStore.lockRoomMember")(function* (
    roomId: string,
    actor: HubAddMemberInput,
    nodeId?: string,
  ) {
    const [room] = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms r
      WHERE r.id = ${roomId} AND r.dissolved_at IS NULL
      FOR NO KEY UPDATE OF r
    `;
    const [member] = room
      ? yield* sql`
      SELECT 1 FROM hub_effective_room_members m WHERE m.room_id = ${roomId}
        AND m.actor_kind = ${actor.actorKind} AND m.actor_id = ${actor.actorId}
        AND (${nodeId ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM hub_agents WHERE id = ${actor.actorId} AND node_id = ${nodeId ?? null}
        ))
    `
      : [];
    if (!room || !member)
      return yield* new HubError({ code: "forbidden", message: "只有房间成员可以执行此操作" });
    return room;
  });

  const appendMessage = Effect.fn("HubStore.appendMessage")(function* (
    input: Omit<Parameters<typeof insertMessage>[0], "sequence">,
  ) {
    const [updated] = yield* sql<{ lastSeq: bigint }>`
      UPDATE hub_rooms SET last_seq = last_seq + 1, updated_at = clock_timestamp()
      WHERE id = ${input.roomId} RETURNING last_seq
    `;
    return yield* insertMessage({ ...input, sequence: updated!.lastSeq });
  });

  const readMessage = Effect.fn("HubStore.readMessage")(function* (roomId: string, seq: number) {
    const [row] = yield* sql<MessageRow>`
      SELECT * FROM hub_messages WHERE room_id = ${roomId} AND seq = ${BigInt(seq)}
    `;
    return row ? messageFromRow(row) : undefined;
  });

  /** 群任务当前状态，发给负责 Agent 所在节点；租赁任务不进节点的常规会话，不同步。 */
  const readTaskStatusFrames = Effect.fn("HubStore.readTaskStatusFrames")(function* (
    filter: { readonly roomId: string } | { readonly nodeId: string },
  ) {
    const rows = yield* sql<{
      roomId: string;
      agentId: string;
      nodeId: string;
      taskStatus: NonNullable<HubRoom["taskStatus"]>;
    }>`
      SELECT r.id AS room_id, r.assignee_agent_id AS agent_id, a.node_id, r.task_status
      FROM hub_rooms r JOIN hub_agents a ON a.id = r.assignee_agent_id
      WHERE r.kind = 'task' AND r.task_status IS NOT NULL AND r.lease_id IS NULL
        AND r.dissolved_at IS NULL AND a.removed_at IS NULL AND ${
          "roomId" in filter
            ? sql`r.id = ${filter.roomId}`
            : // 重连只补最近有变化的任务，节点按本机现状幂等处理。
              sql`a.node_id = ${filter.nodeId} AND r.updated_at > now() - interval '3 days'`
        }
      ORDER BY r.updated_at DESC
      LIMIT 200
    `;
    return rows.map(({ nodeId, roomId, agentId, taskStatus }) => ({
      nodeId,
      frame: {
        type: "task.status",
        roomId,
        agentId,
        taskStatus,
      } satisfies Extract<HubNodeServerFrame, { type: "task.status" }>,
    }));
  });

  const readTaskPrimaryForward = Effect.fn("HubStore.readTaskPrimaryForward")(function* (
    roomId: string,
    seq: number,
  ) {
    const [row] = yield* sql<
      MessageRow & {
        targetNodeId: string | null;
        assigneeAgentId: string | null;
        senderDisplayName: string | null;
        senderAvatarUrl: string | null;
      }
    >`
      SELECT m.*,
        assignee.node_id AS target_node_id,
        r.assignee_agent_id,
        COALESCE(sender_agent.name, sender_user.name, '') AS sender_display_name,
        COALESCE(sender_agent.avatar_url, sender_user.avatar_url) AS sender_avatar_url
      FROM hub_rooms r
      JOIN hub_messages m ON m.room_id = r.id AND m.seq = ${BigInt(seq)}
      JOIN hub_agents assignee ON assignee.id = r.assignee_agent_id
      LEFT JOIN hub_agents sender_agent ON m.sender_kind = 'agent' AND sender_agent.id = m.sender_id
      LEFT JOIN hub_users sender_user ON m.sender_kind = 'user' AND sender_user.id = m.sender_id
      WHERE r.id = ${roomId} AND r.kind = 'task' AND r.assignee_agent_id IS NOT NULL
        AND m.sender_kind IN ('agent', 'user')
        AND NOT EXISTS (
          SELECT 1 FROM hub_node_dispatches d
          WHERE d.room_id = r.id AND d.agent_id = r.assignee_agent_id AND d.trigger_seq = m.seq
        )
        AND (
          (
            m.sender_kind = 'agent'
            AND m.sender_id <> r.assignee_agent_id
            AND NOT EXISTS (
              SELECT 1 FROM hub_agent_approvals ap
              WHERE ap.room_id = r.id AND ap.request_seq = m.seq AND ap.agent_id = r.assignee_agent_id
            )
          )
          OR (
            m.sender_kind = 'user'
            AND m.sender_id <> assignee.owner_user_id
            AND NOT EXISTS (
              SELECT 1 FROM hub_agent_approvals ap
              WHERE ap.room_id = r.id AND ap.decision_seq = m.seq
            )
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(m.mentions_json) elem
              WHERE elem->>'actorKind' = 'agent' AND elem->>'actorId' <> r.assignee_agent_id
            )
          )
        )
    `;
    if (!row || !row.targetNodeId || !row.assigneeAgentId) return null;
    const { targetNodeId, assigneeAgentId, senderDisplayName, senderAvatarUrl, ...msgRow } = row;
    return {
      nodeId: targetNodeId,
      frame: {
        type: "room.message",
        roomId,
        assigneeAgentId,
        message: messageFromRow(msgRow),
        senderName: senderDisplayName || row.senderId,
        senderAvatarUrl,
      } satisfies Extract<HubNodeServerFrame, { type: "room.message" }>,
    };
  });

  const listRecentPrimaryTaskMessages = Effect.fn("HubStore.listRecentPrimaryTaskMessages")(
    function* (nodeId: string) {
      const rows = yield* sql<
        MessageRow & {
          assigneeAgentId: string;
          senderDisplayName: string | null;
          senderAvatarUrl: string | null;
        }
      >`
        WITH open_tasks AS (
          SELECT r.id AS room_id, r.assignee_agent_id, assignee.owner_user_id AS assignee_owner_id
          FROM hub_rooms r
          JOIN hub_agents assignee ON assignee.id = r.assignee_agent_id
          WHERE r.kind = 'task' AND r.task_status = 'open' AND assignee.node_id = ${nodeId}
        )
        SELECT recent.*
        FROM open_tasks t
        CROSS JOIN LATERAL (
          SELECT m.*,
            t.assignee_agent_id,
            COALESCE(sender_agent.name, sender_user.name, '') AS sender_display_name,
            COALESCE(sender_agent.avatar_url, sender_user.avatar_url) AS sender_avatar_url
          FROM hub_messages m
          LEFT JOIN hub_agents sender_agent ON m.sender_kind = 'agent' AND sender_agent.id = m.sender_id
          LEFT JOIN hub_users sender_user ON m.sender_kind = 'user' AND sender_user.id = m.sender_id
          WHERE m.room_id = t.room_id
            AND m.sender_kind IN ('agent', 'user')
            AND NOT EXISTS (
              SELECT 1 FROM hub_node_dispatches d
              WHERE d.room_id = m.room_id AND d.agent_id = t.assignee_agent_id AND d.trigger_seq = m.seq
            )
            AND (
              (
                m.sender_kind = 'agent'
                AND m.sender_id <> t.assignee_agent_id
                AND NOT EXISTS (
                  SELECT 1 FROM hub_agent_approvals ap
                  WHERE ap.room_id = m.room_id AND ap.request_seq = m.seq AND ap.agent_id = t.assignee_agent_id
                )
              )
              OR (
                m.sender_kind = 'user'
                AND m.sender_id <> t.assignee_owner_id
                AND m.mentions_json <> '[]'::jsonb
                AND NOT EXISTS (
                  SELECT 1 FROM hub_agent_approvals ap
                  WHERE ap.room_id = m.room_id AND ap.decision_seq = m.seq
                )
                AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(m.mentions_json) elem
                  WHERE elem->>'actorKind' = 'agent' AND elem->>'actorId' <> t.assignee_agent_id
                )
              )
            )
          ORDER BY m.seq DESC
          LIMIT 20
        ) recent
        ORDER BY recent.room_id, recent.seq ASC
      `;
      return rows.map((row) => {
        const { assigneeAgentId, senderDisplayName, senderAvatarUrl, ...msgRow } = row;
        return {
          type: "room.message",
          roomId: row.roomId,
          assigneeAgentId,
          message: messageFromRow(msgRow),
          senderName: senderDisplayName || row.senderId,
          senderAvatarUrl,
        } satisfies Extract<HubNodeServerFrame, { type: "room.message" }>;
      });
    },
  );

  const deliverRealtime = Effect.fn("HubStore.deliverRealtime")(function* (
    notice: Extract<HubRealtimeNotice, { type: "message" | "joined" }>,
  ) {
    const { roomId } = notice;
    if (notice.type === "message") {
      if (notice.dormant) yield* wakeDormantRoom(roomId);
      if (!broker.hasRoomSubscriber(roomId)) return;
      const message = yield* readMessage(roomId, notice.seq);
      if (message) {
        const messageActors =
          message.senderKind === "agent" ? yield* readMessageActors([message]) : undefined;
        broker.publish(roomId, {
          type: "msg.new",
          message,
          ...(messageActors && (messageActors.users.length > 0 || messageActors.agents.length > 0)
            ? { actors: messageActors }
            : {}),
        });
      }
      return;
    }
    if (!broker.hasUserSubscriber(notice.userId)) return;
    const frame = yield* readJoinedFrame(notice.userId, roomId);
    if (frame) broker.publishUser(notice.userId, frame);
  });

  const resolveMessageOwnerUserId = Effect.fn("HubStore.resolveMessageOwnerUserId")(function* (
    message: Pick<HubMessage, "senderKind" | "senderId">,
  ) {
    if (message.senderKind === "user") return message.senderId;
    if (message.senderKind !== "agent") return null;
    const [agent] = yield* sql<{ ownerUserId: string }>`
      SELECT owner_user_id FROM hub_agents WHERE id = ${message.senderId}
    `;
    return agent?.ownerUserId ?? null;
  });

  /** 任务高权限管理方：发起方（任务 Owner）与负责 Agent 的 Owner；拥有验收、废弃、重开、回告权限。 */
  const isTaskParty = Effect.fn("HubStore.isTaskParty")(function* (
    room: Pick<RoomRow, "ownerUserId" | "assigneeAgentId">,
    userId: string,
  ) {
    if (room.ownerUserId === userId) return true;
    if (room.assigneeAgentId === null) return false;
    const [assignee] = yield* sql`
      SELECT 1 FROM hub_agents
      WHERE id = ${room.assigneeAgentId} AND owner_user_id = ${userId} AND removed_at IS NULL
    `;
    return assignee !== undefined;
  });

  /**
   * 群任务协办方 Owner：名下有活跃 Agent 持有本任务房未撤回的 `thread` 级协办授权且仍在父群中的群成员。
   * 仅「仅本次（once）」授权或已撤回授权不授予任务内发言权；且协办方始终不具备验收、废弃、重开或回告等高权限。
   */
  const isTaskCollaboratorOwner = Effect.fn("HubStore.isTaskCollaboratorOwner")(function* (
    room: Pick<RoomRow, "id" | "parentRoomId" | "taskStatus" | "leaseId">,
    userId: string,
  ) {
    if (room.leaseId !== null || room.taskStatus !== "open") return false;
    const [collaborator] = yield* sql`
      SELECT 1
      FROM hub_room_members m
      JOIN hub_agents a ON a.id = m.actor_id
      WHERE m.room_id = ${room.id} AND m.actor_kind = 'agent'
        AND a.owner_user_id = ${userId} AND a.removed_at IS NULL
        AND EXISTS (
          SELECT 1 FROM hub_agent_approvals ap
          WHERE ap.task_room_id = ${room.id}
            AND ap.agent_id = a.id
            AND ap.status = 'approved'
            AND ap.scope = 'thread'
            AND ap.revoked_at IS NULL
        )
        AND (
          ${room.parentRoomId}::text IS NULL
          OR EXISTS (
            SELECT 1 FROM hub_room_members pm
            WHERE pm.room_id = ${room.parentRoomId}
              AND pm.actor_kind = 'agent'
              AND pm.actor_id = a.id
          )
        )
      LIMIT 1
    `;
    return collaborator !== undefined;
  });

  // 任务来源消息的表情由 Hub 统一维护：进行中 👀，验收完成 👌，废弃只撤 👀。
  const syncTaskSourceReaction = Effect.fn("HubStore.syncTaskSourceReaction")(function* (
    room: Pick<RoomRow, "parentRoomId" | "sourceSeq" | "assigneeAgentId" | "taskStatus">,
  ) {
    if (room.parentRoomId === null || room.sourceSeq === null || room.assigneeAgentId === null)
      return;
    const actor = { actorKind: "agent" as const, actorId: room.assigneeAgentId };
    const target = { roomId: room.parentRoomId, messageSeq: Number(room.sourceSeq) };
    const changes =
      room.taskStatus === "open"
        ? [
            { emoji: "👀", active: true },
            { emoji: "👌", active: false },
          ]
        : room.taskStatus === "done"
          ? [
              { emoji: "👀", active: false },
              { emoji: "👌", active: true },
            ]
          : [{ emoji: "👀", active: false }];
    for (const change of changes) {
      const [existing] = yield* sql`
        SELECT 1 FROM hub_message_reactions WHERE room_id = ${target.roomId}
          AND message_seq = ${BigInt(target.messageSeq)} AND actor_kind = 'agent'
          AND actor_id = ${actor.actorId} AND emoji = ${change.emoji}
      `;
      if ((existing !== undefined) === change.active) continue;
      const reaction = yield* applyReaction({ ...target, ...change }, actor);
      yield* sql.afterCommit(
        publishRoom(reaction.roomId, { type: "reaction.updated", reaction }).pipe(
          Effect.catch((error) => Effect.logWarning("Hub 表情变化广播失败", { error })),
        ),
      );
    }
  });

  const taskSeed = Effect.fn("HubStore.taskSeed")(function* (
    room: RoomRow,
    text: string,
    source?: HubMessage,
    clientMsgId: string | null = null,
  ) {
    const agentId = room.assigneeAgentId!;
    yield* insertMember(room.id, { actorKind: "agent", actorId: agentId });
    const origin =
      !source || source.replyToSeq === null
        ? undefined
        : yield* readMessage(source.roomId, source.replyToSeq);
    const originSenderId = origin ? yield* resolveMessageOwnerUserId(origin) : null;
    const message = yield* insertMessage({
      roomId: room.id,
      sequence: room.lastSeq,
      senderKind: "user",
      senderId: room.ownerUserId,
      clientMsgId,
      // 种子正文由调用方组好（正文 + 来源引用，原文只留一份）；这里只记录来源元数据。
      body: {
        text,
        ...(source
          ? {
              source: {
                roomId: source.roomId,
                seq: source.seq,
                ...(origin ? { originSeq: origin.seq, originSenderId } : {}),
              },
            }
          : {}),
      },
      msgType: "text",
      replyToSeq: null,
      mentions: [],
    });
    yield* queueDispatches(room, message);
    let assignedTaskKey: string | null = null;
    let assignedGroupTaskSeq: bigint | null = null;
    if (room.parentRoomId !== null) {
      const [parentRow] = yield* sql<{
        taskKey: string | null;
        name: string | null;
        nextTaskSeq: bigint;
      }>`
        UPDATE hub_rooms
        SET next_task_seq = next_task_seq + 1
        WHERE id = ${room.parentRoomId}
        RETURNING task_key, name, next_task_seq
      `;
      if (parentRow) {
        assignedGroupTaskSeq = parentRow.nextTaskSeq;
        if (parentRow.taskKey) {
          assignedTaskKey = parentRow.taskKey;
        } else {
          assignedTaskKey = yield* allocateUniqueGroupTaskKey(parentRow.name);
          yield* sql`UPDATE hub_rooms SET task_key = ${assignedTaskKey} WHERE id = ${room.parentRoomId}`;
        }
      }
    }
    const [numbered] = yield* sql<RoomRow>`
      UPDATE hub_rooms
      SET task_number = nextval('hub_task_number_seq'),
        task_key = ${assignedTaskKey},
        group_task_seq = ${assignedGroupTaskSeq}
      WHERE id = ${room.id}
      RETURNING ${roomColumns}
    `;
    yield* syncTaskSourceReaction(numbered!);
    const audience = yield* sql<{ actorId: string }>`
      SELECT actor_id FROM hub_effective_room_members WHERE room_id = ${room.id} AND actor_kind = 'user'
    `;
    return {
      room: yield* readRoomWithActiveAgents(numbered!),
      audience: audience.map(({ actorId }) => actorId),
    };
  });

  /**
   * 「转为任务」（选中消息的 taskRequest、回告卡待处理项的 followUp）是明确的建任务请求：Hub 直接建任务，
   * 不先在群会话跑一轮让 Agent 调工具。选中消息的任务挂到该消息下并以其原文作正文；待处理项的任务挂到
   * 请求本身（回告卡据此关联），以卡上该项原文作正文。负责 Agent 的首轮在任务房执行。
   */
  const taskFromGroupRequest = Effect.fn("HubStore.taskFromGroupRequest")(function* (
    request: HubMessage,
    agent: Pick<AgentRow, "id" | "name" | "ownerUserId">,
    ownerUserId: string,
  ) {
    const body = request.body as Record<string, unknown>;
    let anchor: Pick<HubMessage, "seq" | "body"> | undefined;
    let anchorOwnerId: string | null = null;
    let sourceSeq = request.seq;
    if (isTaskRequest(request)) {
      const origin = yield* readMessage(request.roomId, request.replyToSeq!);
      if (!origin)
        return yield* new HubError({ code: "invalid_request", message: "转为任务的来源无效" });
      anchor = origin;
      anchorOwnerId = yield* resolveMessageOwnerUserId(origin);
      sourceSeq = origin.seq;
    } else {
      const followUp = body.followUp as { cardSeq: number; index: number };
      const [card] = yield* sql<{ item: string | null }>`
        SELECT body->'recap'->'remaining'->>${followUp.index}::int AS item
        FROM hub_messages WHERE room_id = ${request.roomId} AND seq = ${BigInt(followUp.cardSeq)}
      `;
      anchor = { seq: followUp.cardSeq, body: { text: card?.item ?? messageText(request.body) } };
    }
    const text = taskSeedText(undefined, anchor, anchorOwnerId, agent.ownerUserId);
    const [room] = yield* sql<RoomRow>`
      INSERT INTO hub_rooms (id, kind, visibility, name, parent_room_id, source_seq, owner_user_id,
        assignee_agent_id, task_status, last_seq)
      VALUES (${NodeCrypto.randomUUID()}, 'task', 'private',
        ${messageText(anchor.body).trim().split("\n", 1)[0]?.slice(0, 128) || agent.name},
        ${request.roomId}, ${BigInt(sourceSeq)}, ${ownerUserId}, ${agent.id}, 'open', 1)
      RETURNING ${roomColumns}
    `;
    return yield* taskSeed(room!, text, request);
  });

  const applyReaction = Effect.fn("HubStore.applyReaction")(function* (
    { roomId, messageSeq, emoji, active }: HubToggleReactionInput,
    { actorKind, actorId }: HubAddMemberInput,
  ): Effect.fn.Return<HubToggleReactionResult, HubError | SqlError> {
    const [message] = yield* sql`
      SELECT 1 FROM hub_messages WHERE room_id = ${roomId} AND seq = ${BigInt(messageSeq)}
    `;
    if (!message) return yield* new HubError({ code: "not_found", message: "找不到消息" });
    const key = sql`room_id = ${roomId} AND message_seq = ${BigInt(messageSeq)}
      AND actor_kind = ${actorKind} AND actor_id = ${actorId} AND emoji = ${emoji}`;
    const [existing] = yield* sql<ReactionRow>`
      SELECT ${reactionColumns} FROM hub_message_reactions WHERE ${key}
    `;
    const next = active ?? !existing;
    if (next === Boolean(existing)) {
      return {
        roomId,
        messageSeq,
        actorKind,
        actorId,
        emoji,
        active: next,
        createdAt: existing?.createdAt.toISOString() ?? null,
      };
    }
    if (next) {
      const [created] = yield* sql<ReactionRow>`
        INSERT INTO hub_message_reactions (room_id, message_seq, actor_kind, actor_id, emoji)
        VALUES (${roomId}, ${BigInt(messageSeq)}, ${actorKind}, ${actorId}, ${emoji})
        RETURNING ${reactionColumns}
      `;
      yield* sql`UPDATE hub_rooms SET meta_xid = pg_current_xact_id() WHERE id = ${roomId}`;
      return { ...reactionFromRow(created!), active: true };
    }
    yield* sql`DELETE FROM hub_message_reactions WHERE ${key}`;
    yield* sql`UPDATE hub_rooms SET meta_xid = pg_current_xact_id() WHERE id = ${roomId}`;
    return { ...reactionFromRow(existing!), active: false };
  });

  const toggleReaction = Effect.fn("HubStore.toggleReaction")(
    function* (
      input: HubToggleReactionInput,
      actor: HubAddMemberInput,
      nodeId?: string,
      // 节点收尾一帧完成撤 👀、加 👌，省掉一次加锁和事务；先撤后加，广播顺序与两帧时一致。
      clear?: string,
      connectionId?: string,
    ) {
      const toggleOne = Effect.fn("HubStore.toggleOneReaction")(function* (
        change: HubToggleReactionInput,
      ) {
        // 任务来源消息的 👀/👌 归 Hub 按任务状态维护，节点按回复轮次的切换不再生效。
        if (nodeId !== undefined && (change.emoji === "👀" || change.emoji === "👌")) {
          const [source] = yield* sql`
            SELECT 1 WHERE ${isTaskSourceReaction(change.roomId, BigInt(change.messageSeq), actor.actorId)}
          `;
          if (source) {
            const [existing] = yield* sql<ReactionRow>`
              SELECT ${reactionColumns} FROM hub_message_reactions
              WHERE room_id = ${change.roomId} AND message_seq = ${BigInt(change.messageSeq)}
                AND actor_kind = ${actor.actorKind} AND actor_id = ${actor.actorId}
                AND emoji = ${change.emoji}
            `;
            return {
              changed: false,
              reaction: {
                ...change,
                ...actor,
                active: existing !== undefined,
                createdAt: existing?.createdAt.toISOString() ?? null,
              } satisfies HubToggleReactionResult,
            };
          }
        }
        return { reaction: yield* applyReaction(change, actor), changed: true };
      });
      const results = yield* sql.withTransaction(
        Effect.gen(function* () {
          if (nodeId !== undefined && connectionId !== undefined) {
            yield* lockNodeConnection(nodeId, connectionId);
          }
          yield* lockRoomMember(input.roomId, actor, nodeId);
          const [visible] =
            yield* sql`SELECT 1 WHERE ${BigInt(input.messageSeq)} >= ${historyFloor(input.roomId, actor.actorId, actor.actorKind)}`;
          if (!visible) return yield* new HubError({ code: "not_found", message: "找不到消息" });
          const cleared =
            clear === undefined || clear === input.emoji
              ? []
              : [
                  yield* toggleOne({
                    roomId: input.roomId,
                    messageSeq: input.messageSeq,
                    emoji: clear,
                    active: false,
                  }),
                ];
          return [
            ...cleared,
            yield* toggleOne({
              roomId: input.roomId,
              messageSeq: input.messageSeq,
              emoji: input.emoji,
              ...(input.active === undefined ? {} : { active: input.active }),
            }),
          ];
        }),
      );
      for (const { reaction, changed } of results) {
        if (!changed) continue;
        yield* publishRoom(input.roomId, { type: "reaction.updated", reaction }).pipe(
          Effect.catch((error) => Effect.logWarning("Hub 表情变化广播失败", { error })),
        );
      }
      return results.at(-1)!.reaction;
    },
    (effect, { roomId }) => roomWrites.withLock(roomId, effect),
  );

  const publishMembership = Effect.fn("HubStore.publishMembership")(function* (
    room: HubRoom,
    changes: ReadonlyArray<{ member: HubRoomMember; profile: HubUser | HubAgent }>,
  ) {
    if (changes.length === 0) return;
    const members = changes.map(({ member }) => member);
    const users = changes.flatMap(({ profile }) => ("nodeId" in profile ? [] : [profile]));
    const agents = changes.flatMap(({ profile }) => ("nodeId" in profile ? [profile] : []));
    yield* publishRoom(room.id, { type: "room.updated", room, members, actors: { users, agents } });
    if (users.length === 0) return;
    const recipients = users.map(({ id }) => id);
    yield* publishJoined(room.id, recipients);
  });

  const publishCreatedRoom = (roomId: string, recipients: ReadonlyArray<string>) =>
    roomWrites.withLock(roomId, publishJoined(roomId, recipients));

  const createRoom = Effect.fn("HubStore.createRoom")(
    function* (userId: string, input: HubCreateRoomInput) {
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          if (input.kind === "dm_human") {
            if (input.peerUserId === userId) {
              return yield* new HubError({
                code: "invalid_request",
                message: "请选择另一位用户发起私聊",
              });
            }
            yield* requireSameSandboxUser(userId, input.peerUserId);
            const pair = [userId, input.peerUserId].sort().join(":");
            const [room] = yield* sql<RoomRow>`
          INSERT INTO hub_rooms (id, kind, visibility, owner_user_id, dm_pair_key)
          VALUES (${NodeCrypto.randomUUID()}, 'dm_human', 'private', ${userId}, ${pair})
          ON CONFLICT (dm_pair_key) DO UPDATE SET dm_pair_key = EXCLUDED.dm_pair_key
          RETURNING ${roomColumns}
        `;
            const members = yield* sql<MemberRow>`
          INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
          VALUES (${room!.id}, 'user', ${userId}), (${room!.id}, 'user', ${input.peerUserId})
          ON CONFLICT DO NOTHING RETURNING ${memberColumns}
        `;
            return { room: roomFromRow(room!), members };
          }
          if (input.kind === "dm_agent") {
            const [agent] = yield* sql<AgentRow>`
              SELECT ${agentColumns} FROM hub_agents
              WHERE id = ${input.agentId} AND removed_at IS NULL
            `;
            if (!agent) {
              return yield* new HubError({ code: "not_found", message: "找不到该 Agent" });
            }
            if (agent.ownerUserId === userId) {
              return yield* new HubError({
                code: "invalid_request",
                message: "自己的 Agent 请直接在私聊中对话",
              });
            }
            yield* requireSameSandboxUser(userId, agent.ownerUserId);
            const [blocked] = yield* sql`
              SELECT 1 FROM hub_outreach_blocks
              WHERE user_id = ${userId} AND agent_id = ${agent.id}
            `;
            if (blocked) {
              return yield* new HubError({
                code: "forbidden",
                message: "已屏蔽该 Agent，解除屏蔽后才能私聊",
              });
            }
            if (!agent.mentionable) {
              return yield* new HubError({
                code: "forbidden",
                message: "该 Agent 未开放跨 Owner 协同",
              });
            }
            const pairKey = `${DIRECT_AGENT_DM_PREFIX}${agent.id}:${userId}`;
            const [room] = yield* sql<RoomRow>`
              INSERT INTO hub_rooms (id, kind, visibility, owner_user_id, dm_pair_key)
              VALUES (${NodeCrypto.randomUUID()}, 'dm_agent', 'private', ${agent.ownerUserId}, ${pairKey})
              ON CONFLICT (dm_pair_key) DO UPDATE SET dm_pair_key = EXCLUDED.dm_pair_key
              RETURNING ${roomColumns}
            `;
            const members = yield* sql<MemberRow>`
              INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
              VALUES (${room!.id}, 'user', ${userId}), (${room!.id}, 'agent', ${agent.id})
              ON CONFLICT DO NOTHING RETURNING ${memberColumns}
            `;
            return { room: roomFromRow(room!), members };
          }

          const task = input.kind === "task" ? input : null;
          const requestId = input.requestId ?? null;
          const recovering = input.kind === "group" && input.localGroup === true;
          if (recovering && !requestId?.startsWith("group-"))
            return yield* new HubError({ code: "invalid_request", message: "缺少原群编号" });
          const actors =
            input.kind === "group"
              ? (input.members ?? []).toSorted(
                  (a, b) =>
                    a.actorKind.localeCompare(b.actorKind) || a.actorId.localeCompare(b.actorId),
                )
              : [];
          const payload =
            requestId === null ? null : encodeJson(task ?? { ...input, members: actors });
          let sourceMessage: HubMessage | undefined;
          let grant: ApprovalRow | undefined;
          let sourceSeq = task?.sourceSeq;
          if (task)
            yield* lockRoomMember(task.parentRoomId, { actorKind: "user", actorId: userId });
          if (task && sourceSeq !== undefined) {
            // Owner 的「已同意」确认消息不是任务来源，改锚到被同意的原请求。
            const [confirmed] = yield* sql<{ requestSeq: bigint }>`
              SELECT request_seq FROM hub_agent_approvals
              WHERE room_id = ${task.parentRoomId} AND decision_seq = ${sourceSeq}
              ORDER BY request_seq LIMIT 1
            `;
            if (confirmed) sourceSeq = Number(confirmed.requestSeq);
            sourceMessage = yield* readMessage(task.parentRoomId, sourceSeq);
            if (!sourceMessage)
              return yield* new HubError({
                code: "invalid_request",
                message: "找不到群内引用的消息",
              });
            [grant] = yield* sql<ApprovalRow>`
              SELECT ${approvalColumns} FROM hub_agent_approvals
              WHERE room_id = ${task.parentRoomId} AND request_seq = ${sourceSeq}
                AND agent_id = ${task.assigneeAgentId} AND owner_user_id = ${userId}
                AND status = 'approved' AND revoked_at IS NULL
              FOR UPDATE
            `;
            if (task.onBehalfOfSource && !grant) {
              const requester = yield* resolveMessageOwnerUserId(sourceMessage);
              if (requester !== userId)
                return yield* new HubError({
                  code: "forbidden",
                  message: "该请求未获 Agent Owner 授权，不能代发起人建任务",
                });
            }
            if (grant?.taskRoomId) {
              const [existing] = yield* sql<RoomRow>`
                SELECT ${roomColumns} FROM hub_rooms WHERE id = ${grant.taskRoomId} AND id IN (${joinedRooms(userId)})
              `;
              if (!existing)
                return yield* new HubError({ code: "not_found", message: "找不到任务" });
              return { room: yield* readRoomWithActiveAgents(existing), members: [] };
            }
          }
          // 授权与发起人按「转为任务」请求本身校验；任务挂到请求所回复的选中消息下，种子引用该消息。
          let anchorMessage = sourceMessage;
          if (sourceMessage && isTaskRequest(sourceMessage)) {
            sourceSeq = sourceMessage.replyToSeq!;
            anchorMessage = (yield* readMessage(task!.parentRoomId, sourceSeq)) ?? sourceMessage;
          }
          const anchorOwnerId = anchorMessage
            ? yield* resolveMessageOwnerUserId(anchorMessage)
            : null;
          if (task && sourceSeq !== undefined) {
            const [visible] =
              yield* sql`SELECT 1 WHERE ${BigInt(sourceSeq)} >= ${historyFloor(task.parentRoomId, userId)}`;
            if (!visible)
              return yield* new HubError({
                code: "invalid_request",
                message: "找不到群内引用的消息",
              });
          }
          const ownerUserId = grant?.requesterUserId ?? userId;
          const groupTaskKey =
            input.kind === "group" ? yield* allocateUniqueGroupTaskKey(input.name) : null;
          const [room] = yield* sql<RoomRow>`
        INSERT INTO hub_rooms (id, kind, visibility, name, description, parent_room_id, owner_user_id,
          assignee_agent_id, task_key, task_status, last_seq, request_id, request_payload, source_seq)
        SELECT ${NodeCrypto.randomUUID()}, ${input.kind}, ${input.kind === "group" ? input.visibility : "private"},
          ${input.name}, ${input.description ?? null}, ${task?.parentRoomId ?? null}, ${ownerUserId},
          ${task?.assigneeAgentId ?? null}, ${groupTaskKey}, ${task ? "open" : null}, ${task ? 1 : 0}, ${requestId}, ${payload}, ${sourceSeq ?? null}::bigint
        WHERE ${task === null} OR EXISTS (
          SELECT 1 FROM hub_rooms p
          JOIN hub_effective_room_members m ON m.room_id = p.id AND m.actor_kind = 'agent'
          JOIN hub_agents a ON a.id = m.actor_id
          WHERE p.id = ${task?.parentRoomId ?? null} AND p.kind = 'group'
            AND p.id IN (${joinedRooms(userId)})
            AND a.id = ${task?.assigneeAgentId ?? null}
            AND a.owner_user_id = ${userId}
            AND a.removed_at IS NULL
        )
        ON CONFLICT (owner_user_id, request_id) DO NOTHING
        RETURNING ${roomColumns}
      `;
          if (!room) {
            const [existing] = yield* sql<RoomRow & { requestPayload: string }>`
            SELECT ${roomColumns}, request_payload FROM hub_rooms
            WHERE owner_user_id = ${ownerUserId} AND request_id = ${requestId}
          `;
            if (!existing)
              return yield* new HubError({
                code: "forbidden",
                message: "只有群成员可给群内可指派的 Agent 创建任务",
              });
            if (recovering && input.kind === "group" && existing.kind === "group") {
              const active = yield* lockRoomMember(existing.id, {
                actorKind: "user",
                actorId: userId,
              });
              if (active.visibility !== input.visibility)
                return yield* new HubError({
                  code: "conflict",
                  message: "请按已创建群的公开范围重试，关联后可在群资料中修改",
                });

              const added = [];
              for (const actor of actors) {
                const profile = yield* requireMemberActor(userId, actor);
                const result = yield* recordMembership(active.id, actor);
                if (result.added) added.push({ member: result.member, profile });
              }
              const current = yield* readRoomWithActiveAgents(active);
              yield* publishMembership(current, added);
              return { room: current, members: [] };
            }
            if (existing.requestPayload !== payload)
              return yield* new HubError({
                code: "conflict",
                message: "请求编号已用于其他建房操作",
              });
            const { requestPayload: _, ...existingRoom } = existing;
            return { room: yield* readRoomWithActiveAgents(existingRoom), members: [] };
          }
          if (task) {
            const { room: numbered, audience } = yield* taskSeed(
              room,
              taskSeedText(
                task.body ?? (anchorMessage ? undefined : task.description || task.name),
                anchorMessage,
                anchorOwnerId,
                userId,
              ),
              sourceMessage,
              requestId,
            );
            const [linked] = grant
              ? yield* sql<ApprovalRow>`
                  UPDATE hub_agent_approvals SET task_room_id = ${room.id}
                  WHERE id = ${grant.id} RETURNING ${approvalColumns}
                `
              : [];
            return {
              room: numbered,
              members: [],
              taskAudience: audience,
              linkedApproval: linked ? approvalFromRow(linked) : undefined,
            };
          }
          const members = [
            ...(yield* insertMember(room.id, { actorKind: "user", actorId: userId }, true)),
          ];
          for (const actor of actors) {
            yield* requireMemberActor(userId, actor);
            members.push(...(yield* insertMember(room.id, actor, true)));
          }
          return { room: roomFromRow(room), members };
        }),
      );
      const recipients = result.members.filter((member) => member.actorKind === "user");
      if (recipients.length > 0) {
        yield* publishCreatedRoom(
          result.room.id,
          recipients.map(({ actorId }) => actorId),
        );
      }
      if (result.taskAudience) {
        yield* publishCreatedRoom(result.room.id, result.taskAudience);
      }
      if (result.linkedApproval) {
        yield* publishRoom(result.linkedApproval.roomId, {
          type: "approval.updated",
          approval: result.linkedApproval,
        });
      }
      return { room: result.room };
    },
    (effect, _userId, input) =>
      input.kind === "task" ? roomWrites.withLock(input.parentRoomId, effect) : effect,
  );

  const lockActiveGroup = Effect.fn("HubStore.lockActiveGroup")(function* (
    roomId: string,
    missingCode: "not_found" | "forbidden" = "not_found",
  ) {
    const [room] = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms
      WHERE id = ${roomId} AND kind = 'group' AND dissolved_at IS NULL FOR NO KEY UPDATE
    `;
    if (!room) return yield* new HubError({ code: missingCode, message: "找不到群聊" });
    return room;
  });

  const requireGroupOwner = (room: RoomRow, userId: string) =>
    room.ownerUserId === userId
      ? Effect.void
      : Effect.fail(new HubError({ code: "forbidden", message: "只有群主可以执行此操作" }));

  const updateRoom = Effect.fn("HubStore.updateRoom")(
    function* (userId: string, roomId: string, input: HubUpdateRoomInput) {
      const current = yield* lockActiveGroup(roomId);
      yield* requireGroupOwner(current, userId);
      let nextTaskKey = current.taskKey;
      let nextPreviousTaskKeys: ReadonlyArray<string> = current.previousTaskKeys ?? [];
      let taskKeyChanged = false;
      if (input.taskKey !== undefined) {
        const normalizedKey = normalizeClubGroupTaskKey(input.taskKey);
        if (normalizedKey === null) {
          return yield* new HubError({
            code: "invalid_request",
            message: "群短码须为 2~6 位大写字母或数字（字母开头），且不能使用保留词 MY 或 LEASE",
          });
        }
        if (normalizedKey !== current.taskKey) {
          yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('hub:group-task-key', 0))`;
          const [clash] = yield* sql<{ id: string }>`
            SELECT id FROM hub_rooms
            WHERE kind = 'group' AND task_key = ${normalizedKey} AND id <> ${roomId}
            LIMIT 1
          `;
          if (clash) {
            return yield* new HubError({
              code: "conflict",
              message: `群短码「${normalizedKey}」已被其他群占用，请换一个`,
            });
          }
          nextTaskKey = normalizedKey;
          taskKeyChanged = true;
          if (current.taskKey) {
            nextPreviousTaskKeys = [
              current.taskKey,
              ...nextPreviousTaskKeys.filter(
                (item) => item !== current.taskKey && item !== normalizedKey,
              ),
            ].slice(0, 10);
          } else {
            nextPreviousTaskKeys = nextPreviousTaskKeys.filter((item) => item !== normalizedKey);
          }
        }
      }
      const [row] = yield* sql<RoomRow>`
        UPDATE hub_rooms SET name = ${input.name ?? current.name},
          description = ${input.description === undefined ? current.description : input.description},
          visibility = ${input.visibility ?? current.visibility},
          task_key = ${nextTaskKey},
          previous_task_keys = ${encodeJson(nextPreviousTaskKeys)}::jsonb,
          updated_at = clock_timestamp()
        WHERE id = ${roomId} RETURNING ${roomColumns}
      `;
      const updatedTasks = taskKeyChanged
        ? yield* sql<RoomRow>`
            UPDATE hub_rooms
            SET task_key = ${nextTaskKey},
              previous_task_keys = ${encodeJson(nextPreviousTaskKeys)}::jsonb
            WHERE kind = 'task' AND parent_room_id = ${roomId}
            RETURNING ${roomColumns}
          `
        : [];
      const room = yield* readRoomWithActiveAgents(row!);
      yield* publishRoom(roomId, {
        type: "room.updated",
        room,
        members: [],
        actors: { users: [], agents: [] },
      });
      const updatedTaskRooms =
        updatedTasks.length > 0 ? yield* readRoomsWithActiveAgents(updatedTasks) : [];
      for (const updatedTask of updatedTaskRooms) {
        yield* publishRoom(updatedTask.id, {
          type: "room.updated",
          room: updatedTask,
          members: [],
          actors: { users: [], agents: [] },
        });
      }
      return { room };
    },
    (effect, _userId, roomId) => roomWrites.withLock(roomId, sql.withTransaction(effect)),
  );

  const revokeRoomMembers = Effect.fn("HubStore.revokeRoomMembers")(function* (
    roomId: string,
    actor: HubAddMemberInput | null,
  ) {
    const match = actor
      ? sql`AND actor_kind = ${actor.actorKind} AND actor_id = ${actor.actorId}`
      : sql``;
    const includeDirectChildTaskMembers = actor === null;
    yield* sql`
      WITH removed AS (
        SELECT room_id, actor_kind, actor_id, joined_at, visible_from_seq
        FROM hub_room_members WHERE room_id = ${roomId} ${match}
      ), inherited AS (
        -- 继承条件与 hub_effective_room_members 视图一致，只为该用户真正继承过的任务房写移除记录。
        SELECT task.id AS room_id, removed.actor_kind, removed.actor_id
        FROM removed JOIN hub_rooms task ON task.parent_room_id = removed.room_id AND task.kind = 'task'
        WHERE removed.actor_kind = 'user'
          AND (removed.visible_from_seq = 0 OR (task.created_at >= removed.joined_at
            AND (task.source_seq IS NULL OR task.source_seq >= removed.visible_from_seq)))
          AND NOT EXISTS (
          SELECT 1 FROM hub_room_members direct
          WHERE direct.room_id = task.id AND direct.actor_kind = 'user' AND direct.actor_id = removed.actor_id
        )
      ), direct_child_tasks AS (
        SELECT m.room_id, m.actor_kind, m.actor_id
        FROM hub_room_members m
        JOIN hub_rooms task ON task.id = m.room_id AND task.parent_room_id = ${roomId} AND task.kind = 'task'
        WHERE ${includeDirectChildTaskMembers}
      )
      INSERT INTO hub_room_member_removals (room_id, actor_kind, actor_id)
      SELECT room_id, actor_kind, actor_id FROM removed
      UNION ALL SELECT * FROM inherited
      UNION ALL SELECT * FROM direct_child_tasks
      ON CONFLICT (room_id, actor_kind, actor_id)
        DO UPDATE SET meta_xid = pg_current_xact_id()
    `;
    yield* notifyRealtime({
      type: "room.membershipRemoved",
      roomId,
      actorKind: actor?.actorKind ?? null,
      actorId: actor?.actorId ?? null,
    });
  });

  /**
   * 负责或协办 Agent 退群、被移出或被删除时，清理其未完成子任务里的成员身份、挂起派发与未处理审批；
   * 若其是进行中非租赁群任务的负责 Agent，则自动将任务转为无主状态（assignee_agent_id = NULL），
   * 完整保留历史过程记录（不出回告卡、不标完成），并广播实时同步事件。
   */
  const orphanTasksForRemovedAgents = Effect.fn("HubStore.orphanTasksForRemovedAgents")(function* (
    agents: ReadonlyArray<{ readonly id: string; readonly name: string }>,
    parentRoomId: string | null,
    reason: "left" | "removed",
    parentLocked = false,
  ) {
    if (agents.length === 0) return;
    const agentIds = agents.map(({ id }) => id);
    const agentNameById = new Map(agents.map(({ id, name }) => [id, name]));
    const affectedTasks = yield* sql<{
      id: string;
      parentRoomId: string | null;
      assigneeAgentId: string | null;
      leaseId: string | null;
    }>`
      SELECT DISTINCT r.id, r.parent_room_id, r.assignee_agent_id, r.lease_id
      FROM hub_rooms r
      LEFT JOIN hub_room_members m
        ON m.room_id = r.id AND m.actor_kind = 'agent' AND m.actor_id = ANY(${agentIds}::text[])
      WHERE r.kind = 'task' AND r.task_status = 'open' AND r.dissolved_at IS NULL
        AND (${parentRoomId}::text IS NULL OR r.parent_room_id = ${parentRoomId})
        AND (r.assignee_agent_id = ANY(${agentIds}::text[]) OR m.actor_id IS NOT NULL)
      ORDER BY r.parent_room_id NULLS FIRST, r.id
    `;

    for (const candidate of affectedTasks) {
      const processTask = Effect.gen(function* () {
        const result = yield* sql.withTransaction(
          Effect.gen(function* () {
            if (candidate.parentRoomId) {
              yield* sql`SELECT id FROM hub_rooms WHERE id = ${candidate.parentRoomId} FOR NO KEY UPDATE`;
            }
            const [task] = yield* sql<RoomRow>`
              SELECT ${roomColumns} FROM hub_rooms
              WHERE id = ${candidate.id} AND kind = 'task' AND task_status = 'open'
                AND dissolved_at IS NULL
              FOR NO KEY UPDATE
            `;
            if (!task) return null;

            yield* sql`
              UPDATE hub_node_dispatches SET status = 'failed'
              WHERE room_id = ${task.id} AND agent_id = ANY(${agentIds}::text[])
                AND status IN ('queued', 'sent', 'acked')
            `;
            const rejectedApprovals = yield* sql<ApprovalRow>`
              UPDATE hub_agent_approvals SET status = 'rejected'
              WHERE status = 'pending' AND (room_id = ${task.id} OR task_room_id = ${task.id})
                AND agent_id = ANY(${agentIds}::text[])
              RETURNING ${approvalColumns}
            `;
            const revokedGrants = yield* sql<ApprovalRow>`
              UPDATE hub_agent_approvals SET revoked_at = now()
              WHERE task_room_id = ${task.id} AND status = 'approved' AND scope = 'thread'
                AND revoked_at IS NULL AND agent_id = ANY(${agentIds}::text[])
              RETURNING ${approvalColumns}
            `;

            const removedMembers = yield* sql<{ actorId: string }>`
              DELETE FROM hub_room_members
              WHERE room_id = ${task.id} AND actor_kind = 'agent'
                AND actor_id = ANY(${agentIds}::text[])
              RETURNING actor_id
            `;
            if (removedMembers.length > 0) {
              yield* sql`
                INSERT INTO hub_room_member_removals (room_id, actor_kind, actor_id)
                SELECT ${task.id}, 'agent', actor_id
                FROM unnest(${removedMembers.map(({ actorId }) => actorId)}::text[]) AS actor_id
                ON CONFLICT (room_id, actor_kind, actor_id)
                  DO UPDATE SET meta_xid = pg_current_xact_id()
              `;
            }

            let updatedRow: RoomRow = task;
            let clearedReaction: HubToggleReactionResult | undefined;
            let becameUnassigned = false;
            if (
              task.leaseId === null &&
              task.assigneeAgentId !== null &&
              agentNameById.has(task.assigneeAgentId)
            ) {
              const previousAgentId = task.assigneeAgentId;
              const previousName = agentNameById.get(previousAgentId) ?? previousAgentId;
              if (task.parentRoomId !== null && task.sourceSeq !== null) {
                const [existingEye] = yield* sql`
                  SELECT 1 FROM hub_message_reactions
                  WHERE room_id = ${task.parentRoomId} AND message_seq = ${task.sourceSeq}
                    AND actor_kind = 'agent' AND actor_id = ${previousAgentId} AND emoji = '👀'
                `;
                if (existingEye) {
                  clearedReaction = yield* applyReaction(
                    {
                      roomId: task.parentRoomId,
                      messageSeq: Number(task.sourceSeq),
                      emoji: "👀",
                      active: false,
                    },
                    { actorKind: "agent", actorId: previousAgentId },
                  );
                }
              }
              const [orphaned] = yield* sql<RoomRow>`
                UPDATE hub_rooms
                SET assignee_agent_id = NULL,
                  updated_at = GREATEST(clock_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')
                WHERE id = ${task.id}
                RETURNING ${roomColumns}
              `;
              if (orphaned) {
                updatedRow = orphaned;
                becameUnassigned = true;
                const noticeText =
                  reason === "removed"
                    ? `原负责 Agent「${previousName}」已被移除，该任务已转为无主状态，已有过程记录已保留；群成员可指派自己的 Agent 接管继续推进。`
                    : `原负责 Agent「${previousName}」已离开群聊，该任务已转为无主状态，已有过程记录已保留；群成员可指派自己的 Agent 接管继续推进。`;
                yield* appendMessage({
                  roomId: task.id,
                  senderKind: "system",
                  senderId: "system",
                  clientMsgId:
                    `unassigned-${previousAgentId}-${orphaned.updatedAt.getTime()}`.slice(0, 128),
                  msgType: "text",
                  body: {
                    text: noticeText,
                    systemKind: "task_unassigned",
                    previousAssigneeAgentId: previousAgentId,
                  },
                  replyToSeq: null,
                  mentions: [],
                });
              }
            }

            if (
              removedMembers.length === 0 &&
              rejectedApprovals.length === 0 &&
              revokedGrants.length === 0 &&
              !becameUnassigned
            ) {
              return null;
            }
            const room = yield* readRoomWithActiveAgents(updatedRow);
            for (const { actorId } of removedMembers) {
              yield* notifyRealtime({
                type: "room.membershipRemoved",
                roomId: task.id,
                actorKind: "agent",
                actorId,
              });
            }
            return {
              room,
              clearedReaction,
              approvals: [...rejectedApprovals, ...revokedGrants].map(approvalFromRow),
            };
          }),
        );
        if (!result) return;
        for (const approval of result.approvals) {
          yield* publishRoom(approval.roomId, { type: "approval.updated", approval });
        }
        if (result.clearedReaction) {
          yield* publishRoom(result.clearedReaction.roomId, {
            type: "reaction.updated",
            reaction: result.clearedReaction,
          });
        }
        yield* publishRoom(result.room.id, {
          type: "room.updated",
          room: result.room,
          members: [],
          actors: { users: [], agents: [] },
        });
      });

      const lockedTask = roomWrites.withLock(candidate.id, processTask);
      if (candidate.parentRoomId && !parentLocked) {
        yield* roomWrites.withLock(candidate.parentRoomId, lockedTask);
      } else {
        yield* lockedTask;
      }
    }
  });

  const removeRoomMember = Effect.fn("HubStore.removeRoomMember")(
    function* (userId: string, input: HubRemoveRoomMemberInput) {
      const { roomId, actorKind, actorId } = input;
      const removedAgent = yield* sql.withTransaction(
        Effect.gen(function* () {
          const room = yield* lockActiveGroup(roomId);
          if (actorKind === "user" && actorId === room.ownerUserId) {
            return yield* new HubError({
              code: "forbidden",
              message: "群主无法退出或被移出群聊",
            });
          }
          if (userId !== room.ownerUserId) {
            const self =
              actorKind === "user"
                ? actorId === userId
                : !!(yield* sql`SELECT 1 FROM hub_agents WHERE id = ${actorId} AND owner_user_id = ${userId}`)[0];
            if (!self)
              return yield* new HubError({ code: "forbidden", message: "无权移出该群成员" });
          }
          yield* revokeRoomMembers(roomId, { actorKind, actorId });
          const [removed] = yield* sql`
            DELETE FROM hub_room_members WHERE room_id = ${roomId}
              AND actor_kind = ${actorKind} AND actor_id = ${actorId} RETURNING actor_id
          `;
          if (!removed)
            return yield* new HubError({ code: "not_found", message: "找不到该群成员" });
          // 退群后无法再同意，挂着的申请一并拒绝，申请人不用一直等。
          const orphaned = yield* sql<ApprovalRow>`
            UPDATE hub_agent_approvals SET status = 'rejected'
            WHERE status = 'pending'
              AND (room_id = ${roomId} OR room_id IN (
                SELECT id FROM hub_rooms WHERE parent_room_id = ${roomId}))
              AND ${actorKind === "user" ? sql`owner_user_id = ${actorId}` : sql`agent_id = ${actorId}`}
            RETURNING ${approvalColumns}
          `;
          const hydratedOrphaned = yield* hydrateApprovals(orphaned);
          for (const approval of hydratedOrphaned) {
            yield* publishRoom(approval.roomId, {
              type: "approval.updated",
              approval,
            });
            if (approval.kind === "invite") {
              yield* notifyRealtime({
                type: "approval",
                userId: approval.ownerUserId,
                approvalId: approval.id,
              });
            }
          }
          if (actorKind === "agent") {
            yield* sql`
              UPDATE hub_node_dispatches SET status = 'failed' WHERE room_id = ${roomId}
                AND agent_id = ${actorId} AND status IN ('queued', 'sent', 'acked')
            `;
            const [agentRow] = yield* sql<{ id: string; name: string }>`
              SELECT id, name FROM hub_agents WHERE id = ${actorId}
            `;
            return agentRow ?? { id: actorId, name: actorId };
          }
          return null;
        }),
      );
      if (removedAgent) {
        yield* orphanTasksForRemovedAgents([removedAgent], roomId, "left", true);
      }
      return input;
    },
    (effect, _userId, { roomId }) => roomWrites.withLock(roomId, effect),
  );

  const dissolveRoom = Effect.fn("HubStore.dissolveRoom")(
    function* (userId: string, roomId: string) {
      const room = yield* lockActiveGroup(roomId);
      yield* requireGroupOwner(room, userId);
      yield* revokeRoomMembers(roomId, null);
      yield* sql`
        UPDATE hub_rooms SET dissolved_at = clock_timestamp(), meta_xid = pg_current_xact_id()
        WHERE id = ${roomId} OR (parent_room_id = ${roomId} AND kind = 'task' AND dissolved_at IS NULL)
      `;
      yield* sql`
        UPDATE hub_node_dispatches SET status = 'failed'
        WHERE (
          room_id = ${roomId}
          OR room_id IN (SELECT id FROM hub_rooms WHERE parent_room_id = ${roomId} AND kind = 'task')
        ) AND status IN ('queued', 'sent', 'acked')
      `;
      const rejectedInvites = yield* sql<ApprovalRow>`
        UPDATE hub_agent_approvals SET status = 'rejected'
        WHERE room_id = ${roomId} AND kind = 'invite' AND status = 'pending'
        RETURNING ${approvalColumns}
      `;
      for (const invite of rejectedInvites) {
        yield* notifyRealtime({
          type: "approval",
          userId: invite.ownerUserId,
          approvalId: invite.id,
        });
      }
      return { roomId };
    },
    (effect, _userId, roomId) => roomWrites.withLock(roomId, sql.withTransaction(effect)),
  );

  const deliverRoomMemberRemoval = Effect.fn("HubStore.deliverRoomMemberRemoval")(function* (
    notice: Extract<HubRealtimeNotice, { type: "room.membershipRemoved" }>,
  ) {
    const { roomId, actorKind, actorId } = notice;
    revokeStreamGrants(roomId);
    if (!broker.hasSubscribers()) return;
    if (actorKind === "user" && actorId !== null) {
      broker.publishUser(actorId, { type: "room.left", roomId });
    }
    if (actorKind === null || actorId === null) {
      broker.publish(roomId, { type: "room.left", roomId });
    } else {
      broker.publish(roomId, { type: "room.memberRemoved", roomId, actorKind, actorId });
    }
    if (actorKind === "agent") return;
    const revoked = yield* sql<{ roomId: string; actorId: string }>`
      SELECT removal.room_id, removal.actor_id FROM hub_room_member_removals removal
      JOIN hub_rooms r ON r.id = removal.room_id
      WHERE r.parent_room_id = ${roomId}
        AND removal.actor_kind = 'user' AND (${actorId}::text IS NULL OR removal.actor_id = ${actorId})
        AND NOT EXISTS (
          SELECT 1 FROM hub_effective_room_members effective
          WHERE effective.room_id = r.id AND effective.actor_kind = 'user'
            AND effective.actor_id = removal.actor_id
        )
    `;
    for (const revokedMember of revoked) {
      broker.publishUser(revokedMember.actorId, {
        type: "room.left",
        roomId: revokedMember.roomId,
      });
    }
  });

  const requireRoomNotebookAccess = Effect.fn("HubStore.requireRoomNotebookAccess")(function* (
    userId: string,
    roomId: string,
  ) {
    const [group] = yield* sql`
      SELECT 1 FROM hub_rooms r JOIN hub_effective_room_members m ON m.room_id = r.id
      WHERE r.id = ${roomId} AND r.kind = 'group' AND m.actor_kind = 'user' AND m.actor_id = ${userId}
    `;
    if (!group)
      return yield* new HubError({ code: "forbidden", message: "只有群成员可以访问群记忆" });
  });

  const readRoomMemory = Effect.fn("HubStore.readRoomMemory")(function* (
    userId: string,
    roomId: string,
  ) {
    yield* requireRoomNotebookAccess(userId, roomId);
    return { memory: yield* readMemory("room", roomId) };
  }, sql.withTransaction);

  const putRoomMemory = Effect.fn("HubStore.putRoomMemory")(function* (
    userId: string,
    roomId: string,
    input: ClubMemoryPutInput,
  ) {
    yield* lockActiveGroup(roomId);
    yield* requireRoomNotebookAccess(userId, roomId);
    return { memory: yield* saveMemory("room", roomId, userId, input) };
  }, sql.withTransaction);

  const createRoomMemoryRequest = Effect.fn("HubStore.createRoomMemoryRequest")(function* (
    userId: string,
    sourceRoomId: string,
    input: HubCreateRoomMemoryRequestInput,
  ) {
    const [dispatch] = yield* sql<{
      roomId: string;
      agentId: string;
      sourceSeq: bigint;
      requesterUserId: string | null;
    }>`
      SELECT COALESCE(r.parent_room_id, r.id) AS room_id, d.agent_id, d.trigger_seq AS source_seq,
        CASE WHEN msg.sender_kind = 'user' THEN msg.sender_id END AS requester_user_id
      FROM hub_node_dispatches d
      JOIN hub_rooms r ON r.id = d.room_id
      JOIN hub_messages msg ON msg.room_id = d.room_id AND msg.seq = d.trigger_seq
      JOIN hub_agents a ON a.id = d.agent_id AND a.owner_user_id = ${userId}
      JOIN hub_effective_room_members m ON m.room_id = d.room_id AND m.actor_kind = 'agent' AND m.actor_id = d.agent_id
      WHERE d.id = ${input.dispatchId} AND d.room_id = ${sourceRoomId}
    `;
    if (!dispatch)
      return yield* new HubError({ code: "forbidden", message: "没有可用于提议群记忆的派发记录" });
    const { roomId, agentId, sourceSeq, requesterUserId } = dispatch;
    yield* lockActiveGroup(roomId);
    yield* requireRoomNotebookAccess(userId, roomId);
    const [existing] = yield* sql<MemoryRequestRow>`
      SELECT ${memoryRequestColumns} FROM hub_room_memory_requests WHERE id = ${input.requestId}
        AND source_room_id = ${sourceRoomId} AND source_seq = ${sourceSeq} AND agent_id = ${agentId}
    `;
    if (existing) return { request: memoryRequestFromRow(existing) };
    const current = yield* readMemory("room", roomId);
    const updated = applyClubMemoryEdit(current.content, input);
    if (updated === null) {
      return yield* new HubError({
        code: "conflict",
        message: "找不到唯一的原文，请重新读取群记忆",
      });
    }
    if (Buffer.byteLength(updated) > CLUB_ROOM_MEMORY_MAX_BYTES || updated.includes("\0")) {
      return yield* new HubError({ code: "invalid_request", message: "群记忆过长或包含无效字符" });
    }
    const [row] = yield* sql<MemoryRequestRow>`
      INSERT INTO hub_room_memory_requests
        (id, room_id, source_room_id, source_seq, requester_user_id, agent_id, summary, old_content, new_content)
      VALUES (${input.requestId}, ${roomId}, ${sourceRoomId}, ${sourceSeq}, ${requesterUserId},
        ${agentId}, ${input.summary}, ${input.oldContent ?? null}, ${input.newContent})
      ON CONFLICT (id) DO NOTHING RETURNING ${memoryRequestColumns}
    `;
    if (!row) return yield* new HubError({ code: "conflict", message: "记忆建议编号已占用" });
    yield* notifyRealtime({ type: "memory.request", roomId, sourceRoomId, requestId: row.id });
    return { request: memoryRequestFromRow(row) };
  }, sql.withTransaction);

  const listRoomMemoryRequests = Effect.fn("HubStore.listRoomMemoryRequests")(function* (
    userId: string,
    sourceRoomId: string,
  ) {
    const [source] = yield* sql<{ roomId: string }>`
      SELECT COALESCE(parent_room_id, id) AS room_id FROM hub_rooms WHERE id = ${sourceRoomId}
        AND id IN (${joinedRooms(userId)})
    `;
    if (!source)
      return yield* new HubError({ code: "forbidden", message: "只有群成员可以访问群记忆建议" });
    yield* requireRoomNotebookAccess(userId, source.roomId);
    const rows = yield* sql<MemoryRequestRow>`
      SELECT ${memoryRequestColumns} FROM hub_room_memory_requests
      WHERE source_room_id = ${sourceRoomId} ORDER BY created_at DESC, id LIMIT 100
    `;
    return { requests: rows.map(memoryRequestFromRow) };
  }, sql.withTransaction);

  const answerRoomMemoryRequest = Effect.fn("HubStore.answerRoomMemoryRequest")(function* (
    userId: string,
    sourceRoomId: string,
    requestId: string,
    input: HubAnswerRoomMemoryRequestInput,
  ) {
    const [candidate] = yield* sql<{ roomId: string }>`
      SELECT room_id FROM hub_room_memory_requests WHERE id = ${requestId} AND source_room_id = ${sourceRoomId}
    `;
    if (!candidate)
      return yield* new HubError({ code: "not_found", message: "找不到这条记忆建议" });
    const { roomId } = candidate;
    const room = yield* lockActiveGroup(roomId);
    yield* requireRoomNotebookAccess(userId, roomId);
    const [card] = yield* sql<MemoryRequestRow>`
      SELECT ${memoryRequestColumns} FROM hub_room_memory_requests WHERE id = ${requestId}
    `;
    if (userId !== card!.requesterUserId && userId !== room.ownerUserId) {
      return yield* new HubError({
        code: "forbidden",
        message: "只有触发者或群主可以确认这条建议",
      });
    }
    const request = memoryRequestFromRow(card!);
    if (request.status !== "pending") return { request };
    const newContent = input.editedContent ?? request.newContent;
    if (input.decision === "confirm") {
      const current = yield* readMemory("room", roomId);
      const content = applyClubMemoryEdit(current.content, { ...request, newContent });
      if (content === null) {
        return yield* new HubError({
          code: "conflict",
          message: "找不到唯一的原文，请重新读取后再提议",
        });
      }
      if (content !== current.content) {
        yield* saveMemory("room", roomId, userId, { content, expectedVersion: current.version });
      }
    }
    const [updated] = yield* sql<MemoryRequestRow>`
      UPDATE hub_room_memory_requests SET status = ${input.decision === "confirm" ? "saved" : "declined"},
        new_content = ${newContent}
      WHERE id = ${requestId} RETURNING ${memoryRequestColumns}
    `;
    yield* notifyRealtime({ type: "memory.request", roomId, sourceRoomId, requestId });
    return { request: memoryRequestFromRow(updated!) };
  }, sql.withTransaction);

  const deliverMemoryUpdate = Effect.fn("HubStore.deliverMemoryUpdate")(function* (
    notice: Extract<HubRealtimeNotice, { type: "memory" }>,
  ) {
    const { scope, scopeId } = notice;
    const memory = yield* readMemory(scope, scopeId);
    const frame = { type: "memory.updated", scope, scopeId, version: memory.version } as const;
    if (scope === "owner") broker.publishUser(scopeId, frame);
    else broker.publish(scopeId, frame);
    return memory;
  });

  const roomMemoryNodes = Effect.fn("HubStore.roomMemoryNodes")(function* (roomId: string) {
    return yield* sql<{ nodeId: string }>`
      SELECT DISTINCT a.node_id FROM hub_agents a
      JOIN hub_effective_room_members member ON member.actor_kind = 'agent' AND member.actor_id = a.id
      JOIN hub_rooms source ON source.id = member.room_id
      WHERE ${roomId} IN (source.id, source.parent_room_id) AND EXISTS (
        SELECT 1 FROM hub_effective_room_members gm
        WHERE gm.room_id = ${roomId} AND gm.actor_kind = 'user' AND gm.actor_id = a.owner_user_id
      )
    `;
  });

  const deliverMemoryRequest = (notice: Extract<HubRealtimeNotice, { type: "memory.request" }>) =>
    Effect.sync(() =>
      broker.publish(notice.sourceRoomId, { ...notice, type: "memory.request.updated" }),
    );

  const joinRoom = Effect.fn("HubStore.joinRoom")(
    function* (userId: string, roomId: string) {
      yield* lockActiveGroup(roomId, "forbidden");
      const callerIsReview = yield* isUserInReviewSandbox(userId);
      const [row] = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms
      WHERE id = ${roomId} AND kind = 'group' AND dissolved_at IS NULL AND visibility = 'public'
        AND EXISTS (
          SELECT 1 FROM hub_users owner
          WHERE owner.id = hub_rooms.owner_user_id
            AND (owner.identity_key LIKE ${REVIEW_SUB_PREFIX + "%"}) = ${callerIsReview}
        )
    `;
      if (!row) return yield* new HubError({ code: "forbidden", message: "只能自行加入公开群" });
      const room = roomFromRow(row);
      const { member, added } = yield* recordMembership(roomId, {
        actorKind: "user",
        actorId: userId,
      });
      if (added) yield* publishMembership(room, [{ member, profile: yield* getUser(userId) }]);
      return { room };
    },
    (effect, _userId, roomId) => roomWrites.withLock(roomId, sql.withTransaction(effect)),
  );

  const addMembers = Effect.fn("HubStore.addMembers")(
    function* (userId: string, roomId: string, actors: ReadonlyArray<HubAddMemberInput>) {
      yield* lockActiveGroup(roomId, "forbidden");
      const [row] = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms
      WHERE id = ${roomId} AND kind = 'group' AND dissolved_at IS NULL
        AND id IN (${joinedRooms(userId)})
    `;
      if (!row)
        return yield* new HubError({
          code: "forbidden",
          message: "只有群成员可以添加成员",
        });
      const addedResults: Array<{
        readonly member: HubRoomMember;
        readonly added: boolean;
        readonly profile: HubUser | HubAgent;
      }> = [];
      const createdApprovalRows: ApprovalRow[] = [];
      const resolvedApprovalRows: ApprovalRow[] = [];
      const approvalPushes: Array<{ readonly userId: string; readonly notice: PushNotice }> = [];
      let requesterName: string | undefined;
      const seenActors = new Set<string>();
      const uniqueActors = actors.filter((actor) => {
        const key = `${actor.actorKind}:${actor.actorId}`;
        if (seenActors.has(key)) return false;
        seenActors.add(key);
        return true;
      });

      yield* Effect.forEach(uniqueActors, (actor) =>
        Effect.gen(function* () {
          if (actor.actorKind === "user") {
            const profile = yield* requireSameSandboxUser(userId, actor.actorId);
            addedResults.push({ ...(yield* recordMembership(roomId, actor)), profile });
            return;
          }
          const [agentRow] = yield* sql<AgentRow>`
            SELECT ${agentColumns} FROM hub_agents
            WHERE id = ${actor.actorId} AND removed_at IS NULL
          `;
          if (!agentRow) {
            return yield* new HubError({
              code: "forbidden",
              message: "找不到或无权邀请该 Agent",
            });
          }
          if (agentRow.ownerUserId === userId) {
            const profile = agentFromRow(agentRow);
            addedResults.push({ ...(yield* recordMembership(roomId, actor)), profile });
            const autoApproved = yield* sql<ApprovalRow>`
              UPDATE hub_agent_approvals SET status = 'approved', scope = NULL
              WHERE room_id = ${roomId} AND agent_id = ${agentRow.id}
                AND kind = 'invite' AND status = 'pending'
              RETURNING ${approvalColumns}
            `;
            if (autoApproved.length > 0) {
              resolvedApprovalRows.push(...autoApproved);
            }
            return;
          }
          yield* requireSameSandboxUser(userId, agentRow.ownerUserId);
          const [ownerInRoom] = yield* sql`
            SELECT 1 FROM hub_room_members
            WHERE room_id = ${roomId} AND actor_kind = 'user' AND actor_id = ${agentRow.ownerUserId}
          `;
          if (!ownerInRoom) {
            return yield* new HubError({
              code: "forbidden",
              message: "只能邀请已在群内成员的 Agent",
            });
          }
          const [existingMember] = yield* sql<MemberRow>`
            SELECT ${memberColumns} FROM hub_room_members
            WHERE room_id = ${roomId} AND actor_kind = 'agent' AND actor_id = ${agentRow.id}
          `;
          if (existingMember) {
            addedResults.push({
              member: memberFromRow(existingMember),
              added: false,
              profile: agentFromRow(agentRow),
            });
            return;
          }
          const [existingPending] = yield* sql<ApprovalRow>`
            SELECT ${approvalColumns} FROM hub_agent_approvals
            WHERE room_id = ${roomId} AND agent_id = ${agentRow.id}
              AND kind = 'invite' AND status = 'pending'
            ORDER BY created_at DESC LIMIT 1
          `;
          if (existingPending) {
            createdApprovalRows.push(existingPending);
            return;
          }
          if (requesterName === undefined) {
            requesterName = (yield* getUser(userId)).name;
          }
          const inviteMessage = yield* appendMessage({
            roomId,
            senderKind: "system",
            senderId: "system",
            clientMsgId: `invite-agent-${NodeCrypto.randomUUID()}`,
            msgType: "text",
            body: {
              text: `${requesterName} 邀请「${agentRow.name}」加入群聊`,
              systemKind: "agent_invite",
              agentId: agentRow.id,
              requesterUserId: userId,
            },
            replyToSeq: null,
            mentions: [],
          });
          const [insertedApproval] = yield* sql<ApprovalRow>`
            INSERT INTO hub_agent_approvals (
              id, room_id, request_seq, requester_user_id, agent_id, owner_user_id, kind, status
            )
            VALUES (
              ${NodeCrypto.randomUUID()}, ${roomId}, ${inviteMessage.seq}, ${userId},
              ${agentRow.id}, ${agentRow.ownerUserId}, 'invite', 'pending'
            )
            RETURNING ${approvalColumns}
          `;
          createdApprovalRows.push(insertedApproval!);
          approvalPushes.push({
            userId: agentRow.ownerUserId,
            notice: approvalNotice(row, agentRow.name, requesterName, inviteMessage, "invite"),
          });
        }),
      );
      const allHydratedApprovals =
        createdApprovalRows.length + resolvedApprovalRows.length > 0
          ? yield* hydrateApprovals([...createdApprovalRows, ...resolvedApprovalRows])
          : [];
      const createdApprovals = allHydratedApprovals.slice(0, createdApprovalRows.length);
      const resolvedApprovals = allHydratedApprovals.slice(createdApprovalRows.length);
      const room = roomFromRow(row);
      const newlyAdded = addedResults.filter(({ added }) => added);
      if (newlyAdded.length > 0) {
        yield* publishMembership(room, newlyAdded);
      }
      for (const approval of [...createdApprovals, ...resolvedApprovals]) {
        yield* publishRoom(roomId, { type: "approval.updated", approval });
        yield* notifyRealtime({
          type: "approval",
          userId: approval.ownerUserId,
          approvalId: approval.id,
        });
      }
      return {
        members: addedResults.map(({ member }) => member),
        ...(createdApprovals.length > 0 ? { approvals: createdApprovals } : {}),
        approvalPushes,
      };
    },
    (effect, _userId, roomId) => roomWrites.withLock(roomId, sql.withTransaction(effect)),
  );

  // 触发后、回复前别人的消息留给下一轮读取。
  const advanceAgentReadAfterDispatch = (
    roomId: string,
    senderId: string,
    dispatchTrigger: bigint,
    replySeq: bigint,
    grouped = false,
  ) =>
    sql`
        UPDATE hub_room_members m SET last_read_seq = GREATEST(m.last_read_seq, ${dispatchTrigger}, COALESCE((
          SELECT MIN(h.seq) - 1 FROM hub_messages h
          WHERE h.room_id = ${roomId} AND h.seq > GREATEST(m.last_read_seq, ${dispatchTrigger})
            AND h.seq < ${replySeq}
            AND NOT ${isRoomSessionReply("h", senderId)}
            AND NOT (${grouped} AND ${wasAgentDispatchHandled("h", senderId)})
        ), ${replySeq}))
        WHERE m.room_id = ${roomId} AND m.actor_kind = 'agent' AND m.actor_id = ${senderId}
      `;

  const writeMessageTx = Effect.fn("HubStore.writeMessageTx")(function* (input: MessageInput) {
    const { roomId, clientMsgId, msgType, body, replyToSeq, mentions = [] } = input;
    const isAgentSend = input.type === "msg.send" && input.agentId !== undefined;
    const senderKind = input.type === "msg.send" && !isAgentSend ? "user" : "agent";
    const senderId = input.type === "msg.send" ? (input.agentId ?? input.senderId) : input.agentId;
    if (isAgentSend) {
      yield* requireAgentOwner(input.senderId, input.agentId!);
    }
    // 代 Agent 进任务线程或 Owner 的人人私聊发言，以及托管值守 Agent 提交派发回复时，Agent 不是房间成员，需先读取房间类型。
    const [targetRoom] =
      isAgentSend || (input.type === "msg.commit" && input.dispatchId !== undefined)
        ? yield* sql<Pick<RoomRow, "kind">>`SELECT kind FROM hub_rooms WHERE id = ${roomId}`
        : [];
    const isCustodyCommit =
      input.type === "msg.commit" &&
      input.dispatchId !== undefined &&
      (targetRoom?.kind === "dm_human" || targetRoom?.kind === "group") &&
      (yield* outreach.hasActiveCustodyForAgent(roomId, senderId));

    const room = isCustodyCommit
      ? yield* Effect.gen(function* () {
          const [agentNode] = yield* sql`
            SELECT 1 FROM hub_agents
            WHERE id = ${senderId} AND node_id = ${input.nodeId} AND removed_at IS NULL
          `;
          if (!agentNode) {
            return yield* new HubError({
              code: "forbidden",
              message: "只有群成员可以执行此操作",
            });
          }
          const [locked] = yield* sql<RoomRow>`
            SELECT ${roomColumns} FROM hub_rooms r
            WHERE r.id = ${roomId} AND r.dissolved_at IS NULL
            FOR NO KEY UPDATE OF r
          `;
          if (!locked) {
            return yield* new HubError({ code: "not_found", message: "找不到该房间" });
          }
          return locked;
        })
      : yield* lockRoomMember(
          roomId,
          (targetRoom?.kind === "task" || targetRoom?.kind === "dm_human") &&
            input.type === "msg.send"
            ? { actorKind: "user", actorId: input.senderId }
            : { actorKind: senderKind, actorId: senderId },
          input.type === "msg.commit" ? input.nodeId : undefined,
        ).pipe(
          Effect.catchIf(
            (error) => input.type === "msg.send" && isHubError(error),
            (error) =>
              rejectOutreachOwner(roomId, input.type === "msg.send" ? input.senderId : "").pipe(
                Effect.andThen(Effect.fail(error)),
              ),
          ),
        );
    if (input.type === "msg.send" && input.ownerSource !== undefined) {
      const { nodeId, agentId } = input.ownerSource;
      const [primary] = yield* sql`
        SELECT 1 FROM hub_agents
        WHERE id = ${agentId} AND node_id = ${nodeId} AND owner_user_id = ${senderId}
          AND removed_at IS NULL
      `;
      if (!primary || room.kind !== "task" || room.assigneeAgentId !== agentId) {
        return yield* new HubError({
          code: "forbidden",
          message: "仅主责 Agent 的 Owner 可同步本机发言",
        });
      }
    }
    if (isAgentSend) {
      if (room.kind === "dm_agent") {
        return yield* new HubError({ code: "forbidden", message: OUTREACH_OWNER_SILENT });
      }
      if (room.kind === "task") {
        const [parentMember] = yield* sql`
          SELECT 1 FROM hub_room_members
          WHERE room_id = ${room.parentRoomId} AND actor_kind = 'agent' AND actor_id = ${senderId}
        `;
        if (!parentMember) {
          return yield* new HubError({
            code: "forbidden",
            message: "Agent 不在任务所属群聊中",
          });
        }
      } else if (room.kind !== "group" && room.kind !== "dm_human") {
        return yield* new HubError({
          code: "forbidden",
          message: "仅支持代表 Agent 在群聊、群任务或 Owner 的私聊中发消息",
        });
      }
      const [ownerMember] = yield* sql`
        SELECT 1 FROM hub_effective_room_members
        WHERE room_id = ${roomId} AND actor_kind = 'user' AND actor_id = ${input.senderId}
      `;
      if (!ownerMember) {
        return yield* new HubError({
          code: "forbidden",
          message: "只有群成员可以执行此操作",
        });
      }
    }
    if (room.kind === "group" && replyToSeq != null) {
      const [visible] =
        yield* sql`SELECT 1 WHERE ${BigInt(replyToSeq)} >= ${historyFloor(roomId, senderId, senderKind)}`;
      if (!visible)
        return yield* new HubError({ code: "invalid_request", message: "找不到要回复的消息" });
    }
    if (msgType === "task_card") {
      return yield* new HubError({
        code: "forbidden",
        message: "任务回告卡仅由任务完成接口生成",
      });
    }
    if (room.kind === "task") {
      // 租借功能已下线，历史库中遗留的租借房间只读。
      if (room.leaseId) {
        return yield* new HubError({
          code: "forbidden",
          message: "该历史租借任务已下线，不再支持发言",
        });
      }
      // 发起方、负责 Agent 的 Owner 方，以及进行中非租赁任务内已获批协办 Agent 的 Owner 方可发言；其他群成员只读。
      if (
        input.type === "msg.send" &&
        !(yield* isTaskParty(room, input.senderId)) &&
        !(yield* isTaskCollaboratorOwner(room, input.senderId))
      ) {
        return yield* new HubError({
          code: "forbidden",
          message: "仅任务发起方、负责方及协办 Agent 的 Owner 可在任务内发送消息",
        });
      }
    }
    const [existing] = yield* sql<MessageRow>`
      SELECT * FROM hub_messages
      WHERE room_id = ${roomId} AND sender_id = ${senderId} AND sender_kind = ${senderKind}
        AND client_msg_id = ${clientMsgId}
        ${room.kind === "group" ? sql`AND seq >= ${historyFloor(roomId, senderId, senderKind)}` : sql``}
    `;
    if (
      input.type === "msg.commit" &&
      room.kind === "task" &&
      room.taskStatus !== "open" &&
      !(input.requestAck && existing)
    ) {
      return yield* new HubError({ code: "forbidden", message: "任务已结束" });
    }
    if (input.type === "msg.send" && input.ownerSource && room.taskStatus !== "open" && !existing) {
      return yield* new HubError({ code: "forbidden", message: "任务已结束" });
    }
    if (input.type === "msg.commit" && input.absorbedDispatchIds !== undefined) {
      if (
        (room.kind !== "group" && room.kind !== "task") ||
        input.dispatchId === undefined ||
        isCustodyCommit
      ) {
        return yield* new HubError({ code: "invalid_request", message: "此回复不能合并派发" });
      }
      const [primary] = yield* sql`
        SELECT 1 FROM hub_node_dispatches
        WHERE id = ${input.dispatchId} AND node_id = ${input.nodeId}
          AND room_id = ${roomId} AND agent_id = ${senderId}
          AND (status IN ('queued', 'sent', 'acked') OR (${existing !== undefined} AND status = 'done'))
        FOR UPDATE
      `;
      if (!primary) {
        return yield* new HubError({ code: "forbidden", message: "主派发记录不存在或已结束" });
      }
      const ids = [...new Set(input.absorbedDispatchIds.filter((id) => id !== input.dispatchId))];
      const absorbed = yield* sql<{ id: string }>`
        UPDATE hub_node_dispatches SET status = 'done'
        WHERE id = ANY(${ids}::text[]) AND node_id = ${input.nodeId}
          AND room_id = ${roomId} AND agent_id = ${senderId}
          AND (status IN ('queued', 'sent', 'acked') OR (${existing !== undefined} AND status = 'done'))
        RETURNING id
      `;
      if (absorbed.length !== ids.length) {
        return yield* new HubError({ code: "forbidden", message: "合并的派发记录不存在或已结束" });
      }
      yield* clearDispatchEyes(roomId, senderId, [input.dispatchId, ...ids]);
    }
    if (existing) {
      const message = messageFromRow(existing);
      if (input.type === "msg.send" && (room.kind === "task" || room.kind === "dm_agent")) {
        const existingApprovals = yield* sql<ApprovalRow>`
          SELECT ${approvalColumns} FROM hub_agent_approvals
          WHERE room_id = ${roomId} AND request_seq = ${existing.seq}
        `;
        return {
          message,
          approvals: existingApprovals.length > 0 ? yield* hydrateApprovals(existingApprovals) : [],
          idempotent: true as const,
        };
      }
      if (input.type === "msg.send" && room.kind === "group") {
        // 「转为任务」的任务挂在被回复的消息下，按种子记录的来源请求找回。
        const existingTasks = yield* sql<RoomRow>`
          SELECT ${roomColumns} FROM hub_rooms
          WHERE kind = 'task' AND parent_room_id = ${roomId} AND (
            source_seq = ${existing.seq} OR id IN (
              SELECT s.room_id FROM hub_messages s
              JOIN hub_rooms t ON t.id = s.room_id
              WHERE t.kind = 'task' AND t.parent_room_id = ${roomId} AND s.seq = 1
                AND s.body->'source'->>'seq' = ${String(existing.seq)}
            )
          )
          ORDER BY id
        `;
        const existingApprovals = yield* sql<ApprovalRow>`
          SELECT ${approvalColumns} FROM hub_agent_approvals
          WHERE room_id = ${roomId} AND request_seq = ${existing.seq}
          ORDER BY id
        `;
        return {
          message,
          existingTasks: yield* readRoomsWithActiveAgents(existingTasks),
          approvals: existingApprovals.map(approvalFromRow),
          idempotent: true as const,
        };
      }
      if (
        input.type === "msg.commit" &&
        /^send_[0-9a-f]{64}_[A-Za-z0-9_-]{43}$/.test(clientMsgId) &&
        (room.kind === "group" || room.kind === "task")
      ) {
        if (input.dispatchId === undefined) {
          return {
            message,
            ...(input.finishTask === undefined ? {} : { settledExistingReply: true as const }),
            idempotent: true as const,
          };
        }
        const [settled] = yield* sql<{ triggerSeq: bigint }>`
          UPDATE hub_node_dispatches SET status = 'done'
          WHERE id = ${input.dispatchId} AND node_id = ${input.nodeId} AND agent_id = ${senderId}
            AND room_id = ${roomId}
            -- 合并回复由节点指定主派发，流式阶段公开消息挂的可能是并入失败的前一条派发，不再比对触发消息。
            AND (trigger_seq = ${existing.replyToSeq} OR ${input.absorbedDispatchIds !== undefined})
            AND status IN ('queued', 'sent', 'acked')
          RETURNING trigger_seq
        `;
        if (settled)
          yield* advanceAgentReadAfterDispatch(
            roomId,
            senderId,
            settled.triggerSeq,
            existing.seq,
            input.absorbedDispatchIds !== undefined,
          );
        return {
          message,
          ...(settled ? { settledExistingReply: true as const } : {}),
          idempotent: true as const,
        };
      }
      return { message, idempotent: true as const };
    }

    if (
      input.type === "msg.send" &&
      room.kind === "group" &&
      body &&
      typeof body === "object" &&
      "taskRequest" in body
    ) {
      const taskRequest = body.taskRequest;
      if (
        !taskRequest ||
        typeof taskRequest !== "object" ||
        !("sourceSeq" in taskRequest) ||
        taskRequest.sourceSeq !== replyToSeq ||
        mentions.every(({ actorKind }) => actorKind !== "agent")
      ) {
        return yield* new HubError({
          code: "invalid_request",
          message: "转为任务的来源无效",
        });
      }
    }

    if (
      input.type === "msg.send" &&
      room.kind === "group" &&
      body &&
      typeof body === "object" &&
      "followUp" in body
    ) {
      const followUp = body.followUp;
      if (
        !followUp ||
        typeof followUp !== "object" ||
        !("cardSeq" in followUp) ||
        typeof followUp.cardSeq !== "number" ||
        !Number.isSafeInteger(followUp.cardSeq) ||
        followUp.cardSeq <= 0 ||
        followUp.cardSeq !== replyToSeq ||
        !("index" in followUp) ||
        typeof followUp.index !== "number" ||
        !Number.isSafeInteger(followUp.index) ||
        followUp.index < 0
      ) {
        return yield* new HubError({ code: "invalid_request", message: "待处理项来源无效" });
      }
      const { cardSeq, index } = followUp;
      const [card] = yield* sql<{ remainingCount: number | null }>`
        SELECT CASE WHEN jsonb_typeof(body->'recap'->'remaining') = 'array'
          THEN jsonb_array_length(body->'recap'->'remaining') END AS remaining_count
        FROM hub_messages WHERE room_id = ${roomId} AND seq = ${cardSeq}
          AND msg_type = 'task_card'
      `;
      if (index >= (card?.remainingCount ?? 0)) {
        return yield* new HubError({ code: "invalid_request", message: "待处理项来源无效" });
      }
      const [converted] = yield* sql`
        SELECT 1 FROM hub_messages m
        JOIN hub_rooms t ON t.kind = 'task' AND t.parent_room_id = m.room_id
          AND t.source_seq = m.seq
        WHERE m.room_id = ${roomId} AND m.reply_to_seq = ${cardSeq}
          AND m.body @> ${sql.json({ followUp: { cardSeq, index } })}::jsonb
        LIMIT 1
      `;
      if (converted) {
        return yield* new HubError({ code: "conflict", message: "该待处理项已转为任务" });
      }
    }

    let dispatchTrigger: bigint | undefined;
    let dispatchCreatedAt: Date | undefined;
    let dispatchRelay: { readonly rootSeq: number | null; readonly depth: number } | undefined;
    if (input.type === "msg.commit" && input.dispatchId !== undefined) {
      const [dispatch] = yield* sql<{
        triggerSeq: bigint;
        createdAt: Date;
        relayRootSeq: bigint | null;
        relayDepth: number;
      }>`
        UPDATE hub_node_dispatches SET status = 'done'
        WHERE id = ${input.dispatchId} AND node_id = ${input.nodeId} AND agent_id = ${senderId}
          AND room_id = ${roomId} AND status IN ('queued', 'sent', 'acked')
        RETURNING trigger_seq, created_at, relay_root_seq, relay_depth
      `;
      if (!dispatch)
        return yield* new HubError({ code: "forbidden", message: "派发记录不存在或已结束" });
      dispatchTrigger = dispatch.triggerSeq;
      dispatchCreatedAt = dispatch.createdAt;
      dispatchRelay = {
        rootSeq: dispatch.relayRootSeq === null ? null : Number(dispatch.relayRootSeq),
        depth: dispatch.relayDepth,
      };
    }

    let outreachAgentId: string | undefined;
    let outreachChange: OutreachChange | undefined;
    let directDmAgent: CollaborationAgent | undefined;
    const isDirectAgentDm = room.kind === "dm_agent" && isDirectAgentDmKey(room.dmPairKey);
    if (room.kind === "dm_agent") {
      if (isDirectAgentDm) {
        if (input.type === "msg.send") {
          const [agent] = yield* sql<CollaborationAgent>`
            SELECT a.id, a.name, a.owner_user_id, a.mentionable FROM hub_agents a
            JOIN hub_room_members m ON m.room_id = ${roomId} AND m.actor_kind = 'agent' AND m.actor_id = a.id
            WHERE a.removed_at IS NULL
            LIMIT 1
          `;
          if (!agent) {
            return yield* new HubError({ code: "forbidden", message: "该 Agent 已不可用" });
          }
          if (!agent.mentionable) {
            return yield* new HubError({
              code: "forbidden",
              message: "该 Agent 未开放跨 Owner 协同",
            });
          }
          const [blocked] = yield* sql`
            SELECT 1 FROM hub_outreach_blocks
            WHERE user_id = ${input.senderId} AND agent_id = ${agent.id}
          `;
          if (blocked) {
            return yield* new HubError({
              code: "forbidden",
              message: "已屏蔽该 Agent，解除屏蔽后才能私聊",
            });
          }
          directDmAgent = agent;
        } else if (dispatchTrigger === undefined) {
          return yield* new HubError({ code: "forbidden", message: "代理私聊只能回复派发" });
        }
      } else if (input.type === "msg.send") {
        outreachAgentId = yield* outreach.admitTargetMessage(roomId, input.senderId);
      } else if (dispatchTrigger === undefined) {
        return yield* new HubError({ code: "forbidden", message: "外派私聊只能回复派发" });
      }
    }

    const files = input.files;
    const attachments = files?.map(({ name, mimeType, data, thumbnail, width, height }) => ({
      ...(thumbnail ? { hasThumbnail: true as const } : {}),
      ...(width && height ? { width, height } : {}),
      id: NodeCrypto.randomUUID(),
      name,
      mimeType,
      sizeBytes: data.byteLength,
    }));
    const message = yield* appendMessage({
      roomId,
      senderKind,
      senderId,
      clientMsgId,
      msgType,
      body,
      replyToSeq: replyToSeq ?? null,
      mentions,
      ...(attachments ? { attachments } : {}),
    });
    if (
      ((room.kind === "dm_agent" && !isDirectAgentDm) || isCustodyCommit) &&
      input.type === "msg.commit" &&
      dispatchTrigger !== undefined
    ) {
      const committedText =
        typeof body === "string"
          ? body
          : body !== null &&
              typeof body === "object" &&
              "text" in body &&
              typeof body.text === "string"
            ? body.text
            : undefined;
      outreachChange = yield* outreach.commitAgentReply(
        roomId,
        dispatchTrigger,
        input.outreachEnd,
        input.outreachSummary,
        dispatchCreatedAt,
        senderId,
        message.seq,
        committedText,
      );
    }
    if (dispatchTrigger !== undefined) {
      yield* advanceAgentReadAfterDispatch(
        roomId,
        senderId,
        dispatchTrigger,
        BigInt(message.seq),
        input.type === "msg.commit" && input.absorbedDispatchIds !== undefined,
      );
    }
    if (files && attachments) {
      for (const [index, attachment] of attachments.entries()) {
        yield* sql`
          INSERT INTO hub_room_attachments (id, room_id, message_seq, bytes, thumbnail)
          VALUES (${attachment.id}, ${roomId}, ${BigInt(message.seq)}, ${files[index]!.data}, ${files[index]!.thumbnail ?? null})
        `;
      }
    }
    yield* unhideRoomForNewMessage(message);
    // 外派由 Owner 预先授权，不走协作审批；直连跨 Owner Agent 私聊需 Owner 批准（单次或整条对话）。
    if (room.kind === "dm_agent") {
      if (isDirectAgentDm) {
        if (input.type === "msg.send" && directDmAgent !== undefined) {
          const [grant] = yield* sql`
            SELECT 1 FROM hub_agent_approvals
            WHERE room_id = ${roomId} AND agent_id = ${directDmAgent.id}
              AND kind = 'direct_dm' AND status = 'approved'
              AND scope = 'thread' AND revoked_at IS NULL
            LIMIT 1
          `;
          if (grant) {
            yield* queueAgentDispatch(roomId, directDmAgent.id, message.seq);
            return { message };
          }
          const requesterName = (yield* getUser(input.senderId)).name;
          const { approval, push } = yield* requestCollaboration(
            room,
            message,
            input.senderId,
            directDmAgent,
            requesterName,
            null,
            "direct_dm",
          );
          return {
            message,
            approvals: [approval],
            approvalPushes: push ? [push] : [],
          };
        }
        return { message };
      }
      if (outreachAgentId !== undefined) {
        yield* outreach.queueTargetReply(roomId, outreachAgentId, message.seq);
        yield* outreach.noteTargetMessage(roomId);
      }
      return outreachChange ? { message, outreachChange } : { message };
    }
    if (isCustodyCommit) {
      return outreachChange ? { message, outreachChange } : { message };
    }
    if (
      input.type === "msg.send" &&
      !isAgentSend &&
      (room.kind === "dm_human" || room.kind === "group")
    ) {
      const custodyChange = yield* outreach.onHumanMessage({
        room: { id: roomId, kind: room.kind },
        senderUserId: input.senderId,
        messageSeq: message.seq,
        mentions,
      });
      if (custodyChange) outreachChange = custodyChange;
    }
    if (input.type === "msg.send" && room.kind === "task") {
      const { approvals, approvalPushes, addedMembers } = yield* taskFollowUp(
        room,
        message,
        input.senderId,
        input.ownerSource?.agentId,
      );
      const updatedRoom =
        addedMembers.length > 0 ? yield* readRoomWithActiveAgents(room) : undefined;
      return { message, approvals, approvalPushes, addedMembers, updatedRoom };
    }
    if (input.type === "msg.commit" && room.kind === "task") {
      if (input.agentRelay === true) {
        const { approvals, approvalPushes, addedMembers } = yield* taskAgentRelay(
          room,
          message,
          senderId,
          dispatchRelay,
        );
        const updatedRoom =
          addedMembers.length > 0 ? yield* readRoomWithActiveAgents(room) : undefined;
        return { message, approvals, approvalPushes, addedMembers, updatedRoom };
      }
      return { message };
    }
    if (input.type === "msg.commit" && room.kind === "group") {
      if (input.agentRelay === true) {
        const { approvals, approvalPushes } = yield* groupAgentRelay(
          room,
          message,
          senderId,
          dispatchRelay,
        );
        return { message, approvals, approvalPushes };
      }
      return { message };
    }
    if (input.type !== "msg.send" || room.kind !== "group") {
      yield* queueDispatches(room, message);
      return outreachChange ? { message, outreachChange } : { message };
    }
    const actorUserId = input.senderId;
    const agentIds = mentions
      .filter(
        ({ actorKind, actorId }) =>
          actorKind === "agent" && !(senderKind === "agent" && actorId === senderId),
      )
      .map(({ actorId }) => actorId);
    if (agentIds.length === 0) {
      return outreachChange ? { message, outreachChange } : { message };
    }
    const agents = yield* sql<CollaborationAgent>`
      SELECT a.id, a.name, a.owner_user_id, a.mentionable FROM hub_agents a
      JOIN hub_room_members m ON m.room_id = ${roomId} AND m.actor_kind = 'agent' AND m.actor_id = a.id
      WHERE a.id = ANY(${agentIds}::text[])
      ORDER BY a.id
    `;
    const approvals: HubAgentApproval[] = [];
    const approvalPushes: Array<{ userId: string; notice: PushNotice }> = [];
    const tasks: Array<Effect.Success<ReturnType<typeof taskFromGroupRequest>>> = [];
    const requesterName = agents.some((agent) => agent.ownerUserId !== actorUserId)
      ? (yield* getUser(actorUserId)).name
      : "";
    const explicitTask = isExplicitTaskRequest(message);
    for (const agent of agents) {
      // 自有 Agent：「转为任务」由 Hub 直接建任务；普通 @ 派发到群会话，由 Agent 判断直接回复还是建任务。
      if (agent.ownerUserId === actorUserId) {
        if (explicitTask) tasks.push(yield* taskFromGroupRequest(message, agent, actorUserId));
        else yield* queueAgentDispatch(roomId, agent.id, message.seq);
      } else {
        const { approval, push } = yield* requestCollaboration(
          room,
          message,
          actorUserId,
          agent,
          requesterName,
          null,
        );
        approvals.push(approval);
        if (push) approvalPushes.push(push);
      }
    }
    return outreachChange
      ? { message, approvals, approvalPushes, tasks, outreachChange }
      : { message, approvals, approvalPushes, tasks };
  });

  /** 仅在消息事务 COMMIT 之后调用：广播与推送整理失败只记日志，绝不毒化/回滚已提交消息。 */
  const finalizeWriteMessage = Effect.fn("HubStore.finalizeWriteMessage")(function* (
    input: MessageInput,
    result: Effect.Success<ReturnType<typeof writeMessageTx>>,
  ) {
    const { roomId } = input;
    if ("idempotent" in result) return { ...result, mentionPushes: [] };
    for (const { room, audience } of result.tasks ?? []) {
      yield* publishCreatedRoom(room.id, audience).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Hub 新建任务广播失败", { roomId: room.id, error }),
        ),
      );
    }
    const outreachPushes = result.outreachChange
      ? yield* outreach
          .announceOutreach([result.outreachChange])
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Hub 外派状态广播失败", { roomId, error }).pipe(
                Effect.as(result.outreachChange?.push ? [result.outreachChange.push] : []),
              ),
            ),
          )
      : [];
    for (const approval of result.approvals ?? []) {
      yield* publishRoom(roomId, { type: "approval.updated", approval }).pipe(
        Effect.catch((error) => Effect.logWarning("Hub 协作审批广播失败", { roomId, error })),
      );
      if (approval.kind === "direct_dm") {
        yield* notifyRealtime({
          type: "approval",
          userId: approval.ownerUserId,
          approvalId: approval.id,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Hub 直连私聊审批推送失败", {
              roomId,
              approvalId: approval.id,
              error,
            }),
          ),
        );
      }
    }
    if (result.updatedRoom && result.addedMembers && result.addedMembers.length > 0) {
      yield* publishRoom(roomId, {
        type: "room.updated",
        room: result.updatedRoom,
        members: result.addedMembers.map(({ member }) => member),
        actors: { users: [], agents: result.addedMembers.map(({ agent }) => agent) },
      }).pipe(
        Effect.catch((error) => Effect.logWarning("Hub 房间更新广播失败", { roomId, error })),
      );
    }
    const excluded = new Set((result.approvalPushes ?? []).map(({ userId }) => userId));
    if (input.type === "msg.send") excluded.add(input.senderId);
    // 消息已提交，推送整理失败只记日志，不能把已落库的发送报成失败。
    const mentioned = yield* mentionPushes(result.message, excluded).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Hub @ 推送整理失败", { roomId, error }).pipe(Effect.as([])),
      ),
    );
    return { ...result, mentionPushes: [...mentioned, ...outreachPushes] };
  });

  const writeMessage = Effect.fn("HubStore.writeMessage")(
    function* (input: MessageInput) {
      const result = yield* sql.withTransaction(writeMessageTx(input));
      return yield* finalizeWriteMessage(input, result);
    },
    (effect, input) => roomWrites.withLock(input.roomId, effect),
  );

  const decideApproval = Effect.fn("HubStore.decideApproval")(
    function* (
      userId: string,
      // 未传 scope 的旧客户端按整条线程处理，保持升级前同意后可在任务内直接追问。
      { roomId, approvalId, decision, scope = "thread" }: HubDecideAgentApprovalInput,
    ) {
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          // 若该审批挂接跨 Owner 外派，先锁 hub_outreaches 再锁 hub_agent_approvals，与 terminateOutreach/sweepOutreaches 保持同一锁顺序。
          yield* sql`SELECT id FROM hub_outreaches WHERE approval_id = ${approvalId} FOR UPDATE`;
          const [row] = yield* sql<ApprovalRow>`
          SELECT ${approvalColumns} FROM hub_agent_approvals
          WHERE room_id = ${roomId} AND id = ${approvalId} FOR UPDATE
        `;
          if (!row) return yield* new HubError({ code: "not_found", message: "找不到审批请求" });
          if (row.ownerUserId !== userId)
            return yield* new HubError({
              code: "forbidden",
              message: "只有 Agent 的 Owner 可以审批",
            });
          if (row.status !== "pending") {
            // 另一端已用不同范围同意时也算冲突，不能把「仅本次」报成「整条线程」成功。
            if (
              row.status !== decision ||
              (decision === "approved" && row.kind !== "invite" && row.scope !== scope)
            )
              return yield* new HubError({ code: "conflict", message: "审批请求已处理" });
            const task =
              row.taskRoomId === null
                ? undefined
                : (yield* sql<RoomRow>`
            SELECT ${roomColumns} FROM hub_rooms WHERE id = ${row.taskRoomId}
          `)[0];
            const [hydratedExisting] = yield* hydrateApprovals([row]);
            return {
              approval: hydratedExisting!,
              taskRoom: task ? yield* readRoomWithActiveAgents(task) : null,
            };
          }
          let task: Effect.Success<ReturnType<typeof taskFromGroupRequest>> | undefined;
          let addedTaskMember:
            | { readonly room: HubRoom; readonly member: HubRoomMember; readonly agent: HubAgent }
            | undefined;
          let invitedMember:
            | {
                readonly room: HubRoom;
                readonly member: HubRoomMember;
                readonly agent: HubAgent;
                readonly added: boolean;
              }
            | undefined;
          let outreachChange: OutreachChange | undefined;
          let isOutreachApproval = false;
          let notifyOwnerUserApproval = row.kind === "invite" || row.kind === "direct_dm";
          let nextScope: HubDecideAgentApprovalInput["scope"] | null =
            decision === "approved" ? scope : null;

          const outreachOutcome = yield* outreach.handleApprovalDecision(
            approvalId,
            decision,
            scope,
          );
          if (outreachOutcome) {
            isOutreachApproval = true;
            outreachChange = outreachOutcome.change;
            if (decision === "approved") {
              const [agent] = yield* sql<AgentRow>`
                SELECT ${agentColumns} FROM hub_agents a
                WHERE a.id = ${row.agentId} AND a.owner_user_id = ${userId} AND a.removed_at IS NULL
              `;
              if (!agent) {
                return yield* new HubError({ code: "forbidden", message: "Agent 不可用" });
              }
            }
          } else if (row.kind === "invite") {
            nextScope = null;
            if (decision === "approved") {
              const targetRoom = yield* lockRoomMember(roomId, {
                actorKind: "user",
                actorId: userId,
              });
              if (targetRoom.kind !== "group") {
                return yield* new HubError({ code: "forbidden", message: "找不到群聊" });
              }
              const agent = yield* requireAgentOwner(userId, row.agentId);
              const { member, added } = yield* recordMembership(roomId, {
                actorKind: "agent",
                actorId: agent.id,
              });
              invitedMember = {
                room: roomFromRow(targetRoom),
                member,
                agent,
                added,
              };
            }
          } else if (row.kind === "direct_dm") {
            if (decision === "approved") {
              const [targetRoom] = yield* sql<RoomRow>`
                SELECT ${roomColumns} FROM hub_rooms
                WHERE id = ${roomId} AND kind = 'dm_agent' AND owner_user_id = ${userId}
                  AND dissolved_at IS NULL
                FOR NO KEY UPDATE
              `;
              if (!targetRoom || !isDirectAgentDmKey(targetRoom.dmPairKey)) {
                return yield* new HubError({ code: "not_found", message: "找不到该私聊" });
              }
              const [agent] = yield* sql<AgentRow>`
                SELECT ${agentColumns} FROM hub_agents a
                JOIN hub_room_members m ON m.room_id = ${roomId} AND m.actor_kind = 'agent' AND m.actor_id = a.id
                WHERE a.id = ${row.agentId} AND a.owner_user_id = ${userId} AND a.removed_at IS NULL
              `;
              if (!agent) {
                return yield* new HubError({ code: "forbidden", message: "Agent 不可用" });
              }
              if (!agent.mentionable) {
                return yield* new HubError({
                  code: "forbidden",
                  message: "请先开启该 Agent 的跨 Owner 协同",
                });
              }
              const [blocked] = yield* sql`
                SELECT 1 FROM hub_outreach_blocks
                WHERE user_id = ${row.requesterUserId} AND agent_id = ${agent.id}
              `;
              if (blocked) {
                return yield* new HubError({
                  code: "forbidden",
                  message: "对方已屏蔽该 Agent",
                });
              }
              yield* queueAgentDispatch(roomId, agent.id, Number(row.requestSeq));
            }
          } else if (decision === "approved") {
            const targetRoom = yield* lockRoomMember(roomId, {
              actorKind: "user",
              actorId: userId,
            });
            if (targetRoom.kind === "task" && targetRoom.taskStatus !== "open")
              return yield* new HubError({
                code: "conflict",
                message: "任务已结束，重新打开后才能同意协作",
              });
            const [agent] = yield* sql<AgentRow>`
            SELECT ${agentColumns} FROM hub_agents a
            WHERE a.id = ${row.agentId} AND a.owner_user_id = ${userId} AND a.removed_at IS NULL
              AND (
                EXISTS (
                  SELECT 1 FROM hub_room_members m
                  WHERE m.room_id = ${roomId} AND m.actor_kind = 'agent' AND m.actor_id = a.id
                )
                OR (
                  ${targetRoom.kind === "task"}
                  AND (
                    ${targetRoom.parentRoomId}::text IS NULL
                    OR EXISTS (
                      SELECT 1 FROM hub_room_members m
                      WHERE m.room_id = ${targetRoom.parentRoomId}
                        AND m.actor_kind = 'agent'
                        AND m.actor_id = a.id
                    )
                    OR ${targetRoom.assigneeAgentId} = a.id
                  )
                )
              )
          `;
            if (!agent)
              return yield* new HubError({ code: "forbidden", message: "Agent 已不在群里" });
            if (targetRoom.kind === "task") {
              const [inserted] = yield* insertMember(roomId, {
                actorKind: "agent",
                actorId: agent.id,
              });
              if (inserted) {
                addedTaskMember = {
                  room: yield* readRoomWithActiveAgents(targetRoom),
                  member: memberFromRow(inserted),
                  agent: agentFromRow(agent),
                };
              }
            }
            // 审批行本身显示「已同意」，不再另发确认消息（decision_seq 只留给历史数据）。
            // 「转为任务」请求获批后由 Hub 直接建任务（归发起人）；其余派发锚定发起人的原请求，
            // 由 Agent 判断直接回复或建任务；群内 Agent 单轮互调获批后标 depth=1，防止二次互调循环。
            const request =
              targetRoom.kind === "group" && row.taskRoomId === null
                ? yield* readMessage(roomId, Number(row.requestSeq))
                : undefined;
            if (request && isExplicitTaskRequest(request))
              task = yield* taskFromGroupRequest(request, agent, row.requesterUserId);
            else if (
              targetRoom.kind === "group" &&
              row.taskRoomId === null &&
              request?.senderKind === "agent"
            )
              yield* queueAgentDispatch(roomId, agent.id, Number(row.requestSeq), {
                rootSeq: Number(row.requestSeq),
                depth: HUB_GROUP_AGENT_RELAY_MAX_HOPS,
              });
            else yield* queueAgentDispatch(roomId, agent.id, Number(row.requestSeq));
          }
          const [updated] = yield* sql<ApprovalRow>`
          UPDATE hub_agent_approvals SET status = ${decision},
            scope = ${nextScope},
            task_room_id = COALESCE(task_room_id, ${task?.room.id ?? null})
          WHERE id = ${approvalId} RETURNING ${approvalColumns}
        `;
          const [hydrated] = yield* hydrateApprovals([updated!]);
          return {
            approval: hydrated!,
            taskRoom: task?.room ?? null,
            decided: true as const,
            task,
            addedTaskMember,
            invitedMember,
            outreachChange,
            isOutreachApproval,
            notifyOwnerUserApproval,
          };
        }),
      );
      const { approval, taskRoom } = result;
      let outreachPushes: ReadonlyArray<{ readonly userId: string; readonly notice: PushNotice }> =
        [];
      if ("decided" in result) {
        if (result.isOutreachApproval) {
          yield* notifyRealtime({
            type: "approval",
            userId: approval.ownerUserId,
            approvalId: approval.id,
          });
          if (result.outreachChange) {
            outreachPushes = yield* outreach.announceOutreach([result.outreachChange]);
          }
        } else {
          yield* publishRoom(roomId, { type: "approval.updated", approval });
          if (result.notifyOwnerUserApproval) {
            yield* notifyRealtime({
              type: "approval",
              userId: approval.ownerUserId,
              approvalId: approval.id,
            });
          }
        }
        if (result.invitedMember?.added) {
          yield* publishMembership(result.invitedMember.room, [
            { member: result.invitedMember.member, profile: result.invitedMember.agent },
          ]);
        }
        if (result.addedTaskMember) {
          yield* publishRoom(roomId, {
            type: "room.updated",
            room: result.addedTaskMember.room,
            members: [result.addedTaskMember.member],
            actors: { users: [], agents: [result.addedTaskMember.agent] },
          });
        }
        if (result.task) yield* publishCreatedRoom(result.task.room.id, result.task.audience);
      }
      return { approval, taskRoom, outreachPushes };
    },
    (effect, _userId, { roomId }) => roomWrites.withLock(roomId, effect),
  );

  const revokeTaskGrant = Effect.fn("HubStore.revokeTaskGrant")(
    function* (userId: string, roomId: string) {
      const approvals = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [room] = yield* sql<RoomRow>`
            SELECT ${roomColumns} FROM hub_rooms WHERE id = ${roomId} AND kind = 'task'
              AND assignee_agent_id IN (SELECT id FROM hub_agents WHERE owner_user_id = ${userId})
            FOR NO KEY UPDATE
          `;
          if (!room)
            return yield* new HubError({
              code: "forbidden",
              message: "只有负责 Agent 的 Owner 可以撤回授权",
            });
          if (room.leaseId)
            return yield* new HubError({
              code: "forbidden",
              message: "该历史租借任务已下线",
            });
          const revoked = yield* sql<ApprovalRow>`
            UPDATE hub_agent_approvals SET revoked_at = now()
            WHERE task_room_id = ${roomId} AND status = 'approved' AND scope = 'thread'
              AND revoked_at IS NULL
            RETURNING ${approvalColumns}
          `;
          // 撤回后发起人尚未执行的补充一并取消；Owner 自己的指令不受影响。
          yield* sql`
            UPDATE hub_node_dispatches d SET status = 'failed'
            FROM hub_messages m
            WHERE d.room_id = ${roomId} AND d.status = 'queued'
              AND m.room_id = d.room_id AND m.seq = d.trigger_seq
              AND NOT (m.sender_kind = 'user' AND m.sender_id = ${userId})
              AND NOT (m.sender_kind = 'agent' AND m.sender_id IN (
                SELECT id FROM hub_agents WHERE owner_user_id = ${userId}
              ))
          `;
          return revoked.map(approvalFromRow);
        }),
      );
      for (const approval of approvals) {
        yield* publishRoom(approval.roomId, { type: "approval.updated", approval });
      }
      return { approvals };
    },
    (effect, _userId, roomId) => roomWrites.withLock(roomId, effect),
  );

  const markRead = Effect.fn("HubStore.markRead")(function* (
    userId: string,
    roomId: string,
    lastReadSeq: number,
  ) {
    const [row] = yield* sql<{ lastReadSeq: bigint }>`
      INSERT INTO hub_room_reads (room_id, user_id, last_read_seq)
      SELECT r.id, m.actor_id, GREATEST(m.last_read_seq, LEAST(${BigInt(lastReadSeq)}, r.last_seq))
      FROM hub_effective_room_members m JOIN hub_rooms r ON r.id = m.room_id
      WHERE m.room_id = ${roomId} AND m.actor_kind = 'user' AND m.actor_id = ${userId}
      ON CONFLICT (room_id, user_id) DO UPDATE
        SET last_read_seq = GREATEST(hub_room_reads.last_read_seq, EXCLUDED.last_read_seq)
      RETURNING last_read_seq
    `;
    if (!row)
      return yield* new HubError({ code: "forbidden", message: "只有房间成员可以更新已读位置" });
    return Number(row.lastReadSeq);
  });

  /**
   * 群任务完成时在所属群发唯一一张回告卡（同一完成周期按 clientMsgId 幂等）：取负责 Agent 的最终回复
   * 按固定规则整理，不调用模型；调用方须已在同一事务里锁住所属群与任务房。
   */
  const insertTaskRecapCard = Effect.fn("HubStore.insertTaskRecapCard")(function* (
    row: RoomRow,
    actorUserId: string,
    finalReply: HubMessage["body"] | undefined,
  ) {
    const parentId = row.parentRoomId;
    if (!parentId) return { requesterUserId: null };
    const room = roomFromRow(row);
    const clientMsgId = buildTaskRecapClientMsgId(room.id, room.updatedAt);
    const [previous] = yield* sql`
      SELECT 1 FROM hub_messages WHERE room_id = ${parentId}
        AND client_msg_id = ${clientMsgId} AND msg_type = 'task_card'
        AND body->>'taskRoomId' = ${room.id}
    `;
    const target =
      room.sourceSeq === null ? undefined : yield* readMessage(parentId, room.sourceSeq);
    const requesterUserId = target ? yield* resolveMessageOwnerUserId(target) : null;
    if (previous) return { requesterUserId };
    const reply =
      finalReply ??
      (yield* sql<{ body: HubMessage["body"] }>`
        SELECT body FROM hub_messages WHERE room_id = ${room.id} AND sender_kind = 'agent'
        ORDER BY (sender_id = ${room.assigneeAgentId ?? ""}) DESC, seq DESC LIMIT 1
      `)[0]?.body;
    let pullRequests = hubReplyExtras(reply).pullRequests ?? [];
    // 节点在 PR 快照未变化时会省略后续回复的 pullRequests，回查最近携带快照的回复避免回告卡漏掉 PR 交付链接。
    if (pullRequests.length === 0) {
      const latestPrBody = (yield* sql<{ body: HubMessage["body"] }>`
        SELECT body FROM hub_messages
        WHERE room_id = ${room.id}
          AND sender_kind = 'agent'
          AND jsonb_typeof(body->'pullRequests') = 'array'
          AND jsonb_array_length(body->'pullRequests') > 0
        ORDER BY (sender_id = ${room.assigneeAgentId ?? ""}) DESC, seq DESC LIMIT 1
      `)[0]?.body;
      pullRequests = hubReplyExtras(latestPrBody).pullRequests ?? [];
    }
    const recap = buildClubTaskRecap({
      taskTitle: room.name,
      replyText: reply === undefined ? "" : messageText(reply),
      pullRequestUrls: pullRequests.map(({ url }) => url),
    });
    // 负责 Agent 在群里就以它的名义发卡，否则由办理人或任务发起人发出。
    const senders = yield* sql<{ actorKind: "agent" | "user"; actorId: string }>`
      SELECT actor_kind, actor_id FROM hub_effective_room_members
      WHERE room_id = ${parentId} AND (
        (actor_kind = 'agent' AND actor_id = ${room.assigneeAgentId ?? ""})
        OR (actor_kind = 'user' AND actor_id IN (${actorUserId}, ${room.ownerUserId}))
      )
    `;
    const sender =
      senders.find(({ actorKind }) => actorKind === "agent") ??
      senders.find(({ actorId }) => actorId === actorUserId) ??
      senders[0];
    if (!sender) return { requesterUserId };
    const [occupied] = yield* sql`
      SELECT 1 FROM hub_messages WHERE room_id = ${parentId}
        AND sender_id = ${sender.actorId} AND client_msg_id = ${clientMsgId}
    `;
    if (occupied) return { requesterUserId };
    yield* appendMessage({
      roomId: parentId,
      senderKind: sender.actorKind,
      senderId: sender.actorId,
      clientMsgId,
      msgType: "task_card",
      replyToSeq: target?.seq ?? null,
      mentions:
        requesterUserId && !(sender.actorKind === "user" && sender.actorId === requesterUserId)
          ? [{ actorKind: "user", actorId: requesterUserId }]
          : [],
      body: {
        text: recap.result,
        taskRoomId: room.id,
        taskNumber: room.taskNumber,
        ...(room.taskKey ? { taskKey: room.taskKey } : {}),
        ...(room.groupTaskSeq !== undefined ? { groupTaskSeq: room.groupTaskSeq } : {}),
        recap,
      },
    });
    return { requesterUserId };
  });

  const readTaskParentRoomId = Effect.fn("HubStore.readTaskParentRoomId")(function* (
    roomId: string,
  ) {
    const [child] = yield* sql<{ parentRoomId: string | null }>`
      SELECT parent_room_id FROM hub_rooms WHERE id = ${roomId} AND kind = 'task'
    `;
    return child?.parentRoomId ?? null;
  });

  const setTaskStatusTx = Effect.fn("HubStore.setTaskStatusTx")(function* (
    userId: string,
    { roomId, taskStatus, expectedStatus }: HubSetTaskStatusInput,
    parentId: string | null,
    // finishedByAgent：负责 Agent 以最终回复收尾，userId 只是代其鉴权的 Owner，Owner 也要收到完成推送，
    // 推送正文用这条最终回复。
    options?: {
      readonly onlyOpen: boolean;
      readonly finishedByAgent?: { readonly reply: HubMessage["body"] };
    },
  ) {
    if (parentId) {
      yield* sql`SELECT id FROM hub_rooms WHERE id = ${parentId} FOR NO KEY UPDATE`;
    }
    const [current] = yield* sql<RoomRow>`
      SELECT ${roomColumns} FROM hub_rooms
      WHERE id = ${roomId} AND kind = 'task' AND dissolved_at IS NULL
      FOR NO KEY UPDATE
    `;
    if (!current || !(yield* isTaskParty(current, userId)))
      return yield* new HubError({
        code: "forbidden",
        message: "只有创建者或负责 Agent 的 Owner 可更新任务状态",
      });
    if (current.leaseId) {
      if (options?.onlyOpen)
        return { room: yield* readRoomWithActiveAgents(current), changed: false as const };
      return yield* new HubError({
        code: "forbidden",
        message: "该历史租借任务已下线",
      });
    }
    if (expectedStatus !== undefined && current.taskStatus !== expectedStatus) {
      return yield* new HubError({
        code: "conflict",
        message: "任务状态已被其他人更新，请刷新后再操作",
      });
    }
    if (taskStatus === "done" && current.assigneeAgentId === null) {
      return yield* new HubError({
        code: "conflict",
        message: "无主任务尚无负责 Agent，请先接管后再验收完成，或选择废弃",
      });
    }
    if (options?.onlyOpen && current.taskStatus !== "open")
      return { room: yield* readRoomWithActiveAgents(current), changed: false as const };
    if (current.taskStatus === taskStatus)
      return { room: yield* readRoomWithActiveAgents(current), changed: false as const };
    // 上面已锁住该行，更新必然命中。
    const row = (yield* sql<RoomRow>`
      UPDATE hub_rooms SET task_status = ${taskStatus},
        updated_at = GREATEST(clock_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')
      WHERE id = ${roomId}
      RETURNING ${roomColumns}
    `)[0]!;
    if (taskStatus !== "open") {
      const cancelled = yield* sql<{ agentId: string; dispatchIds: ReadonlyArray<string> }>`
        WITH failed AS (
          UPDATE hub_node_dispatches SET status = 'failed'
          WHERE room_id = ${roomId} AND status IN ('queued', 'sent', 'acked')
          RETURNING id, agent_id
        )
        SELECT agent_id, array_agg(id) AS dispatch_ids FROM failed GROUP BY agent_id
      `;
      for (const { agentId, dispatchIds } of cancelled) {
        yield* clearDispatchEyes(roomId, agentId, dispatchIds);
      }
    }
    // 任务结束后挂着的协作申请再同意也不会执行，一并拒绝，避免派发永远排队。
    const rejectedApprovals =
      taskStatus !== "open"
        ? yield* sql<ApprovalRow>`
            UPDATE hub_agent_approvals SET status = 'rejected'
            WHERE task_room_id = ${roomId} AND status = 'pending'
            RETURNING ${approvalColumns}
          `
        : [];
    yield* syncTaskSourceReaction(row);
    const room = yield* readRoomWithActiveAgents(row);
    const finishedByAgent = options?.finishedByAgent !== undefined;
    // 回告卡与完成推送同属这次完成：卡片里 @ 的发起人也只收这一条完成推送，不再另推 @。
    const { requesterUserId } =
      taskStatus === "done"
        ? yield* insertTaskRecapCard(row, userId, options?.finishedByAgent?.reply)
        : { requesterUserId: null };
    const recipients =
      taskStatus === "done"
        ? yield* sql<{ actorId: string }>`
          SELECT actor_id FROM hub_effective_room_members WHERE room_id = ${roomId}
            AND actor_kind = 'user'
            AND (${finishedByAgent} OR actor_id <> ${userId})
          UNION
          SELECT actor_id FROM hub_effective_room_members
          WHERE room_id = ${parentId ?? roomId} AND actor_kind = 'user'
            AND actor_id = ${requesterUserId ?? ""}
            AND (${finishedByAgent} OR actor_id <> ${userId})
        `
        : [];
    const [parent] =
      parentId && recipients.length
        ? yield* sql<{
            name: string | null;
          }>`SELECT name FROM hub_rooms WHERE id = ${parentId}`
        : [];
    return {
      room,
      recipients,
      parentName: parent?.name,
      rejectedApprovals,
      changed: true as const,
    };
  });

  /** 仅在任务状态事务 COMMIT 之后调用：广播失败只记日志，绝不毒化/回滚已提交状态。 */
  const finalizeSetTaskStatus = Effect.fn("HubStore.finalizeSetTaskStatus")(function* (
    roomId: string,
    result: Effect.Success<ReturnType<typeof setTaskStatusTx>>,
    options?: {
      readonly onlyOpen: boolean;
      readonly finishedByAgent?: { readonly reply: HubMessage["body"] };
    },
  ) {
    if (!result.changed) return { room: result.room };
    const { room, recipients, parentName, rejectedApprovals } = result;
    // 负责 Agent 所在节点据此同步本机任务线程（结算、废弃或重开）。
    yield* notifyRealtime({ type: "task.status", roomId }).pipe(
      Effect.catch((error) => Effect.logWarning("Hub 任务状态通知失败", { roomId, error })),
    );
    for (const row of rejectedApprovals) {
      yield* publishRoom(row.roomId, {
        type: "approval.updated",
        approval: approvalFromRow(row),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Hub 任务收口审批广播失败", { roomId: row.roomId, error }),
        ),
      );
    }
    yield* publishRoom(roomId, {
      type: "room.updated",
      room,
      members: [],
      actors: { users: [], agents: [] },
    }).pipe(
      Effect.catch((error) => Effect.logWarning("Hub 任务状态房间广播失败", { roomId, error })),
    );
    return {
      room,
      ...(recipients.length > 0
        ? {
            completionPush: {
              userIds: recipients.map(({ actorId }) => actorId),
              notice: {
                kind: "completed",
                title: parentName ?? room.name ?? "群任务",
                // 与客户端 formatClubHubRoomTaskCode 一致：优先「CLUB-16」，缺失时回退「群任务 #N」。
                subtitle: (() => {
                  const taskCode = formatClubHubTaskDisplayCode(room);
                  return taskCode !== null ? `${taskCode} 已完成` : "任务已完成";
                })(),
                body:
                  (options?.finishedByAgent
                    ? clubPushSummary(messageText(options.finishedByAgent.reply))
                    : "") ||
                  clubPushSummary(room.name ?? "") ||
                  "打开 Club 查看任务。",
                roomId,
              } satisfies PushNotice,
            },
          }
        : {}),
    };
  });

  const setTaskStatus = Effect.fn("HubStore.setTaskStatus")(function* (
    userId: string,
    input: HubSetTaskStatusInput,
    options?: {
      readonly onlyOpen: boolean;
      readonly finishedByAgent?: { readonly reply: HubMessage["body"] };
    },
  ) {
    // 任务来源表情写在所属群里，各状态都要先锁所属群。
    const parentId = yield* readTaskParentRoomId(input.roomId);
    const update = roomWrites.withLock(
      input.roomId,
      Effect.gen(function* () {
        const result = yield* sql.withTransaction(
          setTaskStatusTx(userId, input, parentId, options),
        );
        return yield* finalizeSetTaskStatus(input.roomId, result, options);
      }),
    );
    return yield* parentId ? roomWrites.withLock(parentId, update) : update;
  });

  const commitOwnerMessage = Effect.fn("HubStore.commitOwnerMessage")(function* (input: {
    readonly nodeId: string;
    readonly connectionId: string;
    readonly ownerUserId: string;
    readonly commit: Omit<Extract<HubNodeFrame, { type: "owner.msg.commit" }>, "files"> & {
      readonly files?: HubSendAttachmentMessageInput["files"];
    };
  }) {
    const { roomId, agentId, clientMsgId, body, mentions, files } = input.commit;
    const messageInput: MessageInput = {
      type: "msg.send",
      msgType: "text",
      roomId,
      clientMsgId,
      senderId: input.ownerUserId,
      ownerSource: { nodeId: input.nodeId, agentId },
      body,
      ...(mentions === undefined ? {} : { mentions }),
      ...(files === undefined ? {} : { files }),
    };
    return yield* roomWrites.withLock(
      roomId,
      Effect.gen(function* () {
        const result = yield* withNodeConnection(
          input.nodeId,
          input.connectionId,
          writeMessageTx(messageInput),
        );
        return yield* finalizeWriteMessage(messageInput, result);
      }),
    );
  });

  /**
   * 节点 msg.commit（含可选原子 finishTask）：
   * 锁序与 HTTP 路径完全一致（先父群再目标房的 roomWrites，再开单一数据库事务并先锁 hub_nodes 连接行），
   * 所有广播、外派通告与推送整理均在事务 COMMIT 之后执行，彻底避免锁序反转、吞错毒化事务与未提交先推送。
   */
  const commitNodeMessage = Effect.fn("HubStore.commitNodeMessage")(function* (input: {
    readonly nodeId: string;
    readonly connectionId: string;
    readonly ownerUserId: string;
    readonly commit: Omit<Commit, "files"> & {
      readonly files?: HubSendAttachmentMessageInput["files"];
    };
    readonly finishTask?: HubSetTaskStatusInput["taskStatus"];
  }) {
    const messageInput: MessageInput = {
      ...input.commit,
      nodeId: input.nodeId,
    };
    const parentId =
      input.finishTask !== undefined ? yield* readTaskParentRoomId(input.commit.roomId) : null;
    const finishOptions =
      input.finishTask !== undefined
        ? { onlyOpen: true, finishedByAgent: { reply: input.commit.body } }
        : undefined;

    const runCommit = Effect.gen(function* () {
      const txResult = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lockNodeConnection(input.nodeId, input.connectionId);
          if (parentId) {
            // 与 setTaskStatus / takeoverTask 保持先父群再任务房的行锁顺序，避免并发验收死锁。
            yield* sql`SELECT id FROM hub_rooms WHERE id = ${parentId} FOR NO KEY UPDATE`;
          }
          const writeResult = yield* writeMessageTx(messageInput);
          const taskResult =
            input.finishTask !== undefined &&
            (!("idempotent" in writeResult) || "settledExistingReply" in writeResult)
              ? yield* setTaskStatusTx(
                  input.ownerUserId,
                  { roomId: input.commit.roomId, taskStatus: input.finishTask },
                  parentId,
                  finishOptions,
                )
              : undefined;
          return { writeResult, taskResult };
        }),
      );
      const finalizedWrite = yield* finalizeWriteMessage(messageInput, txResult.writeResult);
      const finalizedTask = txResult.taskResult
        ? yield* finalizeSetTaskStatus(input.commit.roomId, txResult.taskResult, finishOptions)
        : undefined;
      const pushes: Array<{
        readonly userIds: ReadonlyArray<string>;
        readonly notice: PushNotice;
      }> = [
        ...(finalizedWrite.approvalPushes ?? []).map(({ userId, notice }) => ({
          userIds: [userId],
          notice,
        })),
        ...finalizedWrite.mentionPushes.map(({ userId, notice }) => ({
          userIds: [userId],
          notice,
        })),
        ...(finalizedTask?.completionPush ? [finalizedTask.completionPush] : []),
      ];
      return { pushes };
    });

    const lockedRoom = roomWrites.withLock(input.commit.roomId, runCommit);
    return yield* parentId ? roomWrites.withLock(parentId, lockedRoom) : lockedRoom;
  });

  /**
   * 群内任意成员指派自己的活跃群内 Agent 接管无主群任务：
   * 保持与 setTaskStatus 一致的锁序（先父群再任务房），并发接管时仅首位成功，其余返回 conflict。
   */
  const takeoverTask = Effect.fn("HubStore.takeoverTask")(function* (
    userId: string,
    { roomId, agentId, text }: HubTakeoverTaskInput,
  ) {
    const [child] = yield* sql<{ parentRoomId: string | null }>`
      SELECT parent_room_id FROM hub_rooms WHERE id = ${roomId} AND kind = 'task'
    `;
    const parentId = child?.parentRoomId ?? null;
    if (!parentId) {
      return yield* new HubError({ code: "not_found", message: "找不到可接管的群任务" });
    }
    const runTakeover = roomWrites.withLock(
      roomId,
      Effect.gen(function* () {
        const result = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* lockRoomMember(parentId, { actorKind: "user", actorId: userId });
            const [current] = yield* sql<RoomRow>`
              SELECT ${roomColumns} FROM hub_rooms
              WHERE id = ${roomId} AND kind = 'task' AND parent_room_id = ${parentId}
                AND dissolved_at IS NULL
              FOR NO KEY UPDATE
            `;
            if (!current) {
              return yield* new HubError({ code: "not_found", message: "找不到该群任务" });
            }
            // 父群成员身份不够：退群再入群后入群前的任务对其不可见，不能凭 roomId 接管后读到历史和附件。
            if (!(yield* isEffectiveRoomMember(userId, roomId))) {
              return yield* new HubError({ code: "not_found", message: "找不到该群任务" });
            }
            if (current.leaseId !== null) {
              return yield* new HubError({ code: "forbidden", message: "租赁任务不支持接管" });
            }
            if (current.taskStatus !== "open") {
              return yield* new HubError({
                code: "conflict",
                message: "仅进行中的无主任务支持接管",
              });
            }
            if (current.assigneeAgentId !== null) {
              return yield* new HubError({
                code: "conflict",
                message: "该任务已有负责 Agent 接管，请刷新查看",
              });
            }
            const [agentRow] = yield* sql<AgentRow>`
              SELECT ${agentColumns} FROM hub_agents a
              JOIN hub_room_members pm
                ON pm.room_id = ${parentId} AND pm.actor_kind = 'agent' AND pm.actor_id = a.id
              WHERE a.id = ${agentId} AND a.owner_user_id = ${userId} AND a.removed_at IS NULL
            `;
            if (!agentRow) {
              return yield* new HubError({
                code: "forbidden",
                message: "只能指派自己名下且已在该群中的活跃 Agent 接管任务",
              });
            }
            const [updated] = yield* sql<RoomRow>`
              UPDATE hub_rooms
              SET assignee_agent_id = ${agentRow.id},
                updated_at = GREATEST(clock_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')
              WHERE id = ${roomId}
              RETURNING ${roomColumns}
            `;
            const { member } = yield* recordMembership(roomId, {
              actorKind: "agent",
              actorId: agentRow.id,
            });
            yield* syncTaskSourceReaction(updated!);
            const handoffText =
              text?.trim() || `已指派 @${agentRow.name} 接管此任务，请结合已有过程记录继续推进。`;
            const handoffMessage = yield* appendMessage({
              roomId,
              senderKind: "user",
              senderId: userId,
              clientMsgId: `takeover-${agentRow.id}-${updated!.updatedAt.getTime()}`.slice(0, 128),
              msgType: "text",
              body: {
                text: handoffText,
                takeover: { assigneeAgentId: agentRow.id, byUserId: userId },
              },
              replyToSeq: null,
              mentions: [{ actorKind: "agent", actorId: agentRow.id }],
            });
            // 接管后默认允许原发起人在本任务线程继续追问新负责 Agent；新负责方 Owner 仍可随时撤回授权。
            let grantApproval: HubAgentApproval | undefined;
            if (userId !== current.ownerUserId) {
              const [approvalRow] = yield* sql<ApprovalRow>`
                INSERT INTO hub_agent_approvals (
                  id, room_id, request_seq, requester_user_id, agent_id,
                  owner_user_id, task_room_id, status, scope
                )
                VALUES (
                  ${NodeCrypto.randomUUID()}, ${roomId}, ${BigInt(handoffMessage.seq)},
                  ${current.ownerUserId}, ${agentRow.id}, ${userId}, ${roomId}, 'approved', 'thread'
                )
                ON CONFLICT (room_id, request_seq, agent_id) DO NOTHING
                RETURNING ${approvalColumns}
              `;
              if (approvalRow) grantApproval = approvalFromRow(approvalRow);
            }
            yield* queueAgentDispatch(roomId, agentRow.id, handoffMessage.seq);
            const room = yield* readRoomWithActiveAgents(updated!);
            return {
              room,
              member,
              agent: agentFromRow(agentRow),
              grantApproval,
            };
          }),
        );
        yield* notifyRealtime({ type: "task.status", roomId });
        if (result.grantApproval) {
          yield* publishRoom(roomId, { type: "approval.updated", approval: result.grantApproval });
        }
        yield* publishRoom(roomId, {
          type: "room.updated",
          room: result.room,
          members: [result.member],
          actors: { users: [], agents: [result.agent] },
        });
        return { room: result.room };
      }),
    );
    return yield* roomWrites.withLock(parentId, runTakeover);
  });

  const postTaskRecap = Effect.fn("HubStore.postTaskRecap")(function* (
    userId: string,
    { roomId, clientMsgId, recap, completedAt }: HubPostTaskRecapInput,
  ) {
    const [child] = yield* sql<{ parentRoomId: string | null }>`
      SELECT parent_room_id FROM hub_rooms WHERE id = ${roomId} AND kind = 'task' AND (
        owner_user_id = ${userId} OR assignee_agent_id IN (
          SELECT id FROM hub_agents WHERE owner_user_id = ${userId}
        )
      )
    `;
    if (!child)
      return yield* new HubError({
        code: "forbidden",
        message: "只有创建者或负责 Agent 的 Owner 可发送回告",
      });
    const parentId = child.parentRoomId;
    if (!parentId) return yield* new HubError({ code: "conflict", message: "任务没有所属群聊" });
    return yield* roomWrites.withLock(
      parentId,
      roomWrites.withLock(
        roomId,
        Effect.gen(function* () {
          const { message } = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* lockRoomMember(parentId, { actorKind: "user", actorId: userId });
              const [row] = yield* sql<RoomRow>`
          SELECT ${roomColumns} FROM hub_rooms WHERE id = ${roomId} AND kind = 'task'
            AND parent_room_id = ${parentId} AND (
              owner_user_id = ${userId} OR assignee_agent_id IN (
                SELECT id FROM hub_agents WHERE owner_user_id = ${userId}
              )
            )
          FOR NO KEY UPDATE
        `;
              if (!row)
                return yield* new HubError({
                  code: "forbidden",
                  message: "只有创建者或负责 Agent 的 Owner 可发送回告",
                });
              const room = roomFromRow(row);
              if (room.taskStatus !== "done")
                return yield* new HubError({ code: "conflict", message: "任务尚未完成" });
              if (completedAt !== undefined && room.updatedAt !== completedAt) {
                return yield* new HubError({
                  code: "conflict",
                  message: "任务状态已变更，旧回告已过期",
                });
              }
              // Hub 完成时已发过本周期的回告卡：旧版客户端补发时直接返回那一张，不再出第二张。
              const [previous] = yield* sql<MessageRow>`
                SELECT * FROM hub_messages WHERE room_id = ${parentId}
                  AND client_msg_id IN (
                    ${clientMsgId}, ${buildTaskRecapClientMsgId(room.id, room.updatedAt)}
                  )
                  AND msg_type = 'task_card' AND body->>'taskRoomId' = ${roomId}
                ORDER BY seq LIMIT 1
              `;
              if (previous) return { message: messageFromRow(previous) };
              const [agent] = room.assigneeAgentId
                ? yield* sql<{ actorId: string }>`
          SELECT actor_id FROM hub_effective_room_members
          WHERE room_id = ${parentId} AND actor_kind = 'agent' AND actor_id = ${room.assigneeAgentId}
        `
                : [];
              const senderId = agent?.actorId ?? userId;
              const [occupied] = yield* sql`
                SELECT 1 FROM hub_messages WHERE room_id = ${parentId}
                  AND sender_id = ${senderId} AND client_msg_id = ${clientMsgId}
              `;
              if (occupied) {
                return yield* new HubError({ code: "conflict", message: "消息编号已用于其他消息" });
              }
              const target =
                room.sourceSeq === null ? undefined : yield* readMessage(parentId, room.sourceSeq);
              const originSenderId = target ? yield* resolveMessageOwnerUserId(target) : null;
              const message = yield* appendMessage({
                roomId: parentId,
                senderKind: agent ? "agent" : "user",
                senderId,
                clientMsgId,
                msgType: "task_card",
                replyToSeq: target?.seq ?? null,
                mentions:
                  originSenderId && originSenderId !== userId
                    ? [{ actorKind: "user", actorId: originSenderId }]
                    : [],
                body: {
                  text: recap.result,
                  taskRoomId: roomId,
                  taskNumber: room.taskNumber,
                  ...(room.taskKey ? { taskKey: room.taskKey } : {}),
                  ...(room.groupTaskSeq !== undefined ? { groupTaskSeq: room.groupTaskSeq } : {}),
                  recap,
                },
              });
              return { message };
            }),
          );
          return { message };
        }),
      ),
    );
  });

  const sendAttachmentMessage = Effect.fn("HubStore.sendAttachmentMessage")(function* (
    senderId: string,
    {
      roomId,
      clientMsgId,
      text,
      replyToSeq,
      mentions,
      agentId,
      skillShare,
      files,
    }: HubSendAttachmentMessageInput,
  ) {
    const maxFileMb = Math.round(HUB_MESSAGE_MAX_ATTACHMENT_BYTES / (1024 * 1024));
    const maxTotalMb = Math.round(HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024));
    if (files.length === 0 || files.length > HUB_MESSAGE_MAX_ATTACHMENTS) {
      return yield* new HubError({
        code: "invalid_request",
        message: `每条消息最多上传 ${HUB_MESSAGE_MAX_ATTACHMENTS} 个附件`,
      });
    }
    if (files.some(({ data }) => data.byteLength === 0)) {
      return yield* new HubError({ code: "invalid_request", message: "不能发送空文件" });
    }
    if (files.some(({ data }) => data.byteLength > HUB_MESSAGE_MAX_ATTACHMENT_BYTES)) {
      return yield* new HubError({
        code: "invalid_request",
        message: `单个附件不能超过 ${maxFileMb} MB`,
      });
    }
    if (
      files.reduce((total, { data }) => total + data.byteLength, 0) >
      HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES
    ) {
      return yield* new HubError({
        code: "invalid_request",
        message: `单条消息附件合计不能超过 ${maxTotalMb} MB`,
      });
    }
    return yield* writeMessage({
      type: "msg.send",
      roomId,
      senderId,
      clientMsgId,
      msgType: "text",
      body: skillShare ? { text, skillShare } : { text },
      files,
      ...(replyToSeq === undefined ? {} : { replyToSeq }),
      ...(mentions === undefined ? {} : { mentions }),
      ...(agentId === undefined ? {} : { agentId }),
    });
  });

  const readRoomAttachment = Effect.fn("HubStore.readRoomAttachment")(function* (
    userId: string,
    { roomId, attachmentId, variant }: HubRoomAttachmentReadInput,
  ) {
    const [row] = yield* sql<{ bytes: Uint8Array | null }>`
      SELECT ${variant === "thumbnail" ? sql`thumbnail` : sql`bytes`} AS bytes FROM hub_room_attachments
      WHERE id = ${attachmentId} AND room_id = ${roomId} AND (
        (room_id IN (${joinedRooms(userId)}) AND message_seq >= ${historyFloor(roomId, userId)})
        -- 节点以 Agent 所属用户身份取派发消息的附件，该用户本人不一定在房间里。
        OR EXISTS (
          SELECT 1 FROM hub_effective_room_members m
          JOIN hub_agents a ON a.id = m.actor_id
          WHERE m.room_id = ${roomId} AND m.actor_kind = 'agent'
            AND hub_room_attachments.message_seq >= m.visible_from_seq
            AND hub_room_attachments.message_seq >= COALESCE(${historyFloor(roomId, userId)},0)
            AND a.owner_user_id = ${userId} AND a.removed_at IS NULL
        )
        -- 外派 Owner 始终可读取自己发起的外派范围内的附件（即使后续移除了该 Agent）。
        OR EXISTS (
          SELECT 1 FROM hub_outreaches o
          WHERE o.room_id = hub_room_attachments.room_id
            AND o.owner_user_id = ${userId}
            AND hub_room_attachments.message_seq >= o.start_seq
        )
      )
    `;
    if (!row?.bytes) return yield* new HubError({ code: "not_found", message: "找不到附件" });
    return row.bytes;
  });

  const readRoomMessages = Effect.fn("HubStore.readRoomMessages")(function* (
    userId: string,
    { roomId, before, limit = 50 }: HubRoomMessagesInput,
  ) {
    const [member] = yield* sql`
      SELECT 1 FROM (${joinedRooms(userId)}) joined WHERE room_id = ${roomId}
    `;
    if (!member) return yield* new HubError({ code: "not_found", message: "找不到房间" });
    const rows = yield* sql<MessageRow>`
      SELECT * FROM hub_messages WHERE room_id = ${roomId} AND seq < ${BigInt(before)} AND seq >= ${historyFloor(roomId, userId)}
      ORDER BY seq DESC LIMIT ${limit + 1}
    `;
    const messages = rows.slice(0, limit).reverse().map(messageFromRow);
    const actors = yield* readMessageActors(messages);
    return {
      messages,
      hasMore: rows.length > limit,
      ...(actors.users.length > 0 || actors.agents.length > 0 ? { actors } : {}),
    };
  });

  const sync = Effect.fn("HubStore.sync")(function* (
    userId: string,
    { metadataCursor, roomCursors, syncMode, protocolVersion = 1, features }: SyncHello,
    afterRoomId: string,
  ) {
    const directoryOnly = syncMode === "directory";
    const agentDm = features?.includes("agentDm") ?? false;
    // 协议 3 起客户端只上报活跃房间的游标：省略的房间视为截至元数据游标已知且无新消息。
    const sparseCursors = protocolVersion >= 3 && metadataCursor !== null;
    yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const [snapshot] = yield* sql<{ cursor: string }>`SELECT pg_current_snapshot()::text AS cursor`;
    // 事务快照保留尚未提交的写入，较晚提交的旧事务也能在下一次同步中补齐。
    const changed = (column: string) =>
      metadataCursor === null
        ? sql`TRUE`
        : sql`(${sql(column)} >= pg_snapshot_xmin(${metadataCursor}::pg_snapshot)
                AND NOT pg_visible_in_snapshot(${sql(column)}, ${metadataCursor}::pg_snapshot))`;
    const cursors = sql.json(roomCursors);
    // 在 REPEATABLE READ 快照内一次性物化已加入房间 ID，避免后续 7 条查询反复展开 hub_effective_room_members 视图。
    const joinedRoomIds = (yield* sql<{
      roomId: string;
    }>`SELECT room_id FROM (${joinedRooms(userId, agentDm)}) j`).map((row) => row.roomId);
    const inJoined = (col: string) => sql`${sql(col)} = ANY(${joinedRoomIds}::text[])`;
    const visibleOwn = agentDm ? sql`` : sql`AND ${inJoined("room_id")}`;
    // 省略游标的房间只有在成员关系或房间本身在游标后变化时才按新房间完整下发。
    const newRoomIds = (
      sparseCursors
        ? yield* sql<{ roomId: string }>`
            SELECT e.room_id FROM hub_effective_room_members e JOIN hub_rooms r ON r.id = e.room_id
            WHERE e.actor_kind = 'user' AND e.actor_id = ${userId}
              AND e.room_id = ANY(${joinedRoomIds}::text[])
              AND NOT (${cursors} ? e.room_id)
              AND (${changed("e.meta_xid")} OR ${changed("r.meta_xid")})
          `
        : joinedRoomIds
            .filter((roomId) => !Object.prototype.hasOwnProperty.call(roomCursors, roomId))
            .map((roomId) => ({ roomId }))
    ).map((row) => row.roomId);
    const inNewRooms = (col: string) => sql`${sql(col)} = ANY(${newRoomIds}::text[])`;
    // 省略游标但游标后有新消息的房间只下发房间行，客户端据 lastSeq 带上游标再同步，不会留下消息空洞。
    const omittedActiveRooms = sparseCursors
      ? sql`
        UNION
        SELECT ${roomColumns} FROM hub_rooms
          WHERE ${inJoined("id")} AND NOT (${cursors} ? id) AND ${changed("activity_xid")}
      `
      : sql``;
    const syncRooms =
      metadataCursor === null
        ? sql`SELECT ${roomColumns} FROM hub_rooms WHERE ${inJoined("id")}`
        : directoryOnly
          ? sql`
        SELECT ${roomColumns} FROM hub_rooms WHERE ${inNewRooms("id")}
        UNION
        SELECT ${roomColumns} FROM hub_rooms WHERE ${changed("meta_xid")} AND ${inJoined("id")}
        UNION
        SELECT ${roomColumns} FROM hub_rooms
          WHERE ${inJoined("id")}
            AND (${cursors} ? id)
            AND last_seq > COALESCE((${cursors} ->> id)::bigint, 0)
        ${omittedActiveRooms}
      `
          : sql`
        SELECT ${roomColumns} FROM hub_rooms WHERE ${inNewRooms("id")}
        UNION
        SELECT ${roomColumns} FROM hub_rooms WHERE ${changed("meta_xid")} AND ${inJoined("id")}
        UNION
        SELECT ${roomColumns} FROM hub_rooms WHERE ${inJoined("id")}
          AND kind = 'task'
          AND EXISTS (
            SELECT 1 FROM hub_node_dispatches d
            WHERE d.room_id = hub_rooms.id AND d.status IN ('queued', 'sent', 'acked')
          )
        ${omittedActiveRooms}
      `;
    const rooms = yield* sql<RoomRow>`${syncRooms} ORDER BY id`;
    // 协议 4 起不再下发他人在任务房的继承成员行：任务房成员等于父群成员加任务直属成员，
    // 客户端用父群成员补全。大群上千个任务房时，这些行占首次同步的绝大部分。本人的行仍下发，用于未读计算。
    const direct = sql`
      SELECT m.room_id, m.actor_kind, m.actor_id, m.joined_at, m.meta_xid, m.visible_from_seq,
        GREATEST(rd.last_read_seq, m.last_read_seq) AS last_read_seq, rd.meta_xid AS read_xid
      FROM hub_room_members m
      LEFT JOIN hub_room_reads rd ON rd.room_id = m.room_id
        AND m.actor_kind = 'user' AND rd.user_id = m.actor_id
    `;
    const own = sql`
      SELECT * FROM hub_effective_room_members WHERE actor_kind = 'user' AND actor_id = ${userId}
        ${visibleOwn}
    `;
    const syncMembers = !(protocolVersion >= 4)
      ? null
      : metadataCursor === null
        ? sql`
        SELECT ${memberColumns} FROM (${direct}) d WHERE ${inJoined("room_id")}
        UNION
        SELECT ${memberColumns} FROM (${own}) s
      `
        : sql`
        SELECT ${memberColumns} FROM (${direct}) d WHERE ${inNewRooms("room_id")}
        UNION
        SELECT ${memberColumns} FROM (${own}) s WHERE ${inNewRooms("room_id")}
        UNION
        SELECT ${memberColumns} FROM (${direct}) d
          WHERE ${changed("meta_xid")} AND ${inJoined("room_id")}
        UNION
        SELECT ${memberColumns} FROM (${own}) s
          WHERE ${changed("meta_xid")} OR ${changed("read_xid")}
      `;
    const legacyMembers =
      metadataCursor === null
        ? sql`SELECT ${memberColumns} FROM hub_effective_room_members WHERE ${inJoined("room_id")}`
        : sql`
        SELECT ${memberColumns} FROM hub_effective_room_members WHERE ${inNewRooms("room_id")}
        UNION
        SELECT ${memberColumns} FROM hub_effective_room_members
          WHERE ${changed("meta_xid")} AND ${inJoined("room_id")}
        UNION
        SELECT ${memberColumns} FROM hub_effective_room_members
          WHERE actor_kind = 'user' AND actor_id = ${userId} AND ${changed("read_xid")}
            ${visibleOwn}
      `;
    const members = yield* sql<MemberRow>`
      ${syncMembers ?? legacyMembers} ORDER BY room_id, actor_kind, actor_id
    `;
    const actorScope = (kind: HubRoomMember["actorKind"]) => sql`
      id = ANY(${members.filter((member) => member.actorKind === kind).map((member) => member.actorId)}::text[])
      ${
        metadataCursor === null
          ? sql``
          : sql`
        OR (${changed("meta_xid")} AND EXISTS (
          SELECT 1 FROM hub_effective_room_members membership
          WHERE membership.actor_kind = ${kind} AND membership.actor_id = id
            AND ${inJoined("membership.room_id")}
        ))
      `
      }
    `;
    const messages = directoryOnly
      ? []
      : yield* sql<MessageRow>`
      WITH cursors AS (
        SELECT r.id AS room_id,
          GREATEST(COALESCE((${cursors} ->> r.id)::bigint, GREATEST(r.last_seq - ${RECENT_MESSAGES}, 0)), ${historyFloor(sql("r.id"), userId)} - 1) AS after_seq
        FROM hub_rooms r
        WHERE ${inJoined("r.id")}
          ${sparseCursors ? sql`AND ((${cursors} ? r.id) OR ${inNewRooms("r.id")})` : sql``}
          AND r.last_seq > COALESCE((${cursors} ->> r.id)::bigint, GREATEST(r.last_seq - ${RECENT_MESSAGES}, 0))
      ), page AS MATERIALIZED (
        SELECT m.room_id, m.seq, m.seq - c.after_seq AS distance
        FROM cursors c
        CROSS JOIN LATERAL (
          SELECT room_id, seq FROM hub_messages WHERE room_id = c.room_id AND seq > c.after_seq
          ORDER BY seq LIMIT ${SYNC_PAGE_SIZE + 1}
        ) m
        ORDER BY distance, m.room_id <= ${afterRoomId}, m.room_id
        LIMIT ${SYNC_PAGE_SIZE + 1}
      )
      SELECT m.* FROM page p JOIN hub_messages m USING (room_id, seq)
      ORDER BY p.distance, p.room_id <= ${afterRoomId}, p.room_id
    `;
    const pageMessages = messages.slice(0, SYNC_PAGE_SIZE).map(messageFromRow);
    const messageUserIds = [
      ...new Set(
        pageMessages
          .filter((message) => message.senderKind === "user")
          .map((message) => message.senderId),
      ),
    ];
    const messageAgentIds = [
      ...new Set(
        pageMessages
          .filter((message) => message.senderKind === "agent")
          .map((message) => message.senderId),
      ),
    ];
    // Agent DM owners aren't room members, yet the colleague's client labels the room "{owner}'s agent", so ship their user row too.
    const agentDmOwners = rooms
      .filter((room) => room.kind === "dm_agent")
      .map((room) => room.ownerUserId);
    // 消息发送者若已是当前用户任一已加入房间的有效成员，其档案在全量同步或 meta_xid 增量中已下发；
    // 仅补发非成员发送者（如跨 Owner Agent 代发进 dm_human），避免增量翻页重复下发成员资料破坏元数据时序有界性。
    const externalMessageActorScope = (
      kind: HubRoomMember["actorKind"],
      senderIds: ReadonlyArray<string>,
    ) =>
      senderIds.length === 0
        ? sql`FALSE`
        : sql`(id = ANY(${senderIds}::text[]) AND NOT EXISTS (
            SELECT 1 FROM hub_effective_room_members membership
            WHERE membership.actor_kind = ${kind} AND membership.actor_id = id
              AND ${inJoined("membership.room_id")}
          ))`;
    const approvalRows = yield* sql<ApprovalRow>`
      SELECT ${approvalColumns} FROM hub_agent_approvals
      WHERE (
        ${inJoined("room_id")} AND request_seq >= ${historyFloor(sql("hub_agent_approvals.room_id"), userId)} AND (${inNewRooms("room_id")} OR ${changed("meta_xid")})
      ) OR (
        owner_user_id = ${userId} AND (${metadataCursor === null ? sql`TRUE` : changed("meta_xid")})
      )
    `;
    const hydratedApprovals = yield* hydrateApprovals(approvalRows);
    const approvalUserIds = [...new Set(approvalRows.map((row) => row.requesterUserId))];
    const approvalAgentIds = [...new Set(approvalRows.map((row) => row.agentId))];
    const users = yield* sql<UserRow>`
      SELECT ${userColumns} FROM hub_users
      WHERE ${actorScope("user")}
        OR id = ANY(${agentDmOwners}::text[])
        OR id = ANY(${approvalUserIds}::text[])
        OR ${externalMessageActorScope("user", messageUserIds)}
    `;
    const agents = yield* sql<AgentRow>`
      SELECT ${agentColumns} FROM hub_agents
      WHERE ${actorScope("agent")}
        OR id = ANY(${approvalAgentIds}::text[])
        OR ${externalMessageActorScope("agent", messageAgentIds)}
    `;
    // 移动端始终使用 directory 模式同步并将 reactions 视为房间级权威快照，不能在 directoryOnly 下省略。
    const reactions =
      rooms.length === 0
        ? []
        : (yield* sql<ReactionRow>`
            SELECT ${reactionColumns} FROM hub_message_reactions
            WHERE room_id = ANY(${rooms.map(({ id }) => id)}::text[]) AND message_seq >= ${historyFloor(sql("hub_message_reactions.room_id"), userId)}
          `).map(reactionFromRow);
    const removed =
      metadataCursor === null
        ? []
        : yield* sql<HubRemoveRoomMemberInput>`
      SELECT room_id, actor_kind, actor_id FROM hub_room_member_removals m
      WHERE ${changed("m.meta_xid")} AND (
        (actor_kind = 'user' AND actor_id = ${userId}) OR ${inJoined("room_id")}
      )
      AND NOT EXISTS (
        SELECT 1 FROM hub_effective_room_members current WHERE current.room_id = m.room_id
          AND current.actor_kind = m.actor_kind AND current.actor_id = m.actor_id
      )
    `;
    const removedRoomIds = removed
      .filter(({ actorKind, actorId }) => actorKind === "user" && actorId === userId)
      .map(({ roomId }) => roomId);
    return {
      type: "sync.delta",
      ...(removedRoomIds.length === 0 ? {} : { removedRoomIds }),
      ...(removed.length === 0 ? {} : { removedMembers: removed }),
      metadataCursor: snapshot!.cursor,
      rooms: yield* readRoomsWithActiveAgents(rooms),
      members: members.map(memberFromRow),
      actors: { users: users.map(userFromRow), agents: agents.map(agentFromRow) },
      messages: pageMessages,
      reactions,
      approvals: hydratedApprovals,
      roomPrefs: yield* listRoomPrefs(userId),
      hasMore: !directoryOnly && messages.length > SYNC_PAGE_SIZE,
    } satisfies HubServerFrame;
  }, sql.withTransaction);

  const registerComputer = Effect.fn("HubStore.registerComputer")(function* (
    ownerUserId: string,
    input: HubComputerRegisterInput,
  ) {
    const normalizedEndpoints = normalizeEndpoints(input.endpoints);
    const normalizedPairingUrl = normalizePairingUrl(input.pairingUrl);
    const [row] = yield* sql<ComputerRow>`
      INSERT INTO hub_nodes (id, owner_user_id, name, status, endpoints_json, pairing_url)
      VALUES (
        ${input.nodeId},
        ${ownerUserId},
        ${input.name},
        'online',
        ${encodeJson(normalizedEndpoints ?? [])}::jsonb,
        ${normalizedPairingUrl ?? null}
      )
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        status = 'online',
        last_seen_at = now(),
        endpoints_json = CASE
          WHEN ${normalizedEndpoints !== undefined} THEN EXCLUDED.endpoints_json
          ELSE hub_nodes.endpoints_json
        END,
        pairing_url = CASE
          WHEN ${normalizedPairingUrl !== undefined} THEN EXCLUDED.pairing_url
          ELSE hub_nodes.pairing_url
        END
      WHERE hub_nodes.owner_user_id = EXCLUDED.owner_user_id
      RETURNING id, name, status, last_seen_at, endpoints_json, pairing_url
    `;
    if (!row) return yield* new HubError({ code: "forbidden", message: "该电脑属于其他用户" });
    return computerFromRow(row);
  });

  const listComputers = Effect.fn("HubStore.listComputers")(function* (ownerUserId: string) {
    const rows = yield* sql<ComputerRow>`
      SELECT id, name, status, last_seen_at, endpoints_json, pairing_url
      FROM hub_nodes
      WHERE owner_user_id = ${ownerUserId}
      ORDER BY (status = 'online') DESC, last_seen_at DESC, id
    `;
    return { computers: rows.map(computerFromRow) };
  });

  const outreach = makeOutreachStore({
    sql,
    readRoom: (roomId) =>
      sql<RoomRow>`SELECT ${roomColumns} FROM hub_rooms WHERE id = ${roomId}`.pipe(
        Effect.flatMap(([row]) => (row ? readRoomWithActiveAgents(row) : Effect.undefined)),
      ),
    publishRoomUpdate: (room) =>
      publishRoom(room.id, {
        type: "room.updated",
        room,
        members: [],
        actors: { users: [], agents: [] },
      }),
    publishCreatedRoom,
    requireSameSandboxUser,
    appendMessage: (input) => appendMessage(input).pipe(Effect.tap(unhideRoomForNewMessage)),
    readMessages: (roomId, fromSeq, toSeq, limit, keep) =>
      sql<MessageRow>`
        SELECT * FROM hub_messages
        WHERE room_id = ${roomId} AND seq >= ${BigInt(fromSeq)} AND seq <= ${BigInt(toSeq)}
        ORDER BY seq ${keep === "newest" ? sql`DESC` : sql`ASC`} LIMIT ${limit}
      `.pipe(
        Effect.map((rows) => (keep === "newest" ? rows.toReversed() : rows).map(messageFromRow)),
      ),
  });

  /** 批量为审批单补齐跨 Owner 外派/单轮问答摘要，以及直连私聊/入群邀请的展示摘要。 */
  const hydrateApprovals = Effect.fn("HubStore.hydrateApprovals")(function* (
    rows: ReadonlyArray<ApprovalRow>,
  ) {
    if (rows.length === 0) return [] as ReadonlyArray<HubAgentApproval>;
    const ids = rows.map((row) => row.id);
    const linked = yield* sql<{
      approvalId: string;
      outreachId: string;
      mode: "outreach" | "once";
      maxTurns: number;
      ttlMs: number | null;
      sourceAgentId: string;
      sourceAgentName: string;
      requesterName: string;
      openingText: string;
    }>`
      SELECT o.approval_id, o.id AS outreach_id, o.mode, o.max_turns, o.ttl_ms,
        o.agent_id AS source_agent_id, sa.name AS source_agent_name,
        req.name AS requester_name, o.opening_text
      FROM hub_outreaches o
      JOIN hub_agents sa ON sa.id = o.agent_id
      JOIN hub_users req ON req.id = o.owner_user_id
      WHERE o.approval_id = ANY(${ids}::text[])
    `;
    const byApprovalId = new Map(linked.map((item) => [item.approvalId, item]));
    const summaryIds = rows
      .filter((row) => row.kind === "direct_dm" || row.kind === "invite")
      .map((row) => row.id);
    const summaryRows =
      summaryIds.length > 0
        ? yield* sql<{
            approvalId: string;
            requesterName: string;
            roomName: string | null;
            body: HubMessage["body"];
          }>`
            SELECT a.id AS approval_id,
              CASE WHEN NOT req.profile_name_set AND req.name = req.identity_key AND left(req.name, 4) = 'ogu_'
                THEN 'Club 成员' ELSE req.name END AS requester_name,
              r.name AS room_name,
              m.body
            FROM hub_agent_approvals a
            JOIN hub_users req ON req.id = a.requester_user_id
            JOIN hub_rooms r ON r.id = a.room_id
            JOIN hub_messages m ON m.room_id = a.room_id AND m.seq = a.request_seq
            WHERE a.id = ANY(${summaryIds}::text[])
          `
        : [];
    const summaryByApprovalId = new Map(summaryRows.map((item) => [item.approvalId, item]));
    return rows.map((row) => {
      const base = approvalFromRow(row);
      const meta = byApprovalId.get(row.id);
      const summary = summaryByApprovalId.get(row.id);
      if (!meta && !summary) return base;
      return {
        ...base,
        ...(meta
          ? {
              outreach: {
                id: meta.outreachId,
                mode: meta.mode,
                maxTurns: meta.maxTurns,
                ttlMs: meta.ttlMs ?? 60 * 60_000,
                sourceAgentId: meta.sourceAgentId,
                sourceAgentName: meta.sourceAgentName,
                requesterName: meta.requesterName,
                openingText: meta.openingText,
              },
            }
          : {}),
        ...(summary
          ? {
              requesterName: summary.requesterName,
              requestText: clubPushSummary(messageText(summary.body), 240),
              ...(summary.roomName !== null ? { roomName: summary.roomName } : {}),
            }
          : {}),
      };
    });
  });

  /** 外派变化推给 Owner 本人在本实例上的连接（ws 层只转给声明 agentDm 的连接）。 */
  const deliverOutreach = Effect.fn("HubStore.deliverOutreach")(function* (
    notice: Extract<HubRealtimeNotice, { type: "outreach" }>,
  ) {
    if (!broker.hasUserSubscriber(notice.userId)) return;
    const current = yield* outreach.readOwnerOutreach(notice.userId, notice.outreachId);
    if (current) broker.publishUser(notice.userId, { type: "outreach.updated", outreach: current });
  });

  /** 托管值守开关与实时状态变化推给 Owner 本人在本实例上的连接。 */
  const deliverCustody = Effect.fn("HubStore.deliverCustody")(function* (
    notice: Extract<HubRealtimeNotice, { type: "custody" }>,
  ) {
    if (!broker.hasUserSubscriber(notice.userId)) return;
    const { custody } = yield* outreach.readCustody(notice.userId);
    broker.publishUser(notice.userId, { type: "custody.updated", custody });
  });

  /** 跨 Owner 审批单变化直推给目标 Agent Owner 的所有在线连接（含无群外派审批）。 */
  const deliverApproval = Effect.fn("HubStore.deliverApproval")(function* (
    notice: Extract<HubRealtimeNotice, { type: "approval" }>,
  ) {
    if (!broker.hasUserSubscriber(notice.userId)) return;
    const [row] = yield* sql<ApprovalRow>`
      SELECT ${approvalColumns} FROM hub_agent_approvals
      WHERE id = ${notice.approvalId} AND owner_user_id = ${notice.userId}
    `;
    if (!row) return;
    const [hydrated] = yield* hydrateApprovals([row]);
    if (hydrated) {
      broker.publishUser(notice.userId, { type: "approval.updated", approval: hydrated });
    }
  });

  /** 外派开场白推送：同事外派按私聊推给同事；他人 Agent 外派/单轮推给接收方 Owner 审批。 */
  const outreachOpeningPushes = Effect.fn("HubStore.outreachOpeningPushes")(function* (created: {
    readonly roomId: string;
    readonly startSeq: number;
    readonly targetKind?: "user" | "agent" | undefined;
    readonly targetUserId?: string | undefined;
    readonly targetAgentId?: string | null | undefined;
    readonly ownerUserId?: string | undefined;
    readonly agentId?: string | undefined;
    readonly mode?: "outreach" | "once" | "custody" | undefined;
    readonly openingText?: string | undefined;
  }) {
    if (created.targetKind === "agent" && created.targetUserId && created.targetAgentId) {
      const [info] = yield* sql<{
        ownerName: string;
        sourceAgentName: string;
        targetAgentName: string;
        targetNodeId: string;
      }>`
        SELECT u.name AS owner_name, sa.name AS source_agent_name,
          ta.name AS target_agent_name, ta.node_id AS target_node_id
        FROM hub_users u, hub_agents sa, hub_agents ta
        WHERE u.id = ${created.ownerUserId ?? ""}
          AND sa.id = ${created.agentId ?? ""}
          AND ta.id = ${created.targetAgentId}
      `;
      if (!info) return [];
      const title =
        created.mode === "once"
          ? clubPushSummary(
              `${info.ownerName}的 ${info.sourceAgentName} 向 ${info.targetAgentName} 提问`,
              80,
            )
          : clubPushSummary(
              `${info.ownerName}的 ${info.sourceAgentName} 请求与 ${info.targetAgentName} 外派沟通`,
              80,
            );
      return [
        {
          userId: created.targetUserId,
          notice: {
            kind: "approval" as const,
            title,
            body: clubPushSummary(created.openingText ?? "等待你审批放行"),
            environmentId: info.targetNodeId,
            threadId: created.targetAgentId,
          },
        },
      ];
    }
    const opening = yield* readMessage(created.roomId, created.startSeq);
    return opening ? yield* mentionPushes(opening, new Set()) : [];
  });

  return {
    ...outreach,
    outreachOpeningPushes,
    deliverOutreach,
    deliverCustody,
    deliverApproval,
    registerPushDevice,
    getPushPreferences,
    updatePushPreferences,
    listPushDevices,
    unregisterPushDevice,
    deletePushDeviceById,
    listPushTargetsForUsers,
    resolveNodePushContext,
    authenticateSession,
    authenticate,
    revokeSessionToken,
    hasActiveSessionHash,
    issueWsTicket,
    consumeWsTicket,
    createComputerEnrollment,
    consumeComputerEnrollment,
    passwordAccount,
    passwordSession,
    devSession,
    getUser,
    updateUserProfile,
    listUsers,
    listAgents,
    listRooms,
    joinedSubscriptions,
    joinedAgentDmRoomIds,
    publishPresence,
    deliverPresence,
    setUserPresence,
    sweepPresence,
    pruneExpiredRecords,
    releasePresence,
    deliverRoomFrame,
    deliverRoomMemberRemoval,
    deliverMemoryUpdate,
    deliverMemoryRequest,
    setRoomPrefs,
    deliverRoomPrefs,
    roomMemoryNodes,
    readOwnerMemory,
    putOwnerMemory,
    readRoomMemory,
    putRoomMemory,
    createRoomMemoryRequest,
    listRoomMemoryRequests,
    answerRoomMemoryRequest,
    updateRoom,
    removeRoomMember,
    dissolveRoom,
    createRoom,
    setTaskStatus,
    takeoverTask,
    postTaskRecap,
    decideApproval,
    revokeTaskGrant,
    toggleReaction,
    readRoomMessages,
    readRoomAttachment,
    sendAttachmentMessage,
    readTaskPrimaryForward,
    readTaskStatusFrames,
    listRecentPrimaryTaskMessages,
    deliverRealtime,
    joinRoom,
    addMembers,
    readRoomDirectory,
    requireAgentOwner,
    setAgentCollaboration,
    writeMessage,
    commitNodeMessage,
    commitOwnerMessage,
    registerNode,
    registerComputer,
    listComputers,
    disconnectNode,
    isNodeConnectionCurrent,
    readNodeRelayRoute,
    claimDispatches,
    ackDispatch,
    failDispatch,
    recordDispatchCommitError,
    streamDelta,
    markRead,
    sync,
  };
});

export type HubStore = Effect.Success<ReturnType<typeof make>>;
