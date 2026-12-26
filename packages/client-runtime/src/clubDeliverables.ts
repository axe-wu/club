import {
  hubReplyExtras,
  hubReplyRelayUrl,
  type ChatAttachment,
  type HubMessage,
  type HubReplyExtras,
  type HubReplyPullRequest,
  type HubRoomAttachment,
  type MessageId,
  type OrchestrationTurnDiffStats,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { visibleThreadPullRequests } from "./threadPullRequests.ts";

export type ClubDeliverableStatusTone = "ok" | "fail" | "warn" | "muted";

export type ClubDeliverableAction =
  | { readonly type: "go-chat" }
  | { readonly type: "send-prompt"; readonly prompt: string }
  | { readonly type: "open-pr"; readonly pullRequest: ThreadPullRequestLink }
  | { readonly type: "open-issue"; readonly issue: ThreadIssueLink }
  | { readonly type: "open-diff" }
  | { readonly type: "create-task"; readonly title: string; readonly prompt: string };

export function clubDeliverablePromptInput(
  thread: Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">,
  threadId: ThreadId,
  messageId: MessageId,
  text: string,
) {
  return {
    threadId,
    message: { messageId, role: "user", text, attachments: [] },
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    dispatchMode: "queue",
  } as const;
}

export function clubDeliverableFollowUpInput(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "projectId"
    | "modelSelection"
    | "runtimeMode"
    | "interactionMode"
    | "branch"
    | "worktreePath"
    | "club"
  >,
  threadId: ThreadId,
  title: string,
) {
  return {
    threadId,
    projectId: thread.projectId,
    title,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    club: {
      kind: "task",
      sourceThreadId:
        thread.club && "sourceThreadId" in thread.club ? thread.club.sourceThreadId : thread.id,
      ...(thread.club?.agentId === undefined ? {} : { agentId: thread.club.agentId }),
    },
  } as const;
}

export function selectClubHubReplyExtras(body: HubMessage["body"]) {
  const extras = hubReplyExtras(body);
  const linked = (extras.pullRequests ?? []).filter((pr) => pr.linkedInReply);
  const hasActivity = Boolean(extras.summary || extras.progress || extras.sources);
  return linked.length === 0 && !extras.plan && !hasActivity && !extras.files
    ? null
    : { extras, linked, hasActivity };
}

export interface ClubDeliverableRemainingIssue {
  readonly id: string;
  readonly severity: "fail" | "warn" | "info";
  readonly title: string;
  readonly source: string;
  readonly actionLabel: string;
  readonly action: ClubDeliverableAction;
}

export interface ClubDeliverablePrStats {
  readonly total: number;
  readonly open: number;
  readonly draft: number;
  readonly merged: number;
  readonly closed: number;
  readonly changedFiles: number;
  readonly additions: number;
  readonly deletions: number;
  readonly hasDiffStats: boolean;
}

export interface ClubDeliverableLocalDiff {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface ClubDeliverableTokenStats {
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly turns: number;
  readonly durationMs: number | null;
  readonly partial: boolean;
}

export type ClubDeliverableAttachmentItem =
  | {
      readonly id: string;
      readonly kind: "diff";
      readonly tag: "Diff";
      readonly title: string;
      readonly subtitle: string;
      readonly rightText: string;
      readonly rightTone: ClubDeliverableStatusTone;
      readonly fileCount: number;
      readonly additions: number;
      readonly deletions: number;
    }
  | {
      readonly id: string;
      readonly kind: "issue";
      readonly tag: "Issue";
      readonly title: string;
      readonly subtitle: string;
      readonly rightText: string;
      readonly rightTone: ClubDeliverableStatusTone;
      readonly issue: ThreadIssueLink;
    }
  | {
      readonly id: string;
      readonly kind: "html";
      readonly tag: "HTML";
      readonly title: string;
      readonly subtitle: string;
      readonly rightText: string;
      readonly rightTone: ClubDeliverableStatusTone;
      readonly htmlRender: HtmlRenderReference;
    }
  | {
      readonly id: string;
      readonly kind: "plan";
      readonly tag: string;
      readonly title: string;
      readonly subtitle: string;
      readonly rightText: string;
      readonly rightTone: ClubDeliverableStatusTone;
      readonly planId: string;
      readonly markdown: string;
    }
  | {
      readonly id: string;
      readonly kind: "attachment";
      readonly tag: string;
      readonly title: string;
      readonly subtitle: string;
      readonly rightText: string;
      readonly rightTone: ClubDeliverableStatusTone;
      readonly attachment: ChatAttachment;
      readonly messageId: MessageId;
    }
  | {
      readonly id: string;
      readonly kind: "workspace-file";
      readonly tag: string;
      readonly title: string;
      readonly subtitle: string;
      readonly rightText: string;
      readonly rightTone: ClubDeliverableStatusTone;
      readonly relativePath: string;
    };

export interface ClubDeliverablesGitStatusInput {
  readonly isRepo?: boolean;
  readonly branch?: string | null;
  readonly workingTree?: {
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly insertions: number;
      readonly deletions: number;
    }>;
  };
}

export type ClubDeliverableTurnInput = Pick<
  OrchestrationV2ProviderTurn,
  "status" | "startedAt" | "completedAt" | "tokenUsage" | "turnTokenUsage"
>;

export type ClubDeliverableProviderThreadInput = Pick<
  OrchestrationV2ProviderThread,
  "id" | "contextUsage"
>;

export interface ClubDeliverablesInput {
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "title"
    | "branch"
    | "worktreePath"
    | "pullRequests"
    | "issues"
    | "status"
    | "settledAt"
    | "archivedAt"
    | "pendingRuntimeRequest"
  > | null;
  readonly projection?: {
    readonly messages?: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "id" | "attachments" | "createdAt"> & {
        readonly role?: OrchestrationV2ConversationMessage["role"];
      }
    >;
    readonly plans?: ReadonlyArray<OrchestrationV2PlanArtifact>;
    readonly checkpoints?: ReadonlyArray<
      Pick<OrchestrationV2Checkpoint, "id" | "files" | "filesTotal"> & {
        readonly status?: OrchestrationV2Checkpoint["status"];
        readonly appRunOrdinal?: OrchestrationV2Checkpoint["appRunOrdinal"];
        readonly runId?: OrchestrationV2Checkpoint["runId"];
      }
    >;
    readonly runtimeRequests?: ReadonlyArray<
      Pick<OrchestrationV2RuntimeRequest, "id" | "kind" | "status">
    >;
    readonly visibleTurnItems?: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>;
    readonly providerTurns?: ReadonlyArray<ClubDeliverableTurnInput>;
    readonly providerThreads?: ReadonlyArray<ClubDeliverableProviderThreadInput>;
  } | null;
  readonly gitStatus?: ClubDeliverablesGitStatusInput | null;
  /** Exact net diff stats computed by the server via `git diff --numstat -z` from turn 0 to the latest ready checkpoint. */
  readonly fullThreadDiffStats?: OrchestrationTurnDiffStats | null | undefined;
  /** Files listed inside the folders from `clubUntrackedDeliverableDirectories`. */
  readonly untrackedDirectoryFiles?: ReadonlyArray<string>;
}

export function latestReadyCheckpointTurnCount(
  checkpoints:
    | ReadonlyArray<Pick<OrchestrationV2Checkpoint, "status" | "appRunOrdinal" | "runId">>
    | undefined,
): number | null {
  if (!checkpoints || checkpoints.length === 0) return null;
  let maxOrdinal: number | null = null;
  for (const checkpoint of checkpoints) {
    if (
      checkpoint.status === "ready" &&
      checkpoint.runId !== null &&
      checkpoint.appRunOrdinal !== null &&
      checkpoint.appRunOrdinal > 0
    ) {
      maxOrdinal =
        maxOrdinal === null
          ? checkpoint.appRunOrdinal
          : Math.max(maxOrdinal, checkpoint.appRunOrdinal);
    }
  }
  return maxOrdinal;
}

const MAX_UNTRACKED_DELIVERABLE_DIRECTORIES = 3;

/**
 * Git status names a wholly new folder once (`deck/`) instead of the files in it, so an
 * agent's output folder hides its HTML or slides. Callers list these folders and pass the
 * files back as `untrackedDirectoryFiles`.
 */
export function clubUntrackedDeliverableDirectories(
  input: Pick<ClubDeliverablesInput, "gitStatus">,
): ReadonlyArray<string> {
  return (input.gitStatus?.workingTree?.files ?? [])
    .map((file) => file.path.replaceAll("\\", "/"))
    .filter((path) => path.endsWith("/") && !isIgnoredWorkspacePath(path))
    .map((path) => path.replace(/\/+$/, ""))
    .filter((path) => path.length > 0)
    .slice(0, MAX_UNTRACKED_DELIVERABLE_DIRECTORIES);
}

export interface ClubDeliverablesView {
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly prStats: ClubDeliverablePrStats | null;
  readonly localDiff: ClubDeliverableLocalDiff | null;
  readonly tokenStats: ClubDeliverableTokenStats | null;
  readonly attachments: ReadonlyArray<ClubDeliverableAttachmentItem>;
  readonly remainingIssues: ReadonlyArray<ClubDeliverableRemainingIssue>;
  readonly empty: boolean;
  readonly emptyMessage: string;
}

const ARTIFACT_FILE_EXTENSIONS = new Set([
  ".pptx",
  ".ppt",
  ".odp",
  ".key",
  ".pdf",
  ".docx",
  ".doc",
  ".odt",
  ".xlsx",
  ".xls",
  ".ods",
  ".csv",
  ".html",
  ".htm",
  ".md",
  ".mdx",
  ".markdown",
  ".mmd",
  ".mermaid",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".gif",
]);

const IGNORED_WORKSPACE_ARTIFACT_BASENAMES = new Set([
  "readme.md",
  "changelog.md",
  "license.md",
  "agents.md",
  "claude.md",
  "contributing.md",
  "security.md",
  "memory.md",
  "gemini.md",
  ".cursorrules",
]);

// Agent memory, instructions and tool state are working files, not deliverables.
const IGNORED_WORKSPACE_DIRECTORIES = [
  ".claude",
  ".codex",
  ".cursor",
  ".gemini",
  ".agents",
  ".t3",
  ".club",
  ".vscode",
  ".idea",
];

const IGNORED_WORKSPACE_PATH_SEGMENTS = [
  "node_modules/",
  "dist/",
  ".git/",
  "__snapshots__/",
  "test/fixtures/",
  "third-party-licenses/",
];

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function fileBasename(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/** Git reports a wholly untracked folder as `folder/`; show it by its folder name. */
function changedPathDisplayName(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  if (!normalized.endsWith("/")) return fileBasename(normalized);
  const trimmed = normalized.replace(/\/+$/, "");
  return trimmed ? `${fileBasename(trimmed)}/` : "";
}

function isIgnoredWorkspacePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  if (IGNORED_WORKSPACE_PATH_SEGMENTS.some((segment) => normalized.includes(segment))) {
    return true;
  }
  const segments = normalized.split("/");
  if (segments[0] === "memory") return true;
  return segments.slice(0, -1).some((segment) => IGNORED_WORKSPACE_DIRECTORIES.includes(segment));
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClubCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) {
    const m = count / 1_000_000;
    return `${m >= 100 ? m.toFixed(0) : m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
  }
  if (count >= 1_000) {
    const k = count / 1_000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1)}K`;
  }
  return String(Math.round(count));
}

