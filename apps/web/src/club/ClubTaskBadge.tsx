import {
  CLUB_HUB_TASK_RELATION_MESSAGES,
  type ClubHubTaskRelation,
} from "@t3tools/client-runtime/club-hub-tasks";
import { formatClubTaskCode } from "@t3tools/client-runtime/club-task-code";
import { msg, useMessages } from "gt-react";
import { UsersIcon } from "lucide-react";

export function ClubTaskBadge({
  number,
  code,
  showKind = false,
  size = "default",
  hub = false,
}: {
  /** 本地任务编号或群任务的兜底 Hub taskNumber。 */
  number?: number | undefined;
  /** 已格式化的任务编号（如「CLUB-16」），优先于 number。 */
  code?: string | null | undefined;
  showKind?: boolean;
  hub?: boolean;
  /** 保留入参兼容历史调用方；双端统一为克制胶囊编号样式。 */
  variant?: "record" | "list";
  size?: "sm" | "default";
}) {
  const m = useMessages();
  const normalizedCode = code?.trim() || undefined;
  if (!showKind && normalizedCode === undefined && number === undefined) return null;
  // 个人任务显示「任务 #N」，群任务优先显示每群唯一编号（如 CLUB-16），见 client-runtime 的 clubTaskCode。
  const label =
    normalizedCode ??
    formatClubTaskCode(hub ? "group" : "local", number, m) ??
    (hub ? m(msg("Group task")) : m(msg("Task")));
  return (
    <span
      data-club-task-number=""
      data-club-task-kind={hub ? "hub" : "dm"}
      data-size={size === "sm" ? "sm" : undefined}
      className="club-task-badge"
    >
      {hub ? <UsersIcon aria-hidden className="size-2.5 shrink-0 opacity-75" /> : null}
      <span>{label}</span>
    </span>
  );
}

/** "Started by me" / "Assisting", in the UI language. */
export function ClubHubTaskRelationText({ relation }: { relation: ClubHubTaskRelation }) {
  const m = useMessages();
  return m(CLUB_HUB_TASK_RELATION_MESSAGES[relation]);
}
