import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  HubCustodyConfig,
  HubOutreach,
  HubOutreachDispatch,
  HubOutreachEnd,
  HubOutreachPublic,
  HubNodeOutreachCapability,
} from "./clubHubOutreach.ts";

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));
const hubTaskKey = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]{1,5}$/));
// 本机线程 ID；映射 Hub 房间的线程形如 `club-hub:<roomId>:<agentId>`。
const localThreadId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_:-]{1,320}$/));
const memberId = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{6}$/));
const employeeCode = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const name = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const profileDescription = Schema.String.check(Schema.isMaxLength(200));
const description = Schema.String.check(Schema.isMaxLength(2048));
const seq = NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const messageSeq = PositiveInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const presence = Schema.Literals(["online", "offline"]);
const actorKind = Schema.Literals(["user", "agent"]);
const visibility = Schema.Literals(["private", "public"]);
const taskStatus = Schema.Literals(["open", "done", "closed"]);
const msgType = Schema.Literals(["text", "task_card", "question", "artifact"]);
const actorRef = Schema.Struct({ actorKind, actorId: id });
const mentions = Schema.Array(actorRef).check(Schema.isMaxLength(100));

export const HubDraftMention = Schema.Struct({
  ...actorRef.fields,
  name,
  start: NonNegativeInt,
});
export type HubDraftMention = typeof HubDraftMention.Type;

