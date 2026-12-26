import { ClubWorkPill } from "./ClubWorkPill";
import {
  isRawSessionOpenFailureMessage,
  isSessionOpenFailure,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import { isCreatedThreadItem } from "@t3tools/contracts";
import { ClubConfirmationCard } from "../../club/ClubConfirmationCard";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { WorkLogDetails, WorkLogRow } from "./WorkLog";
import {
  getQuestionAnswerText,
  getQuestionTextPreview,
  hasQuestionAnswer,
} from "@t3tools/client-runtime/work-log/user-input";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Link } from "@tanstack/react-router";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import {
  resolveViewedImageAsset,
  resolveWorkEntryToolPresentation,
  toolGroupAction,
  workEntryViewedImagePath,
} from "@t3tools/client-runtime/work-log/presentation";
import { t3ToolResultIndicatesFailure } from "@t3tools/client-runtime/t3ToolSummary";
import {
  turnItemDetailRevision,
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import { claudeSkillInvocation } from "@t3tools/shared/toolActivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, use, useState, type KeyboardEvent } from "react";
import { tickTextContent } from "~/lib/tickTextContent";
import {
  activeRetryCountdownWindow,
  formatRetryCountdownNow,
  type ActiveRetryCountdown,
} from "./TimelineWorkGroupRows.logic";
import {
  workEntryDisplayIndicatesToolFailure,
  workEntrySignalsSevereFailure,
  workLogEntryIsToolLike,
} from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { workGroupImageGallery } from "./markdownImageGallery";
import { ChevronRightIcon, CircleAlertIcon, XIcon, RotateCcwIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { useAssetUrls } from "../../assets/assetUrls";
import { useThreadShell } from "../../state/entities";
import { useTurnItemDetail } from "../../state/queries";
import {
  threadReadTargetId,
  threadReadTargetTitle,
  workEntryDisplayLabel,
  workEntryReadOutput,
} from "./MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import type { MessageResolver } from "~/i18n/messages";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { sanitizeClubWorkLabel } from "@t3tools/shared/clubActivityLabel";
import { FetchedToolOutput, TurnItemDetailStatus, V2ItemInspector } from "./V2ItemInspector";
import { CreatedThreadRow, SubagentNotificationLink } from "./V2LifecycleRow";
import {
  TimelineRowCtx,
  TimelineRowActivityCtx,
  WorkGroupViewCtx,
  type TimelineRow,
  type TimelineWorkEntry,
} from "./timelineRowContext";
import { MESSAGE_HEADING_LEVEL, TimelineRowTimestamp } from "./TimelineRowParts";
import {
  failedToolIconClassName,
  toolIconAcceptsTint,
  ToolActivityIconView,
} from "./TimelineToolActivityIcon";
import {
  workToneIcon,
  workEntryRawCommand,
  buildToolCallExpandedBody,
  workEntryIconName,
  thoughtPreviewPlugins,
  THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
} from "./TimelineWorkEntryRow.logic";

export function RetryCountdownSuffix(props: {
  readonly activeRetry: ActiveRetryCountdown;
  readonly environmentId: EnvironmentId;
  readonly className?: string | undefined;
}) {
  return (
    <span
      ref={tickTextContent(
        (nowMs) =>
          formatRetryCountdownNow(
            props.activeRetry.updatedAtMs,
            props.activeRetry.retryDelayMs,
            props.environmentId,
            nowMs,
          ),
        true,
      )}
      className={cn("tabular-nums", props.className ?? "text-muted-foreground")}
    />
  );
}

export function useThreadReadTarget(entry: TimelineWorkEntry, environmentId: EnvironmentId) {
  const rawThreadId = threadReadTargetId(entry);
  const threadId = rawThreadId === null ? null : ThreadId.make(rawThreadId);
  const shell = useThreadShell(threadId ? scopeThreadRef(environmentId, threadId) : null);
  const title = threadReadTargetTitle(shell);
  return threadId && title ? { threadId, title } : null;
}

const THREAD_READ_STATUSES = ["inProgress", "completed", "failed", "declined", "stopped"] as const;
type ThreadReadStatus = (typeof THREAD_READ_STATUSES)[number];

// The label arrives resolved (or still English), so its status is found by resolving each one.
function threadReadStatus(
  label: string,
  entry: TimelineWorkEntry,
  resolve: MessageResolver,
): ThreadReadStatus | null {
  const payload = entry.structuredPayload;
  if (payload?.type !== "dynamic_tool") return null;
  if (t3ToolResultIndicatesFailure(payload.output)) return "failed";
  for (const resolver of [resolve, undefined]) {
    for (const status of THREAD_READ_STATUSES) {
      const presentation = resolveWorkEntryToolPresentation(
        { ...entry, toolLifecycleStatus: status },
        undefined,
        resolver,
      );
      if (presentation?.displayName === label) return status;
    }
  }
  return null;
}

export function threadReadLabel(
  label: string,
  entry: TimelineWorkEntry,
  target: ReturnType<typeof useThreadReadTarget>,
  resolve: MessageResolver,
) {
  const status = target && threadReadStatus(label, entry, resolve);
  if (!target || !status) return null;
  return {
    ...target,
    status,
    text: resolve(
      msg(
        "{status, select, inProgress {Reading thread “{title}”} completed {Read thread “{title}”} failed {Failed to read thread “{title}”} declined {Declined to read thread “{title}”} stopped {Stopped reading thread “{title}”} other {Reading thread “{title}”}}",
        { status, title: target.title },
      ),
    ),
  };
}

export function ThreadReadLabel({
  label,
  environmentId,
  linked,
}: {
  label: NonNullable<ReturnType<typeof threadReadLabel>>;
  environmentId: EnvironmentId;
  linked: boolean;
}) {
  const title = linked ? (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId, threadId: label.threadId }}
      className="min-w-0 truncate rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      onClick={stopRowToggle}
      onKeyDown={stopRowToggle}
    >
      {label.title}
    </Link>
  ) : (
    <span className="min-w-0 truncate">{label.title}</span>
  );
  return (
    <span className="flex min-w-0">
      {label.status === "completed" ? (
        <T>
          <span className="shrink-0">Read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "failed" ? (
        <T>
          <span className="shrink-0">Failed to read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "declined" ? (
        <T>
          <span className="shrink-0">Declined to read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "stopped" ? (
        <T>
          <span className="shrink-0">Stopped reading thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : (
        <T>
          <span className="shrink-0">Reading thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      )}
    </span>
  );
}

const toolCallExpandedBodyClassName =
  "max-h-64 cursor-text overflow-auto whitespace-pre-wrap break-words font-mono text-secondary-label text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text";

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

function ReasoningTraceEntry({
  entry,
  isClubMode,
  isStreaming,
}: {
  readonly entry: TimelineWorkEntry;
  readonly isClubMode: boolean;
  readonly isStreaming: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const projected = entry.projectedItem;
  const fetches =
    projected !== undefined &&
    projected.item.type === "reasoning" &&
    turnItemNeedsDetailFetch(projected.item);
  const detail = useTurnItemDetail(
    fetches && projected !== undefined
      ? {
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: projected.sourceThreadId,
          itemId: projected.sourceItemId,
          revision: turnItemDetailRevision(projected.item),
        }
      : null,
    ctx.turnItemSource?.detail,
  );
  const fetchedItem = detail.data?.item;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const text = fetchedReasoning !== null ? fetchedReasoning.text : (entry.detail ?? "");
  const pending = fetches && fetchedReasoning === null && detail.isPending;
  const unavailable = fetches && fetchedReasoning === null && detail.data?.item === null;
  const error = fetches && fetchedReasoning === null && !unavailable ? detail.error : null;
  return (
    <>
      {text ? (
        <ChatMarkdown
          className={
            isClubMode
              ? "text-muted-foreground [&_strong]:font-medium [&_strong]:text-foreground/75"
              : "text-foreground"
          }
          text={text}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          isStreaming={isStreaming}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onImageExpand={ctx.onImageExpand}
          lineBreaks
        />
      ) : null}
      {pending || error || unavailable ? (
        <TurnItemDetailStatus pending={pending} error={error} unavailable={unavailable} />
      ) : null}
    </>
  );
}

export function ReasoningTraceContent({ entries }: { entries: ReadonlyArray<TimelineWorkEntry> }) {
  const ctx = use(TimelineRowCtx);
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const isClubMode = ctx.clubPrimaryAgent !== undefined;
  const isStreaming = (entry: TimelineWorkEntry) =>
    isWorking && entry.runId === latestRunId && entry.toolLifecycleStatus === "inProgress";
  return (
    <WorkLogDetails
      followLive={entries.some(isStreaming)}
      className={isClubMode ? "ms-0 gap-1.5 px-1 py-0.5" : undefined}
    >
      {entries.map((entry) => (
        <ReasoningTraceEntry
          key={entry.id}
          entry={entry}
          isClubMode={isClubMode}
          isStreaming={isStreaming(entry)}
        />
      ))}
    </WorkLogDetails>
  );
}

type WorkEntryRowProps = {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  displayLabel?: string | undefined;
  hideViewedImage?: boolean | undefined;
  clubRunning?: boolean | undefined;
  expanded?: boolean | undefined;
  onToggleEntry?: ((collapsed: boolean) => void) | undefined;
  onContentReady?: (() => void) | undefined;
};

export const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: WorkEntryRowProps) {
  const ctx = use(TimelineRowCtx);
  const item = props.workEntry.projectedItem?.item;
  if (isCreatedThreadItem(item))
    return (
      <CreatedThreadRow
        item={item}
        environmentId={ctx.activeThreadEnvironmentId}
        resourceSummary={false}
        onOpenThread={ctx.onOpenThread}
      />
    );
  const childThreadId =
    item?.type === "notification" ? notificationChildThreadId(item.source) : undefined;
  if (item?.type !== "notification" || childThreadId === undefined) {
    return <WorkEntryLogRow {...props} />;
  }
  return (
    <SubagentNotificationLink
      parentRef={scopeThreadRef(ctx.activeThreadEnvironmentId, item.threadId)}
      childThreadId={childThreadId}
      taskIds={item.source.kind === "delegated_task" ? item.source.taskIds : undefined}
      outcome={item.outcome}
      createdAt={props.workEntry.createdAt}
      timestampFormat={ctx.timestampFormat}
      onOpenThread={ctx.onOpenThread}
      fallback={<WorkEntryLogRow {...props} />}
    />
  );
});

export function ViewedImagesTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "viewed-images" }>;
}) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  const [unavailable, setUnavailable] = useState<{
    readonly rowId: string;
    readonly paths: ReadonlySet<string>;
  }>(() => ({ rowId: row.id, paths: new Set() }));
  if (!threadRef) return null;
  const unavailablePaths = unavailable.rowId === row.id ? unavailable.paths : null;
  const setPathAvailability = (path: string, available: boolean) => {
    setUnavailable((current) => {
      const base = current.rowId === row.id ? current.paths : new Set<string>();
      const isCurrentlyUnavailable = base.has(path);
      if (available ? !isCurrentlyUnavailable : isCurrentlyUnavailable) return current;
      const next = new Set(base);
      if (available) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return { rowId: row.id, paths: next };
    });
  };
  const resolvedImages = row.paths.flatMap((path) => {
    const image = resolveViewedImageAsset(path, {
      threadId: threadRef.threadId,
      workspaceRoot,
    });
    return image ? [{ path, image }] : [];
  });
  if (resolvedImages.length === 0) return null;
  const visibleCount = resolvedImages.reduce(
    (count, { path }) => (unavailablePaths?.has(path) ? count : count + 1),
    0,
  );
  const maxHeightRem = visibleCount > 2 ? 6.5 : 8.5;
  return (
    <div
      className={
        visibleCount === 0
          ? "hidden"
          : "flex flex-nowrap items-center gap-2 overflow-x-auto px-0.5 pb-2"
      }
      data-image-gallery
    >
      {resolvedImages.map(({ path, image }) => {
        const isUnavailable = unavailablePaths?.has(path) ?? false;
        return (
          <div key={path} className={isUnavailable ? "hidden" : "shrink-0"}>
            <ChatMarkdownAssetImage
              environmentId={threadRef.environmentId}
              resource={image.resource}
              alt={image.alt}
              srcFragment={image.srcFragment}
              workspaceRoot={workspaceRoot}
              maxHeightRem={maxHeightRem}
              hideOnError
              onAvailabilityChange={(available) => setPathAvailability(path, available)}
              onImageExpand={onImageExpand}
            />
          </div>
        );
      })}
    </div>
  );
}