function artifactTagForFile(name: string, resolve: MFunctionType, mimeType?: string): string {
  const ext = fileExtension(name);
  if (ext === ".pptx" || ext === ".ppt" || ext === ".odp" || ext === ".key") return "PPTX";
  if (ext === ".docx" || ext === ".doc" || ext === ".odt") return "DOCX";
  if (ext === ".xlsx" || ext === ".xls" || ext === ".ods") return "XLSX";
  if (ext === ".csv" || ext === ".tsv") return resolve(msg("Sheet", { $context: "file type tag" }));
  if (ext === ".pdf") return "PDF";
  if (ext === ".html" || ext === ".htm") return "HTML";
  if (ext === ".md" || ext === ".mdx" || ext === ".markdown") return "MD";
  if (ext === ".mmd" || ext === ".mermaid")
    return resolve(msg("Chart", { $context: "file type tag" }));
  const kind = filePreviewKind({ name, ...(mimeType === undefined ? {} : { mimeType }) });
  switch (kind) {
    case "pptx":
    case "odp":
      return "PPTX";
    case "docx":
    case "odt":
      return "DOCX";
    case "xlsx":
    case "ods":
      return "XLSX";
    case "pdf":
      return "PDF";
    case "html":
      return "HTML";
    case "markdown":
      return "MD";
    case "mermaid":
      return resolve(msg("Chart", { $context: "file type tag" }));
    case "image":
      return resolve(msg("Image", { $context: "file type tag" }));
    case "video":
      return resolve(msg("Video", { $context: "file type tag" }));
    case "audio":
      return resolve(msg("Audio", { $context: "file type tag" }));
    case "archive":
      return resolve(msg("Archive", { $context: "file type tag" }));
    default:
      return resolve(msg("File", { $context: "file type tag" }));
  }
}