export const HubUser = Schema.Struct({
  id,
  memberId: Schema.optionalKey(memberId),
  employeeCode: Schema.optionalKey(employeeCode),
  name,
  account: Schema.String,
  description: Schema.optionalKey(profileDescription),
  avatarUrl: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type HubUser = typeof HubUser.Type;

export const HubUpdateProfileInput = Schema.Struct({
  name: Schema.optionalKey(name),
  avatarUrl: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  description: Schema.optionalKey(profileDescription),
});
export type HubUpdateProfileInput = typeof HubUpdateProfileInput.Type;

export const HubAgent = Schema.Struct({
  id,
  ownerUserId: id,
  nodeId: id,
  name,
  description,
  avatarUrl: Schema.NullOr(Schema.String),
  mentionable: Schema.Boolean,
  status: presence,
  /** Owner 已删除该 Agent（区别于电脑离线）：不再出现在 @ 候选和成员列表，历史消息照常显示名字。 */
  removedAt: Schema.optionalKey(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type HubAgent = typeof HubAgent.Type;

export const HubRoom = Schema.Struct({
  id,
  /** dm_agent：Agent 外派私聊，只下发给声明 agentDm 的客户端。 */
  kind: Schema.Literals(["dm_human", "group", "task", "dm_agent"]),
  visibility,
  name: Schema.NullOr(name),
  description: Schema.NullOr(description),
  parentRoomId: Schema.NullOr(id),
  sourceSeq: Schema.NullOr(messageSeq).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  ownerUserId: id,
  assigneeAgentId: Schema.NullOr(id),
  taskNumber: Schema.NullOr(messageSeq),
  /** 群聊的全局唯一短码（2~6 位大写字母数字）；群任务冗余保存父群短码。 */
  taskKey: Schema.optionalKey(Schema.NullOr(hubTaskKey)),
  /** 群内独立连续自增的任务序号（1, 2, 3...），与 taskKey 组成如 CLUB-16。 */
  groupTaskSeq: Schema.optionalKey(Schema.NullOr(messageSeq)),
  /** 群主修改短码后保留的历史短码，供旧编号查询兼容。 */
  previousTaskKeys: Schema.optionalKey(Schema.Array(hubTaskKey)),
  taskStatus: Schema.NullOr(taskStatus),
  activeAgentIds: Schema.optionalKey(Schema.Array(id)),
  /** dm_agent 房间当前（或最近一次）外派的同事视图。 */
  outreach: Schema.optionalKey(HubOutreachPublic),
  lastSeq: seq,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type HubRoom = typeof HubRoom.Type;

export const HubUpdateRoomInput = Schema.Struct({
  name: Schema.optionalKey(name),
  description: Schema.optionalKey(Schema.NullOr(description)),
  visibility: Schema.optionalKey(visibility),
  taskKey: Schema.optionalKey(hubTaskKey),
});
export type HubUpdateRoomInput = typeof HubUpdateRoomInput.Type;

export const HubRemoveRoomMemberInput = Schema.Struct({ roomId: id, ...actorRef.fields });
export type HubRemoveRoomMemberInput = typeof HubRemoveRoomMemberInput.Type;

export const CLUB_PRIVATE_MEMORY_MAX_BYTES = 8 * 1024;
export const CLUB_ROOM_MEMORY_MAX_BYTES = 16 * 1024;
export const CLUB_ROOM_MEMORY_INLINE_MAX_BYTES = 4 * 1024;

export const ClubMemoryScope = Schema.Literals(["agent", "owner", "room"]);
export type ClubMemoryScope = typeof ClubMemoryScope.Type;
const hubMemoryScope = Schema.Literals(["owner", "room"]);
const memoryVersion = NonNegativeInt.check(Schema.isLessThanOrEqualTo(2_147_483_647));
const memoryContent = Schema.String.check(Schema.isMaxLength(CLUB_ROOM_MEMORY_MAX_BYTES));
export const ClubMemoryEdit = Schema.Struct({
  oldContent: Schema.optionalKey(memoryContent.check(Schema.isMinLength(1))),
  newContent: memoryContent,
});
export type ClubMemoryEdit = typeof ClubMemoryEdit.Type;

export const ClubMemory = Schema.Struct({
  content: memoryContent,
  version: memoryVersion,
  updatedAt: Schema.NullOr(IsoDateTime),
  updatedBy: Schema.NullOr(id),
});
export type ClubMemory = typeof ClubMemory.Type;

export const ClubMemoryPutInput = Schema.Struct({
  content: memoryContent,
  expectedVersion: memoryVersion,
});
export type ClubMemoryPutInput = typeof ClubMemoryPutInput.Type;
export const HubOwnerMemoryPutInput = Schema.Union([
  ClubMemoryPutInput,
  Schema.Struct({ operationId: id, ...ClubMemoryEdit.fields }),
]);
export type HubOwnerMemoryPutInput = typeof HubOwnerMemoryPutInput.Type;

function normalizeClubMemoryLine(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n/gu, "\n")
    .replace(/[ \t]+/gu, " ")
    .trim();
}

export function applyClubMemoryEdit(content: string, { oldContent, newContent }: ClubMemoryEdit) {
  if (oldContent !== undefined) {
    const index = content.indexOf(oldContent);
    if (index < 0 || content.indexOf(oldContent, index + 1) >= 0) return null;
    return content.slice(0, index) + newContent + content.slice(index + oldContent.length);
  }
  if (newContent.trim() === "") return null;
  if (`\n${content}\n`.includes(`\n${newContent}\n`)) return content;
  const normalizedNew = normalizeClubMemoryLine(newContent);
  if (normalizedNew !== "") {
    if (
      content.split(/\n{2,}/u).some((block) => normalizeClubMemoryLine(block) === normalizedNew)
    ) {
      return content;
    }
    const existingLines = content
      .split(/\r?\n/u)
      .map(normalizeClubMemoryLine)
      .filter((line) => line !== "");
    const newLines = newContent
      .split(/\r?\n/u)
      .map(normalizeClubMemoryLine)
      .filter((line) => line !== "");
    if (newLines.length === 1 && existingLines.includes(newLines[0]!)) {
      return content;
    }
    if (newLines.length > 1 && existingLines.length >= newLines.length) {
      for (let start = 0; start <= existingLines.length - newLines.length; start += 1) {
        if (newLines.every((line, offset) => existingLines[start + offset] === line)) {
          return content;
        }
      }
    }
  }
  const separator =
    content === "" || content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : "\n\n";
  return content + separator + newContent;
}
export const ClubMemoryResult = Schema.Struct({ memory: ClubMemory });
export const HubMemoryVersionConflictResult = Schema.Struct({
  code: Schema.Literal("conflict"),
  message: Schema.String,
  ...ClubMemoryResult.fields,
});
export type HubMemoryVersionConflictResult = typeof HubMemoryVersionConflictResult.Type;
// Conflict branch must come first so encoding/decoding preserves `code` and `message`.
export const HubMemoryPutResult = Schema.Union([HubMemoryVersionConflictResult, ClubMemoryResult]);
export type HubMemoryPutResult = typeof HubMemoryPutResult.Type;
export const ClubAgentMemoryInput = Schema.Struct({ agentId: TrimmedNonEmptyString });
export type ClubAgentMemoryInput = typeof ClubAgentMemoryInput.Type;
export const ClubAgentMemoryPutInput = Schema.Struct({
  ...ClubAgentMemoryInput.fields,
  ...ClubMemoryPutInput.fields,
});
export type ClubAgentMemoryPutInput = typeof ClubAgentMemoryPutInput.Type;

export class ClubMemoryError extends Schema.TaggedError<ClubMemoryError>()("ClubMemoryError", {
  code: Schema.Literals(["forbidden", "not_found", "invalid_request", "conflict", "unavailable"]),
  message: Schema.String,
}) {}

export const EMPTY_CLUB_MEMORY: ClubMemory = {
  content: "",
  version: 0,
  updatedAt: null,
  updatedBy: null,
};

export const ClubMemoryDreamAgentResolution = Schema.Literals([
  "ready",
  "disabled",
  "no_ready_agent",
  "manual_unavailable",
]);
export type ClubMemoryDreamAgentResolution = typeof ClubMemoryDreamAgentResolution.Type;

export const ClubMemoryDreamStatus = Schema.Struct({
  effectiveEnabled: Schema.Boolean,
  selectionMode: Schema.Literals(["auto", "manual"]),
  configuredAgentId: Schema.NullOr(TrimmedNonEmptyString),
  resolvedAgentId: Schema.NullOr(TrimmedNonEmptyString),
  resolvedAgentName: Schema.NullOr(TrimmedNonEmptyString),
  resolution: ClubMemoryDreamAgentResolution,
  unavailableReason: Schema.NullOr(Schema.String),
  running: Schema.Boolean,
  lastDreamAt: Schema.NullOr(IsoDateTime),
  lastStatus: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  cooldownUntil: Schema.NullOr(IsoDateTime),
  consecutiveDeclines: NonNegativeInt,
});
export type ClubMemoryDreamStatus = typeof ClubMemoryDreamStatus.Type;

export const ClubMemoryDreamRunInput = Schema.Struct({});
export type ClubMemoryDreamRunInput = typeof ClubMemoryDreamRunInput.Type;

export const ClubMemoryDreamRunResult = Schema.Struct({
  outcome: Schema.Literals(["proposed", "no_changes", "skipped", "failed"]),
  proposedCount: NonNegativeInt,
  agentId: Schema.NullOr(TrimmedNonEmptyString),
  dmThreadId: Schema.NullOr(TrimmedNonEmptyString),
  message: Schema.String,
  status: ClubMemoryDreamStatus,
});
export type ClubMemoryDreamRunResult = typeof ClubMemoryDreamRunResult.Type;

export const HubCreateRoomMemoryRequestInput = Schema.Struct({
  dispatchId: id,
  requestId: id,
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  ...ClubMemoryEdit.fields,
});
export type HubCreateRoomMemoryRequestInput = typeof HubCreateRoomMemoryRequestInput.Type;

export const HubRoomMemoryRequest = Schema.Struct({
  id,
  roomId: id,
  sourceRoomId: id,
  sourceSeq: messageSeq,
  requesterUserId: Schema.NullOr(id),
  agentId: id,
  summary: HubCreateRoomMemoryRequestInput.fields.summary,
  ...ClubMemoryEdit.fields,
  status: Schema.Literals(["pending", "saved", "declined"]),
  createdAt: IsoDateTime,
});
export type HubRoomMemoryRequest = typeof HubRoomMemoryRequest.Type;
export const HubRoomMemoryRequestsResult = Schema.Struct({
  requests: Schema.Array(HubRoomMemoryRequest),
});
export const HubRoomMemoryRequestResult = Schema.Struct({ request: HubRoomMemoryRequest });
export const HubAnswerRoomMemoryRequestInput = Schema.Struct({
  decision: Schema.Literals(["confirm", "decline"]),
  editedContent: Schema.optionalKey(memoryContent),
});
export type HubAnswerRoomMemoryRequestInput = typeof HubAnswerRoomMemoryRequestInput.Type;

const memoryUpdated = Schema.Struct({
  type: Schema.Literal("memory.updated"),
  scope: hubMemoryScope,
  scopeId: id,
  version: memoryVersion,
});
const roomMemberRemoved = Schema.Struct({
  type: Schema.Literal("room.memberRemoved"),
  ...HubRemoveRoomMemberInput.fields,
});
const roomLeft = Schema.Struct({ type: Schema.Literal("room.left"), roomId: id });

/** 每人每个会话的列表偏好，跨设备同步。hidden 在该会话有新消息时由 Hub 取消（免打扰时只有 @我 才取消）。 */
export const HubRoomPrefs = Schema.Struct({
  roomId: id,
  muted: Schema.Boolean,
  hidden: Schema.Boolean,
});
export type HubRoomPrefs = typeof HubRoomPrefs.Type;

export const HubSetRoomPrefsInput = Schema.Struct({
  roomId: id,
  muted: Schema.optionalKey(Schema.Boolean),
  hidden: Schema.optionalKey(Schema.Boolean),
});
export type HubSetRoomPrefsInput = typeof HubSetRoomPrefsInput.Type;

export const HubClientFeature = Schema.Literals(["roomPrefs", "agentDm"]);
/**
 * Hub 在 sync.delta 的 hubFeatures 中声明 roomFocus 后，客户端才发 room.focus（旧版 Hub 不认识该帧会断开同步）。
 * 连接发过 room.focus 起，Hub 只向查看中的房间推送流式正文，其余房间只收状态与结束帧；从未发过的旧客户端照旧全收。
 */
export const HUB_FEATURE_ROOM_FOCUS = "roomFocus";
/** 单个连接最多同时声明的查看中房间（多窗口、侧栏任务房）。 */
export const HUB_FOCUSED_ROOMS_MAX = 16;
export type HubClientFeature = typeof HubClientFeature.Type;
const roomPrefsUpdated = Schema.Struct({
  type: Schema.Literal("room.prefs.updated"),
  prefs: HubRoomPrefs,
});
const roomMemoryRequestUpdated = Schema.Struct({
  type: Schema.Literal("memory.request.updated"),
  roomId: id,
  sourceRoomId: id,
  requestId: id,
});

export const HubRoomMember = Schema.Struct({
  ...actorRef.fields,
  roomId: id,
  lastReadSeq: seq,
  visibleFromSeq: Schema.optionalKey(seq),
  joinedAt: IsoDateTime,
});
export type HubRoomMember = typeof HubRoomMember.Type;

export const HUB_MESSAGE_MAX_ATTACHMENTS = 10;
export const HUB_MESSAGE_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES = 80 * 1024 * 1024;
export const HUB_TASK_AGENT_RELAY_MAX_HOPS = 6;
export const HUB_GROUP_AGENT_RELAY_MAX_HOPS = 1;
export const HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES = 3;

export const hubAttachmentName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^[^\\/\p{Cc}]+$/u),
);
export const hubAttachmentMimeType = Schema.String.check(
  Schema.isMaxLength(127),
  Schema.isPattern(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i),
);

export const HUB_IMAGE_MAX_THUMBNAIL_BYTES = 256 * 1024;
export const HUB_IMAGE_THUMBNAIL_MAX_EDGE = 640;
export const HUB_IMAGE_MAX_DIMENSION = 100_000;
const imageDimension = PositiveInt.check(Schema.isLessThanOrEqualTo(HUB_IMAGE_MAX_DIMENSION));
const imageDimensions = {
  width: Schema.optionalKey(imageDimension),
  height: Schema.optionalKey(imageDimension),
};

export const HubRoomAttachment = Schema.Struct({
  ...imageDimensions,
  hasThumbnail: Schema.optionalKey(Schema.Literal(true)),
  id,
  name: hubAttachmentName,
  mimeType: hubAttachmentMimeType,
  sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(HUB_MESSAGE_MAX_ATTACHMENT_BYTES)),
});
export type HubRoomAttachment = typeof HubRoomAttachment.Type;

export const HubSkillShareCard = Schema.Struct({
  version: Schema.Literal(1),
  skillName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  displayName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  sourceName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  sourceAgentName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  archiveName: hubAttachmentName,
  fileCount: PositiveInt.check(Schema.isLessThanOrEqualTo(500)),
  sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(HUB_MESSAGE_MAX_ATTACHMENT_BYTES)),
});
export type HubSkillShareCard = typeof HubSkillShareCard.Type;

const decodeHubSkillShareCard = Schema.decodeUnknownOption(HubSkillShareCard);

/** Reads a structured Skill share card from a Hub message body; invalid payloads return null. */
export function readHubSkillShareCard(body: unknown): HubSkillShareCard | null {
  if (!body || typeof body !== "object" || !("skillShare" in body)) return null;
  const decoded = decodeHubSkillShareCard((body as { readonly skillShare?: unknown }).skillShare);
  return decoded._tag === "Some" ? decoded.value : null;
}

export const HubRoomAttachmentReadInput = Schema.Struct({
  roomId: id,
  attachmentId: id,
  variant: Schema.optionalKey(Schema.Literal("thumbnail")),
  requestId: Schema.optionalKey(id),
});
export type HubRoomAttachmentReadInput = typeof HubRoomAttachmentReadInput.Type;

export const HubMessage = Schema.Struct({
  id,
  roomId: id,
  seq: messageSeq,
  clientMsgId: Schema.NullOr(id),
  senderKind: Schema.Literals(["user", "agent", "system"]),
  senderId: id,
  msgType,
  body: Schema.Json,
  replyToSeq: Schema.NullOr(messageSeq),
  mentions,
  attachments: Schema.optionalKey(Schema.Array(HubRoomAttachment)),
  createdAt: IsoDateTime,
});
export type HubMessage = typeof HubMessage.Type;

const emoji = TrimmedNonEmptyString.check(Schema.isMaxLength(32));

export const HubMessageReaction = Schema.Struct({
  roomId: id,
  messageSeq,
  ...actorRef.fields,
  emoji,
  createdAt: IsoDateTime,
});
export type HubMessageReaction = typeof HubMessageReaction.Type;

export const HubToggleReactionInput = Schema.Struct({
  roomId: id,
  messageSeq,
  emoji,
  active: Schema.optionalKey(Schema.Boolean),
});
export type HubToggleReactionInput = typeof HubToggleReactionInput.Type;

export const HubToggleReactionResult = Schema.Struct({
  ...HubMessageReaction.fields,
  createdAt: Schema.NullOr(IsoDateTime),
  active: Schema.Boolean,
});
export type HubToggleReactionResult = typeof HubToggleReactionResult.Type;

export const HubAgentApprovalStatus = Schema.Literals(["pending", "approved", "rejected"]);
export type HubAgentApprovalStatus = typeof HubAgentApprovalStatus.Type;

// once 仅放行本次请求；thread 放行其派生任务线程内发起人的后续补充，直到 Owner 撤回。
export const HubAgentApprovalScope = Schema.Literals(["once", "thread"]);
export type HubAgentApprovalScope = typeof HubAgentApprovalScope.Type;

export const HubAgentApprovalKind = Schema.Literals(["collaboration", "invite", "direct_dm"]);
export type HubAgentApprovalKind = typeof HubAgentApprovalKind.Type;

export const HubAgentApprovalOutreachMeta = Schema.Struct({
  id,
  mode: Schema.Literals(["outreach", "once"]),
  maxTurns: PositiveInt,
  ttlMs: PositiveInt,
  sourceAgentId: id,
  sourceAgentName: Schema.String,
  requesterName: Schema.optionalKey(Schema.String),
  openingText: Schema.String,
});
export type HubAgentApprovalOutreachMeta = typeof HubAgentApprovalOutreachMeta.Type;

export const HubAgentApproval = Schema.Struct({
  id,
  roomId: id,
  requestSeq: messageSeq,
  requesterUserId: id,
  agentId: id,
  ownerUserId: id,
  kind: Schema.optionalKey(HubAgentApprovalKind),
  status: HubAgentApprovalStatus,
  decisionSeq: Schema.NullOr(messageSeq),
  taskRoomId: Schema.NullOr(id),
  scope: Schema.NullOr(HubAgentApprovalScope).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  revokedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** 若该审批单对应跨 Owner 外派或单轮问答，附带摘要供接收方私聊审批卡直接渲染。 */
  outreach: Schema.optionalKey(HubAgentApprovalOutreachMeta),
  /** 无群直连私聊或入群邀请审批单的补充展示摘要。 */
  requestText: Schema.optionalKey(Schema.String),
  requesterName: Schema.optionalKey(Schema.String),
  roomName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
});
export type HubAgentApproval = typeof HubAgentApproval.Type;

export const HubDecideAgentApprovalInput = Schema.Struct({
  roomId: id,
  approvalId: id,
  decision: Schema.Literals(["approved", "rejected"]),
  // 省略时按 thread 处理，兼容只会传 decision 的旧客户端。
  scope: Schema.optionalKey(HubAgentApprovalScope),
});
export type HubDecideAgentApprovalInput = typeof HubDecideAgentApprovalInput.Type;

export const HubDecideAgentApprovalResult = Schema.Struct({
  approval: HubAgentApproval,
  taskRoom: Schema.NullOr(HubRoom),
});
export type HubDecideAgentApprovalResult = typeof HubDecideAgentApprovalResult.Type;

export const HubRevokeTaskGrantResult = Schema.Struct({
  approvals: Schema.Array(HubAgentApproval),
});
export type HubRevokeTaskGrantResult = typeof HubRevokeTaskGrantResult.Type;

const roomActivity = {
  reactions: Schema.optionalKey(Schema.Array(HubMessageReaction)),
  approvals: Schema.optionalKey(Schema.Array(HubAgentApproval)),
};
const reactionUpdated = Schema.Struct({
  type: Schema.Literal("reaction.updated"),
  reaction: HubToggleReactionResult,
});
const approvalUpdated = Schema.Struct({
  type: Schema.Literal("approval.updated"),
  approval: HubAgentApproval,
});

const metadataCursor = Schema.String.check(Schema.isPattern(/^\d+:\d+:(?:\d+(?:,\d+)*)?$/));
const actors = Schema.Struct({ users: Schema.Array(HubUser), agents: Schema.Array(HubAgent) });
export const HubActors = actors;
export type HubActors = typeof HubActors.Type;
export const HubSendMessageInput = Schema.Struct({
  clientMsgId: id,
  roomId: id,
  body: Schema.Json,
  msgType,
  replyToSeq: Schema.optionalKey(messageSeq),
  mentions: Schema.optionalKey(mentions),
});

export type HubSendMessageInput = typeof HubSendMessageInput.Type;

export const HubSendRoomMessageInput = Schema.Struct({
  clientMsgId: id,
  body: Schema.Json,
  msgType: Schema.optionalKey(Schema.Literals(["text", "question", "artifact"])),
  replyToSeq: Schema.optionalKey(messageSeq),
  mentions: Schema.optionalKey(mentions),
  agentId: Schema.optionalKey(id),
});
export type HubSendRoomMessageInput = typeof HubSendRoomMessageInput.Type;

export const HubSendAttachmentMessage = Schema.Struct({
  roomId: id,
  clientMsgId: id,
  text: Schema.String.check(Schema.isMaxLength(60_000)),
  replyToSeq: Schema.optionalKey(messageSeq),
  mentions: Schema.optionalKey(mentions),
  agentId: Schema.optionalKey(id),
  skillShare: Schema.optionalKey(HubSkillShareCard),
});

export const HubSendAttachmentMessageInput = Schema.Struct({
  ...HubSendAttachmentMessage.fields,
  files: Schema.Array(
    Schema.Struct({
      name: hubAttachmentName,
      mimeType: hubAttachmentMimeType,
      data: Schema.Uint8Array,
      ...imageDimensions,
      thumbnail: Schema.optionalKey(Schema.Uint8Array),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(HUB_MESSAGE_MAX_ATTACHMENTS)),
});
export type HubSendAttachmentMessageInput = typeof HubSendAttachmentMessageInput.Type;

export const HubSendMessageResult = Schema.Struct({
  message: HubMessage,
  tasks: Schema.Array(HubRoom),
  approvals: Schema.Array(HubAgentApproval),
});
export type HubSendMessageResult = typeof HubSendMessageResult.Type;

export const HUB_CLIENT_FRAME_MAX_BYTES = 256 * 1024;

export const HubClientFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("sync.hello"),
    protocolVersion: Schema.optionalKey(PositiveInt),
    /** 客户端声明能处理的新帧；Hub 只向声明过的连接推送，旧客户端遇未知帧会断开同步。 */
    features: Schema.optionalKey(Schema.Array(HubClientFeature).check(Schema.isMaxLength(16))),
    syncMode: Schema.optionalKey(Schema.Literals(["full", "directory"])),
    metadataCursor: Schema.NullOr(metadataCursor),
    roomCursors: Schema.Record(id, Schema.NullOr(seq)),
  }),
  Schema.Struct({ type: Schema.Literal("msg.send"), ...HubSendMessageInput.fields }),
  Schema.Struct({ type: Schema.Literal("room.read"), roomId: id, lastReadSeq: seq }),
  /** 整份替换当前连接正在查看的房间；仅在 Hub 声明 roomFocus 后发送。 */
  Schema.Struct({
    type: Schema.Literal("room.focus"),
    roomIds: Schema.Array(id).check(Schema.isMaxLength(HUB_FOCUSED_ROOMS_MAX)),
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);
export type HubClientFrame = typeof HubClientFrame.Type;

const streamDelta = Schema.Struct({
  type: Schema.Literal("stream.delta"),
  roomId: id,
  runId: id,
  agentId: id,
  delta: Schema.String,
  status: Schema.optionalKey(Schema.String),
  done: Schema.optionalKey(Schema.Boolean),
  seq: Schema.optionalKey(seq),
  /** delta 是本轮到目前为止的完整正文，替换而不是追加；只发给发过 room.focus 的连接。 */
  snapshot: Schema.optionalKey(Schema.Boolean),
});
const errorFrame = Schema.Struct({
  type: Schema.Literal("error"),
  code: Schema.String,
  message: Schema.String,
  requestId: Schema.optionalKey(id),
  roomId: Schema.optionalKey(id),
});

export const HubServerFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("sync.delta"),
    metadataCursor,
    rooms: Schema.Array(HubRoom),
    members: Schema.Array(HubRoomMember),
    actors,
    messages: Schema.Array(HubMessage),
    ...roomActivity,
    hasMore: Schema.Boolean,
    removedRoomIds: Schema.optionalKey(Schema.Array(id)),
    removedMembers: Schema.optionalKey(Schema.Array(HubRemoveRoomMemberInput)),
    /** 当前用户全部有设置的会话偏好（免打扰或已移出列表），整份下发。 */
    roomPrefs: Schema.optionalKey(Schema.Array(HubRoomPrefs)),
    /** Hub 支持的可选客户端帧（如 roomFocus）；旧版 Hub 缺省，客户端据此决定是否发新帧。 */
    hubFeatures: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("msg.ack"),
    clientMsgId: id,
    roomId: id,
    messageId: id,
    seq: messageSeq,
    createdAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("msg.new"),
    message: HubMessage,
    /** 跨 Owner Agent 等非房间成员发送者资料；旧版客户端忽略。 */
    actors: Schema.optionalKey(actors),
  }),
  Schema.Struct({ type: Schema.Literal("room.read.ack"), roomId: id, lastReadSeq: seq }),
  Schema.Struct({
    type: Schema.Literal("room.updated"),
    room: HubRoom,
    members: Schema.Array(HubRoomMember),
    actors,
  }),
  Schema.Struct({
    type: Schema.Literal("room.joined"),
    room: HubRoom,
    members: Schema.Array(HubRoomMember),
    actors,
    messages: Schema.Array(HubMessage),
    ...roomActivity,
  }),
  reactionUpdated,
  approvalUpdated,
  Schema.Struct({ ...streamDelta.fields, triggerSeq: Schema.optionalKey(seq) }),
  memoryUpdated,
  roomMemberRemoved,
  roomLeft,
  roomMemoryRequestUpdated,
  roomPrefsUpdated,
  Schema.Struct({ type: Schema.Literal("presence.update"), ...actorRef.fields, status: presence }),
  /** 外派状态、轮次变化，只推给 Owner 本人且声明 agentDm 的连接。 */
  Schema.Struct({ type: Schema.Literal("outreach.updated"), outreach: HubOutreach }),
  /** Owner 托管值守开关与倒计时状态变化。 */
  Schema.Struct({
    type: Schema.Literal("custody.updated"),
    custody: Schema.NullOr(HubCustodyConfig),
  }),
  Schema.Struct({ type: Schema.Literal("pong") }),
  errorFrame,
]);
export type HubServerFrame = typeof HubServerFrame.Type;