function WorkEntryLogRow(props: WorkEntryRowProps) {
  const { workEntry, workspaceRoot, displayLabel } = props;
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const { threadRef, onImageExpand, timestampFormat } = ctx;
  const { retryableWorkspacePreparationRunIds, onRetryWorkspacePreparation } = ctx;
  const threadTarget = useThreadReadTarget(workEntry, ctx.activeThreadEnvironmentId);
  const notifiedSubagentThreadId =
    workEntry.projectedItem?.item.type === "notification"
      ? notificationChildThreadId(workEntry.projectedItem.item.source)
      : undefined;
  const groupView = use(WorkGroupViewCtx);
  const isToolLike = workLogEntryIsToolLike(workEntry);
  const clubPill = ctx.compactClubWork && isToolLike;
  const expandedEntries =
    groupView?.state.expandedEntries ??
    (clubPill ? ctx.workGroupViewState.expandedEntries : undefined);
  const [localExpanded, setLocalExpanded] = useState(
    () => expandedEntries?.has(workEntry.id) ?? false,
  );
  const expanded = props.expanded ?? localExpanded;
  const onInitialOutputReady = () => {
    if (groupView) groupView.onContentReady?.(workEntry.id);
    else props.onContentReady?.();
  };
  const toggleExpanded = () => {
    const next = !expanded;
    if (groupView) {
      groupView.onToggleEntry(!next, workEntry.id);
    } else {
      props.onToggleEntry?.(!next);
    }
    if (next) expandedEntries?.add(workEntry.id);
    else expandedEntries?.delete(workEntry.id);
    if (props.expanded === undefined) setLocalExpanded(next);
  };
  const failureItem = workEntry.projectedItem?.item;
  const pendingApproval =
    failureItem?.type === "approval_request"
      ? ctx.pendingApprovals.get(failureItem.requestId)
      : undefined;
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;
  if (workEntry.questionAnswer && hasQuestionAnswer(workEntry.questionAnswer)) {
    return (
      <div
        data-work-entry-id={workEntry.id}
        data-v2-item-type={failureItem?.type}
        data-v2-item-visibility={workEntry.projectedItem?.visibility}
        className="py-1"
      >
        <QuestionAnswerHistory answer={workEntry.questionAnswer} item={failureItem} />
      </div>
    );
  }
  if (failureItem?.type === "error" && failureItem.status === "failed") {
    const sessionFailure = isSessionOpenFailure(failureItem);
    const failureMessage =
      sessionFailure && isRawSessionOpenFailureMessage(failureItem.failure.message)
        ? gt("Could not open the provider session. Reconnect and retry.")
        : failureItem.failure.message;
    const warning = failureItem.failure.class === "usage_limit";
    const resetAt = failureItem.failure.resetAt;
    // The reset time is the viewer's local time; naming the zone keeps it
    // unambiguous. Both read the zone now, since the device's can change.
    const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const resetTime = resetAt
      ? `${formatUpcomingTimestamp(resetAt, timestampFormat, undefined, timeZone, m)} (${timeZone})`
      : null;
    const label = warning
      ? resetTime
        ? gt("Usage limit reached. Retry after {resetTime}.", { resetTime })
        : gt("Usage limit reached.")
      : workEntry.label;
    const retryRunId =
      failureItem.runId !== null &&
      retryableWorkspacePreparationRunIds.has(failureItem.runId) &&
      (failureItem.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE ||
        sessionFailure)
        ? failureItem.runId
        : null;
    return (
      <WorkLogRow
        data-v2-item-type="error"
        data-v2-item-visibility={workEntry.projectedItem?.visibility}
        wrapLabel
        icon={
          <CircleAlertIcon
            className={cn("size-4", warning ? "text-warning" : "text-destructive")}
          />
        }
        label={
          <span
            className={cn("text-sm font-medium", warning ? "text-warning" : "text-destructive")}
          >
            {label}
          </span>
        }
        trailing={
          <TimelineRowTimestamp
            createdAt={workEntry.createdAt}
            timestampFormat={timestampFormat}
            alwaysVisible
          />
        }
      >
        {!warning ? (
          <p className="ms-7 whitespace-pre-wrap break-words py-1 text-sm leading-relaxed text-foreground/80">
            {failureMessage}
          </p>
        ) : null}
        {retryRunId !== null && onRetryWorkspacePreparation ? (
          <div className="ms-7 pb-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onRetryWorkspacePreparation(retryRunId)}
            >
              <RotateCcwIcon aria-hidden />
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
      </WorkLogRow>
    );
  }
  const iconConfig = workToneIcon(workEntry.tone);
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  const showFailedIndicator =
    !showWarningIndicator && workEntryDisplayIndicatesToolFailure(workEntry);
  const showDestructiveRowStyle =
    !showWarningIndicator &&
    showFailedIndicator &&
    (workEntrySignalsSevereFailure(workEntry) || !isToolLike);
  const entryIconName =
    showWarningIndicator || showDestructiveRowStyle ? "circle-alert" : workEntryIconName(workEntry);
  const entryToolIcon =
    showWarningIndicator || showDestructiveRowStyle
      ? undefined
      : (workEntry.toolIcon ?? workEntry.toolSource?.icon);
  const isReasoning = workEntry.itemType === "reasoning";
  const questionHeading = workEntry.questionAnswer
    ? getQuestionTextPreview(workEntry.questionAnswer)
    : "";
  const rawPreviewText =
    isReasoning && expanded
      ? workEntry.toolLifecycleStatus === "inProgress"
        ? gt("Thinking")
        : gt("Thought")
      : questionHeading || (displayLabel ?? workEntryDisplayLabel(workEntry, workspaceRoot, m));
  const previewText = ctx.compactClubWork ? sanitizeClubWorkLabel(rawPreviewText) : rawPreviewText;
  const viewedImagePath = workEntryViewedImagePath(workEntry);
  const payload = workEntry.structuredPayload;
  const skill =
    payload?.type === "dynamic_tool"
      ? claudeSkillInvocation(payload.toolName, payload.input)
      : undefined;
  const plainOutput =
    toolGroupAction(workEntry) === "read"
      ? workEntryReadOutput(workEntry, workspaceRoot)
      : skill
        ? (skill.args ?? null)
        : undefined;
  const viewedImage =
    viewedImagePath && threadRef
      ? resolveViewedImageAsset(viewedImagePath, {
          threadId: threadRef.threadId,
          workspaceRoot,
        })
      : null;
  const groupViewedImages = groupView?.viewedImages;
  // Images in this entry's expanded body page through the group's viewed images, like its strip.
  const expandImage =
    viewedImage && groupViewedImages
      ? (preview: ExpandedImagePreview) =>
          onImageExpand(workGroupImageGallery(groupViewedImages, viewedImagePath, preview))
      : onImageExpand;
  const canExpand =
    previewText.trim().length > 0 ||
    (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) ||
    Boolean(
      workEntryRawCommand(workEntry) ||
      workEntry.command?.trim() ||
      workEntry.detail?.trim() ||
      workEntry.changedFiles?.length ||
      viewedImage,
    );
  const expandedBody =
    expanded && !isReasoning
      ? plainOutput !== undefined
        ? plainOutput
        : buildToolCallExpandedBody(
            workEntry,
            workspaceRoot,
            previewText,
            viewedImage ? viewedImagePath : null,
            m,
          )
      : null;
  const plainOutputFetches =
    plainOutput !== undefined &&
    workEntry.projectedItem !== undefined &&
    turnItemNeedsDetailFetch(workEntry.projectedItem.item);
  const canExpandProjectedItem =
    plainOutput !== undefined
      ? Boolean(plainOutput || viewedImage || workEntry.questionAnswer || plainOutputFetches)
      : workEntry.projectedItem === undefined
        ? canExpand
        : isReasoning
          ? Boolean(
              workEntry.detail?.trim() ||
              (workEntry.projectedItem.item.type === "reasoning" &&
                workEntry.projectedItem.item.textOmitted === true),
            )
          : Boolean(
              viewedImage ||
              workEntry.questionAnswer ||
              turnItemHasDetail(workEntry.projectedItem.item),
            );
  const iconWrapperClass = cn(
    "flex size-4 items-center justify-center",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-destructive"
        : showFailedIndicator
          ? failedToolIconClassName
          : workEntry.tone === "tool"
            ? "text-icon-muted"
            : iconConfig.className,
  );
  const headingClass = showWarningIndicator
    ? "font-medium text-warning"
    : showDestructiveRowStyle
      ? "font-medium text-destructive"
      : workEntry.itemType === "system_notice"
        ? "text-muted-foreground"
        : isToolLike
          ? "text-secondary-label"
          : "text-foreground/80";
  const threadLabel = isReasoning ? null : threadReadLabel(previewText, workEntry, threadTarget, m);
  const accessiblePreview = threadLabel?.text ?? previewText;
  const accessibleDisplayText = showFailedIndicator
    ? gt("{label}, tool call failed", { label: accessiblePreview })
    : accessiblePreview;
  const rowToggleProps = canExpandProjectedItem
    ? {
        role: "button" as const,
        tabIndex: 0 as const,
        "aria-label": accessibleDisplayText,
        "aria-expanded": expanded,
        onClick: toggleExpanded,
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            toggleExpanded();
          }
        },
      }
    : {};

  const activeRetry = activeRetryCountdownWindow(failureItem);

  const basePreviewLabelNode =
    isReasoning && !expanded ? (
      <ChatMarkdown
        inline
        text={(workEntry.detail ?? previewText).slice(0, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH)}
        cwd={ctx.markdownCwd}
        parseRawHtml={false}
        extraRemarkPlugins={
          workEntry.toolLifecycleStatus === "inProgress"
            ? thoughtPreviewPlugins(gt("Thinking"))
            : thoughtPreviewPlugins(gt("Thought"))
        }
      />
    ) : threadLabel ? (
      <ThreadReadLabel label={threadLabel} environmentId={ctx.activeThreadEnvironmentId} linked />
    ) : /^https?:\/\/\S+$/i.test(previewText) ? (
      <MiddleTruncate value={previewText} kind="url" className="w-full" />
    ) : !/\s/.test(previewText) &&
      (/[\\/]/.test(previewText) || /\.[a-z0-9]{1,8}(?::\d+(?::\d+)?)?$/i.test(previewText)) ? (
      <MiddleTruncate
        value={previewText}
        kind={/[\\/]/.test(previewText) ? "path" : "filename"}
        className="w-full"
      />
    ) : (
      previewText
    );
  const previewLabelNode = activeRetry ? (
    <>
      {basePreviewLabelNode}
      <RetryCountdownSuffix
        activeRetry={activeRetry}
        environmentId={ctx.activeThreadEnvironmentId}
      />
    </>
  ) : (
    basePreviewLabelNode
  );
  const expandedDetailBody =
    expanded &&
    !isReasoning &&
    !workEntry.questionAnswer &&
    canExpandProjectedItem &&
    (expandedBody ||
      plainOutputFetches ||
      (workEntry.projectedItem && plainOutput === undefined)) ? (
      workEntry.projectedItem && plainOutput === undefined ? (
        <V2ItemInspector
          onInitialOutputReady={onInitialOutputReady}
          projectedItem={workEntry.projectedItem}
          environmentId={ctx.activeThreadEnvironmentId}
          cwd={ctx.markdownCwd}
          workspaceRoot={workspaceRoot}
          onOpenToolDiff={ctx.onOpenToolDiff}
          onImageExpand={expandImage}
          source={ctx.turnItemSource}
        />
      ) : (
        <>
          {expandedBody ? (
            <pre className={toolCallExpandedBodyClassName}>{expandedBody}</pre>
          ) : null}
          {plainOutputFetches && workEntry.projectedItem ? (
            <FetchedToolOutput
              onInitialOutputReady={onInitialOutputReady}
              projectedItem={workEntry.projectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              onImageExpand={expandImage}
              source={ctx.turnItemSource}
            />
          ) : null}
        </>
      )
    ) : null;

  const expandedImage =
    expanded && viewedImage && threadRef && !props.hideViewedImage ? (
      <ChatMarkdownAssetImage
        environmentId={threadRef.environmentId}
        resource={viewedImage.resource}
        alt={viewedImage.alt}
        srcFragment={viewedImage.srcFragment}
        workspaceRoot={workspaceRoot}
        maxHeightRem={16}
        onImageExpand={expandImage}
      />
    ) : null;
  const expandedReasoning =
    expanded && isReasoning ? <ReasoningTraceContent entries={[workEntry]} /> : null;

  if (clubPill && !showDestructiveRowStyle && !notifiedSubagentThreadId) {
    return (
      <div
        data-work-entry-id={workEntry.id}
        data-v2-item-type={workEntry.projectedItem?.item.type}
        data-v2-item-visibility={workEntry.projectedItem?.visibility}
        data-club-tool-pill="single"
      >
        <ClubWorkPill
          label={previewLabelNode}
          labelIsInteractive={threadLabel !== null}
          accessibilityLabel={accessibleDisplayText}
          expanded={canExpandProjectedItem ? expanded : undefined}
          onClick={canExpandProjectedItem ? toggleExpanded : undefined}
          tone={
            showWarningIndicator
              ? "warning"
              : showFailedIndicator
                ? "error"
                : props.clubRunning
                  ? "working"
                  : undefined
          }
          icon={
            <ToolActivityIconView
              icon={entryToolIcon}
              fallbackName={entryIconName}
              className={cn(
                "size-3.5 shrink-0 stroke-2",
                showWarningIndicator
                  ? "text-warning"
                  : showFailedIndicator
                    ? "club-tool-pill-error-icon"
                    : "text-icon-muted",
              )}
              muted
            />
          }
          trailing={
            showFailedIndicator && !toolIconAcceptsTint(entryToolIcon) ? (
              <XIcon aria-hidden className="size-3 shrink-0 club-tool-pill-error-icon" />
            ) : null
          }
        />
        {expandedImage || expandedReasoning || expandedDetailBody ? (
          <div className="mt-1.5 rounded-xl border border-border/70 bg-card/70 px-2.5 py-2">
            {expandedImage}
            {expandedReasoning}
            {expandedDetailBody}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <WorkLogRow
      data-work-entry-id={workEntry.id}
      data-v2-item-type={workEntry.projectedItem?.item.type}
      data-v2-item-visibility={workEntry.projectedItem?.visibility}
      {...rowToggleProps}
      icon={
        <span
          className={iconWrapperClass}
          role={showFailedIndicator ? "img" : undefined}
          aria-label={showFailedIndicator ? gt("Tool call failed") : undefined}
        >
          <ToolActivityIconView
            icon={entryToolIcon}
            fallbackName={entryIconName}
            className="block size-4 shrink-0 stroke-2"
            muted
          />
        </span>
      }
      label={
        <div className="min-w-0 flex-1 overflow-hidden">
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span className={cn("min-w-0 flex-1 truncate", headingClass)}>{previewLabelNode}</span>
          </p>
        </div>
      }
      trailing={
        <>
          {notifiedSubagentThreadId ? (
            <InlineButton
              aria-label={gt("Open subagent thread")}
              onClick={(event) => {
                event.stopPropagation();
                ctx.onOpenThread(notifiedSubagentThreadId);
              }}
              onKeyDown={stopRowToggle}
            >
              <T>Open subagent</T>
            </InlineButton>
          ) : null}
          {showFailedIndicator &&
          !showDestructiveRowStyle &&
          !toolIconAcceptsTint(entryToolIcon) ? (
            <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
          ) : null}
          {canExpandProjectedItem ? (
            <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
              <ChevronRightIcon
                className={cn(
                  "size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200",
                  expanded && "rotate-90",
                )}
              />
            </span>
          ) : null}
          <TimelineRowTimestamp
            createdAt={workEntry.createdAt}
            timestampFormat={timestampFormat}
            clockOnly
          />
        </>
      }
    >
      {expandedImage ? <WorkLogDetails kind="media">{expandedImage}</WorkLogDetails> : null}
      {expanded && workEntry.questionAnswer ? (
        <QuestionAnswerHistory answer={workEntry.questionAnswer} item={failureItem} />
      ) : null}
      {expandedReasoning}
      {expandedDetailBody ? (
        <WorkLogDetails kind="panel">{expandedDetailBody}</WorkLogDetails>
      ) : null}
    </WorkLogRow>
  );
}

function QuestionAnswerHistory({
  answer,
  item,
}: {
  answer: import("@t3tools/contracts").UserInputAttachmentAnswerPayload;
  item: NonNullable<TimelineWorkEntry["projectedItem"]>["item"] | undefined;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const attachments = Object.values(answer.attachmentsByQuestionId).flat();
  const resources = attachments.map((attachment) => ({
    _tag: "attachment" as const,
    attachmentId: attachment.id,
  }));
  const urls = useAssetUrls(activeThreadEnvironmentId, resources);
  return (
    <ClubConfirmationCard
      answers={[
        ...new Set([
          ...Object.keys(answer.questionTextById ?? {}),
          ...Object.keys(answer.answers),
          ...Object.keys(answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const question =
          item?.type === "user_input_request"
            ? item.questions.find((question) => question.id === questionId)
            : undefined;
        const questionAttachments = answer.attachmentsByQuestionId[questionId] ?? [];
        return {
          id: questionId,
          title: question?.header,
          question: answer.questionTextById?.[questionId] ?? question?.question,
          text: getQuestionAnswerText(answer.answers[questionId]),
          attachments:
            questionAttachments.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {questionAttachments.map((attachment) => {
                  const url = urls[attachments.indexOf(attachment)];
                  return (
                    <a
                      key={attachment.id}
                      href={url ?? undefined}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sm underline"
                    >
                      {attachment.type === "image" && url ? (
                        <img
                          src={url}
                          alt={attachment.name}
                          className="h-20 max-w-32 rounded object-contain"
                        />
                      ) : (
                        <MiddleTruncate value={attachment.name} kind="filename" />
                      )}
                    </a>
                  );
                })}
              </div>
            ) : undefined,
        };
      })}
    />
  );
}