function isWorkspaceDeliverableArtifactPath(path: string): boolean {
  if (isIgnoredWorkspacePath(path)) return false;
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const base = fileBasename(normalized);
  if (IGNORED_WORKSPACE_ARTIFACT_BASENAMES.has(base)) {
    return false;
  }
  return ARTIFACT_FILE_EXTENSIONS.has(fileExtension(base));
}

function prPriorityRank(link: Pick<ThreadPullRequestLink, "snapshot">): number {
  const snap = link.snapshot;
  if (!snap) return 3;
  if (snap.state === "open") {
    if (snap.checksState === "failing") return 0;
    if (snap.mergeability === "conflicting" || snap.rebaseRequired) return 1;
    if (snap.reviewDecision === "changes-requested") return 2;
    if (snap.isDraft) return 4;
    return 3;
  }
  if (snap.state === "merged") return 5;
  return 6;
}

function prStatusSummary(
  link: Pick<ThreadPullRequestLink, "snapshot">,
  resolve: MFunctionType,
): {
  text: string;
  tone: ClubDeliverableStatusTone;
} {
  const snap = link.snapshot;
  if (!snap) {
    return {
      text: resolve(msg("Linked", { $context: "pull request status" })),
      tone: "muted",
    };
  }
  if (snap.state === "merged") {
    return { text: resolve(msg("Merged", { $context: "pull request status" })), tone: "ok" };
  }
  if (snap.state === "closed") {
    return { text: resolve(msg("Closed", { $context: "pull request status" })), tone: "muted" };
  }
  if (snap.checksState === "failing") {
    return {
      text: resolve(msg("Checks failed", { $context: "pull request status" })),
      tone: "fail",
    };
  }
  if (snap.mergeability === "conflicting" || snap.rebaseRequired) {
    return {
      text: resolve(msg("Needs sync", { $context: "pull request status" })),
      tone: "warn",
    };
  }
  if (snap.reviewDecision === "changes-requested") {
    return {
      text: resolve(msg("Needs changes", { $context: "pull request status" })),
      tone: "fail",
    };
  }
  if (snap.isDraft) {
    return {
      text: resolve(msg("Draft", { $context: "pull request status" })),
      tone: "muted",
    };
  }
  if (snap.checksState === "pending") {
    return {
      text: resolve(msg("Checking", { $context: "pull request status" })),
      tone: "warn",
    };
  }
  if (snap.checksState === "passing" && snap.reviewDecision === "approved") {
    return {
      text: resolve(msg("Ready to merge", { $context: "pull request status" })),
      tone: "ok",
    };
  }
  if (snap.checksState === "passing") {
    return {
      text: resolve(msg("Checks passed", { $context: "pull request status" })),
      tone: "ok",
    };
  }
  return {
    text: resolve(msg("Open", { $context: "pull request status" })),
    tone: "warn",
  };
}

