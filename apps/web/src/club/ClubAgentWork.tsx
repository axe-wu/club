import { extractClubHubTaskRoomId } from "@t3tools/client-runtime/club-hub-tasks";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  collectCreatedWatchThreadIds,
  describeExternalWatchSchedule,
  formatClubWatchCadence,
  formatWorkflowRunWatchHeadline,
  isGenericExternalWatchTitle,
  selectClubThreadWatches,
} from "@t3tools/client-runtime/external-scheduled-task-display";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { PROVIDER_DISPLAY_NAMES, type MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, EyeIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useQuietThreadShells, useThreadProjection, useThreadHistory } from "../state/entities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { formatClubClock, formatClubUpcomingTime } from "@t3tools/shared/clubDisplayTime";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { deriveClubDirectWorkRecords } from "./clubAgentWork.logic";
import { openClubExternalUrl } from "./ClubHubReplyExtras";
import { ClubTaskBadge } from "./ClubTaskBadge";
import { ClubTaskWorkRecord } from "./ClubTaskList";
import {
  clubTaskParticipantKey,
  collectClubTaskParticipantsMap,
  isTopLevelClubTask,
} from "./clubTaskState";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { ClubWorkRecordIcon } from "./ClubWorkRecordIcon";
import { ClubWorkTime } from "./ClubWorkTime";

const EMPTY_PARTICIPANTS: ReadonlyArray<EnvironmentThreadShell> = [];

function WatchClockIcon() {
  return (
    <span aria-hidden="true" className="club-watch-icon">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="8" cy="8" r="5.5" />
        <path d="M8 5v3l2.1 1.25" />
      </svg>
    </span>
  );
}

interface ClubWatchRowProps {
  readonly id: string;
  readonly kind?: "workflow" | "external";
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleState?: string | undefined;
  readonly icon: ReactNode;
  readonly iconState: string;
  readonly sourceThread?: EnvironmentThreadShell | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly busy: boolean;
  readonly trailingPaused?: boolean | undefined;
  readonly trailingEmpty?: boolean | undefined;
  readonly trailingContent?: ReactNode;
  readonly cancelAriaLabel: string;
  readonly cancelTooltip: ReactNode;
  readonly onCancel: () => void;
  readonly expandedContent: ReactNode;
}

function ClubWatchRow(props: ClubWatchRowProps) {
  const sourceIsHub = props.sourceThread
    ? extractClubHubTaskRoomId(props.sourceThread) !== null
    : false;
  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        data-club-watch-row={props.id}
        data-club-workflow-run-watch={props.kind === "workflow" ? "" : undefined}
        data-club-external-watch={props.kind === "external" ? "" : undefined}
        className="club-profile-work-row club-profile-watch-row"
        onClick={props.onToggle}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            props.onToggle();
          }
        }}
      >
        <span
          className="club-profile-record-icon club-work-record-status"
          data-task-state={props.iconState}
        >
          {props.icon}
        </span>
        <span className="club-profile-work-copy">
          <span className="club-work-record-title club-profile-watch-title">
            <Tooltip>
              <TooltipTrigger render={<strong className="font-medium" />}>
                {props.title}
              </TooltipTrigger>
              <TooltipPopup side="top">{props.title}</TooltipPopup>
            </Tooltip>
            {props.sourceThread ? (
              <ClubTaskBadge
                size="sm"
                number={sourceIsHub ? undefined : props.sourceThread.source.taskNumber}
                hub={sourceIsHub}
                showKind
              />
            ) : null}
          </span>
          <span
            className={
              props.subtitleState !== undefined
                ? "club-work-record-status club-profile-watch-subtitle text-xs"
                : "club-profile-watch-subtitle text-xs"
            }
            data-task-state={props.subtitleState}
          >
            {props.subtitle}
          </span>
        </span>
        <span
          className="club-profile-watch-trailing"
          data-paused={props.trailingPaused ? "" : undefined}
          data-empty={(props.trailingEmpty ?? props.trailingContent == null) ? "" : undefined}
        >
          {props.trailingContent}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="club-profile-watch-cancel"
                  aria-label={props.cancelAriaLabel}
                  disabled={props.busy}
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onCancel();
                  }}
                />
              }
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup side="top">{props.cancelTooltip}</TooltipPopup>
          </Tooltip>
        </span>
      </div>
      {props.expanded ? (
        <div className="club-profile-watch-note">{props.expandedContent}</div>
      ) : null}
    </div>
  );
}