export const HUB_RELAY_BODY_MAX_BYTES = 64 * 1024 * 1024;
export const HUB_NODE_FRAME_MAX_BYTES = 128 * 1024 * 1024;
export const HUB_RELAY_TIMEOUT_MS = 60_000;
export const HUB_RELAY_PATH = "/api/hub/relay/";
export const isHubThreadSnapshotPath = (path: string) =>
  /^\/api\/orchestration\/threads\/[^/?]+(?:\?.*)?$/.test(path);

const relayHeaderValue = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const relayHeaders = Schema.Record(Schema.String, relayHeaderValue);
const relayPath = Schema.String.check(Schema.isPattern(/^\/(?!\/)[^\s\\#]*$/));
const relayBody = Schema.String.check(
  Schema.isMaxLength(Math.ceil(HUB_RELAY_BODY_MAX_BYTES / 3) * 4),
);
const relayHttpRequest = Schema.Struct({
  type: Schema.Literal("relay.http.request"),
  id,
  method: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_-]*$/)),
  path: relayPath,
  headers: relayHeaders,
  body: relayBody,
  stream: Schema.optionalKey(Schema.Boolean),
  acknowledgeChunks: Schema.optionalKey(Schema.Literal(true)),
});
const relayHttpCancel = Schema.Struct({ type: Schema.Literal("relay.http.cancel"), id });
const relayHttpResponse = Schema.Struct({
  type: Schema.Literal("relay.http.response"),
  id,
  status: PositiveInt.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(599)),
  headers: relayHeaders,
  body: relayBody,
});
const relayHttpHead = Schema.Struct({
  type: Schema.Literal("relay.http.head"),
  id,
  status: PositiveInt.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(599)),
  headers: relayHeaders,
});
const relayHttpChunk = Schema.Struct({
  type: Schema.Literal("relay.http.chunk"),
  id,
  ackAt: Schema.optionalKey(PositiveInt),
  body: relayBody,
});
const relayHttpAck = Schema.Struct({
  type: Schema.Literal("relay.http.ack"),
  id,
  offset: PositiveInt,
});
const relayHttpEnd = Schema.Struct({
  type: Schema.Literal("relay.http.end"),
  id,
  aborted: Schema.optionalKey(Schema.Boolean),
});
const relayWsOpen = Schema.Struct({
  type: Schema.Literal("relay.ws.open"),
  streamId: id,
  path: relayPath,
  headers: relayHeaders,
  protocols: Schema.Array(Schema.String),
});
const relayWsOpened = Schema.Struct({
  type: Schema.Literal("relay.ws.opened"),
  streamId: id,
  protocol: Schema.String,
});
const relayWsData = Schema.Struct({
  type: Schema.Literal("relay.ws.data"),
  streamId: id,
  binary: Schema.Boolean,
  body: relayBody,
});
const relayWsClose = Schema.Struct({
  type: Schema.Literal("relay.ws.close"),
  streamId: id,
  code: Schema.optionalKey(PositiveInt),
  reason: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(
    PositiveInt.check(Schema.isGreaterThanOrEqualTo(400), Schema.isLessThanOrEqualTo(599)),
  ),
});