function summarizePrStats(
  pullRequests: ReadonlyArray<Pick<ThreadPullRequestLink, "snapshot">>,
): ClubDeliverablePrStats | null {
  if (pullRequests.length === 0) return null;
  let open = 0;
  let draft = 0;
  let merged = 0;
  let closed = 0;
  let changedFiles = 0;
  let additions = 0;
  let deletions = 0;
  let hasDiffStats = false;

  for (const pr of pullRequests) {
    const snap = pr.snapshot;
    if (!snap) {
      open += 1;
      continue;
    }
    if (snap.state === "merged") {
      merged += 1;
    } else if (snap.state === "closed") {
      closed += 1;
    } else if (snap.isDraft) {
      draft += 1;
    } else {
      open += 1;
    }
    if (
      snap.state !== "closed" &&
      (snap.changedFiles !== undefined ||
        snap.additions !== undefined ||
        snap.deletions !== undefined)
    ) {
      changedFiles += snap.changedFiles ?? 0;
      additions += snap.additions ?? 0;
      deletions += snap.deletions ?? 0;
    }
  }
  hasDiffStats = changedFiles > 0 || additions > 0 || deletions > 0;

  return {
    total: pullRequests.length,
    open,
    draft,
    merged,
    closed,
    changedFiles,
    additions,
    deletions,
    hasDiffStats,
  };
}

