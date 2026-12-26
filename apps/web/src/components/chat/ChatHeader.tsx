import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react";
import { UsersIcon } from "lucide-react";
import {
  memo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { useClubWorkspaceLayout } from "../../club/ClubWorkspaceLayout";
import { ClubThreadContextActions } from "../../club/ClubServersControl";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { threadEnvironment } from "../../state/threads";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { useAtomValue } from "@effect/atom-react";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { GuestShareIndicator } from "./GuestShareControls";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  activeThreadLinkOrigin?: string | null | undefined;
  isServerThread: boolean;
  activeProject: EnvironmentProject | null;
  onOpenProjectSettings?: (() => void) | undefined;
  onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  freshSession?:
    | {
        readonly armed: boolean;
        readonly onToggle: () => void;
      }
    | undefined;
  titleOnly?: boolean | undefined;
  canRename?: boolean | undefined;
  tasksShown?: boolean | undefined;
  onShowTasks?: (() => void) | undefined;
  onShowConversation?: (() => void) | undefined;
}

function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle) return { action: "noop" };
  return { action: "commit", title: trimmed };
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  activeThreadLinkOrigin,
  isServerThread,
  activeProject,
  onOpenProjectSettings,
  onFindInThread,
  freshSession,
  titleOnly = false,
  canRename = true,
  tasksShown = false,
  onShowTasks,
  onShowConversation,
}: ChatHeaderProps) {
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const conversationTitleHost = useClubWorkspaceLayout()?.conversationTitleHost;
  const activeThreadRef = scopeThreadRef(activeThreadEnvironmentId, activeThreadId);
  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(activeThreadEnvironmentId));
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !canOperateThread)
  ) {
    setRenaming(null);
  }
  const renamingTitle =
    canOperateThread &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  const renameCommittedRef = useRef(false);
  const startRename = () => {
    if (
      !canRename ||
      !isServerThread ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  };
  const commitRename = (title: string) => {
    setRenaming(null);
    if (!readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)) return;
    const resolution = resolveRenameCommit({
      title,
      originalTitle: renamingTitle ?? activeThreadTitle,
    });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: activeThreadEnvironmentId,
      input: { threadId: activeThreadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt("Failed to rename thread"),
          description: error instanceof Error ? error.message : gt("An error occurred."),
        });
      }
    });
  };
  const gt = useGT();
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    canRename,
    onStartRename: startRename,
    onFind: onFindInThread,
    freshSession,
    canShareWithGuest,
  });
  const openMenuFromTitle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isTrailingDoubleClick(event.detail)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openMenu({ x: rect.left, y: rect.bottom + 4 });
  };
  // A native menu takes the second click, so only the in-page menu lets a double-click reach here.
  const handleTitleDoubleClick = (event: ReactMouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
    closeMenu();
    startRename();
  };
  const handleHeaderContextMenu = (event: ReactMouseEvent) => {
    if (renamingTitle !== null) return;
    if (!isServerThread && onOpenProjectSettings === undefined) return;
    event.preventDefault();
    if (!isServerThread) {
      const api = readLocalApi();
      if (!api) return;
      void api.contextMenu
        .show([{ id: "project-settings", label: gt("Project settings"), icon: "settings" }], {
          x: event.clientX,
          y: event.clientY,
        })
        .then((action) => {
          if (action === "project-settings") onOpenProjectSettings?.();
        });
      return;
    }
    openMenu({ x: event.clientX, y: event.clientY });
  };
  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      renameCommittedRef.current = true;
      commitRename(event.currentTarget.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      setRenaming(null);
    }
  };
  const titleElement =
    renamingTitle !== null ? (
      <input
        autoFocus
        dir="auto"
        aria-label={gt("Thread title")}
        className="w-full min-w-0 rounded-sm bg-transparent text-sm font-medium text-foreground outline-none ring-1 ring-inset ring-ring/50 focus:ring-ring"
        defaultValue={renamingTitle}
        onBlur={(event) => {
          if (renameCommittedRef.current) return;
          if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest("button")) {
            setRenaming(null);
            return;
          }
          commitRename(event.currentTarget.value);
        }}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={handleRenameKeyDown}
      />
    ) : (
      <h2 className="min-w-0 truncate text-sm font-medium" dir={textDirection(activeThreadTitle)}>
        {isServerThread ? (
          <button
            type="button"
            aria-label={gt("Thread actions for {activeThreadTitle}", { activeThreadTitle })}
            aria-haspopup="menu"
            className="min-w-0 max-w-full truncate text-left outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={openMenuFromTitle}
            onDoubleClick={canOperateThread && canRename ? handleTitleDoubleClick : undefined}
          >
            {activeThreadTitle}
          </button>
        ) : (
          activeThreadTitle
        )}
      </h2>
    );
  if (titleOnly) {
    const titleContent = (
      <div className="flex w-full min-w-0 items-center gap-2">
        {titleElement}
        {isServerThread ? (
          <div className="ms-auto flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
            <ClubThreadContextActions
              environmentId={activeThreadEnvironmentId}
              threadId={activeThreadId}
              showPullRequests
            />
          </div>
        ) : null}
      </div>
    );
    return conversationTitleHost ? createPortal(titleContent, conversationTitleHost) : titleContent;
  }
  return (
    <div
      data-club-conversation-head=""
      className="flex min-w-0 flex-1 items-center gap-3"
      onContextMenu={handleHeaderContextMenu}
    >
      {conversationTitleHost ? createPortal(titleElement, conversationTitleHost) : null}
      {!conversationTitleHost || activeThreadLinkOrigin ? (
        <div className={cn("min-w-0", !conversationTitleHost && "flex-1")}>
          {!conversationTitleHost ? titleElement : null}
          {activeThreadLinkOrigin ? (
            <Badge variant="info" size="sm">
              <T>
                From <Var>{activeThreadLinkOrigin}</Var>
              </T>
            </Badge>
          ) : null}
        </div>
      ) : null}
      <ToggleGroup
        className="shrink-0"
        size="workspace"
        variant="workspace"
        value={[tasksShown ? "tasks" : "conversation"]}
        role="tablist"
      >
        <Toggle
          value="conversation"
          role="tab"
          aria-selected={!tasksShown}
          onClick={onShowConversation}
        >
          <T context="tab">Conversation</T>
        </Toggle>
        <Toggle
          value="tasks"
          role="tab"
          aria-selected={tasksShown}
          disabled={!onShowTasks}
          onClick={onShowTasks}
        >
          <T context="tab">Tasks</T>
        </Toggle>
        <Toggle value="files" role="tab" disabled>
          <T context="tab">Files</T>
        </Toggle>
      </ToggleGroup>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {isServerThread ? (
          <ClubThreadContextActions
            environmentId={activeThreadEnvironmentId}
            threadId={activeThreadId}
            showPullRequests
          />
        ) : null}
        <Button size="icon-sm" variant="ghost" aria-label={gt("Members")} disabled>
          <UsersIcon className="size-4" />
        </Button>
        {isServerThread ? <GuestShareIndicator threadRef={activeThreadRef} /> : null}
      </div>
    </div>
  );
});