export function filterHubRelayHeaders(
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  excluded: ReadonlyArray<string> = [],
): Record<string, string | string[]> {
  const normalized = Object.entries(headers).map(
    ([name, value]) => [name.toLowerCase(), value] as const,
  );
  const connectionTokens = normalized
    .flatMap(([name, value]) => (name === "connection" && value !== undefined ? value : []))
    .flatMap((value) =>
      value
        .toLowerCase()
        .split(",")
        .map((token) => token.trim()),
    );
  const blocked = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    ...connectionTokens,
    ...excluded,
  ]);
  return Object.fromEntries(
    normalized.flatMap(([name, value]) =>
      value === undefined || blocked.has(name)
        ? []
        : [[name, typeof value === "string" ? value : [...value]]],
    ),
  );
}

export function hubRelayCloseCode(code: number | undefined) {
  if (code === undefined || code === 1005) return undefined;
  return (code >= 1000 && code <= 1014 && ![1004, 1006].includes(code)) ||
    (code >= 3000 && code < 5000)
    ? code
    : 1011;
}

export const HubPushPlatform = Schema.Literals(["ios"]);
export type HubPushPlatform = typeof HubPushPlatform.Type;

export const HubPushEnvironment = Schema.Literals(["development", "production"]);
export type HubPushEnvironment = typeof HubPushEnvironment.Type;

