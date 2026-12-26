/**
 * Club 任务编号的唯一展示格式，Web、桌面与移动端的侧栏、任务列表、卡片、标题和通知都从这里取：
 * - 个人（本机）任务：「任务 #N」/「Task #N」，N 为执行环境里的本地任务编号；
 * - 群任务：每群独立唯一的「{taskKey}-{groupTaskSeq}」（如 `CLUB-16`），
 *   确保群内所有成员看到的编号完全一致；仅在历史房间缺短码或群内序号时回退「群任务 #N」。
 */
import {
  formatClubHubTaskShortCode,
  type ClubHubTaskCodeInput,
} from "@t3tools/shared/clubTaskCode";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type ClubTaskCodeKind = "local" | "group";

const isTaskNumber = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/** 没有可用编号时返回 null，调用方自行决定是否显示「任务」「群任务」等无编号文案。 */
export function formatClubTaskCode(
  kind: ClubTaskCodeKind,
  taskNumber: number | null | undefined,
  resolve: MFunctionType = mFallback,
): string | null {
  if (!isTaskNumber(taskNumber)) return null;
  const number = String(taskNumber);
  return kind === "group"
    ? resolve(msg("Group task #{number}", { number }))
    : resolve(msg("Task #{number}", { number }));
}

/** Hub 任务房（群任务、租借任务）的权威编号：优先「{taskKey}-{groupTaskSeq}」，缺失时回退「群任务 #N」。 */
export function formatClubHubRoomTaskCode(
  room: ClubHubTaskCodeInput,
  resolve: MFunctionType = mFallback,
  parentTaskKey?: string | null,
): string | null {
  return (
    formatClubHubTaskShortCode(room, parentTaskKey) ??
    formatClubTaskCode("group", room.taskNumber, resolve)
  );
}

/** 「任务 #N 标题」或「CLUB-16 标题」；没有编号时只返回标题。 */
export function formatClubTaskCodeTitle(
  kind: ClubTaskCodeKind,
  taskNumber: number | null | undefined,
  title: string,
  resolve: MFunctionType = mFallback,
  codeOverride?: string | null,
): string {
  const code = codeOverride?.trim() || formatClubTaskCode(kind, taskNumber, resolve);
  return code === null ? title : `${code} ${title}`;
}