function toEpochMillis(value: unknown): number | null {
  if (value == null) return null;
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function summarizeTokenStats(
  projection: ClubDeliverablesInput["projection"],
): ClubDeliverableTokenStats | null {
  const turns = projection?.providerTurns ?? [];
  const providerThreads = projection?.providerThreads ?? [];

  let durationMs = 0;
  for (const turn of turns) {
    const start = toEpochMillis(turn.startedAt);
    const end = toEpochMillis(turn.completedAt);
    if (start !== null && end !== null && end > start) {
      durationMs += end - start;
    }
  }
  if (durationMs === 0) {
    for (const pt of providerThreads) {
      if (pt.contextUsage?.durationMs && pt.contextUsage.durationMs > 0) {
        durationMs += pt.contextUsage.durationMs;
      }
    }
  }

  // Prefer per-turn cumulative TurnTokenUsage (exact sum across all turns).
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turnsWithTurnUsage = 0;
  let turnsMissingUsage = 0;
  let partial = false;
  let modelTurns = 0;

  for (const turn of turns) {
    const u = turn.turnTokenUsage;
    if (u?.localCommand === true) continue;
    modelTurns += 1;
    if (!u || u.usageStatus === "unavailable") {
      turnsMissingUsage += 1;
      continue;
    }
    const turnIn = (u.inputTokens ?? 0) + (u.otherUsage?.inputTokens ?? 0);
    const turnOut = (u.outputTokens ?? 0) + (u.otherUsage?.outputTokens ?? 0);
    const turnCached = u.cachedInputTokens ?? 0;
    if (turnIn > 0 || turnOut > 0 || u.usageStatus === "complete") {
      turnsWithTurnUsage += 1;
      inputTokens += turnIn;
      outputTokens += turnOut;
      cachedInputTokens += turnCached;
      if (u.usageStatus === "partial") partial = true;
    } else {
      turnsMissingUsage += 1;
    }
  }

  if (turnsWithTurnUsage > 0 && inputTokens + outputTokens > 0) {
    if (turnsMissingUsage > 0) partial = true;
    return {
      totalTokens: inputTokens + outputTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      turns: modelTurns,
      durationMs: durationMs > 0 ? durationMs : null,
      partial,
    };
  }

  // Fallback 1: thread-level contextUsage snapshot (when provider doesn't emit per-turn TurnTokenUsage).
  let threadTotal = 0;
  let threadIn = 0;
  let threadCached = 0;
  let threadOut = 0;
  for (const pt of providerThreads) {
    const cu = pt.contextUsage;
    if (!cu) continue;
    const inVal = cu.inputTokens ?? 0;
    const outVal = cu.outputTokens ?? 0;
    const cachedVal = cu.cachedInputTokens ?? 0;
    const processed =
      cu.totalProcessedTokens ?? (inVal + outVal > 0 ? inVal + outVal : cu.usedTokens);
    if (processed > 0) {
      threadTotal += processed;
      threadIn += inVal;
      threadOut += outVal;
      threadCached += cachedVal;
    }
  }
  if (threadTotal > 0) {
    return {
      totalTokens: threadTotal,
      inputTokens: threadIn,
      cachedInputTokens: threadCached,
      outputTokens: threadOut,
      turns: Math.max(modelTurns, turns.length),
      durationMs: durationMs > 0 ? durationMs : null,
      partial: true,
    };
  }

  // Fallback 2: latest turn.tokenUsage snapshot.
  let latestUsage: NonNullable<ClubDeliverableTurnInput["tokenUsage"]> | null = null;
  let latestAt = -1;
  for (const turn of turns) {
    if (!turn.tokenUsage) continue;
    const ts = toEpochMillis(turn.tokenUsage.updatedAt) ?? 0;
    if (latestUsage === null || ts >= latestAt) {
      latestUsage = turn.tokenUsage;
      latestAt = ts;
    }
  }
  if (latestUsage && latestUsage.usedTokens > 0) {
    return {
      totalTokens: latestUsage.usedTokens,
      inputTokens: latestUsage.inputTokens ?? 0,
      cachedInputTokens: latestUsage.cachedInputTokens ?? 0,
      outputTokens: latestUsage.outputTokens ?? 0,
      turns: Math.max(modelTurns, turns.length),
      durationMs: durationMs > 0 ? durationMs : null,
      partial: true,
    };
  }

  return null;
}

function extractPlanTitle(markdown: string, resolve: MFunctionType): string {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const heading = trimmed.replace(/^#+\s*/, "").trim();
    if (heading) return heading.slice(0, 60);
  }
  return resolve(msg("Task plan"));
}

/** Every `html_render` the thread's tools produced, newest first. */
export function extractHtmlRenders(
  visibleTurnItems: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">> | undefined,
): ReadonlyArray<HtmlRenderReference> {
  if (!visibleTurnItems || visibleTurnItems.length === 0) return [];
  const byId = new Map<string, HtmlRenderReference>();
  for (const row of visibleTurnItems) {
    const item = row.item as {
      readonly type?: string;
      readonly toolName?: string | null;
      readonly output?: unknown;
    };
    if (item.type !== "tool_call") continue;
    const ref = htmlRenderFromToolItem({
      toolName: item.toolName,
      output: item.output,
    });
    if (ref) {
      byId.delete(ref.attachmentId);
      byId.set(ref.attachmentId, ref);
    }
  }
  return Array.from(byId.values()).reverse();
}

function collectChangedFiles(input: ClubDeliverablesInput, includeWorkingTree: boolean) {
  if (input.fullThreadDiffStats != null) {
    const stats = input.fullThreadDiffStats;
    return {
      paths: stats.files.map((file) => file.path),
      fileCount: stats.fileCount,
      additions: stats.additions,
      deletions: stats.deletions,
    };
  }

  const byPath = new Map<string, { additions: number; deletions: number }>();
  const readyCheckpoints = (input.projection?.checkpoints ?? []).filter(
    (checkpoint) => checkpoint.status === undefined || checkpoint.status === "ready",
  );
  const workingTreePaths = new Set<string>();
  if (includeWorkingTree) {
    for (const file of input.gitStatus?.workingTree?.files ?? []) {
      workingTreePaths.add(file.path);
      byPath.set(file.path, { additions: file.insertions, deletions: file.deletions });
    }
  }
  // 未取到服务端净 diff 统计时的兜底：同文件取最新一轮快照统计，绝不跨轮 += 累加。
  for (const checkpoint of readyCheckpoints) {
    for (const file of checkpoint.files) {
      if (workingTreePaths.has(file.path)) continue;
      byPath.set(file.path, { additions: file.additions, deletions: file.deletions });
    }
  }
  let additions = 0;
  let deletions = 0;
  for (const stats of byPath.values()) {
    additions += stats.additions;
    deletions += stats.deletions;
  }
  const paths = Array.from(byPath.keys());
  return {
    paths,
    fileCount: paths.length,
    additions,
    deletions,
  };
}

/** `resolve` translates the view's copy: components pass `useMessages()` and key memos on the locale. */
export function selectClubThreadDeliverables(
  input: ClubDeliverablesInput,
  resolve: MFunctionType = mFallback,
): ClubDeliverablesView {
  const thread = input.thread;
  const projection = input.projection;

  const pullRequests = visibleThreadPullRequests(thread?.pullRequests ?? []);
  const sortedPrs = [...pullRequests].sort((a, b) => prPriorityRank(a) - prPriorityRank(b));
  const prStats = summarizePrStats(sortedPrs);
  const linkedIssues = thread?.issues ?? [];

  // 仅隔离工作树（worktreePath != null）可直接读取 workingTree；共享主仓绝不混入外部无关脏文件。
  const hasPrs = sortedPrs.length > 0;
  const includeWorkingTree = thread?.worktreePath != null;
  const changed = collectChangedFiles(input, includeWorkingTree);
  const localDiff: ClubDeliverableLocalDiff | null =
    !hasPrs && changed.fileCount > 0
      ? {
          fileCount: changed.fileCount,
          additions: changed.additions,
          deletions: changed.deletions,
        }
      : null;

  const tokenStats = summarizeTokenStats(projection);

  const htmlRenders = extractHtmlRenders(projection?.visibleTurnItems);
  const htmlIds = new Set(htmlRenders.map((item) => item.attachmentId));

  const latestProposedPlan = [...(projection?.plans ?? [])]
    .reverse()
    .find(
      (plan): plan is Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }> =>
        plan.kind === "proposed_plan",
    );

  const latestTodoPlan = [...(projection?.plans ?? [])]
    .reverse()
    .find(
      (plan): plan is Extract<OrchestrationV2PlanArtifact, { kind: "todo_list" }> =>
        plan.kind === "todo_list",
    );

  const messageAttachments: Array<{
    attachment: ChatAttachment;
    messageId: MessageId;
    input: boolean;
  }> = [];
  const seenAttachmentIds = new Set<string>(htmlIds);
  const seenAttachmentNames = new Set<string>();
  for (const message of [...(projection?.messages ?? [])].reverse()) {
    for (const attachment of message.attachments) {
      if (seenAttachmentIds.has(attachment.id)) continue;
      seenAttachmentIds.add(attachment.id);
      seenAttachmentNames.add(attachment.name.toLowerCase());
      messageAttachments.push({
        attachment,
        messageId: message.id,
        input: message.role === "user",
      });
    }
  }

  const untrackedDirectories = new Set(clubUntrackedDeliverableDirectories(input));
  const untrackedDirectoryFiles = includeWorkingTree
    ? (input.untrackedDirectoryFiles ?? []).filter((path) =>
        [...untrackedDirectories].some((directory) => path.startsWith(`${directory}/`)),
      )
    : [];
  const workspaceArtifactPaths = [
    ...new Set([...changed.paths, ...untrackedDirectoryFiles]),
  ].filter((path) => {
    if (!isWorkspaceDeliverableArtifactPath(path)) return false;
    return !seenAttachmentNames.has(fileBasename(path).toLowerCase());
  });

  const accepted = thread?.settledAt != null;
  const archived = thread?.archivedAt != null;
  const discarded = archived && !accepted;

  // 缺失项 / 待处理
  const remainingIssues: ClubDeliverableRemainingIssue[] = [];
  const pendingRequests = (projection?.runtimeRequests ?? []).filter((r) => r.status === "pending");
  if (!discarded) {
    if (pendingRequests.length > 0 || thread?.pendingRuntimeRequest) {
      const firstKind =
        pendingRequests[0]?.kind ?? thread?.pendingRuntimeRequest?.kind ?? "user_input";
      const isApproval = firstKind !== "user_input";
      const count = Math.max(pendingRequests.length, thread?.pendingRuntimeRequest ? 1 : 0);
      remainingIssues.push({
        id: "pending-runtime-request",
        severity: "warn",
        title: isApproval
          ? resolve(
              msg(
                "{count, plural, one {{count} action is waiting for your approval} other {{count} actions are waiting for your approval}}",
                { count },
              ),
            )
          : resolve(
              msg(
                "{count, plural, one {The agent has {count} question for you to confirm} other {The agent has {count} questions for you to confirm}}",
                { count },
              ),
            ),
        source: resolve(msg("Pending in chat")),
        actionLabel: resolve(msg("Reply", { $context: "button, go reply in the chat" })),
        action: { type: "go-chat" },
      });
    }

    remainingIssues.push(
      ...collectPullRequestRemainingIssues<(typeof sortedPrs)[number], ClubDeliverableAction>(
        sortedPrs,
        resolve,
        {
          open: (pr) => ({ type: "open-pr", pullRequest: pr }),
          onConflict: (pr, snap) => ({
            label: resolve(msg("Sync", { $context: "button, sync a branch with its base" })),
            action: {
              type: "send-prompt",
              prompt: `请先将 PR #${pr.number}（${snap.headBranch}）同步最新 ${snap.baseBranch} 并解决冲突，再重新确认检查通过。`,
            },
          }),
        },
      ),
    );

    if (latestTodoPlan) {
      const unfinished = latestTodoPlan.steps
        .filter((step) => step.status !== "completed")
        .slice(0, 5);
      for (const step of unfinished) {
        remainingIssues.push({
          id: `todo:${step.id}`,
          severity: "warn",
          title: step.text,
          source: resolve(msg("Unfinished task plan item")),
          actionLabel: resolve(msg("Make task")),
          action: {
            type: "create-task",
            title: step.text.slice(0, 40),
            prompt: `承接原任务「${thread?.title ?? "任务"}」遗留事项：${step.text}`,
          },
        });
      }
    }
  }

  // 附件与非 PR 产出物（点击再预览）
  const attachments: ClubDeliverableAttachmentItem[] = [];

  if (localDiff) {
    const topNames = changed.paths
      .map(changedPathDisplayName)
      .filter((name) => name.length > 0)
      .slice(0, 2)
      .join(resolve(msg(", ", { $context: "list separator between file names" })));
    const statPart =
      localDiff.additions > 0 || localDiff.deletions > 0
        ? `+${localDiff.additions} -${localDiff.deletions}`
        : resolve(msg("Has changes"));
    attachments.push({
      id: "workspace-diff",
      kind: "diff",
      tag: "Diff",
      title: resolve(
        msg(
          "{count, plural, one {Workspace changes · {count} file} other {Workspace changes · {count} files}}",
          { count: localDiff.fileCount },
        ),
      ),
      subtitle: topNames
        ? `${statPart} · ${
            changed.paths.length > 2
              ? resolve(msg("{names} and more", { names: topNames }))
              : topNames
          }`
        : statPart,
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      fileCount: localDiff.fileCount,
      additions: localDiff.additions,
      deletions: localDiff.deletions,
    });
  }

  for (const htmlRender of htmlRenders) {
    attachments.push({
      id: `html:${htmlRender.attachmentId}`,
      kind: "html",
      tag: "HTML",
      title: htmlRender.title,
      subtitle: resolve(msg("Interactive page")),
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      htmlRender,
    });
  }

  if (latestProposedPlan) {
    attachments.push({
      id: `plan:${latestProposedPlan.id}`,
      kind: "plan",
      tag: resolve(msg("Plan", { $context: "file type tag" })),
      title: extractPlanTitle(latestProposedPlan.markdown, resolve),
      subtitle: resolve(msg("Task plan document")),
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      planId: latestProposedPlan.id,
      markdown: latestProposedPlan.markdown,
    });
  }

  const pushMessageAttachments = (inputs: boolean) => {
    for (const { attachment, messageId, input } of messageAttachments) {
      if (input !== inputs) continue;
      const size = formatByteSize(attachment.sizeBytes);
      attachments.push({
        id: `attachment:${attachment.id}`,
        kind: "attachment",
        tag: artifactTagForFile(attachment.name, resolve, attachment.mimeType),
        title: attachment.name,
        subtitle: inputs
          ? size
            ? resolve(msg("Provided input · {size}", { size }))
            : resolve(msg("Provided input"))
          : size
            ? resolve(msg("Attachment · {size}", { size }))
            : resolve(msg("Task attachment")),
        rightText: resolve(msg("Preview ›")),
        rightTone: "muted",
        attachment,
        messageId,
      });
    }
  };

  pushMessageAttachments(false);

  for (const relativePath of workspaceArtifactPaths) {
    attachments.push({
      id: `workspace-file:${relativePath}`,
      kind: "workspace-file",
      tag: artifactTagForFile(relativePath, resolve),
      title: fileBasename(relativePath),
      subtitle: relativePath,
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      relativePath,
    });
  }

  // Inputs the user supplied come after what the agent produced.
  pushMessageAttachments(true);

  for (const issue of linkedIssues) {
    attachments.push({
      id: `issue:${issue.tracker}:${issue.displayKey}`,
      kind: "issue",
      tag: "Issue",
      title: `${issue.displayKey} ${issue.title}`,
      subtitle: issue.tracker,
      rightText: resolve(msg("View ›")),
      rightTone: "muted",
      issue,
    });
  }

  const empty = sortedPrs.length === 0 && attachments.length === 0 && remainingIssues.length === 0;

  let emptyMessage: string;
  if (discarded) {
    emptyMessage = resolve(msg("Task abandoned"));
  } else if (
    thread?.status === "running" ||
    thread?.status === "preparing" ||
    thread?.status === "starting"
  ) {
    emptyMessage = resolve(msg("The task is running; no deliverables yet"));
  } else {
    emptyMessage = resolve(msg("No deliverables yet"));
  }

  return {
    pullRequests: sortedPrs,
    prStats,
    localDiff,
    tokenStats,
    attachments,
    remainingIssues,
    empty,
    emptyMessage,
  };
}