// `message` 是私聊（真人或 Agent 私聊回复），与 `mention` 共用设备的 @ 开关。
export const HubPushNotificationKind = Schema.Literals([
  "approval",
  "completed",
  "mention",
  "message",
]);
export type HubPushNotificationKind = typeof HubPushNotificationKind.Type;

export const HubNodePushNotificationKind = Schema.Literals(["approval", "completed", "message"]);
export type HubNodePushNotificationKind = typeof HubNodePushNotificationKind.Type;

/** 按账号保存的推送范围，手机与桌面共用；`notifyOnMention` 同时管私聊。 */
export const HubPushPreferences = Schema.Struct({
  notifyOnApproval: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnMention: Schema.Boolean,
});
export type HubPushPreferences = typeof HubPushPreferences.Type;

export const HubPushPreferencesPatch = Schema.Struct({
  notifyOnApproval: Schema.optionalKey(Schema.Boolean),
  notifyOnCompletion: Schema.optionalKey(Schema.Boolean),
  notifyOnMention: Schema.optionalKey(Schema.Boolean),
});
export type HubPushPreferencesPatch = typeof HubPushPreferencesPatch.Type;

export const HubPushPreferencesResult = Schema.Struct({
  preferences: HubPushPreferences,
  deviceCount: NonNegativeInt,
});
export type HubPushPreferencesResult = typeof HubPushPreferencesResult.Type;

export const HubPushDeviceRegisterInput = Schema.Struct({
  deviceId: id,
  platform: HubPushPlatform,
  pushToken: TrimmedNonEmptyString.check(Schema.isPattern(/^[0-9a-fA-F]{64,256}$/)),
  bundleId: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9.-]{1,128}$/)),
  apsEnvironment: HubPushEnvironment,
  // 旧版 App 仍会带本机开关：只在账号还没有推送范围时作为初始值，之后一律忽略。
  ...HubPushPreferencesPatch.fields,
});
export type HubPushDeviceRegisterInput = typeof HubPushDeviceRegisterInput.Type;

export const HubPushDevice = Schema.Struct({
  deviceId: id,
  userId: id,
  platform: HubPushPlatform,
  bundleId: HubPushDeviceRegisterInput.fields.bundleId,
  apsEnvironment: HubPushEnvironment,
  updatedAt: IsoDateTime,
});
export type HubPushDevice = typeof HubPushDevice.Type;

export const HubPushDeviceRegisterResult = Schema.Struct({
  device: HubPushDevice,
  apnsConfigured: Schema.Boolean,
});
export type HubPushDeviceRegisterResult = typeof HubPushDeviceRegisterResult.Type;

export const HubPushStatusResult = Schema.Struct({
  apnsConfigured: Schema.Boolean,
  devices: Schema.Array(HubPushDevice),
});
export type HubPushStatusResult = typeof HubPushStatusResult.Type;

export const HubRelayCapabilities = Schema.Struct({
  binary: Schema.optionalKey(Schema.Boolean),
});
export type HubRelayCapabilities = typeof HubRelayCapabilities.Type;

export const HubNodeBinaryHeader = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("relay.http.response"),
    id,
    status: PositiveInt.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(599)),
    headers: relayHeaders,
  }),
  Schema.Struct({
    type: Schema.Literal("relay.http.chunk"),
    id,
    ackAt: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    type: Schema.Literal("relay.ws.data"),
    streamId: id,
    binary: Schema.Boolean,
  }),
]);
export type HubNodeBinaryHeader = typeof HubNodeBinaryHeader.Type;

export const HubNodeServerBinaryHeader = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("relay.http.request"),
    id,
    method: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_-]*$/)),
    path: relayPath,
    headers: relayHeaders,
    stream: Schema.optionalKey(Schema.Boolean),
    acknowledgeChunks: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("relay.ws.data"),
    streamId: id,
    binary: Schema.Boolean,
  }),
]);
export type HubNodeServerBinaryHeader = typeof HubNodeServerBinaryHeader.Type;

const HUB_RELAY_BINARY_MAGIC = 0x43;
const HUB_RELAY_BINARY_VERSION = 0x01;
const HUB_RELAY_BINARY_HEADER_PREFIX_BYTES = 6;
const HUB_RELAY_BINARY_HEADER_MAX_BYTES = 256 * 1024;
const hubRelayTextEncoder = new TextEncoder();
const hubRelayTextDecoder = new TextDecoder("utf-8", { fatal: true });

export function encodeHubRelayBinaryFrame(
  header: HubNodeBinaryHeader | HubNodeServerBinaryHeader,
  payload: Uint8Array,
): Uint8Array {
  const headerBytes = hubRelayTextEncoder.encode(JSON.stringify(header));
  const frame = new Uint8Array(
    HUB_RELAY_BINARY_HEADER_PREFIX_BYTES + headerBytes.byteLength + payload.byteLength,
  );
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  frame[0] = HUB_RELAY_BINARY_MAGIC;
  frame[1] = HUB_RELAY_BINARY_VERSION;
  view.setUint32(2, headerBytes.byteLength, false);
  frame.set(headerBytes, HUB_RELAY_BINARY_HEADER_PREFIX_BYTES);
  frame.set(payload, HUB_RELAY_BINARY_HEADER_PREFIX_BYTES + headerBytes.byteLength);
  return frame;
}

export function decodeHubRelayBinaryFrame<S extends Schema.Decoder<unknown>>(
  raw: Uint8Array,
  headerSchema: S,
): { readonly header: S["Type"]; readonly payload: Uint8Array } | null {
  if (raw.byteLength < HUB_RELAY_BINARY_HEADER_PREFIX_BYTES) return null;
  if (raw[0] !== HUB_RELAY_BINARY_MAGIC || raw[1] !== HUB_RELAY_BINARY_VERSION) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const headerLen = view.getUint32(2, false);
  if (
    headerLen === 0 ||
    headerLen > HUB_RELAY_BINARY_HEADER_MAX_BYTES ||
    HUB_RELAY_BINARY_HEADER_PREFIX_BYTES + headerLen > raw.byteLength
  ) {
    return null;
  }
  const payloadOffset = HUB_RELAY_BINARY_HEADER_PREFIX_BYTES + headerLen;
  const payload = raw.subarray(payloadOffset);
  if (payload.byteLength > HUB_RELAY_BODY_MAX_BYTES) return null;
  try {
    const headerJson = hubRelayTextDecoder.decode(
      raw.subarray(HUB_RELAY_BINARY_HEADER_PREFIX_BYTES, payloadOffset),
    );
    const header = Schema.decodeSync(Schema.fromJsonString(headerSchema))(headerJson) as S["Type"];
    return { header, payload };
  } catch {
    return null;
  }
}

