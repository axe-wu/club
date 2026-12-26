import { useAtomValue } from "@effect/atom-react";
import {
  clubDeliverableFollowUpInput,
  clubDeliverablePromptInput,
  formatClubCompactTokens,
  latestReadyCheckpointTurnCount,
  selectClubThreadDeliverables,
  type ClubDeliverableAction,
  type ClubDeliverableAttachmentItem,
  type ClubDeliverableLocalDiff,
  type ClubDeliverablePrStats,
  type ClubDeliverableRemainingIssue,
  type ClubDeliverableStatusTone,
  type ClubDeliverableTokenStats,
} from "@t3tools/client-runtime/club-deliverables";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type IssueRef,
  type PullRequestRef,
  type ScopedThreadRef,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { formatClubDurationMs } from "@t3tools/shared/clubDisplayTime";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  PlusIcon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { HtmlRenderFrame } from "../components/chat/HtmlRenderFrame";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { IssueDetailPanel } from "../components/issue/IssueDetailPanel";
import { openLinkPullRequestDialog } from "../components/pullRequest/LinkPullRequestDialog";
import { PullRequestDetailPanel } from "../components/pullRequest/PullRequestDetailPanel";
import { PULL_REQUEST_STATE_PRESENTATION } from "../components/pullRequest/pullRequestIcons";
import { PullRequestDiffStat } from "../components/pullRequest/pullRequestPresentation";
import { ThreadPullRequestsPanel } from "../components/pullRequest/ThreadPullRequestsPanel";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { m } from "../i18n/messages";
import { isEditableFocused } from "../lib/editableFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { cn, newMessageId, newThreadId } from "../lib/utils";
import { useProject, useThreadProjection, waitForThreadShell } from "../state/entities";
import { useCheckpointDiff } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { vcsEnvironment } from "../state/vcs";
import {
  type PreviewMiniPlayerDeliverable,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import { type ClubTaskPendingDeliverable, pendingClubTaskDeliverable } from "./clubTaskTabStore";
import { ClubDeliverableAnnotator } from "./ClubDeliverableAnnotator";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { deliverableAnnotationPage } from "./deliverableAnnotations";
import { useClubTaskShell } from "./useClubArchivedTasks";
import { useClubUntrackedDirectoryFiles } from "./useClubUntrackedDirectoryFiles";

const DiffPanel = lazy(() => import("../components/DiffPanel"));
const FileBrowserPanel = lazy(() => import("../components/files/FileBrowserPanel"));
const FilePreviewPanel = lazy(() => import("../components/files/FilePreviewPanel"));

type DeliverableSubView =
  | { readonly kind: "overview" }
  | { readonly kind: "pr"; readonly reference: PullRequestRef }
  | { readonly kind: "issue"; readonly reference: IssueRef; readonly title: string }
  | { readonly kind: "diff" }
  | { readonly kind: "html"; readonly htmlRender: HtmlRenderReference }
  | { readonly kind: "plan"; readonly title: string; readonly markdown: string }
  | { readonly kind: "attachment"; readonly attachment: ChatAttachment }
  | {
      readonly kind: "workspace-file";
      readonly relativePath: string;
      readonly fromFiles?: boolean | undefined;
    }
  | { readonly kind: "files" };

function shortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    editableFocus: isEditableFocused(document.activeElement),
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

function pullRequestRefOf(link: ThreadPullRequestLink, projectId: string): PullRequestRef {
  return {
    projectId: projectId as PullRequestRef["projectId"],
    host: link.host,
    repository: link.repository,
    number: link.number,
  };
}

function issueRefOf(link: ThreadIssueLink, projectId: string): IssueRef {
  return {
    projectId: projectId as IssueRef["projectId"],
    tracker: link.tracker,
    host: link.host,
    scope: link.scope,
    key: link.key,
  };
}

function toneTextClass(tone: ClubDeliverableStatusTone): string {
  switch (tone) {
    case "ok":
      return "text-emerald-600 dark:text-emerald-400";
    case "fail":
      return "text-destructive";
    case "warn":
      return "text-amber-600 dark:text-amber-400";
    default:
      return "text-muted-foreground";
  }
}

function issueDotClass(severity: ClubDeliverableRemainingIssue["severity"]): string {
  switch (severity) {
    case "fail":
      return "bg-destructive";
    case "warn":
      return "bg-amber-500";
    default:
      return "bg-muted-foreground/60";
  }
}

function deliverableSubView(deliverable: ClubTaskPendingDeliverable | null): DeliverableSubView {
  switch (deliverable?.type) {
    case "diff":
      return { kind: "diff" };
    case "html-render":
      return { kind: "html", htmlRender: deliverable.htmlRender };
    case "attachment":
      return { kind: "attachment", attachment: deliverable.attachment };
    case "workspace-file":
      return { kind: "workspace-file", relativePath: deliverable.relativePath };
    default:
      return { kind: "overview" };
  }
}

function workspaceFileSurface(relativePath: string): "html" | "image" | null {
  const kind = filePreviewKind({ name: relativePath });
  return kind === "html" ? "html" : kind === "image" ? "image" : null;
}

export function ClubDeliverablesSubViewHeader({
  title,
  backLabel,
  onBack,
  actions,
}: {
  readonly title: string;
  readonly backLabel?: string;
  readonly onBack: () => void;
  readonly actions?: ReactNode;
}) {
  const gt = useGT();
  // The task toolbar's tabs already say "Deliverables"; this row only steps back to the list.
  return (
    <div className="flex min-h-10 shrink-0 items-center gap-1 border-b border-border/70 px-2 py-1.5">
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={backLabel ?? gt("All deliverables")}
        onClick={onBack}
      >
        <ArrowLeftIcon className="size-3.5" />
      </Button>
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{title}</span>
      {actions}
    </div>
  );
}

export function ClubDeliverablesPanel({
  threadRef,
  onOpenConversation,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenConversation: () => void;
}) {
  const resolveMessage = useMessages();
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const task = useClubTaskShell(threadRef);
  const threadProjection = useThreadProjection(threadRef);
  const project = useProject(
    task ? scopeProjectRef(threadRef.environmentId, task.projectId) : null,
  );
  const cwd = task?.worktreePath ?? project?.workspaceRoot ?? null;
  const gitStatusQuery = useEnvironmentQuery(
    cwd
      ? vcsEnvironment.status({
          environmentId: threadRef.environmentId,
          input: { cwd },
        })
      : null,
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: true });
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: true });

  const [subView, setSubView] = useState<DeliverableSubView>(() =>
    deliverableSubView(pendingClubTaskDeliverable(threadRef)),
  );
  const [convertedIds, setConvertedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  const untrackedDirectoryFiles = useClubUntrackedDirectoryFiles(
    threadRef.environmentId,
    cwd,
    gitStatusQuery.data ?? null,
  );
  const latestCheckpointTurnCount =
    (task?.source.pullRequests?.length ?? 0) === 0
      ? latestReadyCheckpointTurnCount(threadProjection?.projection.checkpoints)
      : null;
  const fullThreadDiffQuery = useCheckpointDiff(
    {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      fromTurnCount: latestCheckpointTurnCount === null ? null : 0,
      toTurnCount: latestCheckpointTurnCount,
      ignoreWhitespace: false,
      statsOnly: true,
    },
    { enabled: latestCheckpointTurnCount !== null },
  );

  const view = selectClubThreadDeliverables(
    {
      thread: task?.source ?? null,
      projection: threadProjection?.projection ?? null,
      gitStatus: gitStatusQuery.data ?? null,
      fullThreadDiffStats: fullThreadDiffQuery.data?.stats ?? null,
      untrackedDirectoryFiles,
    },
    resolveMessage,
  );

  const runAction = async (actionId: string, action: ClubDeliverableAction) => {
    if (action.type === "go-chat") {
      onOpenConversation();
      return;
    }
    if (action.type === "open-pr") {
      if (!task) return;
      setSubView({ kind: "pr", reference: pullRequestRefOf(action.pullRequest, task.projectId) });
      return;
    }
    if (action.type === "open-issue") {
      if (!task) return;
      setSubView({
        kind: "issue",
        reference: issueRefOf(action.issue, task.projectId),
        title: `${action.issue.displayKey} ${action.issue.title}`,
      });
      return;
    }
    if (action.type === "open-diff") {
      setSubView({ kind: "diff" });
      return;
    }
    if (!task || !canOperate || busyActionId !== null) return;

    if (action.type === "send-prompt") {
      setBusyActionId(actionId);
      try {
        const result = await startTurn({
          environmentId: threadRef.environmentId,
          input: clubDeliverablePromptInput(
            task,
            threadRef.threadId,
            newMessageId(),
            action.prompt,
          ),
        });
        if (result._tag === "Success") {
          toastManager.add({ type: "success", title: m(msg("Sent to the Agent")) });
          onOpenConversation();
        }
      } finally {
        setBusyActionId(null);
      }
      return;
    }

    if (action.type === "create-task") {
      setBusyActionId(actionId);
      try {
        const nextThreadId = newThreadId();
        const created = await createThread({
          environmentId: task.environmentId,
          // Keep the stored title used by the web client.
          input: clubDeliverableFollowUpInput(task, nextThreadId, action.title || "遗留事项"),
        });
        if (created._tag !== "Success") return;
        await startTurn({
          environmentId: task.environmentId,
          input: clubDeliverablePromptInput(task, nextThreadId, newMessageId(), action.prompt),
        });
        setConvertedIds((prev) => new Set(prev).add(actionId));
        toastManager.add({
          type: "success",
          title: m(msg("Turned into a new task “{title}”", { title: action.title })),
        });
        const nextRef = scopeThreadRef(task.environmentId, nextThreadId);
        if (await waitForThreadShell(nextRef)) {
          layout?.selectTask(nextRef);
        }
      } finally {
        setBusyActionId(null);
      }
    }
  };

  // Pages and images float over the conversation, so edits can be marked up while the Agent works.
  const floatDeliverable = (deliverable: PreviewMiniPlayerDeliverable) => {
    usePreviewMiniPlayerStore.getState().open(threadRef, { kind: "deliverable", deliverable });
    onOpenConversation();
  };

  const openAttachmentItem = (item: ClubDeliverableAttachmentItem) => {
    switch (item.kind) {
      case "issue":
        if (task) {
          setSubView({
            kind: "issue",
            reference: issueRefOf(item.issue, task.projectId),
            title: `${item.issue.displayKey} ${item.issue.title}`,
          });
        }
        return;
      case "diff":
        setSubView({ kind: "diff" });
        return;
      case "html":
        floatDeliverable({ type: "html-render", htmlRender: item.htmlRender });
        return;
      case "plan":
        setSubView({ kind: "plan", title: item.title, markdown: item.markdown });
        return;
      case "attachment":
        if (filePreviewKind(item.attachment) === "image") {
          floatDeliverable({ type: "attachment", attachment: item.attachment });
          return;
        }
        setSubView({ kind: "attachment", attachment: item.attachment });
        return;
      case "workspace-file":
        if (cwd && workspaceFileSurface(item.relativePath)) {
          floatDeliverable({ type: "workspace-file", cwd, relativePath: item.relativePath });
          return;
        }
        setSubView({ kind: "workspace-file", relativePath: item.relativePath });
        return;
    }
  };

  if (subView.kind === "pr") {
    return (
      <PullRequestDetailPanel
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        reference={subView.reference}
        context="thread"
        composerDraftTarget={threadRef}
        shortcutsEnabled
        getShortcutContext={shortcutContext}
        onBack={() => setSubView({ kind: "overview" })}
        onSelectPullRequest={(reference) => setSubView({ kind: "pr", reference })}
        onComposerHandoff={onOpenConversation}
      />
    );
  }

  if (subView.kind === "issue") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverablesSubViewHeader
          title={subView.title}
          onBack={() => setSubView({ kind: "overview" })}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          <IssueDetailPanel
            environmentId={threadRef.environmentId}
            reference={subView.reference}
            threadRef={threadRef}
            onSelectPullRequest={(reference) => setSubView({ kind: "pr", reference })}
          />
        </div>
      </div>
    );
  }

  if (subView.kind === "diff") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverablesSubViewHeader
          title={gt("Workspace changes")}
          onBack={() => setSubView({ kind: "overview" })}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          <Suspense
            fallback={
              <div className="p-4 text-xs text-muted-foreground">
                <T>Loading changes…</T>
              </div>
            }
          >
            <DiffPanel
              mode="embedded"
              threadRef={threadRef}
              composerDraftTarget={threadRef}
              workspaceMutationId={null}
              visible
            />
          </Suspense>
        </div>
      </div>
    );
  }

  if (subView.kind === "html") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverableAnnotator
          threadRef={threadRef}
          page={deliverableAnnotationPage({ cwd, name: subView.htmlRender.title })}
          surface="html"
          canOperate={canOperate}
          onOpenConversation={onOpenConversation}
          renderHeader={(action) => (
            <ClubDeliverablesSubViewHeader
              title={subView.htmlRender.title}
              onBack={() => setSubView({ kind: "overview" })}
              actions={action}
            />
          )}
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <HtmlRenderFrame
              environmentId={threadRef.environmentId}
              htmlRender={subView.htmlRender}
              threadRef={threadRef}
            />
          </div>
        </ClubDeliverableAnnotator>
      </div>
    );
  }

  if (subView.kind === "plan") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverablesSubViewHeader
          title={subView.title}
          onBack={() => setSubView({ kind: "overview" })}
        />
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <ChatMarkdown text={subView.markdown} cwd={cwd ?? undefined} />
        </div>
      </div>
    );
  }

  if (subView.kind === "attachment") {
    const preview = (
      <AttachmentFilePreview
        name={subView.attachment.name}
        mimeType={subView.attachment.mimeType}
        sizeBytes={subView.attachment.sizeBytes}
        asset={{
          environmentId: threadRef.environmentId,
          attachmentId: subView.attachment.id,
        }}
        threadRef={threadRef}
      />
    );
    const header = (action?: ReactNode) => (
      <ClubDeliverablesSubViewHeader
        title={subView.attachment.name}
        onBack={() => setSubView({ kind: "overview" })}
        actions={action}
      />
    );
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {filePreviewKind(subView.attachment) === "image" ? (
          <ClubDeliverableAnnotator
            threadRef={threadRef}
            page={deliverableAnnotationPage({ cwd, name: subView.attachment.name })}
            surface="image"
            canOperate={canOperate}
            onOpenConversation={onOpenConversation}
            renderHeader={header}
          >
            {preview}
          </ClubDeliverableAnnotator>
        ) : (
          <>
            {header()}
            <div className="flex min-h-0 flex-1 flex-col">{preview}</div>
          </>
        )}
      </div>
    );
  }

  if (subView.kind === "workspace-file" && cwd) {
    const surface = workspaceFileSurface(subView.relativePath);
    const preview = (
      <Suspense
        fallback={
          <div className="p-4 text-xs text-muted-foreground">
            <T>Loading file…</T>
          </div>
        }
      >
        <FilePreviewPanel
          environmentId={threadRef.environmentId}
          cwd={cwd}
          projectName={project?.title ?? gt("Workspace")}
          projectId={task?.projectId}
          relativePath={subView.relativePath}
          threadRef={threadRef}
          composerDraftTarget={threadRef}
          keybindings={serverConfig?.keybindings ?? []}
          availableEditors={serverConfig?.availableEditors ?? []}
          openInShortcutEnabled={false}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={(relativePath) =>
            setSubView({ kind: "workspace-file", relativePath, fromFiles: subView.fromFiles })
          }
          onNavigateFolder={() => setSubView({ kind: "files" })}
          folderTrail={undefined}
          onPendingChange={() => {}}
          selectedFilePending={false}
          workspaceMutationId={null}
        />
      </Suspense>
    );
    const header = (action?: ReactNode) => (
      <ClubDeliverablesSubViewHeader
        title={subView.relativePath}
        onBack={() => setSubView(subView.fromFiles ? { kind: "files" } : { kind: "overview" })}
        actions={action}
      />
    );
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {surface ? (
          <ClubDeliverableAnnotator
            threadRef={threadRef}
            page={deliverableAnnotationPage({
              cwd,
              relativePath: subView.relativePath,
              name: subView.relativePath.split("/").pop() ?? subView.relativePath,
            })}
            surface={surface}
            canOperate={canOperate}
            onOpenConversation={onOpenConversation}
            renderHeader={header}
          >
            {preview}
          </ClubDeliverableAnnotator>
        ) : (
          <>
            {header()}
            <div className="flex min-h-0 flex-1 flex-col">{preview}</div>
          </>
        )}
      </div>
    );
  }

  if (subView.kind === "files" && cwd) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ClubDeliverablesSubViewHeader
          title={gt("All workspace files")}
          onBack={() => setSubView({ kind: "overview" })}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          <Suspense
            fallback={
              <div className="p-4 text-xs text-muted-foreground">
                <T>Loading file tree…</T>
              </div>
            }
          >
            <FileBrowserPanel
              environmentId={threadRef.environmentId}
              cwd={cwd}
              projectName={project?.title ?? gt("Workspace")}
              selectedPath={null}
              selectedPathRevealId={0}
              onOpenFile={(relativePath) =>
                setSubView({ kind: "workspace-file", relativePath, fromFiles: true })
              }
              workspaceMutationId={null}
            />
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <ClubDeliverablesOverview
      prStats={view.prStats}
      localDiff={view.localDiff}
      tokenStats={view.tokenStats}
      pullRequestsSection={
        view.pullRequests.length > 0 ? (
          <div className="overflow-hidden rounded-xl border border-border/70 bg-card/50">
            <ThreadPullRequestsPanel
              threadRef={threadRef}
              embedded
              onOpenPullRequest={(reference) => setSubView({ kind: "pr", reference })}
            />
          </div>
        ) : null
      }
      pullRequestCount={view.pullRequests.length}
      attachments={view.attachments}
      remainingIssues={view.remainingIssues}
      empty={view.empty}
      emptyMessage={view.emptyMessage}
      busyActionId={busyActionId}
      convertedIds={convertedIds}
      isActionDisabled={(action) =>
        !canOperate && (action.type === "send-prompt" || action.type === "create-task")
      }
      onAction={(id, action) => void runAction(id, action)}
      onOpenAttachment={openAttachmentItem}
      footer={
        <>
          {cwd ? (
            <button
              type="button"
              onClick={() => setSubView({ kind: "files" })}
              className="flex w-[calc(100%+16px)] -mx-2 items-center justify-between rounded-lg px-2 py-2 text-xs text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground"
            >
              <span>
                <T>All workspace files</T>
              </span>
              <ChevronRightIcon className="size-3.5" />
            </button>
          ) : null}
          {view.pullRequests.length === 0 && gitStatusQuery.data?.isRepo === true ? (
            <button
              type="button"
              onClick={() => openLinkPullRequestDialog(threadRef)}
              className="flex w-[calc(100%+16px)] -mx-2 items-center justify-between rounded-lg px-2 py-2 text-xs text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground"
            >
              <span className="inline-flex items-center gap-1.5">
                <PlusIcon className="size-3.5" />
                <T>Link pull request</T>
              </span>
              <ChevronRightIcon className="size-3.5" />
            </button>
          ) : null}
        </>
      }
    />
  );
}