// Hub 群任务房的交付物：非 Owner 看不到 Owner 本机线程，交付物取自 Hub 消息（Agent 回复带的 PR 与方案、消息附件）。

export type ClubHubDeliverableAction = { readonly type: "open-url"; readonly url: string };

interface ClubHubDeliverableAttachmentBase {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly subtitle: string;
  readonly rightText: string;
  readonly rightTone: ClubDeliverableStatusTone;
}

type HubReplyHtmlRenderEntry = NonNullable<HubReplyExtras["htmlRenders"]>[number];

export type ClubHubDeliverableAttachmentItem =
  | (ClubHubDeliverableAttachmentBase & { readonly kind: "plan"; readonly markdown: string })
  | (ClubHubDeliverableAttachmentBase & {
      readonly kind: "html";
      readonly url: string | null;
      readonly screenshot: HubRoomAttachment | null;
    })
  | (ClubHubDeliverableAttachmentBase & {
      readonly kind: "attachment";
      readonly attachment: HubRoomAttachment;
    });

export interface ClubHubDeliverablesView {
  readonly pullRequests: ReadonlyArray<HubReplyPullRequest>;
  readonly prStats: ClubDeliverablePrStats | null;
  readonly tokenStats: null;
  readonly attachments: ReadonlyArray<ClubHubDeliverableAttachmentItem>;
  readonly remainingIssues: ReadonlyArray<
    Omit<ClubDeliverableRemainingIssue, "action"> & { readonly action: ClubHubDeliverableAction }
  >;
  readonly empty: boolean;
  readonly emptyMessage: string;
}

