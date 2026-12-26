import { formatClubTaskCodeTitle } from "@t3tools/client-runtime/club-task-code";

import type { MessageResolver } from "../i18n/messages";

/** 本地任务标题「任务 #N 标题」；渲染中传 useMessages()。 */
export function clubTaskTitle(
  title: string,
  taskNumber: number | undefined,
  resolve: MessageResolver,
) {
  return formatClubTaskCodeTitle("local", taskNumber, title, resolve);
}
