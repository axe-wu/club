import {
  formatClubHubTaskTitle,
  resolveClubHubTaskStatus,
  resolveLocalClubHubTaskMeta,
  type ClubHubTaskStatus,
} from "@t3tools/client-runtime/club-hub-tasks";
import { formatClubHubRoomTaskCode } from "@t3tools/client-runtime/club-task-code";
import { CLUB_TASK_STATUS_LABELS } from "@t3tools/client-runtime/club-task-labels";
import { clubTaskStatusKey } from "@t3tools/client-runtime/club-task-state";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { HubRoom } from "@t3tools/contracts";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import type { MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";
import {
  isClubTaskAccepted,
  isClubTaskUnstarted,
  resolveClubTaskParticipants,
} from "./clubTaskState";
import { clubTaskTitle } from "./clubTaskTitle";

type HubRoomLookup = Parameters<typeof resolveLocalClubHubTaskMeta>[0]["hubRoomsById"];

type ClubTaskHeaderStatusTone = "working" | "waiting" | "done" | "error" | "idle";

interface ClubTaskHeaderStatus {
  readonly label: string;
  readonly tone: ClubTaskHeaderStatusTone;
}

interface ClubTaskHeaderPresentation {
  readonly title: string;
  readonly status: ClubTaskHeaderStatus | null;
}

function clubTaskHeaderStatusPillClass(tone: ClubTaskHeaderStatusTone): string {
  switch (tone) {
    case "working":
      return "club-tone-working bg-muted/75";
    case "waiting":
      return "club-tone-waiting bg-muted/75";
    case "done":
      return "club-tone-done bg-muted/75";
    case "error":
      return "club-tone-error bg-muted/75";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function clubHubTaskStatusToHeaderStatus(
  status: ClubHubTaskStatus,
  resolve: MessageResolver,
): ClubTaskHeaderStatus {
  const tone: ClubTaskHeaderStatusTone =
    status.key === "done"
      ? "done"
      : status.key === "closed" || status.key === "replied"
        ? "idle"
        : status.key === "waiting" || status.key === "unassigned"
          ? "waiting"
          : "working";
  return {
    label: resolve(status.label),
    tone,
  };
}

export function resolveLocalClubTaskHeaderPresentation(input: {
  readonly task: EnvironmentThreadShell;
  readonly allThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly hubRoomsById: HubRoomLookup;
  readonly currentUserId: string | null;
  readonly resolve: MessageResolver;
  readonly nowMinute: string;
  readonly isChildSession?: boolean;
}): ClubTaskHeaderPresentation {
  const { task, allThreads, hubRoomsById, currentUserId, resolve, nowMinute } = input;
  const isChildSession =
    input.isChildSession === true ||
    task.club?.kind === "participant" ||
    task.club?.kind === "room";
  const isOutreachTask =
    !isChildSession && task.club?.kind === "task" && task.club.outreach !== undefined;

  const taskHubMeta = resolveLocalClubHubTaskMeta({
    thread: task,
    hubRoomsById,
    currentUserId,
    resolve,
  });
  const title =
    taskHubMeta !== null
      ? formatClubHubTaskTitle(task.title, resolve, taskHubMeta.taskNumber, taskHubMeta.taskCode)
      : clubTaskTitle(task.title, task.source.taskNumber, resolve);

  if (isChildSession || isOutreachTask) {
    return { title, status: null };
  }

  const participants = resolveClubTaskParticipants(task, allThreads);
  let status: ClubTaskHeaderStatus | null = null;
  if (isClubTaskAccepted(task)) {
    status = { label: resolve(CLUB_TASK_STATUS_LABELS.done), tone: "done" };
  } else if (task.archivedAt !== null) {
    status = { label: resolve(CLUB_TASK_STATUS_LABELS.closed), tone: "idle" };
  } else if (
    !isClubTaskUnstarted(task, participants) &&
    effectiveSnoozed(task, { now: nowMinute })
  ) {
    status = { label: resolve(CLUB_TASK_STATUS_LABELS.idle), tone: "idle" };
  } else {
    const key = clubTaskStatusKey(task, participants);
    if (key !== "ready" && key !== "idle") {
      const tone: ClubTaskHeaderStatusTone =
        key === "working" || key === "preparing" || key === "waiting"
          ? "working"
          : key === "approval" || key === "input" || key === "request" || key === "limited"
            ? "waiting"
            : key === "failed" || key === "auth-refresh"
              ? "error"
              : key === "done"
                ? "done"
                : "idle";
      status = { label: resolve(CLUB_TASK_STATUS_LABELS[key]), tone };
    }
  }

  return { title, status };
}

export function resolveHubClubTaskHeaderPresentation(input: {
  readonly room: Pick<
    HubRoom,
    | "id"
    | "name"
    | "taskKey"
    | "groupTaskSeq"
    | "taskNumber"
    | "parentRoomId"
    | "taskStatus"
    | "activeAgentIds"
  > &
    Partial<Pick<HubRoom, "assigneeAgentId">>;
  readonly hubRoomsById: HubRoomLookup;
  readonly pendingApprovalsCount: number;
  readonly hasActiveStreams: boolean;
  readonly resolve: MessageResolver;
}): ClubTaskHeaderPresentation {
  const { room, hubRoomsById, pendingApprovalsCount, hasActiveStreams, resolve } = input;
  const parentRoom = room.parentRoomId ? (hubRoomsById.get(room.parentRoomId) ?? null) : null;
  const taskCode = formatClubHubRoomTaskCode(room, resolve, parentRoom?.taskKey);
  const title = formatClubHubTaskTitle(
    room.name ?? "",
    resolve,
    room.taskNumber ?? undefined,
    taskCode,
  );
  const hubStatus = resolveClubHubTaskStatus({
    room,
    pendingApprovalsCount,
    hasActiveStreams,
  });
  return {
    title,
    status: clubHubTaskStatusToHeaderStatus(hubStatus, resolve),
  };
}

export function ClubTaskTitleContent({ title, status }: ClubTaskHeaderPresentation) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Tooltip>
        <TooltipTrigger render={<span data-club-topbar-title="" className="min-w-0 truncate" />}>
          {title}
        </TooltipTrigger>
        <TooltipPopup side="bottom">{title}</TooltipPopup>
      </Tooltip>
      {status ? (
        <span
          data-club-topbar-task-status=""
          className={cn(
            "shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium",
            clubTaskHeaderStatusPillClass(status.tone),
          )}
        >
          {status.label}
        </span>
      ) : null}
    </div>
  );
}
