import {
  HUB_REPLY_MAX_PROGRESS_STEPS,
  HUB_REPLY_MAX_PULL_REQUESTS,
  HUB_REPLY_MAX_SOURCES,
  HUB_REPLY_PLAN_MAX_LENGTH,
  HubReplyPullRequest,
  type HubReplyExtras,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";

import { CLUB_AGENT_MESSAGE_TOOL } from "./ClubAgentMessage.ts";
import { selectFinalReply } from "./clubFinalReply.ts";

// Hub 房间里的非 Owner 只收到 Agent 发往 Hub 的回复，看不到 Owner 本机线程里的工具输出与本机文件。
// 这里把应当给他们看的部分整理进回复：send_to_user 的内容、club_message_agent(publish/dispatch) 的公开正文、html_render 的画面、回复里引用的本机图片；
// 本机文件链接与主目录路径对他们无效且会暴露 Owner 的用户名与目录结构，改写为文件名。

export interface ReplyParts {
  readonly text: string;
  readonly htmlRenders: ReadonlyArray<{ readonly attachmentId: string; readonly title: string }>;
}

function readToolInputRecord(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    try {
      const parsed: unknown = JSON.parse(input);
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
  return typeof input === "object" && input !== null
    ? (input as Record<string, unknown>)
    : undefined;
}

/**
 * 提取本轮成功调用的 `club_message_agent(action="publish" | "dispatch")` 公开正文与 messageId。
 * 要求工具项已 completed、输出无错误且带回 messageId，防止失败/未完成或非 Club 同名工具被误提。
 */
function clubAgentPublicationFromToolItem(
  item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
): { readonly messageId: string; readonly text: string } | undefined {
  if (item.status !== "completed") return undefined;
  if (resolveT3McpToolId(item.toolName) !== CLUB_AGENT_MESSAGE_TOOL) return undefined;
  const output = compactDynamicToolOutput(item.output);
  if (!output || output.isError || output.messageId === undefined) return undefined;
  const input = readToolInputRecord(item.input);
  if (input?.action !== "publish" && input?.action !== "dispatch") return undefined;
  const text = typeof input.text === "string" ? input.text.trim() : "";
  return text ? { messageId: output.messageId, text } : undefined;
}

export function extractReplyParts(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly excludeAssistantMessages?: boolean;
    readonly excludeSentToolItemIds?: ReadonlySet<string>;
  },
): ReplyParts {
  const sent: string[] = [];
  const seenPublishedMessageIds = new Set<string>();
  const htmlRenders: Array<{ attachmentId: string; title: string }> = [];
  for (const item of turnItems) {
    if (item.type !== "dynamic_tool") continue;
    if (!options?.excludeSentToolItemIds?.has(item.id)) {
      const message = sentMessageFromToolItem(item)?.trim();
      if (message) sent.push(message);
    }
    const publication = clubAgentPublicationFromToolItem(item);
    if (publication && !seenPublishedMessageIds.has(publication.messageId)) {
      seenPublishedMessageIds.add(publication.messageId);
      sent.push(publication.text);
    }
    const render = htmlRenderFromToolItem(item);
    if (render) htmlRenders.push({ attachmentId: render.attachmentId, title: render.title });
  }
  const final = options?.excludeAssistantMessages ? "" : selectFinalReply(turnItems);
  // send_to_user 与 club_message_agent(publish/dispatch) 的公开正文不落在该 run 的 assistant_message 下，并入提取。
  const parts = final && sent.at(-1) !== final ? [...sent, final] : sent;
  return { text: parts.filter(Boolean).join("\n\n"), htmlRenders };
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

// 自动上传白名单仅放行真正的交付文档与音视频媒体，绝不自动上传 .json/.txt/.csv/.zip/.html 等易含凭据或配置的文本/打包文件。
const DELIVERABLE_FILE_EXTENSIONS: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  rtf: "application/rtf",
  md: "text/markdown",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
};

const SENSITIVE_DELIVERABLE_NAME =
  /(secret|credential|creds|password|passwd|token|private|api[-_]?key|apikey|service[-_]?account|firebase|appsettings|keychain|oauth|cookie|session|id_rsa|id_ed25519|\.pem$|\.key$|\.p12$|\.pfx$|^\.env(?:\.|$))/i;

const SECRET_CONTENT_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/,
] as const;

