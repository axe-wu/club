import {
  orderClubInboxSearchResults,
  searchClubInbox as searchSharedClubInbox,
  type ClubInboxSearchMatchReason,
  type ClubInboxSearchResult,
  type ClubInboxSearchThreadInput,
} from "@t3tools/client-runtime/club-inbox-search";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  formatClubThreadMessagePreview,
  stripClubMarkdownPreview,
} from "@t3tools/shared/clubMessagePreview";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";

import { markdownPlainText } from "../components/chat/timelineMinimapItems";
import type { ClubNavigationMode } from "./ClubWorkspaceLayout";
import { isLocalClubInboxClub } from "./clubLocalGroup.logic";
import { isTopLevelClubTask, type ClubTaskIdentity, type ClubTaskSegment } from "./clubTaskState";

export {
  orderClubInboxSearchResults,
  type ClubInboxSearchMatchReason,
  type ClubInboxSearchResult,
  type ClubInboxSearchThreadInput,
};

export type ClubSidebarPanel = "members" | "insights" | "search" | "threads";

/**
 * 桌面端左侧栏当前唯一可见内容区。
 * 通过互斥联合类型保证「成员」「洞察」「搜索结果」「会话/任务列表」绝不会叠加渲染。
 */
export function resolveClubSidebarPanel(input: {
  readonly navigationMode: ClubNavigationMode | null;
  readonly isSearchingThreads: boolean;
  readonly taskSegment: ClubTaskSegment;
}): ClubSidebarPanel {
  if (input.navigationMode === "members") return "members";
  if (input.navigationMode === "tasks" && input.taskSegment === "insights") return "insights";
  if (input.isSearchingThreads) return "search";
  return "threads";
}

export function resolveClubSidebarActiveThreadKey(input: {
  readonly navigationMode: ClubNavigationMode | null;
  readonly activeGroupId: string | null;
  readonly routeRowThreadKey: string | null;
}): string | null {
  if (input.navigationMode === "messages" && input.activeGroupId !== null) {
    return null;
  }
  return input.routeRowThreadKey;
}

function isLocalClubInboxThread(thread: Pick<ClubTaskIdentity, "club">): boolean {
  return isLocalClubInboxClub(thread.club);
}

// 成员模式不参与线程列表与键盘切线程，避免私聊线程在通讯录页串入渲染。
export function filterClubSidebarThreads<T extends ClubTaskIdentity>(
  threads: readonly T[],
  navigationMode: ClubNavigationMode,
): T[] {
  if (navigationMode === "members") return [];
  if (navigationMode === "tasks") {
    return threads.filter(isTopLevelClubTask);
  }
  return threads.filter(isLocalClubInboxThread);
}

/** 格式化消息收件箱摘要：保留 T3 附件/引用提取语义，同时清洗残留与截断的 Markdown 标记。 */
export function formatClubInboxMessagePreview(
  message: NonNullable<EnvironmentThreadShell["source"]["latestVisibleMessage"]> | null | undefined,
): string {
  return formatClubThreadMessagePreview(message, (text) => {
    const segments = message && searchableMessageSegments({ ...message, streaming: false });
    return stripClubMarkdownPreview((segments ?? [text]).join(" "));
  });
}

const PLAIN_PREVIEW_CACHE_LIMIT = 512;
const plainPreviewCache = new Map<string, string>();

/** 格式化任务/群聊单行摘要：先经 AST 提取纯文本，再清洗中文标点相邻粗体与截断标记。 */
export function formatClubPlainMessagePreview(text: string | null | undefined): string {
  if (!text) return "";
  const cached = plainPreviewCache.get(text);
  if (cached !== undefined) return cached;
  const formatted = stripClubMarkdownPreview(markdownPlainText(text));
  if (plainPreviewCache.size >= PLAIN_PREVIEW_CACHE_LIMIT) {
    const oldestKey = plainPreviewCache.keys().next().value;
    if (oldestKey !== undefined) plainPreviewCache.delete(oldestKey);
  }
  plainPreviewCache.set(text, formatted);
  return formatted;
}

/** 任务/会话行的最新消息摘要：附件消息显示「[附件]」，其余按纯文本摘要格式化。 */
export function formatClubThreadPlainPreview(
  message: { readonly role: string; readonly text: string } | null | undefined,
): string {
  return formatClubThreadMessagePreview(message, formatClubPlainMessagePreview);
}

export function searchClubInbox<T extends ClubInboxSearchThreadInput>(
  input: Omit<Parameters<typeof searchSharedClubInbox<T>>[0], "formatRoomMessagePreview">,
): ClubInboxSearchResult<T>[] {
  return searchSharedClubInbox({
    ...input,
    formatRoomMessagePreview: formatClubPlainMessagePreview,
  });
}
