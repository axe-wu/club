import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolveClubThreadTitle } from "@t3tools/shared/clubThreadTitle";
import type { ThreadContextRecord, ProjectId } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { ListChecksIcon, MessagesSquareIcon, UsersIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";

import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useProject, useThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { useClubWorkspaceLayout } from "../club/ClubWorkspaceLayout";
import { clubTaskTitle } from "../club/clubTaskTitle";

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title" | "clubTask">;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  unreadable?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId, clubTask } = props.record;
  const clubLayout = useClubWorkspaceLayout();
  const hasLocalThread = !threadId.startsWith("hub:");
  const shell = useThreadShell(hasLocalThread ? { environmentId, threadId } : null);
  const isHubTask = clubTask?.taskKind === "group";
  const isTask = clubTask !== undefined || shell?.club?.kind === "task";
  const lookup = useEnvironmentQuery(
    hasLocalThread && shell === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shell?.projectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const clubAgents = useEnvironmentSettings(environmentId, (settings) => settings.clubAgents);
  const resolveText = useMessages();
  const shellTitle = shell ? resolveClubThreadTitle(shell, clubAgents).trim() : "";
  const rawTitle = shellTitle || metadata?.title.trim() || props.record.title;
  const title = clubTask
    ? rawTitle.includes(clubTask.taskCode)
      ? rawTitle
      : `${clubTask.taskCode} ${rawTitle}`
    : clubTaskTitle(rawTitle, isTask ? shell?.source.taskNumber : undefined, resolveText);
  const navigate = useNavigate();
  const tooltipText = props.unreadable
    ? gt(
        "On another machine, so this machine's agent can't read it. Remove it or switch back to send.",
      )
    : clubTask
      ? [
          clubTask.summary,
          clubTask.deliverables && clubTask.deliverables.length > 0
            ? clubTask.deliverables.join(" · ")
            : undefined,
        ]
          .filter(Boolean)
          .join("\n") || gt("Open task")
      : isTask
        ? gt("Open task")
        : gt("Open thread");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            {...(props.unreadable ? { state: "invalid" as const } : {})}
            render={
              isHubTask && clubTask.roomId ? (
                <button
                  type="button"
                  onClick={() => {
                    if (clubTask.roomId) clubLayout?.selectHubTask(clubTask.roomId);
                  }}
                />
              ) : (
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId }}
                  onClick={(event) => {
                    if (
                      isTask &&
                      clubLayout &&
                      event.button === 0 &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey
                    ) {
                      event.preventDefault();
                      clubLayout.selectTask({ environmentId, threadId });
                      return;
                    }
                    if (shell?.lineage.sideChat !== true || event.button !== 0) return;
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    // A side chat opens as a tab beside its parent, not as its own page.
                    event.preventDefault();
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(
                        resolveThreadOpenRoute({ environmentId, threadId }, shell),
                      ),
                    });
                  }}
                  draggable={false}
                />
              )
            }
            aria-label={isTask ? gt("Task, {title}", { title }) : gt("Thread, {title}", { title })}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            {isHubTask ? (
              <UsersIcon />
            ) : isTask ? (
              <ListChecksIcon />
            ) : project ? (
              <ProjectFavicon project={project} className="size-[1em] self-center" />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel>{title}</ContextChipLabel>
          </ContextChip>
        }
      />
      <TooltipPopup side="top" className="max-w-xs whitespace-pre-wrap">
        {tooltipText}
      </TooltipPopup>
    </Tooltip>
  );
}