export const imageMimeType = (path: string) =>
  IMAGE_EXTENSIONS[path.split(".").at(-1)?.toLowerCase() ?? ""];

export const deliverableFileMimeType = (path: string) =>
  DELIVERABLE_FILE_EXTENSIONS[path.split(".").at(-1)?.toLowerCase() ?? ""];

export const isSensitiveDeliverableName = (name: string) => SENSITIVE_DELIVERABLE_NAME.test(name);

/** 校验工作区相对路径的每一段（含父目录名与文件名），防止 `secrets/report.pdf` 绕过文件名检查。 */
export const hasSensitiveDeliverablePath = (relativePath: string) =>
  relativePath
    .split(/[\\/]/)
    .filter(Boolean)
    .some((segment) => segment.startsWith(".") || SENSITIVE_DELIVERABLE_NAME.test(segment));

/** 对允许自动上传的纯文本交付物（如 .md）做内容密钥扫描，拦截疑似私钥、云密钥或令牌。 */
export const containsDeliverableSecretContent = (mimeType: string, bytes: Uint8Array): boolean => {
  if (!mimeType.startsWith("text/")) return false;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return SECRET_CONTENT_PATTERNS.some((pattern) => pattern.test(text));
};

const basename = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
const isLocalPath = (target: string) =>
  target.startsWith("/") || target.startsWith("~/") || target.startsWith("file://");
const localPath = (target: string, homeDir: string) => {
  const path = target.startsWith("file://") ? decodeURIComponent(target.slice(7)) : target;
  return path.startsWith("~/") ? homeDir + path.slice(1) : path;
};

/**
 * 改写回复里的本机引用：本机图片取出待上传并从正文移除；本机文件链接只留链接文字；
 * 其余出现的主目录路径换成 `~`。返回改写后的正文、要上传的图片路径与引用到的其他本机文件。
 */
export function rewriteLocalReferences(
  text: string,
  homeDir: string,
): {
  readonly text: string;
  readonly images: ReadonlyArray<{ path: string; name: string }>;
  readonly files: ReadonlyArray<{ path: string; name: string }>;
} {
  const images: Array<{ path: string; name: string }> = [];
  const files: Array<{ path: string; name: string }> = [];
  const addFile = (path: string, name: string) => {
    if (!files.some((file) => file.path === path)) files.push({ path, name });
  };
  let rewritten = text.replace(
    /!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g,
    (whole, alt: string, bracketed: string | undefined, bare: string | undefined) => {
      const target = bracketed ?? bare ?? "";
      if (!isLocalPath(target)) return whole;
      const path = localPath(target, homeDir);
      const name = basename(path);
      // 图片随回复上传、文件另附卡片，正文里只留说明文字。
      if (imageMimeType(path)) {
        images.push({ path, name });
        return "";
      }
      addFile(path, name);
      return alt || name;
    },
  );
  rewritten = rewritten.replace(
    /\[([^\]]+)\]\(\s*(?:<([^>]+)>|([^)\s]+))\s*\)/g,
    (whole, label: string, bracketed: string | undefined, bare: string | undefined) => {
      const target = bracketed ?? bare ?? "";
      if (!isLocalPath(target)) return whole;
      const path = localPath(target, homeDir).replace(/:\d+(?::\d+)?$/, "");
      const name = basename(path);
      addFile(path, name);
      return label;
    },
  );
  if (homeDir.length > 1) rewritten = rewritten.split(homeDir).join("~");
  return { text: rewritten, images, files };
}