const hubNodeMessageFiles = Schema.Array(
  Schema.Struct({
    name: hubAttachmentName,
    mimeType: hubAttachmentMimeType,
    dataBase64: Schema.String,
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(HUB_MESSAGE_MAX_ATTACHMENTS));

export const HubNodeFrame = Schema.Union([
  relayHttpResponse,
  relayHttpHead,
  relayHttpChunk,
  relayHttpEnd,
  relayWsOpened,
  relayWsData,
  relayWsClose,
  Schema.Struct({
    type: Schema.Literal("node.register"),
    nodeId: id,
    name,
    endpoints: Schema.optionalKey(
      Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(16)),
    ),
    pairingUrl: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    relayCapabilities: Schema.optionalKey(HubRelayCapabilities),
    memorySync: Schema.optionalKey(Schema.Literal(true)),
    /** 节点能在系统级沙箱内执行外派对话；未声明的节点不会收到 dm_agent 派发。 */
    outreachCapability: Schema.optionalKey(HubNodeOutreachCapability),
    /** 节点能按 Hub 下发的 task.status 同步本机任务线程；未声明的旧版节点不会收到该帧。 */
    taskStatusSync: Schema.optionalKey(Schema.Literal(true)),
    // 含未配置完的 Agent，Hub 才能把「不在其中」判为删除而不是误删；旧版节点不报，Hub 不做删除判断。
    knownAgentIds: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(500))),
    agents: Schema.Array(
      Schema.Struct({
        id,
        name,
        description,
        avatarUrl: Schema.NullOr(Schema.String),
        mentionable: Schema.Boolean,
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("push.notify"),
    eventId: id,
    kind: HubNodePushNotificationKind,
    threadKind: Schema.Literals(["dm", "task", "room"]),
    environmentId: id,
    threadId: localThreadId,
    /** 映射到 Hub 群聊或群任务的线程，点开直达该房间。 */
    roomId: Schema.optionalKey(id),
    agentId: Schema.optionalKey(id),
    /** 私聊类推送的发言人展示名与头像，供客户端通信通知（头像 + 角标）使用。 */
    senderName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
    senderAvatarUrl: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    subtitle: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
    body: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  }),
  Schema.Struct({ type: Schema.Literal("input.ack"), dispatchId: id }),
  Schema.Struct({ ...streamDelta.fields, dispatchId: Schema.optionalKey(id) }),
  Schema.Struct({
    type: Schema.Literal("reaction.toggle"),
    ...HubToggleReactionInput.fields,
    agentId: id,
    /** 同一事务里先撤下该表情；只在 Hub 的 node.registered 声明 reactionClear 后使用。 */
    clear: Schema.optionalKey(emoji),
  }),
  Schema.Struct({
    type: Schema.Literal("msg.commit"),
    agentId: id,
    dispatchId: Schema.optionalKey(id),
    runId: Schema.optionalKey(id),
    requestAck: Schema.optionalKey(Schema.Literal(true)),
    finishTask: Schema.optionalKey(Schema.Literals(["done", "closed"])),
    /** 群任务内 Agent 显式请求同伴回复（如 [[club-ask:...]]）；仅带此标记时 Hub 才按受控互调规则派发给 mentions 中的其他 Agent。 */
    agentRelay: Schema.optionalKey(Schema.Literal(true)),
    files: Schema.optionalKey(hubNodeMessageFiles),
    absorbedDispatchIds: Schema.optionalKey(Schema.Array(id)),
    /** 外派回复即告别：目标达成或对方恶意、跑题。 */
    outreachEnd: Schema.optionalKey(HubOutreachEnd),
    /** 外派告别阶段（Owner 终止或到期）附带的截至当前总结；旧版 Hub 忽略。 */
    outreachSummary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
    ...HubSendMessageInput.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("owner.msg.commit"),
    roomId: id,
    agentId: id,
    clientMsgId: id,
    body: Schema.Struct({ text: Schema.String }),
    mentions: Schema.optionalKey(mentions),
    files: Schema.optionalKey(hubNodeMessageFiles),
  }),
  Schema.Struct({
    type: Schema.Literal("dispatch.failed"),
    dispatchId: id,
    agentId: id,
    roomId: id,
    message: Schema.String,
  }),
]);
export type HubNodeFrame = typeof HubNodeFrame.Type;

export const HubNodeServerFrame = Schema.Union([
  relayHttpRequest,
  relayHttpCancel,
  relayHttpAck,
  relayWsOpen,
  relayWsData,
  relayWsClose,
  Schema.Struct({
    type: Schema.Literal("node.registered"),
    relayCapabilities: Schema.optionalKey(HubRelayCapabilities),
    commitAck: Schema.optionalKey(Schema.Literal(true)),
    publicToolReplies: Schema.optionalKey(Schema.Literal(true)),
    ownerMessageCommit: Schema.optionalKey(Schema.Literal(true)),
    absorbedDispatches: Schema.optionalKey(Schema.Literal(true)),
    /** Hub 支持 reaction.toggle 的 clear 字段。 */
    reactionClear: Schema.optionalKey(Schema.Literal(true)),
    ownerMemory: Schema.optionalKey(Schema.Struct({ ownerUserId: id, memory: ClubMemory })),
  }),
  Schema.Struct({
    type: Schema.Literal("msg.ack"),
    roomId: id,
    agentId: id,
    clientMsgId: id,
  }),
  Schema.Struct({
    type: Schema.Literal("owner-memory.sync"),
    ownerUserId: id,
    memory: ClubMemory,
  }),
  Schema.Struct({
    type: Schema.Literal("room-memory.sync"),
    roomId: id,
    memory: ClubMemory,
  }),
  Schema.Struct({
    type: Schema.Literal("room-memory.revoke"),
    roomId: id,
  }),
  Schema.Struct({
    type: Schema.Literal("outreach.changed"),
    outreachId: id,
  }),
  Schema.Struct({
    type: Schema.Literal("input.dispatch"),
    dispatchId: id,
    agentId: id,
    assigneeAgentId: Schema.optionalKey(Schema.NullOr(id)),
    senderName: Schema.optionalKey(Schema.String),
    senderAvatarUrl: Schema.optionalKey(TrimmedNonEmptyString),
    message: HubMessage,
    roomName: Schema.NullOr(Schema.String),
    roomKind: HubRoom.fields.kind,
    contextMessages: Schema.Array(HubMessage),
    /** 上下文消息发送者的显示名，按 senderId；旧版 Hub 不带时节点回退到 ID。 */
    contextSenderNames: Schema.optionalKey(Schema.Record(id, Schema.String)),
    /** 该 Agent 负责的任务房的来源群消息；节点据此不再为该消息切换 👀/👌（Hub 统一维护）。 */
    taskSource: Schema.optionalKey(Schema.Struct({ roomId: id, seq: messageSeq })),
    /** 触发消息由该 Agent 的 Owner 本人或其自有 Agent 发出（Hub 核验）。 */
    triggerFromAgentOwner: Schema.optionalKey(Schema.Boolean),
    /** 该条跨 Owner 派发已获 Agent Owner 明确审批放行（严格按单条 dispatch 核验，不跨轮继承）。 */
    ownerApproved: Schema.optionalKey(Schema.Boolean),
    ownerTriggered: Schema.optionalKey(Schema.Boolean),
    roomMemory: Schema.optionalKey(Schema.Struct({ roomId: id, memory: ClubMemory })),
    /** dm_agent 房间的外派上下文；只派给声明 outreachCapability 的节点。 */
    outreach: Schema.optionalKey(HubOutreachDispatch),
    taskAgents: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id,
          name,
          ownerUserId: id,
          role: Schema.Literals(["primary", "collaborator"]),
        }),
      ),
    ),
    relayDepth: Schema.optionalKey(NonNegativeInt),
    relayMaxHops: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    type: Schema.Literal("room.message"),
    roomId: id,
    assigneeAgentId: id,
    message: HubMessage,
    senderName: Schema.String,
    senderAvatarUrl: Schema.NullOr(Schema.String),
  }),
  /** 群任务状态以 Hub 为准：负责 Agent 所在节点据此结算、废弃或重开本机的任务线程。 */
  Schema.Struct({
    type: Schema.Literal("task.status"),
    roomId: id,
    agentId: id,
    taskStatus,
  }),
  Schema.Struct({ ...errorFrame.fields, agentId: Schema.optionalKey(id) }),
]);
export type HubNodeServerFrame = typeof HubNodeServerFrame.Type;

