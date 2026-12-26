import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ThreadPullRequestSnapshot } from "./threadPullRequest.ts";

// Agent 发往 Hub 的回复正文（msg.commit 的 body）除 text 外可附带的结构化内容。
// PR 卡片与计划模式产出的方案只存在于 Owner 本机线程里，非 Owner 看不到，所以随回复带上；
// Hub 原样存 body，旧版客户端只读 text 不受影响。

export const HUB_REPLY_MAX_PULL_REQUESTS = 10;
export const HUB_REPLY_PLAN_MAX_LENGTH = 20_000;

export const HubReplyPullRequest = Schema.Struct({
  host: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  repository: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  number: PositiveInt,
  /** 只收 http(s)，客户端直接作为外链打开。 */
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048), Schema.isPattern(/^https?:\/\//i)),
  /** 回复时的 PR 状态快照，之后不再更新。 */
  snapshot: Schema.NullOr(ThreadPullRequestSnapshot),
  /** 本轮回复里新关联的 PR，消息里以卡片展示；其余只用于交付物页取最新状态。 */
  linkedInReply: Schema.optionalKey(Schema.Literal(true)),
});
export type HubReplyPullRequest = typeof HubReplyPullRequest.Type;

export const HubReplyPlan = Schema.Struct({
  markdown: TrimmedNonEmptyString.check(Schema.isMaxLength(HUB_REPLY_PLAN_MAX_LENGTH)),
});
export type HubReplyPlan = typeof HubReplyPlan.Type;

export const HUB_REPLY_MAX_HTML_RENDERS = 4;

/**
 * 回复里 html_render 网页的直连入口：读到这条回复的人经 Hub 中继直接打开 Owner 电脑上的这一页，
 * 能点能滚。授权跟着回复走，只开这一页、到期失效；Owner 电脑离线或过期时退回同名截图附件。
 */
export const HubReplyHtmlRender = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  nodeId: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/)),
  /** 节点上这一页的地址，只收 /api/assets/ 下的单个文件。 */
  assetPath: TrimmedNonEmptyString.check(
    Schema.isMaxLength(4096),
    Schema.isPattern(/^\/api\/assets\/[A-Za-z0-9_.-]+\/[^\s?#/]+$/),
  ),
  /** 毫秒时间戳。 */
  expiresAt: Schema.Number,
  /** 同一页截图附件的文件名，直连可用时客户端隐藏它。 */
  screenshotName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type HubReplyHtmlRender = typeof HubReplyHtmlRender.Type;

export const HUB_REPLY_MAX_PROGRESS_STEPS = 20;
export const HUB_REPLY_MAX_SOURCES = 8;
export const HUB_REPLY_MAX_FILES = 6;

/** 本轮 Agent 的任务清单：只有步骤文字与状态。 */
export const HubReplyProgress = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      text: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
      status: Schema.Literals(["pending", "running", "completed"]),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(HUB_REPLY_MAX_PROGRESS_STEPS)),
});
export type HubReplyProgress = typeof HubReplyProgress.Type;

/** 本轮工作量，只有计数，不带命令、文件内容或路径。 */
export const HubReplySummary = Schema.Struct({
  durationMs: Schema.optionalKey(NonNegativeInt),
  filesChanged: NonNegativeInt,
  commands: NonNegativeInt,
  webSearches: NonNegativeInt,
});
export type HubReplySummary = typeof HubReplySummary.Type;

/** 联网搜索引用到的公开网页。 */
export const HubReplySource = Schema.Struct({
  title: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048), Schema.isPattern(/^https?:\/\//i)),
});
export type HubReplySource = typeof HubReplySource.Type;

/**
 * 回复里引用的产出文件（文档、表格、PDF 等）：和网页直连一样只开这一个文件、到期失效，
 * 点开时才经 Hub 中继去 Owner 电脑取。
 */
export const HubReplyFile = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  nodeId: HubReplyHtmlRender.fields.nodeId,
  assetPath: HubReplyHtmlRender.fields.assetPath,
  expiresAt: Schema.Number,
  sizeBytes: Schema.optionalKey(NonNegativeInt),
});
export type HubReplyFile = typeof HubReplyFile.Type;