type ClubHubDeliverableMessage = Pick<HubMessage, "id" | "senderKind" | "body" | "attachments">;
interface ClubHubDeliverableHtmlScan {
  readonly id: string;
  readonly render: HubReplyHtmlRenderEntry;
  readonly screenshot: HubRoomAttachment | null;
}
interface ClubHubDeliverableScan {
  readonly pullRequests: ReadonlyArray<HubReplyPullRequest>;
  readonly latestPlan: string | null;
  readonly htmlRenders: ReadonlyArray<ClubHubDeliverableHtmlScan>;
  readonly attachments: ReadonlyArray<HubRoomAttachment>;
}

const deliverableScans = new WeakMap<
  ReadonlyArray<ClubHubDeliverableMessage>,
  ClubHubDeliverableScan
>();

function scanClubHubRoomDeliverables(
  messages: ReadonlyArray<ClubHubDeliverableMessage>,
): ClubHubDeliverableScan {
  const cached = deliverableScans.get(messages);
  if (cached) return cached;
  const pullRequestsByKey = new Map<string, HubReplyPullRequest>();
  let latestPlan: string | null = null;
  const htmlRenders: ClubHubDeliverableHtmlScan[] = [];
  const attachments: HubRoomAttachment[] = [];
  const seenAttachmentIds = new Set<string>();
  const seenHtmlKeys = new Set<string>();
  for (const message of messages) {
    const messageAttachments = message.attachments ?? [];
    const consumedScreenshotIds = new Set<string>();
    if (message.senderKind === "agent") {
      const extras = hubReplyExtras(message.body);
      for (const pr of extras.pullRequests ?? []) {
        const key = `${pr.host}:${pr.repository}:${pr.number}`;
        pullRequestsByKey.delete(key);
        pullRequestsByKey.set(key, pr);
      }
      if (extras.plan) latestPlan = extras.plan.markdown;
      for (const render of extras.htmlRenders ?? []) {
        const htmlKey = `${render.nodeId}:${render.assetPath}`;
        const screenshot =
          messageAttachments.find(
            (attachment) =>
              !consumedScreenshotIds.has(attachment.id) &&
              attachment.name === render.screenshotName,
          ) ?? null;
        if (screenshot) consumedScreenshotIds.add(screenshot.id);
        if (seenHtmlKeys.has(htmlKey)) continue;
        seenHtmlKeys.add(htmlKey);
        htmlRenders.push({ id: htmlKey, render, screenshot });
      }
    }
    for (const attachment of messageAttachments) {
      if (consumedScreenshotIds.has(attachment.id) || seenAttachmentIds.has(attachment.id))
        continue;
      seenAttachmentIds.add(attachment.id);
      attachments.push(attachment);
    }
  }
  const scan = {
    pullRequests: [...pullRequestsByKey.values()],
    latestPlan,
    htmlRenders,
    attachments,
  };
  deliverableScans.set(messages, scan);
  return scan;
}

function collectPullRequestRemainingIssues<
  TPr extends Pick<ThreadPullRequestLink, "repository" | "number" | "snapshot">,
  TAction,