export function ClubAgentWork({
  threadRef,
  onRevealMessage,
}: {
  threadRef: ScopedThreadRef;
  onRevealMessage: (messageId: MessageId) => void;
}) {
  const projection = useThreadProjection(threadRef)?.projection;
  const threads = useQuietThreadShells();
  const layout = useClubWorkspaceLayout();
  const nowMs = useNowMinuteMs();
  const gt = useGT();
  const resolve = useMessages();
  const [count, setCount] = useState(15);
  const [trace, setTrace] = useState(false);
  const [expandedWatchId, setExpandedWatchId] = useState<string | null>(null);
  const [busyWatchIds, setBusyWatchIds] = useState<ReadonlySet<string>>(() => new Set());
  const history = useThreadHistory(threadRef);
  const loadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory);
  const deleteScheduledTask = useAtomCommand(
    serverEnvironment.deleteScheduledTask,
    "cancel club watch task",
  );
  const dismissExternalTask = useAtomCommand(
    serverEnvironment.dismissExternalScheduledTask,
    "dismiss external watch task",
  );
  const setScheduledTaskEnabled = useAtomCommand(
    serverEnvironment.setScheduledTaskEnabled,
    "resume club watch task",
  );
  const watchWorkflowRun = useAtomCommand(
    threadEnvironment.watchWorkflowRun,
    "cancel workflow run watch",
  );
  const runWatchAction = async (
    id: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
    title: string,
  ) => {
    if (busyWatchIds.has(id)) return;
    setBusyWatchIds((prev) => new Set(prev).add(id));
    const result = await action().finally(() => {
      setBusyWatchIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title });
    }
  };
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: threadRef.environmentId, input: {} }),
    resolve,
  );
  const envThreads = threads.filter((thread) => thread.environmentId === threadRef.environmentId);
  const threadsById = new Map<string, EnvironmentThreadShell>();
  for (const thread of envThreads) {
    threadsById.set(thread.id, thread);
  }
  const created = collectCreatedWatchThreadIds(projection?.turnItems);
  const {
    watches,
    externalWatches,
    workflowRuns,
    totalCount: totalWatchCount,
  } = selectClubThreadWatches({
    threadId: threadRef.threadId,
    tasks: scheduledTasksQuery.data?.tasks,
    externalTasks: scheduledTasksQuery.data?.externalTasks,
    threads: envThreads,
    extraThreadIds: created,
  });
  const participantsByTask = collectClubTaskParticipantsMap(threads);
  const tasks = threads.filter(
    (thread) =>
      thread.environmentId === threadRef.environmentId &&
      isTopLevelClubTask(thread) &&
      (thread.club?.sourceThreadId === threadRef.threadId || created.has(thread.id)),
  );
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId: threadRef.environmentId, projectIds: null }],
    expanded: true,
    visibleCount: count,
  });
  useOlderSettledShelfGrowth(shelf, tasks);
  const records = [
    ...tasks.map((task) => ({
      kind: "task" as const,
      task,
      at: task.latestRun?.startedAt ?? task.createdAt,
    })),
    ...deriveClubDirectWorkRecords(projection),
  ].sort((left, right) => right.at.localeCompare(left.at));
  const loadingMore = shelf.loading || history.loading;
  const more = records.length > count || shelf.unloadedCount(threads) > 0 || history.hasMoreHistory;
  const showMore = () => {
    if (records.length < count + 15 && history.hasMoreHistory && !history.loading) {
      void loadHistory({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
    }
    setCount((value) => value + 15);
  };
  return (
    <div
      data-club-profile-work=""
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-4"
      onScroll={(event) => {
        const node = event.currentTarget;
        if (more && !loadingMore && node.scrollHeight - node.scrollTop - node.clientHeight < 100)
          showMore();
      }}
    >
      {totalWatchCount > 0 ? (
        <section
          className="club-profile-watch-section"
          data-club-watch-pin=""
          aria-label={gt("Watches")}
        >
          <h3 className="club-profile-section-label">
            <span>{gt("Watches")}</span>
            <span className="club-profile-section-count">{totalWatchCount}</span>
          </h3>
          {workflowRuns.map((item) => {
            const { watch } = item;
            const headline = formatWorkflowRunWatchHeadline(watch, resolve);
            const sourceThread =
              item.threadId !== threadRef.threadId ? threadsById.get(item.threadId) : undefined;
            const subtitle = watch.headBranch
              ? `${watch.repository} · ${watch.headBranch}`
              : watch.repository;
            return (
              <ClubWatchRow
                key={item.id}
                id={item.id}
                kind="workflow"
                title={headline}
                subtitle={subtitle}
                icon={<EyeIcon className="size-4" aria-hidden="true" />}
                iconState="working"
                sourceThread={sourceThread}
                expanded={expandedWatchId === item.id}
                onToggle={() => setExpandedWatchId(expandedWatchId === item.id ? null : item.id)}
                busy={busyWatchIds.has(item.id)}
                cancelAriaLabel={gt("Cancel watch “{title}”", { title: headline })}
                cancelTooltip={<T>Cancel watch</T>}
                onCancel={() =>
                  void runWatchAction(
                    item.id,
                    () =>
                      watchWorkflowRun({
                        environmentId: threadRef.environmentId,
                        input: {
                          threadId: item.threadId,
                          host: watch.host,
                          repository: watch.repository,
                          runId: watch.runId,
                          watching: false,
                        },
                      }),
                    gt("Couldn't cancel this watch"),
                  )
                }
                expandedContent={
                  <div className="club-profile-watch-note-meta">
                    <button
                      type="button"
                      className="club-profile-watch-link"
                      onClick={() => openClubExternalUrl(watch.url)}
                    >
                      {gt("Open in GitHub Actions")}
                    </button>
                    {sourceThread ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <button
                          type="button"
                          className="club-profile-watch-link"
                          onClick={() =>
                            layout?.selectTask(
                              scopeThreadRef(sourceThread.environmentId, sourceThread.id),
                            )
                          }
                        >
                          {gt("Open source thread")}
                        </button>
                      </>
                    ) : null}
                  </div>
                }
              />
            );
          })}
          {watches.map((watch) => {
            const busy = busyWatchIds.has(watch.id);
            const running = watch.lastRunStatus === "running";
            const pausedByLimit =
              !watch.enabled && watch.club?.pausedReason === "agent_usage_limit";
            const stateAttr = pausedByLimit ? "limited" : running ? "working" : "idle";
            const sourceThread =
              watch.threadId !== null && watch.threadId !== threadRef.threadId
                ? threadsById.get(watch.threadId)
                : undefined;
            const upcomingSource =
              watch.nextRunAt ?? (watch.schedule.type === "once" ? watch.schedule.runAt : null);
            const upcomingTime =
              !pausedByLimit && !running && upcomingSource
                ? formatClubUpcomingTime(upcomingSource, nowMs) || null
                : null;
            const subtitle = pausedByLimit
              ? gt("Paused · Usage limit")
              : running
                ? gt("Running…", { $context: "watch task status" })
                : formatClubWatchCadence(watch.schedule, resolve);
            return (
              <ClubWatchRow
                key={watch.id}
                id={watch.id}
                title={watch.title}
                subtitle={subtitle}
                subtitleState={pausedByLimit || running ? stateAttr : undefined}
                icon={running ? <ClubWorkRecordIcon name="working" /> : <WatchClockIcon />}
                iconState={stateAttr}
                sourceThread={sourceThread}
                expanded={expandedWatchId === watch.id}
                onToggle={() => setExpandedWatchId(expandedWatchId === watch.id ? null : watch.id)}
                busy={busy}
                trailingPaused={pausedByLimit}
                trailingEmpty={!pausedByLimit && !upcomingTime}
                trailingContent={
                  pausedByLimit ? (
                    <Button
                      size="xs-pill"
                      variant="surface"
                      disabled={busy}
                      onClick={(event) => {
                        event.stopPropagation();
                        void runWatchAction(
                          watch.id,
                          () =>
                            setScheduledTaskEnabled({
                              environmentId: threadRef.environmentId,
                              input: { id: watch.id, enabled: true },
                            }),
                          gt("Couldn't resume this watch"),
                        );
                      }}
                    >
                      {gt("Resume")}
                    </Button>
                  ) : upcomingTime ? (
                    <span className="club-profile-watch-time">{upcomingTime}</span>
                  ) : null
                }
                cancelAriaLabel={gt("Cancel watch “{title}”", { title: watch.title })}
                cancelTooltip={<T>Cancel watch</T>}
                onCancel={() =>
                  void runWatchAction(
                    watch.id,
                    () =>
                      deleteScheduledTask({
                        environmentId: threadRef.environmentId,
                        input: { id: watch.id },
                      }),
                    gt("Couldn't cancel this watch"),
                  )
                }
                expandedContent={
                  <>
                    <p className="club-profile-watch-note-body">{watch.prompt}</p>
                    {sourceThread ? (
                      <div className="club-profile-watch-note-meta">
                        <button
                          type="button"
                          className="club-profile-watch-link"
                          onClick={() =>
                            layout?.selectTask(
                              scopeThreadRef(sourceThread.environmentId, sourceThread.id),
                            )
                          }
                        >
                          {gt("Open source thread")}
                        </button>
                      </div>
                    ) : null}
                  </>
                }
              />
            );
          })}
          {externalWatches.map((watch) => {
            const runtimeLabel =
              PROVIDER_DISPLAY_NAMES[watch.providerDriver] ?? watch.providerDriver;
            const scheduleDisplay = describeExternalWatchSchedule(watch, resolve, nowMs);
            const sourceThread =
              watch.threadId !== threadRef.threadId ? threadsById.get(watch.threadId) : undefined;
            const sourceTitle = sourceThread?.title.trim();
            const primaryTitle = sourceTitle
              ? sourceTitle
              : isGenericExternalWatchTitle(watch.title)
                ? gt("Scheduled watch")
                : watch.title;
            const subtitle =
              watch.status === "paused"
                ? `${scheduleDisplay.cadence} · ${gt("Paused")}`
                : scheduleDisplay.cadence;
            const upcomingTime = watch.status === "paused" ? null : scheduleDisplay.upcomingTime;
            const detailSummary =
              watch.promptSummary && watch.promptSummary.trim() !== primaryTitle
                ? watch.promptSummary.trim()
                : !isGenericExternalWatchTitle(watch.title) && watch.title.trim() !== primaryTitle
                  ? watch.title.trim()
                  : null;
            return (
              <ClubWatchRow
                key={watch.id}
                id={watch.id}
                kind="external"
                title={primaryTitle}
                subtitle={subtitle}
                icon={<WatchClockIcon />}
                iconState="idle"
                sourceThread={sourceThread}
                expanded={expandedWatchId === watch.id}
                onToggle={() => setExpandedWatchId(expandedWatchId === watch.id ? null : watch.id)}
                busy={busyWatchIds.has(watch.id)}
                trailingEmpty={!upcomingTime}
                trailingContent={
                  upcomingTime ? (
                    <span className="club-profile-watch-time">{upcomingTime}</span>
                  ) : null
                }
                cancelAriaLabel={gt("Remove record “{title}” from list", { title: primaryTitle })}
                cancelTooltip={gt("Hide record (managed by {runtime})", { runtime: runtimeLabel })}
                onCancel={() =>
                  void runWatchAction(
                    watch.id,
                    () =>
                      dismissExternalTask({
                        environmentId: threadRef.environmentId,
                        input: { id: watch.id },
                      }),
                    gt("Could not remove record"),
                  )
                }
                expandedContent={
                  <>
                    {detailSummary ? (
                      <p className="club-profile-watch-note-body">{detailSummary}</p>
                    ) : null}
                    <div className="club-profile-watch-note-meta">
                      <span>{gt("Managed by {runtime}", { runtime: runtimeLabel })}</span>
                      {watch.lifetime === "session" ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{gt("Session only")}</span>
                        </>
                      ) : null}
                      {sourceThread ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <button
                            type="button"
                            className="club-profile-watch-link"
                            onClick={() =>
                              layout?.selectTask(
                                scopeThreadRef(sourceThread.environmentId, sourceThread.id),
                              )
                            }
                          >
                            {gt("Open source thread")}
                          </button>
                        </>
                      ) : null}
                    </div>
                  </>
                }
              />
            );
          })}
        </section>
      ) : null}
      <section
        className="club-profile-records-section"
        data-club-work-records=""
        aria-label={gt("Work history")}
      >
        {totalWatchCount > 0 ? (
          <h3 className="club-profile-section-label">{gt("Work history")}</h3>
        ) : null}
        {records.slice(0, count).map((record) =>
          record.kind === "task" ? (
            <ClubTaskWorkRecord
              key={record.task.id}
              task={record.task}
              participants={
                participantsByTask.get(
                  clubTaskParticipantKey(record.task.environmentId, record.task.id),
                ) ?? EMPTY_PARTICIPANTS
              }
            />
          ) : (
            <button
              key={record.messageId}
              type="button"
              data-club-direct-work-row={record.messageId}
              className="club-profile-work-row club-profile-direct-work"
              onClick={() => onRevealMessage(record.messageId)}
            >
              <span className="club-profile-record-icon text-muted-foreground">
                <ClubWorkRecordIcon name={record.icon} />
              </span>
              <Tooltip>
                <TooltipTrigger render={<strong className="min-w-0 text-sm font-medium" />}>
                  {record.title}
                </TooltipTrigger>
                <TooltipPopup side="top">{record.title}</TooltipPopup>
              </Tooltip>
              <ClubWorkTime startedAt={record.startedAt} completedAt={record.completedAt} />
            </button>
          ),
        )}
        {!records.length && !loadingMore ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">
            {totalWatchCount > 0 ? gt("No other work history") : gt("No work history yet")}
          </p>
        ) : null}
        {more ? (
          <Button variant="ghost" size="sm" disabled={loadingMore} onClick={showMore}>
            <T>Load more history</T>
          </Button>
        ) : null}
      </section>
      <details
        data-club-profile-trace-drawer=""
        className="group mt-auto border-t pt-3"
        onToggle={(event) => setTrace(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            className="size-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90"
            aria-hidden="true"
          />
          <span>
            <T>Run trace</T>
          </span>
        </summary>
        {trace ? <ClubAgentTrajectory threadRef={threadRef} /> : null}
      </details>
    </div>
  );
}