export const ClubLoginInput = Schema.Struct({
  username: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  password: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(256)),
  inviteCode: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type ClubLoginInput = typeof ClubLoginInput.Type;

export const HubDevSessionInput = Schema.Struct({
  identityKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  name,
  account: name,
});
export type HubDevSessionInput = typeof HubDevSessionInput.Type;

export const HubDevSessionResult = Schema.Struct({
  token: Schema.String,
  expiresAt: IsoDateTime,
  user: HubUser,
});
export type HubDevSessionResult = typeof HubDevSessionResult.Type;

/** Club retired these tunnel URLs, including routes persisted by older clients. */
export function isRetiredClubTunnelHost(hostname: string | undefined): boolean {
  const host = hostname?.toLowerCase().replace(/[.]$/, "") ?? "";
  return host === "trycloudflare.com" || host.endsWith(".trycloudflare.com");
}

export function isRetiredClubTunnelUrl(url: string): boolean {
  try {
    return isRetiredClubTunnelHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export const HubComputer = Schema.Struct({
  id,
  name,
  status: presence,
  lastSeenAt: IsoDateTime,
  endpoints: Schema.Array(TrimmedNonEmptyString),
  pairingUrl: Schema.NullOr(TrimmedNonEmptyString),
});
export type HubComputer = typeof HubComputer.Type;

export const HubComputerRegisterInput = Schema.Struct({
  nodeId: id,
  name,
  endpoints: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(16))),
  pairingUrl: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type HubComputerRegisterInput = typeof HubComputerRegisterInput.Type;

export const HubComputerListResult = Schema.Struct({
  computers: Schema.Array(HubComputer),
});
export type HubComputerListResult = typeof HubComputerListResult.Type;

export const HubComputerEnrollmentResult = Schema.Struct({
  code: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type HubComputerEnrollmentResult = typeof HubComputerEnrollmentResult.Type;

export const HubComputerEnrollInput = Schema.Struct({
  code: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type HubComputerEnrollInput = typeof HubComputerEnrollInput.Type;

export const HubComputerEnrollResult = Schema.Struct({
  token: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  userId: id,
});
export type HubComputerEnrollResult = typeof HubComputerEnrollResult.Type;

const searchFields = {
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
};

export const HubUserListInput = Schema.Struct(searchFields);
export type HubUserListInput = typeof HubUserListInput.Type;
export const HubUserListResult = Schema.Struct({ users: Schema.Array(HubUser) });

export const HubAgentListInput = Schema.Struct({
  ...searchFields,
  owner: Schema.optionalKey(Schema.Literal("me")),
});
export type HubAgentListInput = typeof HubAgentListInput.Type;
export const HubAgentListResult = Schema.Struct({ agents: Schema.Array(HubAgent) });

/** Owner 设置 Agent 是否接受跨 Owner 协作（HubAgent.mentionable）；关闭时新申请自动拒绝。 */
export const HubSetAgentCollaborationInput = Schema.Struct({
  agentId: id,
  enabled: Schema.Boolean,
});
export type HubSetAgentCollaborationInput = typeof HubSetAgentCollaborationInput.Type;

export const HubRoomListInput = Schema.Struct({
  ...searchFields,
  view: Schema.optionalKey(Schema.Literals(["joined", "public"])),
  kind: Schema.optionalKey(Schema.Literal("group")),
});
export type HubRoomListInput = typeof HubRoomListInput.Type;
export const HubRoomListResult = Schema.Struct({ rooms: Schema.Array(HubRoom) });

const members = Schema.Array(actorRef).check(Schema.isMaxLength(1100));

export const HubCreateTaskInput = Schema.Struct({
  name,
  description: Schema.optionalKey(description),
  parentRoomId: id,
  assigneeAgentId: id,
  sourceSeq: Schema.optionalKey(messageSeq),
  // 要求按 sourceSeq 发起人的有效授权建任务，任务归属发起人；无授权时拒绝而不是改建为 Owner 自己的任务。
  onBehalfOfSource: Schema.optionalKey(Schema.Boolean),
  body: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000))),
  requestId: Schema.optionalKey(id),
});
export type HubCreateTaskInput = typeof HubCreateTaskInput.Type;

export const localGroupRequestId = (threadId: string) =>
  threadId.replace(/^club-local-group:/, "group-");

export const HubCreateRoomInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("dm_human"), peerUserId: id }),
  Schema.Struct({ kind: Schema.Literal("dm_agent"), agentId: id }),
  Schema.Struct({
    kind: Schema.Literal("group"),
    name,
    description: Schema.optionalKey(description),
    visibility,
    members: Schema.optionalKey(members),
    localGroup: Schema.optionalKey(Schema.Boolean),
    requestId: Schema.optionalKey(id),
  }),
  Schema.Struct({
    kind: Schema.Literal("task"),
    ...HubCreateTaskInput.fields,
  }),
]);
export type HubCreateRoomInput = typeof HubCreateRoomInput.Type;

export const HubRoomInput = Schema.Struct({ roomId: id });
export const HubRoomResult = Schema.Struct({ room: HubRoom });
export const HubSetTaskStatusInput = Schema.Struct({
  roomId: id,
  taskStatus,
  /** 发起操作时界面显示的状态；与服务端不一致时返回冲突，避免双方同时操作时后到者静默覆盖。 */
  expectedStatus: Schema.optionalKey(taskStatus),
});
export type HubSetTaskStatusInput = typeof HubSetTaskStatusInput.Type;

export const HubTakeoverTaskInput = Schema.Struct({
  roomId: id,
  agentId: id,
  /** 接管时附带的交接说明或继续指令；省略时由 Hub 生成默认交接提示并唤醒接管 Agent。 */
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8000))),
});
export type HubTakeoverTaskInput = typeof HubTakeoverTaskInput.Type;

export const HubRoomMessagesInput = Schema.Struct({
  roomId: id,
  before: Schema.NumberFromString.pipe(Schema.decodeTo(messageSeq)),
  limit: searchFields.limit,
});
export type HubRoomMessagesInput = typeof HubRoomMessagesInput.Type;
export const HubRoomMessagesResult = Schema.Struct({
  messages: Schema.Array(HubMessage),
  hasMore: Schema.Boolean,
  actors: Schema.optionalKey(actors),
});
/** Owner 不是外派私聊的成员，经此只读开场白之后的记录。 */
export const HubOutreachMessagesInput = Schema.Struct({
  outreachId: id,
  afterSeq: Schema.optionalKey(Schema.NumberFromString.pipe(Schema.decodeTo(seq))),
});
export type HubOutreachMessagesInput = typeof HubOutreachMessagesInput.Type;
export const HubOutreachMessagesResult = HubRoomMessagesResult;

export const HubAddMemberInput = actorRef;
export type HubAddMemberInput = typeof HubAddMemberInput.Type;
export const HubAddMembersInput = Schema.Struct({
  members: members.check(Schema.isMinLength(1)),
});
export const HubAddMembersResult = Schema.Struct({
  members: Schema.Array(HubRoomMember),
  approvals: Schema.optionalKey(Schema.Array(HubAgentApproval)),
});
export const HubAddMemberResult = Schema.Struct({
  member: Schema.optionalKey(HubRoomMember),
  approval: Schema.optionalKey(HubAgentApproval),
});

export const HubConnectionState = Schema.Struct({
  status: Schema.Literals(["disconnected", "connecting", "connected"]),
  url: Schema.NullOr(Schema.String),
  userId: Schema.NullOr(id),
  account: Schema.optionalKey(Schema.String),
  memberId: Schema.optionalKey(memberId),
  employeeCode: Schema.optionalKey(employeeCode),
  error: Schema.optionalKey(Schema.String),
});
export type HubConnectionState = typeof HubConnectionState.Type;