>(
  pullRequests: ReadonlyArray<TPr>,
  resolve: MFunctionType,
  actions: {
    readonly open: (pr: TPr) => TAction;
    readonly onConflict?: (
      pr: TPr,
      snap: NonNullable<TPr["snapshot"]>,
    ) => { readonly label: string; readonly action: TAction };
  },
): Array<Omit<ClubDeliverableRemainingIssue, "action"> & { readonly action: TAction }> {
  const issues: Array<
    Omit<ClubDeliverableRemainingIssue, "action"> & { readonly action: TAction }
  > = [];
  for (const pr of pullRequests) {
    const snap = pr.snapshot;
    if (!snap || snap.state !== "open") continue;
    if (snap.checksState === "failing") {
      issues.push({
        id: `pr-checks:${pr.repository}:${pr.number}`,
        severity: "fail",
        title: resolve(msg("PR #{number} failed CI checks", { number: String(pr.number) })),
        source: `${pr.repository} · ${snap.headBranch}`,
        actionLabel: resolve(msg("View checks")),
        action: actions.open(pr),
      });
    }
    if (snap.mergeability === "conflicting" || snap.rebaseRequired) {
      const conflictAction = actions.onConflict?.(pr, snap) ?? {
        label: resolve(msg("View")),
        action: actions.open(pr),
      };
      issues.push({
        id: `pr-conflict:${pr.repository}:${pr.number}`,
        severity: "warn",
        title:
          snap.mergeability === "conflicting"
            ? resolve(
                msg("PR #{number} has merge conflicts to resolve first", {
                  number: String(pr.number),
                }),
              )
            : resolve(
                msg(
                  "PR #{number} is behind the target branch and needs a base sync before merging",
                  {
                    number: String(pr.number),
                  },
                ),
              ),
        source: `${snap.headBranch} → ${snap.baseBranch}`,
        actionLabel: conflictAction.label,
        action: conflictAction.action,
      });
    }
    if (snap.reviewDecision === "changes-requested") {
      issues.push({
        id: `pr-review:${pr.repository}:${pr.number}`,
        severity: "fail",
        title: resolve(msg("PR #{number} review requested changes", { number: String(pr.number) })),
        source: `PR #${pr.number} Review`,
        actionLabel: resolve(msg("View review")),
        action: actions.open(pr),
      });
    }
  }
  return issues;
}

/** `messages` 按时间正序；同一 PR 取最近一条回复里的状态，方案取最近一份。 */
export function selectClubHubRoomDeliverables(
  input: {
    readonly messages: ReadonlyArray<ClubHubDeliverableMessage>;
    readonly taskStatus: "open" | "done" | "closed" | null;
    readonly hubUrl?: string | null | undefined;
    readonly now?: number | undefined;
  },
  resolve: MFunctionType = mFallback,
): ClubHubDeliverablesView {
  const {
    pullRequests,
    latestPlan,
    htmlRenders,
    attachments: roomAttachments,
  } = scanClubHubRoomDeliverables(input.messages);
  const now = input.now ?? 0;
  const hubUrl = input.hubUrl ?? null;
  const sortedPrs = [...pullRequests]
    .reverse()
    .sort((a, b) => prPriorityRank(a) - prPriorityRank(b));
  const prStats = summarizePrStats(sortedPrs);
  const discarded = input.taskStatus === "closed";

  const remainingIssues: Array<ClubHubDeliverablesView["remainingIssues"][number]> = [];
  if (!discarded) {
    remainingIssues.push(
      ...collectPullRequestRemainingIssues<(typeof sortedPrs)[number], ClubHubDeliverableAction>(
        sortedPrs,
        resolve,
        {
          open: (pr) => ({ type: "open-url", url: pr.url }),
        },
      ),
    );
  }

  const attachments: ClubHubDeliverableAttachmentItem[] = [];
  if (latestPlan) {
    attachments.push({
      id: "plan:latest",
      kind: "plan",
      tag: resolve(msg("Plan", { $context: "file type tag" })),
      title: extractPlanTitle(latestPlan, resolve),
      subtitle: resolve(msg("Task plan document")),
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      markdown: latestPlan,
    });
  }
  for (const entry of [...htmlRenders].reverse()) {
    const url = hubUrl ? hubReplyRelayUrl(hubUrl, entry.render, now) : null;
    if (url === null && entry.screenshot === null) continue;
    attachments.push({
      id: `html:${entry.id}`,
      kind: "html",
      tag: resolve(msg("HTML", { $context: "file type tag" })),
      title: entry.render.title,
      subtitle: url
        ? resolve(msg("Interactive visualization"))
        : resolve(msg("Visualization snapshot")),
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      url,
      screenshot: entry.screenshot,
    });
  }
  for (const attachment of [...roomAttachments].reverse()) {
    const size = formatByteSize(attachment.sizeBytes);
    attachments.push({
      id: `attachment:${attachment.id}`,
      kind: "attachment",
      tag: artifactTagForFile(attachment.name, resolve, attachment.mimeType),
      title: attachment.name,
      subtitle: size
        ? resolve(msg("Attachment · {size}", { size }))
        : resolve(msg("Task attachment")),
      rightText: resolve(msg("Preview ›")),
      rightTone: "muted",
      attachment,
    });
  }

  const empty = sortedPrs.length === 0 && attachments.length === 0 && remainingIssues.length === 0;

  return {
    pullRequests: sortedPrs,
    prStats,
    tokenStats: null,
    attachments,
    remainingIssues,
    empty,
    emptyMessage: discarded ? resolve(msg("Task abandoned")) : resolve(msg("No deliverables yet")),
  };
}

/** PR 状态文字与色调，Hub 消息里的 PR 卡片共用。 */
export function clubPullRequestStatus(
  link: Pick<ThreadPullRequestLink, "snapshot">,
  resolve: MFunctionType = mFallback,
): { readonly text: string; readonly tone: ClubDeliverableStatusTone } {
  return prStatusSummary(link, resolve);
}
