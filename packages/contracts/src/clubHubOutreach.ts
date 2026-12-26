import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

// Agent 外派私聊：Owner 派自己的 Agent 去和同事私聊，Agent 只对话、到点或达成目标后告别并回报。

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));
const seq = NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

export const HUB_OUTREACH_MAX_TURNS = 50;
export const HUB_OUTREACH_MIN_TTL_MS = 5 * 60_000;
export const HUB_OUTREACH_MAX_TTL_MS = 72 * 60 * 60_000;
export const HUB_OUTREACH_CLOSING_TIMEOUT_MS = 5 * 60_000;
export const HUB_OUTREACH_MAX_OPEN_PER_OWNER = 10;
/** 外派派发帧携带的上下文消息上限（从开场白起）。 */
export const HUB_OUTREACH_CONTEXT_LIMIT = 60;
export const HUB_CUSTODY_DEFAULT_MAX_TURNS = 5;
export const HUB_CUSTODY_DEFAULT_GRACE_SECONDS = 30;
const HUB_CUSTODY_MAX_DURATION_MINUTES = 24 * 60;

export const HubOutreachTargetKind = Schema.Literals(["user", "agent"]);
export type HubOutreachTargetKind = typeof HubOutreachTargetKind.Type;

export const HubOutreachMode = Schema.Literals(["outreach", "once", "custody"]);
export type HubOutreachMode = typeof HubOutreachMode.Type;

export const HubOutreachState = Schema.Literals([
  "pending_approval",
  "active",
  "closing",
  "done",
  "aborted",
  "exhausted",
  "terminated",
  "expired",
]);
export type HubOutreachState = typeof HubOutreachState.Type;

export const HubOutreachEndReason = Schema.Literals([
  "goal",
  "abuse",
  "exhausted",
  "terminated",
  "expired",
  "blocked",
  "target_ended",
  "rejected",
  "revoked",
  "owner_takeover",
  "note_only",
]);
export type HubOutreachEndReason = typeof HubOutreachEndReason.Type;

/**
 * 节点上报的外派能力：通过外派沙箱自检的运行程序。为空等同未声明，Hub 不派发 dm_agent 房间。
 * 用结构体而非布尔值，后续加字段时旧版 Hub 仍能解码节点注册帧。
 */
export const HubNodeOutreachCapability = Schema.Struct({
  runtimes: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))).check(
    Schema.isMaxLength(32),
  ),
});
export type HubNodeOutreachCapability = typeof HubNodeOutreachCapability.Type;

/** 运行程序与模型选择对 Hub 不透明，只在 Owner 与其节点之间传递。 */
export const HubOutreachModelSelection = Schema.Record(Schema.String, Schema.Unknown);
export type HubOutreachModelSelection = typeof HubOutreachModelSelection.Type;

const goal = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
const openingText = TrimmedNonEmptyString.check(Schema.isMaxLength(4000));
const maxTurns = PositiveInt.check(Schema.isLessThanOrEqualTo(HUB_OUTREACH_MAX_TURNS));
const ttlMs = PositiveInt.check(
  Schema.isBetween({ minimum: HUB_OUTREACH_MIN_TTL_MS, maximum: HUB_OUTREACH_MAX_TTL_MS }),
);
const summary = Schema.String.check(Schema.isMaxLength(2000));
const flagged = Schema.String.check(Schema.isMaxLength(500));

/** 与 HubRoomAttachment 结构一致，用于在外派 Owner 视图上直出同事发来的交付物附件。 */
export const HubOutreachAttachment = Schema.Struct({
  id,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255), Schema.isPattern(/^[^\\/\p{Cc}]+$/u)),
  mimeType: Schema.String.check(
    Schema.isMaxLength(127),
    Schema.isPattern(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i),
  ),
  sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(10 * 1024 * 1024)),
});
export type HubOutreachAttachment = typeof HubOutreachAttachment.Type;

