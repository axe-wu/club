/**
 * Club 任务文案唯一来源：移动端与桌面/Web 端的任务操作、状态与撤销提示都从这里取，
 * 避免同一动作在不同入口出现「收尾 / 完成 / 标记已完成」等多种叫法。
 *
 * 这里只放 `msg()` 文案；显示处用 `useMessages()`（或 `m`）解析，切换语言后随之更新。
 * 文案不带变量和 `$context`，`msg()` 就是英文原文，漏解析时也只会显示英文而不是编码串。
 */
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** 任务操作。 */
export const CLUB_TASK_ACTION_LABELS = {
  /** 发起人确认完成（本地 settle / 群任务 done）。 */
  accept: msg("Done"),
  /** 从已验收或已废弃回到进行中。 */
  reopen: msg("Reopen"),
  /** 废弃（本地 archive / 群任务 closed）。 */
  abandon: msg("Abandon task"),
  /** 移入「稍后」分组。 */
  snooze: msg("Later"),
  /** 从「稍后」移回「关注中」。 */
  unsnooze: msg("Back to Watching"),
} as const;

/** 废弃任务前的统一二次确认文案。 */
const CLUB_TASK_ABANDON_CONFIRM = {
  title: CLUB_TASK_ACTION_LABELS.abandon,
  message: msg("Abandoned tasks move to the Done list, and you can reopen them anytime."),
  confirmText: CLUB_TASK_ACTION_LABELS.abandon,
  cancelText: msg("Cancel"),
} as const;

/** {@link CLUB_TASK_ABANDON_CONFIRM} 解析为当前语言，供原生确认框直接展开使用。 */
export function clubTaskAbandonConfirm(resolve: MFunctionType = mFallback) {
  return {
    title: resolve(CLUB_TASK_ABANDON_CONFIRM.title),
    message: resolve(CLUB_TASK_ABANDON_CONFIRM.message),
    confirmText: resolve(CLUB_TASK_ABANDON_CONFIRM.confirmText),
    cancelText: resolve(CLUB_TASK_ABANDON_CONFIRM.cancelText),
  };
}

/** 浏览器确认框只有一段文本：标题带上任务名，下一行是说明。 */
export function clubTaskAbandonPrompt(title: string, resolve: MFunctionType = mFallback): string {
  return `${resolve(msg("Abandon task “{title}”?", { title }))}\n${resolve(CLUB_TASK_ABANDON_CONFIRM.message)}`;
}

/** 撤销提示条在 Club 里按任务口径说「完成 / 稍后」，不沿用 T3 的会话与暂缓。 */
export const CLUB_TASK_UNDO_NOTICE_LABELS = {
  accepted: msg("Marked as done"),
  snoozed: msg("Moved to Later"),
} as const;

export type ClubTaskStatusKey =
  | "idle"
  | "ready"
  | "preparing"
  | "working"
  | "waiting"
  | "input"
  | "approval"
  | "request"
  | "limited"
  | "failed"
  | "auth-refresh"
  | "done"
  | "closed";

/**
 * 任务状态标签。`ready` 与展示态 `replied` 都表示「Agent 已回复、等你看」，
 * `unassigned` 表示群任务当前无主待接管；
 * 与收件箱里「需要你回复」的标记（{@link CLUB_INBOX_NEEDS_REPLY_LABEL}）区分开。
 */
export const CLUB_TASK_STATUS_LABELS: Record<ClubTaskStatusKey | "replied" | "unassigned", string> =
  {
    idle: msg("Later"),
    ready: msg("Replied"),
    replied: msg("Replied"),
    preparing: msg("Running"),
    working: msg("Running"),
    waiting: msg("Monitoring"),
    input: msg("Awaiting input"),
    approval: msg("Pending approval"),
    request: msg("Needs action"),
    limited: msg("Usage limited"),
    failed: msg("Failed"),
    "auth-refresh": msg("Sign-in required"),
    unassigned: msg("Unassigned"),
    done: msg("Completed"),
    closed: msg("Abandoned"),
  };

/** 群任务房在未完成/未废弃时的笼统状态。 */
const CLUB_TASK_IN_PROGRESS_LABEL = msg("In progress");

/** 收件箱会话需要当前用户回复（待确认输入 / 访客请求）时的行内标记。 */
export const CLUB_INBOX_NEEDS_REPLY_LABEL = msg("Needs your reply");

/** 群任务房 taskStatus 的展示标签。 */
export function clubHubRoomTaskStatusLabel(
  status: "open" | "done" | "closed" | null | undefined,
  resolve: MFunctionType = mFallback,
) {
  if (status === "done") return resolve(CLUB_TASK_STATUS_LABELS.done);
  if (status === "closed") return resolve(CLUB_TASK_STATUS_LABELS.closed);
  return resolve(CLUB_TASK_IN_PROGRESS_LABEL);
}