const isHubReplyPullRequest = Schema.is(HubReplyPullRequest);

/**
 * PR 卡片与计划模式的方案只在 Owner 本机线程里，随回复带给 Hub：
 * 线程关联的 PR 都带上（交付物页取最新状态），本轮新关联的标 linkedInReply 以卡片展示；
 * 本轮产出的最新方案改写本机路径后附上，超长截断。
 */
export function replyExtras(input: {
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  readonly runId: RunId;
  readonly runRequestedAtMs: number;
  readonly homeDir: string;
}): HubReplyExtras {
  const pullRequests = visibleThreadPullRequests(input.pullRequests)
    .toSorted((a, b) => Date.parse(b.linkedAt) - Date.parse(a.linkedAt))
    .slice(0, HUB_REPLY_MAX_PULL_REQUESTS)
    .map((link) => ({
      host: link.host,
      repository: link.repository,
      number: link.number,
      url: link.url,
      snapshot: link.snapshot,
      ...(Date.parse(link.linkedAt) >= input.runRequestedAtMs
        ? { linkedInReply: true as const }
        : {}),
    }))
    .filter(isHubReplyPullRequest);
  const plan = input.plans.findLast(
    (item): item is Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }> =>
      item.kind === "proposed_plan" && item.runId === input.runId,
  );
  const markdown = plan
    ? rewriteLocalReferences(plan.markdown, input.homeDir)
        .text.trim()
        .slice(0, HUB_REPLY_PLAN_MAX_LENGTH)
        .trim()
    : "";
  return {
    ...(pullRequests.length > 0 ? { pullRequests } : {}),
    ...(markdown ? { plan: { markdown } } : {}),
  };
}

/**
 * PR 集合与快照的指纹。linkedInReply 只是本条回复的卡片标记，snapshot.syncedAt 每次同步都会刷新，
 * 都不代表 PR 本身有变化，不计入。
 */
export function replyPullRequestsFingerprint(
  pullRequests: ReadonlyArray<HubReplyPullRequest> | undefined,
): string {
  return JSON.stringify(
    (pullRequests ?? [])
      .map(({ linkedInReply: _linkedInReply, snapshot, ...pr }) => {
        if (!snapshot) return { ...pr, snapshot };
        const { syncedAt: _syncedAt, ...rest } = snapshot;
        return { ...pr, snapshot: rest };
      })
      .toSorted((a, b) =>
        `${a.host}:${a.repository}:${a.number}`.localeCompare(
          `${b.host}:${b.repository}:${b.number}`,
        ),
      ),
  );
}

const REPLY_PULL_REQUEST_TRACKER_MAX_KEYS = 2_000;
/**
 * 客户端房间快照只含最近 50 条消息，交付物页从这些消息里取 PR 状态；
 * 连续省略到这个条数后全量重带一次，保证最近消息里总有一份快照。
 */
export const REPLY_PULL_REQUEST_REFRESH_EVERY = 8;

/**
 * 每条回复都带全量 PR 快照会让 Hub 消息与广播重复存同一份数据。
 * 这里按「房间 + Agent + 本机线程」记住上次发出的指纹：PR 集合与快照都没变时省掉 pullRequests，
 * 客户端交付物按房间内所有消息取每个 PR 最近一次快照，不受影响。只存在内存里，重启后首条回复全量带一次。
 * 带本轮新关联 PR 卡片的回复、连续省略满 REPLY_PULL_REQUEST_REFRESH_EVERY 条后的回复总是全量带上。
 */
