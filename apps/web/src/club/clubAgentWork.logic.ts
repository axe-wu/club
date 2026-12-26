import { isCreatedThreadItem } from "@t3tools/contracts";
import type { MessageId, OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import {
  toolGroupAction,
  workEntryIndicatesToolFailure,
  type ToolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import {
  resolveT3McpSummaryAction,
  type T3McpToolSummaryAction,
} from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

import type { ClubWorkRecordIconName } from "./ClubWorkRecordIcon";

interface DerivedDirectWork {
  readonly icon: ClubWorkRecordIconName;
  readonly title: string;
  readonly priority: number;
}

const READ_ONLY_CLUB_TOOLS =
  /(?:^|[._-])club_(?:task_query|task_track|agent_profile_read|group_search|group_read_messages|dm_open|memory_read)$/;

const TASK_CREATION_CLUB_TOOLS = /(?:^|[._-])club_task_(?:create|followup|attach|handoff)$/;

const SUBSTANTIVE_GROUP_ACTION_FALLBACKS: Partial<Record<ToolGroupAction, DerivedDirectWork>> = {
  edit: { icon: "edit", title: msg("Update files"), priority: 4 },
  "link-pr": { icon: "pullRequest", title: msg("Link PR"), priority: 4 },
  "unlink-pr": { icon: "unlinkPullRequest", title: msg("Unlink PR"), priority: 4 },
};

const SUBSTANTIVE_MCP_ACTION_FALLBACKS: Partial<Record<T3McpToolSummaryAction, DerivedDirectWork>> =
  {
    "link-pr": { icon: "pullRequest", title: msg("Link PR"), priority: 4 },
    "unlink-pr": { icon: "unlinkPullRequest", title: msg("Unlink PR"), priority: 4 },
    "create-pr": { icon: "pullRequest", title: msg("Create PR"), priority: 5 },
    "update-pr": { icon: "pullRequest", title: msg("Update PR"), priority: 4 },
    "merge-pr": { icon: "pullRequest", title: msg("Merge PR"), priority: 5 },
    "review-pr": { icon: "pullRequest", title: msg("Review PR"), priority: 4 },
    "respond-pr": { icon: "message", title: msg("Reply to PR comments"), priority: 4 },
    "create-issue": { icon: "edit", title: msg("Create issue"), priority: 4 },
    "comment-issue": { icon: "message", title: msg("Comment on issue"), priority: 4 },
    "set-issue-state": { icon: "edit", title: msg("Update issue state"), priority: 4 },
    "schedule-create": { icon: "tool", title: msg("Set up scheduled follow-up"), priority: 4 },
    "schedule-update": { icon: "tool", title: msg("Update scheduled follow-up"), priority: 4 },
    "schedule-delete": { icon: "closed", title: msg("Cancel scheduled follow-up"), priority: 4 },
    "schedule-run": { icon: "command", title: msg("Run scheduled task"), priority: 4 },
  };

const TITLED_DIRECT_WORK_ICONS: Partial<
  Record<ToolGroupAction, { icon: ClubWorkRecordIconName; priority: number }>
> = {
  edit: { icon: "edit", priority: 4 },
  "link-pr": { icon: "pullRequest", priority: 4 },
  "unlink-pr": { icon: "unlinkPullRequest", priority: 4 },
  browser: { icon: "browser", priority: 3 },
  device: { icon: "device", priority: 3 },
  search: { icon: "search", priority: 3 },
  command: { icon: "command", priority: 2 },
  other: { icon: "tool", priority: 1 },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseOutputRecord(output: unknown): Record<string, unknown> | undefined {
  if (typeof output === "string") {
    try {
      return asRecord(JSON.parse(output));
    } catch {
      return undefined;
    }
  }
  const obj = asRecord(output);
  if (!obj) return undefined;
  // MCP 工具输出有时包在 { content: [{ type: "text", text: "{...}" }] } 里。
  if (Array.isArray(obj.content)) {
    for (const part of obj.content) {
      const partObj = asRecord(part);
      if (partObj?.type === "text" && typeof partObj.text === "string") {
        try {
          const parsed = asRecord(JSON.parse(partObj.text));
          if (parsed) return parsed;
        } catch {
          // 忽略非 JSON 文本块。
        }
      }
    }
  }
  return obj;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\s+/gu, " ");
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncateLabel(value: string, maxWidth = 20): string {
  let width = 0;
  let result = "";
  for (const char of value) {
    const step = char.charCodeAt(0) <= 0x7f ? 0.55 : 1;
    if (width + step > maxWidth) {
      return `${result.trimEnd()}…`;
    }
    width += step;
    result += char;
  }
  return result;
}

function normalizedClubToolName(toolName: string): string | null {
  const match = /(?:^|[._-])(club_[a-z0-9_]+)$/u.exec(toolName);
  return match?.[1] ?? null;
}

function deriveClubDynamicToolWork(
  toolName: string,
  rawInput: unknown,
  rawOutput: unknown,
  resolve: MessageResolver,
): DerivedDirectWork | undefined {
  const name = normalizedClubToolName(toolName);
  if (name === null) return undefined;
  const input = asRecord(rawInput);
  const output = parseOutputRecord(rawOutput);

  switch (name) {
    case "club_send_message": {
      if (output?.status === "needs_confirmation" || output?.sent === false) {
        return undefined;
      }
      const isGroup =
        output?.target === "group" ||
        input?.target === "group" ||
        nonEmptyString(input?.groupId) !== undefined ||
        nonEmptyString(input?.group) !== undefined;
      if (!isGroup) {
        const resolvedPerson = asRecord(output?.resolvedPerson);
        const actorName =
          nonEmptyString(output?.targetAgentName) ??
          nonEmptyString(resolvedPerson?.name) ??
          nonEmptyString(output?.targetTitle) ??
          nonEmptyString(input?.to) ??
          nonEmptyString(input?.person);
        return {
          icon: "message",
          title: actorName
            ? truncateLabel(resolve(msg("DM {name}", { name: actorName })))
            : resolve(msg("Send DM to a colleague")),
          priority: 5,
        };
      }
      const resolvedGroup = asRecord(output?.resolvedGroup);
      const groupName = nonEmptyString(resolvedGroup?.name) ?? nonEmptyString(input?.group);
      const resolvedMentions = Array.isArray(output?.resolvedMentions)
        ? output.resolvedMentions
            .map((entry) => nonEmptyString(asRecord(entry)?.name))
            .filter((entry): entry is string => entry !== undefined)
        : [];
      const inputMentions = Array.isArray(input?.mentionNames)
        ? input.mentionNames
            .map((entry) => nonEmptyString(entry)?.replace(/^[@＠]+/u, ""))
            .filter((entry): entry is string => Boolean(entry))
        : [];
      const firstMention = resolvedMentions[0] ?? inputMentions[0];
      if (groupName && firstMention) {
        return {
          icon: "message",
          title: truncateLabel(
            resolve(msg("@{mention} in “{group}”", { group: groupName, mention: firstMention })),
          ),
          priority: 5,
        };
      }
      if (groupName) {
        return {
          icon: "message",
          title: truncateLabel(resolve(msg("Message “{group}”", { group: groupName }))),
          priority: 5,
        };
      }
      return { icon: "message", title: resolve(msg("Send group message")), priority: 5 };
    }
    case "club_group_send_message":
      return { icon: "message", title: resolve(msg("Send group message")), priority: 5 };
    case "club_dm_send":
      return { icon: "message", title: resolve(msg("Send DM to a colleague")), priority: 5 };
    case "club_group_manage": {
      if (output?.status === "needs_confirmation" || output?.applied === false) {
        return undefined;
      }
      if (input?.action === "create") {
        const groupName = nonEmptyString(input?.name);
        return {
          icon: "message",
          title: groupName
            ? truncateLabel(resolve(msg("Create group “{group}”", { group: groupName })))
            : resolve(msg("Create Club group")),
          priority: 5,
        };
      }
      const people =
        (Array.isArray(input?.personIds) ? input.personIds.length : 0) +
        (Array.isArray(input?.personNames) ? input.personNames.length : 0);
      const agents =
        (Array.isArray(input?.agentIds) ? input.agentIds.length : 0) +
        (Array.isArray(input?.agentNames) ? input.agentNames.length : 0);
      const total = people + agents;
      return {
        icon: "tool",
        title:
          total > 0
            ? resolve(
                msg(
                  "{count, plural, one {Invite {count} group member} other {Invite {count} group members}}",
                  { count: total },
                ),
              )
            : resolve(msg("Invite group members")),
        priority: 4,
      };
    }
    case "club_group_create": {
      const groupName = nonEmptyString(input?.name);
      return {
        icon: "message",
        title: groupName
          ? truncateLabel(resolve(msg("Create group “{group}”", { group: groupName })))
          : resolve(msg("Create Club group")),
        priority: 5,
      };
    }
    case "club_group_add_members": {
      const people = Array.isArray(input?.personIds) ? input.personIds.length : 0;
      const agents = Array.isArray(input?.agentIds) ? input.agentIds.length : 0;
      const total = people + agents;
      return {
        icon: "tool",
        title:
          total > 0
            ? resolve(
                msg(
                  "{count, plural, one {Invite {count} group member} other {Invite {count} group members}}",
                  { count: total },
                ),
              )
            : resolve(msg("Invite group members")),
        priority: 4,
      };
    }
    case "club_agent_profile_update": {
      const nextName = nonEmptyString(input?.name);
      return {
        icon: "edit",
        title: nextName
          ? truncateLabel(resolve(msg("Rename to “{name}”", { name: nextName })))
          : resolve(msg("Update Agent profile")),
        priority: 4,
      };
    }
    case "club_task_finish": {
      const closed = input?.action === "close";
      const num =
        typeof output?.taskNumber === "number"
          ? output.taskNumber
          : typeof input?.taskNumber === "number"
            ? input.taskNumber
            : undefined;
      return {
        icon: closed ? "closed" : "done",
        title: closed
          ? num === undefined
            ? resolve(msg("Discard task"))
            : resolve(msg("Discard task #{number}", { number: num }))
          : num === undefined
            ? resolve(msg("Accept task"))
            : resolve(msg("Accept task #{number}", { number: num })),
        priority: 5,
      };
    }
    case "club_task_join":
      return { icon: "tool", title: resolve(msg("Join collaboration task")), priority: 4 };
    case "club_memory_learn": {
      if (output?.status === "declined" || output?.status === "failed") return undefined;
      const summary = nonEmptyString(input?.summary);
      return {
        icon: "edit",
        title: summary ? truncateLabel(summary) : resolve(msg("Record long-term memory")),
        priority: 4,
      };
    }
    default:
      return undefined;
  }
}

function resolveFallback(
  fallback: DerivedDirectWork | undefined,
  resolve: MessageResolver,
): DerivedDirectWork | undefined {
  return fallback ? { ...fallback, title: resolve(fallback.title) } : undefined;
}

function deriveMcpActionWork(
  toolName: string,
  rawInput: unknown,
  resolve: MessageResolver,
): DerivedDirectWork | undefined {
  const summaryAction = resolveT3McpSummaryAction(toolName, rawInput);
  if (summaryAction === null) return undefined;
  const base = resolveFallback(SUBSTANTIVE_MCP_ACTION_FALLBACKS[summaryAction], resolve);
  if (!base) return undefined;
  const input = asRecord(rawInput);
  if (summaryAction === "link-pr" && typeof input?.number === "number") {
    return { ...base, title: resolve(msg("Link PR #{number}", { number: input.number })) };
  }
  if (summaryAction === "unlink-pr" && typeof input?.number === "number") {
    return { ...base, title: resolve(msg("Unlink PR #{number}", { number: input.number })) };
  }
  if (summaryAction === "create-pr") {
    const title = nonEmptyString(input?.title);
    return title
      ? { ...base, title: truncateLabel(resolve(msg("Create PR: {title}", { title }))) }
      : base;
  }
  if (summaryAction === "merge-pr" && typeof input?.number === "number") {
    return { ...base, title: resolve(msg("Merge PR #{number}", { number: input.number })) };
  }
  if (summaryAction === "schedule-create") {
    const title = nonEmptyString(input?.title);
    return title
      ? { ...base, title: truncateLabel(resolve(msg("Set up follow-up “{title}”", { title }))) }
      : base;
  }
  return base;
}

export interface ClubDirectWorkRecord {
  readonly kind: "direct";
  readonly messageId: MessageId;
  readonly title: string;
  readonly at: string;
  readonly icon: ClubWorkRecordIconName;
  readonly startedAt: string | null;
  readonly completedAt: string;
}

export function deriveClubDirectWorkRecords(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems" | "messages" | "runs"> | undefined,
  resolve: MessageResolver = m,
): ReadonlyArray<ClubDirectWorkRecord> {
  if (!projection) return [];
  const substantiveWorkByRun = new Map<RunId, DerivedDirectWork>();
  const editedFilesByRun = new Map<RunId, Array<string>>();
  const iconByRun = new Map<RunId, { icon: ClubWorkRecordIconName; priority: number }>();
  // 兼容历史已落库的 `club_work_title` 记录展示。
  const legacyTitles = new Map<RunId, string>();
  const taskRuns = new Set<RunId>();

  for (const item of projection.turnItems) {
    const runId = item.runId;
    if (runId === null) continue;
    const toolName = item.type === "dynamic_tool" ? (item.toolName ?? "") : "";
    if (isCreatedThreadItem(item) || TASK_CREATION_CLUB_TOOLS.test(toolName)) {
      taskRuns.add(runId);
      continue;
    }
    if (
      item.status !== "completed" ||
      item.toolNonExecutionKind !== undefined ||
      (item.type !== "file_change" &&
        item.type !== "command_execution" &&
        item.type !== "web_search" &&
        item.type !== "dynamic_tool") ||
      READ_ONLY_CLUB_TOOLS.test(toolName)
    ) {
      continue;
    }
    const entry = {
      id: item.id,
      createdAt: DateTime.formatIso(item.updatedAt),
      label: item.title ?? toolName,
      tone: "tool" as const,
      itemType: item.type,
      structuredPayload: item,
      ...(item.toolSurface ? { toolSurface: item.toolSurface } : {}),
      toolData: item,
    };
    if (workEntryIndicatesToolFailure(entry)) continue;
    if (item.type === "dynamic_tool" && /(?:^|[._-])club_work_title$/.test(toolName)) {
      const legacyTitle = nonEmptyString(asRecord(item.input)?.title);
      if (legacyTitle) legacyTitles.set(runId, legacyTitle);
      continue;
    }

    const action = toolGroupAction(entry);
    const iconCandidate = TITLED_DIRECT_WORK_ICONS[action];
    if (iconCandidate && iconCandidate.priority > (iconByRun.get(runId)?.priority ?? 0)) {
      iconByRun.set(runId, iconCandidate);
    }

    if (item.type === "file_change") {
      const file = item.fileName.split(/[\\/]/u).at(-1);
      if (file) {
        const files = editedFilesByRun.get(runId) ?? [];
        if (!files.includes(file)) files.push(file);
        editedFilesByRun.set(runId, files);
      }
    }

    const derived =
      item.type === "dynamic_tool"
        ? (deriveClubDynamicToolWork(toolName, item.input, item.output, resolve) ??
          deriveMcpActionWork(toolName, item.input, resolve) ??
          resolveFallback(SUBSTANTIVE_GROUP_ACTION_FALLBACKS[action], resolve))
        : resolveFallback(SUBSTANTIVE_GROUP_ACTION_FALLBACKS[action], resolve);
    if (derived && derived.priority > (substantiveWorkByRun.get(runId)?.priority ?? 0)) {
      substantiveWorkByRun.set(runId, derived);
    }
  }

  for (const [runId, files] of editedFilesByRun) {
    const existing = substantiveWorkByRun.get(runId);
    if (existing && existing.priority > 4) continue;
    const title =
      files.length === 1
        ? resolve(msg("Update {file}", { file: files[0] }))
        : resolve(
            msg(
              "{count, plural, one {Update {count} file, including {file}} other {Update {count} files, including {file}}}",
              { file: files[0], count: files.length },
            ),
          );
    substantiveWorkByRun.set(runId, { icon: "edit", title, priority: 4 });
  }

  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  const records = new Map<
    MessageId,
    {
      title: string;
      at: string;
      icon: ClubWorkRecordIconName;
      startedAt: string | null;
      completedAt: string;
    }
  >();
  for (const run of projection.runs) {
    if (taskRuns.has(run.id) || run.status !== "completed" || run.completedAt === null) {
      continue;
    }
    const explicitTitle = legacyTitles.get(run.id);
    const substantive = substantiveWorkByRun.get(run.id);
    if (explicitTitle === undefined && substantive === undefined) {
      continue;
    }
    const message = messages.get(run.userMessageId);
    if (message?.role !== "user" || message.context?.clubInternalWake !== undefined) continue;
    const started = run.workStartedAt ?? run.startedAt;
    const startedAt = started === null ? null : DateTime.formatIso(started);
    const completedAt = DateTime.formatIso(run.completedAt);
    const at = startedAt ?? completedAt;
    const previous = records.get(message.id);
    if (previous && previous.at >= at) continue;
    records.set(message.id, {
      title: explicitTitle ?? substantive!.title,
      at,
      icon:
        explicitTitle !== undefined
          ? (iconByRun.get(run.id)?.icon ?? substantive?.icon ?? "tool")
          : substantive!.icon,
      startedAt,
      completedAt,
    });
  }
  return [...records].map(([messageId, record]) => ({
    kind: "direct" as const,
    messageId,
    ...record,
  }));
}