export const HubConnectInput = Schema.Struct({
  url: TrimmedNonEmptyString,
  token: TrimmedNonEmptyString,
  userId: Schema.optionalKey(id),
});
export type HubConnectInput = typeof HubConnectInput.Type;

export const HubLocalMessage = Schema.Struct({
  ...HubMessage.fields,
  seq: Schema.NullOr(messageSeq),
  state: Schema.Literals(["pending", "committed", "failed"]),
  error: Schema.optionalKey(Schema.String),
});
export type HubLocalMessage = typeof HubLocalMessage.Type;

const memberPreview = Schema.Struct({
  ...actorRef.fields,
  name: Schema.NullOr(Schema.String),
  avatarUrl: Schema.NullOr(Schema.String),
  ownerName: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export const HubLocalRoomSummary = Schema.Struct({
  ...HubRoom.fields,
  lastReadSeq: seq,
  unreadCount: seq,
  memberCount: seq,
  members: Schema.Array(memberPreview).check(Schema.isMaxLength(9)),
  /** 群聊完整成员显示名（不含当前用户；仅大群成员数超过预览上限时下发，供本地搜索）。 */
  memberNames: Schema.optionalKey(Schema.Array(Schema.String)),
  hasUnreadMention: Schema.optionalKey(Schema.Boolean),
  /** 当前用户对该会话开了免打扰。 */
  muted: Schema.optionalKey(Schema.Boolean),
  /** 当前用户已把该会话移出列表（有新消息时 Hub 会取消）。 */
  hidden: Schema.optionalKey(Schema.Boolean),
  /** 任务房被指派 Agent 的 Owner，用于区分「我发起」与「协办」；未知时省略。 */
  assigneeOwnerUserId: Schema.optionalKey(Schema.NullOr(id)),
  /** 群聊或任务房直属 Agent 成员的 Owner 用户 ID 集合（不含父群继承用户）；未知时省略。 */
  memberAgentOwnerUserIds: Schema.optionalKey(Schema.Array(id)),
  lastMessage: Schema.NullOr(
    Schema.Struct({
      text: Schema.String,
      senderName: Schema.String,
      createdAt: IsoDateTime,
    }),
  ),
});
export type HubLocalRoomSummary = typeof HubLocalRoomSummary.Type;

export const HubRoomDirectoryMember = Schema.Struct({
  ...HubRoomMember.fields,
  actor: Schema.NullOr(Schema.Union([HubUser, HubAgent])),
});
export type HubRoomDirectoryMember = typeof HubRoomDirectoryMember.Type;

export const HubRoomWithMembers = Schema.Struct({
  ...HubRoom.fields,
  members: Schema.optionalKey(Schema.Array(HubRoomDirectoryMember)),
});
export type HubRoomWithMembers = typeof HubRoomWithMembers.Type;

export const HubRoomListWithMembersResult = Schema.Struct({
  rooms: Schema.Array(HubRoomWithMembers),
});

const roomDirectoryFields = {
  room: HubRoom,
  members: Schema.Array(HubRoomDirectoryMember),
};

export const HubRoomDirectoryResult = Schema.Struct({
  localGroupRequestId: Schema.optionalKey(id),
  ...roomDirectoryFields,
  joined: Schema.Boolean,
});

export const HubLocalApprovalSummary = Schema.Struct({
  ...HubAgentApproval.fields,
  roomName: Schema.NullOr(Schema.String),
  requesterName: Schema.String,
  agentName: Schema.String,
  agentAvatarUrl: Schema.NullOr(Schema.String),
  requestText: Schema.String,
  taskNumber: Schema.NullOr(PositiveInt),
  taskKey: Schema.optionalKey(Schema.NullOr(hubTaskKey)),
  groupTaskSeq: Schema.optionalKey(Schema.NullOr(PositiveInt)),
});
export type HubLocalApprovalSummary = typeof HubLocalApprovalSummary.Type;

export const HubTaskIndexResult = Schema.Struct({
  currentUserId: id,
  rooms: Schema.Array(HubLocalRoomSummary),
  pendingApprovalTaskRoomIds: Schema.Array(id),
});
export type HubTaskIndexResult = typeof HubTaskIndexResult.Type;

export const HubRoomSnapshot = Schema.Struct({
  ...roomDirectoryFields,
  /** 非房间成员的消息发送者等关联资料（如人人私聊中对方代发的 Agent）。 */
  actors: Schema.optionalKey(actors),
  messages: Schema.Array(HubLocalMessage),
  reactions: Schema.Array(HubMessageReaction),
  approvals: Schema.Array(HubAgentApproval),
  hasMore: Schema.Boolean,
});
export type HubRoomSnapshot = typeof HubRoomSnapshot.Type;

export const HubRoomSnapshotInput = Schema.Struct({
  roomId: id,
  beforeSeq: Schema.optionalKey(messageSeq),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
});
export type HubRoomSnapshotInput = typeof HubRoomSnapshotInput.Type;

export const HubMarkReadInput = Schema.Struct({ roomId: id, lastReadSeq: seq });
export type HubMarkReadInput = typeof HubMarkReadInput.Type;

export const HubAddRoomMemberInput = Schema.Struct({ roomId: id, ...actorRef.fields });
export type HubAddRoomMemberInput = typeof HubAddRoomMemberInput.Type;

export const HubSearchInput = Schema.Struct({
  q: searchFields.q,
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type HubSearchInput = typeof HubSearchInput.Type;

export const HubAgentSearchInput = Schema.Struct({
  ...HubSearchInput.fields,
  owner: Schema.optionalKey(Schema.Literal("me")),
});
export type HubAgentSearchInput = typeof HubAgentSearchInput.Type;

export const HubClientEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("state"), state: HubConnectionState }),
  Schema.Struct({ type: Schema.Literal("sync"), roomIds: Schema.Array(id) }),
  Schema.Struct({ type: Schema.Literal("rooms"), rooms: Schema.Array(HubLocalRoomSummary) }),
  Schema.Struct({
    type: Schema.Literal("message"),
    roomId: id,
    message: HubLocalMessage,
    actors: Schema.optionalKey(actors),
  }),
  reactionUpdated,
  approvalUpdated,
  streamDelta,
  memoryUpdated,
  Schema.Struct({ type: Schema.Literal("presence"), ...actorRef.fields, status: presence }),
  /** Owner 自己的外派有变化（轮次、状态），来自 Hub 的 outreach.updated。 */
  Schema.Struct({ type: Schema.Literal("outreach"), outreach: HubOutreach }),
  /** Owner 托管值守状态变化，来自 Hub 的 custody.updated。 */
  Schema.Struct({ type: Schema.Literal("custody"), custody: Schema.NullOr(HubCustodyConfig) }),
]);
export type HubClientEvent = typeof HubClientEvent.Type;

const recapLine = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
const recapLines = Schema.Array(recapLine).check(Schema.isMaxLength(4));
export const HubTaskRecap = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  result: recapLine,
  verification: recapLines,
  delivery: recapLines,
  remaining: recapLines,
});
export type HubTaskRecap = typeof HubTaskRecap.Type;
export const HubPostTaskRecapInput = Schema.Struct({
  roomId: id,
  clientMsgId: id,
  recap: HubTaskRecap,
  completedAt: Schema.optionalKey(IsoDateTime),
});
export type HubPostTaskRecapInput = typeof HubPostTaskRecapInput.Type;
export const HubWsTicketResult = Schema.Struct({
  ticket: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type HubWsTicketResult = typeof HubWsTicketResult.Type;

export const HubPostTaskRecapResult = Schema.Struct({ message: HubMessage });
export type HubPostTaskRecapResult = typeof HubPostTaskRecapResult.Type;

export function clubPushSummary(text: string, maxLength = 120): string {
  const plain = text
    .replace(/^\s*```[^\n]*$|^\s*~~~[^\n]*$/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)\n]+\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/(\*{1,3}|_{1,3}|~~)(?=\S)(.+?)\1/g, "$2")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const characters = Array.from(plain);
  return characters.length <= maxLength
    ? plain
    : characters
        .slice(0, maxLength - 1)
        .join("")
        .trimEnd() + "…";
}