interface DeliverablesAttachmentRow {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly subtitle: string;
  readonly rightText: string;
  readonly rightTone: ClubDeliverableStatusTone;
}

function ClubDeliverablesStatsBar({
  prStats,
  localDiff,
  tokenStats,
  attachmentCount,
}: {
  readonly prStats: ClubDeliverablePrStats | null;
  readonly localDiff: ClubDeliverableLocalDiff | null;
  readonly tokenStats: ClubDeliverableTokenStats | null;
  readonly attachmentCount: number;
}) {
  const gt = useGT();
  const [tokenExpanded, setTokenExpanded] = useState(false);

  const OpenIcon = PULL_REQUEST_STATE_PRESENTATION.open.Icon;
  const MergedIcon = PULL_REQUEST_STATE_PRESENTATION.merged.Icon;
  const DraftIcon = PULL_REQUEST_STATE_PRESENTATION.draft.Icon;
  const ClosedIcon = PULL_REQUEST_STATE_PRESENTATION.closed.Icon;

  const hasCards =
    prStats !== null || localDiff !== null || tokenStats !== null || attachmentCount > 0;
  if (!hasCards) return null;

  const durationText =
    tokenStats?.durationMs != null && tokenStats.durationMs > 0
      ? formatClubDurationMs(tokenStats.durationMs)
      : null;

  return (
    <section data-club-deliverables-stats="" className="flex flex-col gap-2">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-2">
        {prStats !== null ? (
          <>
            <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-secondary/35 px-3 py-2.5">
              <div className="flex items-center justify-between text-2xs text-muted-foreground">
                <span>
                  <T>Pull requests</T>
                </span>
                <span className="tabular-nums">{prStats.total}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm font-semibold tabular-nums text-foreground">
                {prStats.open > 0 ? (
                  <span className="inline-flex items-center gap-1">
                    <OpenIcon
                      aria-hidden
                      className={cn("size-3.5", PULL_REQUEST_STATE_PRESENTATION.open.toneClassName)}
                    />
                    {gt("{count} Open", { count: prStats.open })}
                  </span>
                ) : null}
                {prStats.merged > 0 ? (
                  <span className="inline-flex items-center gap-1">
                    <MergedIcon
                      aria-hidden
                      className={cn(
                        "size-3.5",
                        PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName,
                      )}
                    />
                    {gt("{count} Merged", { count: prStats.merged })}
                  </span>
                ) : null}
                {prStats.draft > 0 ? (
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <DraftIcon
                      aria-hidden
                      className={cn(
                        "size-3.5",
                        PULL_REQUEST_STATE_PRESENTATION.draft.toneClassName,
                      )}
                    />
                    {gt("{count} Draft", { count: prStats.draft })}
                  </span>
                ) : null}
                {prStats.closed > 0 ? (
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <ClosedIcon
                      aria-hidden
                      className={cn(
                        "size-3.5",
                        PULL_REQUEST_STATE_PRESENTATION.closed.toneClassName,
                      )}
                    />
                    {gt("{count} Closed", { count: prStats.closed })}
                  </span>
                ) : null}
              </div>
            </div>
            {prStats.hasDiffStats ? (
              <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-secondary/35 px-3 py-2.5">
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span>
                    <T>Code changes</T>
                  </span>
                  <span className="font-mono tabular-nums">
                    {gt("{count, plural, one {{count} file} other {{count} files}}", {
                      count: prStats.changedFiles,
                    })}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <PullRequestDiffStat
                    additions={prStats.additions}
                    deletions={prStats.deletions}
                    className="font-mono text-sm"
                  />
                </div>
              </div>
            ) : null}
          </>
        ) : localDiff !== null ? (
          <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-secondary/35 px-3 py-2.5">
            <div className="flex items-center justify-between text-2xs text-muted-foreground">
              <span>
                <T>Workspace changes</T>
              </span>
              <span className="font-mono tabular-nums">
                {gt("{count, plural, one {{count} file} other {{count} files}}", {
                  count: localDiff.fileCount,
                })}
              </span>
            </div>
            <div className="flex items-center gap-2 text-sm font-semibold">
              {localDiff.additions > 0 || localDiff.deletions > 0 ? (
                <PullRequestDiffStat
                  additions={localDiff.additions}
                  deletions={localDiff.deletions}
                  className="font-mono text-sm"
                />
              ) : (
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Has changes</T>
                </span>
              )}
            </div>
          </div>
        ) : attachmentCount > 0 ? (
          <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-secondary/35 px-3 py-2.5">
            <div className="text-2xs text-muted-foreground">
              <T>Attachments</T>
            </div>
            <div className="text-sm font-semibold tabular-nums text-foreground">
              {gt("{count, plural, one {{count} item} other {{count} items}}", {
                count: attachmentCount,
              })}
            </div>
          </div>
        ) : null}

        {tokenStats !== null ? (
          <button
            type="button"
            onClick={() => setTokenExpanded((prev) => !prev)}
            aria-expanded={tokenExpanded}
            className="flex flex-col gap-1 rounded-xl border border-border/70 bg-secondary/35 px-3 py-2.5 text-left transition-colors hover:border-ring/60"
          >
            <div className="flex items-center justify-between gap-1 text-2xs text-muted-foreground">
              <span>
                <T>Tokens</T>
              </span>
              <span className="inline-flex items-center gap-0.5">
                {tokenExpanded ? (
                  <ChevronUpIcon className="size-3" />
                ) : (
                  <ChevronDownIcon className="size-3" />
                )}
              </span>
            </div>
            <div className="font-mono text-sm font-semibold tabular-nums text-foreground">
              {formatClubCompactTokens(tokenStats.totalTokens)}
            </div>
            {tokenStats.turns > 0 || durationText ? (
              <div className="text-2xs text-muted-foreground tabular-nums">
                {[
                  tokenStats.turns > 0
                    ? gt("{count, plural, one {{count} turn} other {{count} turns}}", {
                        count: tokenStats.turns,
                      })
                    : null,
                  durationText,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            ) : null}
          </button>
        ) : null}
      </div>

      {tokenStats !== null && tokenExpanded ? (
        <div
          data-club-deliverables-token-detail=""
          className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-dashed border-border/80 bg-secondary/35 px-3 py-2 font-mono text-2xs text-muted-foreground tabular-nums"
        >
          <span>
            {gt("Input {count}", { count: formatClubCompactTokens(tokenStats.inputTokens) })}
          </span>
          {tokenStats.cachedInputTokens > 0 ? (
            <span>
              {gt("Cached {count}", {
                count: formatClubCompactTokens(tokenStats.cachedInputTokens),
              })}
            </span>
          ) : null}
          <span>
            {gt("Output {count}", { count: formatClubCompactTokens(tokenStats.outputTokens) })}
          </span>
          {tokenStats.partial ? (
            <span className="font-sans text-muted-foreground/80">
              <T>Reported turns only</T>
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** 交付物总览：统计条 + 原生 PR 列表 + 附件列表（点击预览）+ 缺失项；私聊任务与 Hub 群任务共用。 */
export function ClubDeliverablesOverview<Action, Item extends DeliverablesAttachmentRow>({
  prStats,
  localDiff = null,
  tokenStats = null,
  pullRequestsSection,
  pullRequestCount,
  attachments,
  remainingIssues,
  empty,
  emptyMessage,
  busyActionId = null,
  convertedIds,
  isActionDisabled = () => false,
  onAction,
  onOpenAttachment,
  footer,
}: {
  readonly prStats: ClubDeliverablePrStats | null;
  readonly localDiff?: ClubDeliverableLocalDiff | null;
  readonly tokenStats?: ClubDeliverableTokenStats | null;
  readonly pullRequestsSection?: ReactNode;
  readonly pullRequestCount: number;
  readonly attachments: ReadonlyArray<Item>;
  readonly remainingIssues: ReadonlyArray<
    Omit<ClubDeliverableRemainingIssue, "action"> & { readonly action: Action }
  >;
  readonly empty: boolean;
  readonly emptyMessage: string;
  readonly busyActionId?: string | null;
  readonly convertedIds?: ReadonlySet<string>;
  readonly isActionDisabled?: (action: Action) => boolean;
  readonly onAction: (id: string, action: Action) => void;
  readonly onOpenAttachment: (item: Item) => void;
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  return (
    <div
      data-club-deliverables=""
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-5 py-4"
    >
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        {/* 1. 顶部统计条（PR 状态、总文件/行数、Token） */}
        <ClubDeliverablesStatsBar
          prStats={prStats}
          localDiff={localDiff}
          tokenStats={tokenStats}
          attachmentCount={attachments.length}
        />

        {empty ? (
          <p className="py-6 text-center text-xs text-muted-foreground">{emptyMessage}</p>
        ) : null}

        {/* 2. 原生 PR 列表（有 PR 才显示） */}
        {pullRequestsSection ? (
          <section data-club-deliverables-prs="" className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>
                <T>Pull requests</T>
              </span>
              <span className="tabular-nums">{pullRequestCount}</span>
            </div>
            {pullRequestsSection}
          </section>
        ) : null}

        {/* 3. 附件与产出物列表（点击再预览） */}
        {attachments.length > 0 ? (
          <section data-club-deliverables-items="" className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>
                <T>Attachments & outputs</T>
              </span>
              <span className="tabular-nums">{attachments.length}</span>
            </div>
            <div className="flex flex-col gap-1 rounded-xl border border-border/70 bg-card/50 p-1.5">
              {attachments.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onOpenAttachment(item)}
                  className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-secondary/60"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="shrink-0 rounded border border-border bg-secondary/50 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                      {item.tag}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-foreground">
                        {item.title}
                      </div>
                      <div className="truncate text-2xs text-muted-foreground">{item.subtitle}</div>
                    </div>
                  </div>
                  <span className={cn("shrink-0 text-xs", toneTextClass(item.rightTone))}>
                    {item.rightText}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {/* 4. 缺失项 / 待处理（有则展示，无则隐藏） */}
        {remainingIssues.length > 0 ? (
          <section data-club-deliverables-issues="" className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>
                <T>Missing & remaining items</T>
              </span>
              <span className="tabular-nums">
                {remainingIssues.filter((item) => !convertedIds?.has(item.id)).length}
              </span>
            </div>
            <div className="flex flex-col gap-1.5 rounded-xl border border-border/70 bg-card/50 p-1.5">
              {remainingIssues.map((issue) => {
                const converted = convertedIds?.has(issue.id) ?? false;
                const busy = busyActionId === issue.id;
                return (
                  <div
                    key={issue.id}
                    className="flex items-start justify-between gap-3 rounded-lg px-2.5 py-2 transition-colors hover:bg-secondary/40"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span
                        className={cn(
                          "mt-1.5 size-1.5 shrink-0 rounded-full",
                          converted ? "bg-muted-foreground/40" : issueDotClass(issue.severity),
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            "text-sm leading-snug text-foreground",
                            converted && "text-muted-foreground line-through",
                          )}
                        >
                          {issue.title}
                        </div>
                        <div className="mt-0.5 text-2xs text-muted-foreground">{issue.source}</div>
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant={converted ? "ghost" : "outline"}
                      disabled={converted || busy || isActionDisabled(issue.action)}
                      onClick={() => onAction(issue.id, issue.action)}
                    >
                      {converted
                        ? gt("Turned into task")
                        : busy
                          ? gt("Working…")
                          : issue.actionLabel}
                    </Button>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* 5. 底部次级入口 */}
        {footer ? (
          <footer className="flex flex-col border-t border-border/70 pt-2">{footer}</footer>
        ) : null}
      </div>
    </div>
  );
}