/** Owner 视图：含目标、结论、交付物附件与模型选择，只返回给发起方（接收方 Owner 仅获脱敏只读视图）。 */
export const HubOutreach = Schema.Struct({
  id,
  roomId: id,
  ownerUserId: id,
  agentId: id,
  /** 目标类型：同事（user）或他人 Agent（agent）；省略等同 user，兼容旧客户端。 */
  targetKind: Schema.optionalKey(HubOutreachTargetKind),
  /** 同事外派为同事 userId；他人 Agent 外派为目标 Agent 的 Owner userId。 */
  targetUserId: id,
  targetAgentId: Schema.optionalKey(Schema.NullOr(id)),
  targetAgentName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetOwnerName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  approvalId: Schema.optionalKey(Schema.NullOr(id)),
  /** outreach = 多轮外派；once = 单轮问答（1 问 1 答，0 追问）。 */
  mode: Schema.optionalKey(HubOutreachMode),
  state: HubOutreachState,
  endReason: Schema.NullOr(HubOutreachEndReason),
  goal: Schema.String.check(Schema.isMaxLength(2000)),
  openingText,
  maxTurns,
  usedTurns: NonNegativeInt,
  expiresAt: IsoDateTime,
  modelSelection: Schema.NullOr(HubOutreachModelSelection),
  summary: Schema.NullOr(summary),
  flagged: Schema.NullOr(flagged),
  /** 本次外派中对方发来的附件列表（按发送顺序），便于 Owner 端直接预览与下载。 */
  attachments: Schema.optionalKey(Schema.Array(HubOutreachAttachment)),
  /** 开场白在私聊房间中的消息序号，Owner 只能读这之后的记录。 */
  startSeq: seq,
  /** 托管值守结束时的截断序号（含）；仅 mode=custody 时用于在原 dm_human/群聊中截取中间代班片段。 */
  endSeq: Schema.optionalKey(Schema.NullOr(seq)),
  createdAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type HubOutreach = typeof HubOutreach.Type;

/** 同事视图：挂在 dm_agent 或托管中的 dm_human 房间上，只有轮次、时限与托管公开状态，绝不含 Owner 私密目标或结论。 */
export const HubOutreachPublic = Schema.Struct({
  id,
  ownerUserId: id,
  agentId: id,
  open: Schema.Boolean,
  mode: Schema.optionalKey(HubOutreachMode),
  agentName: Schema.optionalKey(Schema.String),
  greeting: Schema.optionalKey(Schema.String),
  maxTurns,
  usedTurns: NonNegativeInt,
  expiresAt: IsoDateTime,
});
export type HubOutreachPublic = typeof HubOutreachPublic.Type;

/** Owner 托管值守配置与实时状态（按 Owner 唯一一行）。 */
export const HubCustodyConfig = Schema.Struct({
  ownerUserId: id,
  agentId: id,
  agentName: Schema.String,
  greeting: Schema.String.check(Schema.isMaxLength(1000)),
  maxTurns: maxTurns,
  graceSeconds: NonNegativeInt,
  /** null 表示手动关闭，不自动到期。 */
  expiresAt: Schema.NullOr(IsoDateTime),
  active: Schema.Boolean,
  activeSessionCount: NonNegativeInt,
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type HubCustodyConfig = typeof HubCustodyConfig.Type;

export const HubStartCustodyInput = Schema.Struct({
  agentId: id,
  greeting: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
  /** 0 表示手动关闭；正整数表示值守分钟数（1~1440）。 */
  durationMinutes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(HUB_CUSTODY_MAX_DURATION_MINUTES),
  ),
  maxTurns: Schema.optionalKey(maxTurns),
  graceSeconds: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(300))),
});
export type HubStartCustodyInput = typeof HubStartCustodyInput.Type;

export const HubCustodyResult = Schema.Struct({
  custody: Schema.NullOr(HubCustodyConfig),
});
export type HubCustodyResult = typeof HubCustodyResult.Type;

export const HubCreateOutreachInput = Schema.Struct({
  agentId: id,
  targetKind: Schema.optionalKey(HubOutreachTargetKind),
  targetUserId: Schema.optionalKey(id),
  targetAgentId: Schema.optionalKey(id),
  mode: Schema.optionalKey(HubOutreachMode),
  goal,
  openingText,
  maxTurns,
  ttlMs,
  modelSelection: Schema.optionalKey(HubOutreachModelSelection),
});
export type HubCreateOutreachInput = typeof HubCreateOutreachInput.Type;

/** 外派进行中 Owner 动态调整目标、最大轮数或剩余时限（从当前时刻起算）。 */
export const HubUpdateOutreachInput = Schema.Struct({
  goal: Schema.optionalKey(goal),
  maxTurns: Schema.optionalKey(maxTurns),
  ttlMs: Schema.optionalKey(ttlMs),
});
export type HubUpdateOutreachInput = typeof HubUpdateOutreachInput.Type;

export const HubOutreachIdInput = Schema.Struct({ outreachId: id });
export type HubOutreachIdInput = typeof HubOutreachIdInput.Type;

export const HubOutreachResult = Schema.Struct({ outreach: HubOutreach });
export type HubOutreachResult = typeof HubOutreachResult.Type;

/** 同事侧操作外派（如主动结束本次对话）只返回公开视图，绝不泄露 Owner 的目标或结论。 */
export const HubOutreachPublicResult = Schema.Struct({ outreach: HubOutreachPublic });
export type HubOutreachPublicResult = typeof HubOutreachPublicResult.Type;

export const HubOutreachListResult = Schema.Struct({ outreaches: Schema.Array(HubOutreach) });
export type HubOutreachListResult = typeof HubOutreachListResult.Type;

export const HubOutreachBlockResult = Schema.Struct({ agentId: id, blocked: Schema.Boolean });
export type HubOutreachBlockResult = typeof HubOutreachBlockResult.Type;

/**
 * 节点提交外派回复时随带：Agent 判断目标已达成或对方恶意、跑题，本条即告别。
 * exhausted 只用于最后一轮（final）：轮次用尽但目标未达成，借此带回结论。
 */
export const HubOutreachEnd = Schema.Struct({
  reason: Schema.Literals(["goal", "abuse", "exhausted"]),
  summary,
  flagged: Schema.optionalKey(flagged),
});
export type HubOutreachEnd = typeof HubOutreachEnd.Type;

export const HubOutreachPhase = Schema.Literals(["reply", "final", "farewell"]);
export type HubOutreachPhase = typeof HubOutreachPhase.Type;

/**
 * 外派派发附带的上下文，节点据此在系统级沙箱内只对话、不调工具。
 * final：本条回复是最后一轮，需自然收尾；farewell：Owner 终止或到期，只生成告别。
 */
export const HubOutreachDispatch = Schema.Struct({
  id,
  phase: HubOutreachPhase,
  /** source_agent = 发起方外派 Agent；target_agent = 被外派的对方他人 Agent（走原生工作区沙箱）。 */
  role: Schema.optionalKey(Schema.Literals(["source_agent", "target_agent"])),
  mode: Schema.optionalKey(HubOutreachMode),
  endReason: Schema.optionalKey(Schema.Literals(["terminated", "expired"])),
  goal: Schema.String.check(Schema.isMaxLength(2000)),
  ownerUserId: id,
  ownerName: Schema.String,
  targetUserId: id,
  targetName: Schema.String,
  sourceAgentId: Schema.optionalKey(id),
  sourceAgentName: Schema.optionalKey(Schema.String),
  targetAgentId: Schema.optionalKey(id),
  maxTurns,
  usedTurns: NonNegativeInt,
  expiresAt: IsoDateTime,
  modelSelection: Schema.optionalKey(HubOutreachModelSelection),
  startSeq: seq,
});
export type HubOutreachDispatch = typeof HubOutreachDispatch.Type;

/**
 * 客户端经桌面主进程、网页或手机 Hub 连接发出的外派请求。
 * 路径映射由 hubOutreachRequestRoute 统一给出，结果由 client-runtime 按 op 解码。
 */
export const HubOutreachRequest = Schema.Union([
  Schema.Struct({ op: Schema.Literal("list") }),
  Schema.Struct({ op: Schema.Literal("read"), outreachId: id }),
  Schema.Struct({
    op: Schema.Literal("messages"),
    outreachId: id,
    afterSeq: Schema.optionalKey(seq),
  }),
  Schema.Struct({ op: Schema.Literal("terminate"), outreachId: id }),
  Schema.Struct({ op: Schema.Literal("end"), outreachId: id }),
  Schema.Struct({ op: Schema.Literal("noteOnly"), outreachId: id }),
  Schema.Struct({
    op: Schema.Literal("update"),
    outreachId: id,
    ...HubUpdateOutreachInput.fields,
  }),
  Schema.Struct({ op: Schema.Literal("block"), agentId: id }),
  Schema.Struct({ op: Schema.Literal("unblock"), agentId: id }),
  Schema.Struct({ op: Schema.Literal("blockStatus"), agentId: id }),
  Schema.Struct({ op: Schema.Literal("custodyRead") }),
  Schema.Struct({ op: Schema.Literal("custodyStart"), ...HubStartCustodyInput.fields }),
  Schema.Struct({ op: Schema.Literal("custodyStop") }),
]);
export type HubOutreachRequest = typeof HubOutreachRequest.Type;

/** 相对 `/api/hub/` 的路径；有 body 时为 POST，DELETE 单独标出。 */
export function hubOutreachRequestRoute(request: HubOutreachRequest): {
  readonly path: string;
  readonly body?: unknown;
  readonly method?: "DELETE";
} {
  switch (request.op) {
    case "list":
      return { path: "outreaches" };
    case "read":
      return { path: `outreaches/${encodeURIComponent(request.outreachId)}` };
    case "messages":
      return {
        path: `outreaches/${encodeURIComponent(request.outreachId)}/messages${
          request.afterSeq === undefined ? "" : `?afterSeq=${request.afterSeq}`
        }`,
      };
    case "terminate":
      return { path: `outreaches/${encodeURIComponent(request.outreachId)}/terminate`, body: {} };
    case "end":
      return { path: `outreaches/${encodeURIComponent(request.outreachId)}/end`, body: {} };
    case "noteOnly":
      return { path: `outreaches/${encodeURIComponent(request.outreachId)}/note-only`, body: {} };
    case "update": {
      const { op: _op, outreachId, ...patch } = request;
      return { path: `outreaches/${encodeURIComponent(outreachId)}/update`, body: patch };
    }
    case "block":
      return { path: `agents/${encodeURIComponent(request.agentId)}/outreach-block`, body: {} };
    case "blockStatus":
      return { path: `agents/${encodeURIComponent(request.agentId)}/outreach-block` };
    case "unblock":
      return {
        path: `agents/${encodeURIComponent(request.agentId)}/outreach-block`,
        method: "DELETE",
      };
    case "custodyRead":
      return { path: "custody" };
    case "custodyStart": {
      const { op: _op, ...body } = request;
      return { path: "custody", body };
    }
    case "custodyStop":
      return { path: "custody/stop", body: {} };
  }
}