const labels: Record<string, string> = {
  user_message: msg("Input", { $context: "run trace item type" }),
  assistant_message: msg("Reply", { $context: "run trace item type" }),
  reasoning: msg("Thinking", { $context: "run trace item type" }),
  command_execution: msg("Command", { $context: "run trace item type" }),
  tool_call: msg("Tool", { $context: "run trace item type" }),
  file_change: msg("File", { $context: "run trace item type" }),
  plan: msg("Plan", { $context: "run trace item type" }),
  user_input_request: msg("Question", { $context: "run trace item type" }),
  approval_request: msg("Approval", { $context: "run trace item type" }),
  external_task_created: msg("Create task", { $context: "run trace item type" }),
  thread_created: msg("Create task", { $context: "run trace item type" }),
  compaction: msg("Compact context", { $context: "run trace item type" }),
};
function ClubAgentTrajectory({ threadRef }: { threadRef: ScopedThreadRef }) {
  const projection = useThreadProjection(threadRef)?.projection;
  const history = useThreadHistory(threadRef);
  const load = useAtomCommand(threadEnvironment.loadEarlierHistory);
  const resolve = useMessages();
  return (
    <div className="mt-3 space-y-2" data-club-profile-trace="">
      {history.hasMoreHistory ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={history.loading}
          onClick={() =>
            void load({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId },
            })
          }
        >
          <T>Load more trace</T>
        </Button>
      ) : null}
      {projection?.turnItems.map((item) => {
        const text =
          "text" in item && typeof item.text === "string"
            ? item.text
            : "input" in item && typeof item.input === "string"
              ? item.input
              : "";
        return (
          <details key={item.id} className="group rounded-lg bg-muted/30 p-2">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon
                className="size-3 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90"
                aria-hidden="true"
              />
              <time className="shrink-0 tabular-nums text-muted-foreground">
                {formatClubClock(DateTime.toEpochMillis(item.startedAt ?? item.updatedAt))}
              </time>
              <span className="min-w-0 truncate">
                {item.title ??
                  (labels[item.type]
                    ? resolve(labels[item.type]!)
                    : resolve(msg("Activity", { $context: "run trace item type" })))}
              </span>
            </summary>
            {text ? (
              <pre className="mt-2 whitespace-pre-wrap break-words text-xs">{text}</pre>
            ) : null}
          </details>
        );
      })}
      {!projection?.turnItems.length ? (
        <p className="text-sm text-muted-foreground">
          <T>No run trace yet</T>
        </p>
      ) : null}
    </div>
  );
}