/** 网页或文件经 Hub 中继的直连地址：Hub 根地址 + 中继路径；已过期返回 null，调用方退回截图或标为过期。 */
export function hubReplyRelayUrl(
  hubUrl: string,
  entry: { readonly nodeId: string; readonly assetPath: string; readonly expiresAt: number },
  now: number,
): string | null {
  if (entry.expiresAt <= now) return null;
  return `${hubUrl.replace(/\/+$/, "")}/api/hub/relay/${encodeURIComponent(entry.nodeId)}${entry.assetPath}`;
}

export const HubReplyExtras = Schema.Struct({
  pullRequests: Schema.optionalKey(
    Schema.Array(HubReplyPullRequest).check(Schema.isMaxLength(HUB_REPLY_MAX_PULL_REQUESTS)),
  ),
  plan: Schema.optionalKey(HubReplyPlan),
  htmlRenders: Schema.optionalKey(
    Schema.Array(HubReplyHtmlRender).check(Schema.isMaxLength(HUB_REPLY_MAX_HTML_RENDERS)),
  ),
  progress: Schema.optionalKey(HubReplyProgress),
  summary: Schema.optionalKey(HubReplySummary),
  sources: Schema.optionalKey(
    Schema.Array(HubReplySource).check(Schema.isMaxLength(HUB_REPLY_MAX_SOURCES)),
  ),
  files: Schema.optionalKey(
    Schema.Array(HubReplyFile).check(Schema.isMaxLength(HUB_REPLY_MAX_FILES)),
  ),
});
export type HubReplyExtras = typeof HubReplyExtras.Type;

/** Agent 回复的 body：正文加结构化的 PR、方案、网页直连、任务清单、工作量、引用来源与产出文件。 */
export const HubAgentReplyBody = Schema.Struct({ text: Schema.String, ...HubReplyExtras.fields });

const decodePullRequest = Schema.decodeUnknownOption(HubReplyPullRequest);
const decodePlan = Schema.decodeUnknownOption(HubReplyPlan);
const decodeHtmlRender = Schema.decodeUnknownOption(HubReplyHtmlRender);
const decodeProgress = Schema.decodeUnknownOption(HubReplyProgress);
const decodeSummary = Schema.decodeUnknownOption(HubReplySummary);
const decodeSource = Schema.decodeUnknownOption(HubReplySource);
const decodeFile = Schema.decodeUnknownOption(HubReplyFile);

const decodeList = <A>(
  value: unknown,
  max: number,
  decode: (
    item: unknown,
  ) => { readonly _tag: "Some"; readonly value: A } | { readonly _tag: "None" },
): A[] =>
  Array.isArray(value)
    ? value.slice(0, max).flatMap((item) => {
        const decoded = decode(item);
        return decoded._tag === "Some" ? [decoded.value] : [];
      })
    : [];

/** 从 Hub 消息 body 读出 PR 与方案；格式不对的条目丢弃，不影响正文展示。 */
export function hubReplyExtras(body: unknown): HubReplyExtras {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  const record = body as {
    readonly pullRequests?: unknown;
    readonly plan?: unknown;
    readonly htmlRenders?: unknown;
    readonly progress?: unknown;
    readonly summary?: unknown;
    readonly sources?: unknown;
    readonly files?: unknown;
  };
  const pullRequests = Array.isArray(record.pullRequests)
    ? record.pullRequests.slice(0, HUB_REPLY_MAX_PULL_REQUESTS).flatMap((item) => {
        const decoded = decodePullRequest(item);
        return decoded._tag === "Some" ? [decoded.value] : [];
      })
    : [];
  const plan = record.plan === undefined ? undefined : decodePlan(record.plan);
  const htmlRenders = decodeList(record.htmlRenders, HUB_REPLY_MAX_HTML_RENDERS, decodeHtmlRender);
  const progress = record.progress === undefined ? undefined : decodeProgress(record.progress);
  const summary = record.summary === undefined ? undefined : decodeSummary(record.summary);
  const sources = decodeList(record.sources, HUB_REPLY_MAX_SOURCES, decodeSource);
  const files = decodeList(record.files, HUB_REPLY_MAX_FILES, decodeFile);
  return {
    ...(pullRequests.length > 0 ? { pullRequests } : {}),
    ...(plan?._tag === "Some" ? { plan: plan.value } : {}),
    ...(htmlRenders.length > 0 ? { htmlRenders } : {}),
    ...(progress?._tag === "Some" ? { progress: progress.value } : {}),
    ...(summary?._tag === "Some" ? { summary: summary.value } : {}),
    ...(sources.length > 0 ? { sources } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}
