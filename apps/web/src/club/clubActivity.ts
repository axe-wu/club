import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";
import { formatClubDurationMs } from "@t3tools/shared/clubDisplayTime";
import { localizeClubWorkSummary, sanitizeClubWorkLabel } from "@t3tools/shared/clubActivityLabel";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
} from "@t3tools/contracts";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import { liveThoughtLine, summarizeToolGroup } from "@t3tools/client-runtime/work-log/presentation";
import {
  projectedWorkEntry,
  workEntryDisplayIndicatesToolFailure,
  type WorkLogEntry,
} from "../session-logic";
import { liveWorkEntryLabel } from "../components/chat/MessagesTimeline.logic";
import { m, type MessageResolver } from "../i18n/messages";

const IGNORED_WORK_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "user_message",
  "assistant_message",
  "checkpoint",
  "fork",
  "handoff",
  "run_interrupt_request",
  "run_interrupt_result",
  "secret_request",
  "link_request",
  "club_confirm_request",
]);

function toProjectedRow(
  row: OrchestrationV2ProjectedTurnItem | ThreadStructureVisibleTurnItem,
): OrchestrationV2ProjectedTurnItem {
  const { item } = row;
  if ("updatedAt" in item && item.updatedAt !== undefined) {
    return row as OrchestrationV2ProjectedTurnItem;
  }
  const fallbackAt = item.startedAt ?? DateTime.nowUnsafe();
  if (item.type === "reasoning") {
    return {
      ...row,
      item: {
        ...item,
        text: "text" in item && typeof item.text === "string" ? item.text : "",
        updatedAt: fallbackAt,
      },
    } as OrchestrationV2ProjectedTurnItem;
  }
  return {
    ...row,
    item: {
      ...item,
      updatedAt: fallbackAt,
    },
  } as OrchestrationV2ProjectedTurnItem;
}

/** 提取指定 run 下可展示的工作步骤（跳过聊天消息与内部控制项），复用 T3 上游 projectedWorkEntry。 */
export function deriveClubRunWorkEntries(
  visibleTurnItems:
    | ReadonlyArray<OrchestrationV2ProjectedTurnItem | ThreadStructureVisibleTurnItem>
    | undefined,
  runId: RunId | undefined,
): WorkLogEntry[] {
  if (!visibleTurnItems?.length || !runId) return [];
  const entries: WorkLogEntry[] = [];
  for (const row of visibleTurnItems) {
    const { item } = row;
    if (item.runId !== runId) continue;
    if (IGNORED_WORK_ITEM_TYPES.has(item.type)) continue;
    if (item.type === "notification") {
      const normalized = toProjectedRow(row);
      const createdAt = DateTime.formatIso(normalized.item.startedAt ?? normalized.item.updatedAt);
      entries.push({
        id: item.id,
        createdAt,
        runId: item.runId,
        label: item.summary,
        tone: "info",
        itemType: item.type,
        structuredPayload: normalized.item,
        projectedItem: normalized,
      });
      continue;
    }
    entries.push(projectedWorkEntry(toProjectedRow(row)));
  }
  return entries;
}

/** 选出最适合展示在折叠胶囊里的当前工作步骤：优先进行中的工具，其次进行中的思考/其他步骤，再回退到失败或最近一步。 */
export function selectClubLiveWorkEntry(
  entries: ReadonlyArray<WorkLogEntry>,
  runStatus: OrchestrationV2Run["status"] | undefined,
): { readonly entry: WorkLogEntry; readonly active: boolean } | null {
  if (entries.length === 0) return null;
  const runWorking =
    runStatus === "preparing" ||
    runStatus === "starting" ||
    runStatus === "running" ||
    runStatus === "waiting";

  if (runWorking) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.toolLifecycleStatus === "inProgress" && entry.itemType !== "reasoning") {
        return { entry, active: true };
      }
    }
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.toolLifecycleStatus === "inProgress") {
        return { entry, active: true };
      }
    }
  }
  if (runStatus === "failed") {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (workEntryDisplayIndicatesToolFailure(entry)) {
        return { entry, active: false };
      }
    }
  }
  const latest = entries.at(-1)!;
  return { entry: latest, active: runWorking };
}

/** 格式化折叠气泡里的单行实时工作文案，复用 T3 的 liveWorkEntryLabel 与 liveThoughtLine。 */
export function formatClubLiveWorkLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  active: boolean,
  resolve: MessageResolver = m,
): string {
  if (entry.itemType === "reasoning") {
    const rawDetail = entry.detail?.trim() ?? "";
    if (rawDetail) {
      const thought = liveThoughtLine(rawDetail);
      if (thought) return thought;
    }
    const title = entry.label.trim();
    if (title && title !== "Thinking" && title !== "Thought") return title;
    return active ? resolve(msg("Thinking…")) : resolve(msg("Thought"));
  }
  const raw = liveWorkEntryLabel(entry, workspaceRoot, active, resolve);
  return sanitizeClubWorkLabel(raw);
}

/** 复用 T3 的 summarizeToolGroup 生成展开卡片顶部的累计操作摘要。 */
export function formatClubWorkSummary(entries: ReadonlyArray<WorkLogEntry>): string | null {
  if (entries.length === 0) return null;
  const { summary } = summarizeToolGroup(entries);
  const localized = localizeClubWorkSummary(summary);
  return localized || null;
}

/** 将运行开始时间格式化为原 Club 统一中文耗时（如「已运行 15 秒」「已运行 3 分钟」）。 */
export function formatClubWorkingElapsed(
  startIso: string,
  nowMs = Date.now(),
  resolve: MessageResolver = m,
): string | null {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) return null;
  return resolve(
    msg("Running for {duration}", { duration: formatClubDurationMs(nowMs - startedAtMs) }),
  );
}

export function resolveClubRunStartIso(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt"> | undefined,
): string | null {
  if (!run) return null;
  const raw = run.workStartedAt ?? run.startedAt;
  if (raw == null) return null;
  if (typeof raw === "string") return raw;
  try {
    return DateTime.formatIso(raw);
  } catch {
    return null;
  }
}