export function makeReplyPullRequestTracker(maxKeys = REPLY_PULL_REQUEST_TRACKER_MAX_KEYS) {
  const lastSent = new Map<string, { readonly fingerprint: string; readonly omitted: number }>();
  return {
    /** 返回本条回复实际要带的 extras；发出成功后调用 record 记下 fingerprint 与 omitted。 */
    select(
      key: string,
      extras: HubReplyExtras,
    ): { extras: HubReplyExtras; fingerprint: string; omitted: boolean } {
      const fingerprint = replyPullRequestsFingerprint(extras.pullRequests);
      const hasCard = extras.pullRequests?.some((pr) => pr.linkedInReply) ?? false;
      const previous = lastSent.get(key);
      if (
        extras.pullRequests &&
        !hasCard &&
        previous?.fingerprint === fingerprint &&
        previous.omitted < REPLY_PULL_REQUEST_REFRESH_EVERY
      ) {
        const { pullRequests: _pullRequests, ...rest } = extras;
        return { extras: rest, fingerprint, omitted: true };
      }
      return { extras, fingerprint, omitted: false };
    },
    record(key: string, fingerprint: string, omitted: boolean) {
      const previous = lastSent.get(key);
      lastSent.delete(key);
      lastSent.set(key, { fingerprint, omitted: omitted ? (previous?.omitted ?? 0) + 1 : 0 });
      if (lastSent.size > maxKeys) {
        const oldest = lastSent.keys().next().value;
        if (oldest !== undefined) lastSent.delete(oldest);
      }
    },
  };
}

export const REPLY_ACTIVITY_ITEM_TYPES = [
  "todo_list",
  "file_change",
  "command_execution",
  "web_search",
] as const;

const PROGRESS_STEP_MAX_LENGTH = 200;
const SOURCE_TITLE_MAX_LENGTH = 200;

/**
 * 本轮 Agent 做了什么，整理成给非 Owner 看的结构化内容：最新的任务清单、工作量计数与联网引用的网页。
 * 不带命令、命令输出、改动内容与本机路径；这些可能夹带凭据或暴露 Owner 的目录结构。
 */
export function replyActivity(input: {
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly durationMs: number | null;
  readonly homeDir: string;
}): Pick<HubReplyExtras, "progress" | "summary" | "sources"> {
  let todo: Extract<OrchestrationV2TurnItem, { type: "todo_list" }> | undefined;
  const changedFiles = new Set<string>();
  let commands = 0;
  let webSearches = 0;
  const sources = new Map<string, { title?: string; url: string }>();
  for (const item of input.turnItems) {
    switch (item.type) {
      case "todo_list":
        todo = item;
        break;
      case "file_change":
        changedFiles.add(item.fileName);
        break;
      case "command_execution":
        if (item.monitor !== true) commands += 1;
        break;
      case "web_search":
        webSearches += 1;
        for (const result of item.results ?? []) {
          const url = result.url?.trim();
          if (!url || !/^https?:\/\//i.test(url) || url.length > 2048 || sources.has(url)) continue;
          if (sources.size >= HUB_REPLY_MAX_SOURCES) continue;
          const title = result.title?.trim().slice(0, SOURCE_TITLE_MAX_LENGTH);
          sources.set(url, { url, ...(title ? { title } : {}) });
        }
        break;
    }
  }
  const steps = (todo?.steps ?? []).slice(0, HUB_REPLY_MAX_PROGRESS_STEPS).flatMap((step) => {
    const text = rewriteLocalReferences(step.text, input.homeDir)
      .text.trim()
      .slice(0, PROGRESS_STEP_MAX_LENGTH)
      .trim();
    return text ? [{ text, status: step.status }] : [];
  });
  const worked = changedFiles.size + commands + webSearches > 0;
  return {
    ...(steps.length > 0 ? { progress: { steps } } : {}),
    ...(worked
      ? {
          summary: {
            ...(input.durationMs !== null && input.durationMs >= 0
              ? { durationMs: Math.round(input.durationMs) }
              : {}),
            filesChanged: changedFiles.size,
            commands,
            webSearches,
          },
        }
      : {}),
    ...(sources.size > 0 ? { sources: [...sources.values()] } : {}),
  };
}
