import {
  changeClubTaskStatus,
  extractClubHubTaskRoomId,
  resolveLocalClubHubTaskMeta,
} from "@t3tools/client-runtime/club-hub-tasks";
import { formatClubTaskCode } from "@t3tools/client-runtime/club-task-code";
import { resolveClubThreadTitle } from "@t3tools/shared/clubThreadTitle";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { requestCustomSnooze } from "../components/customSnoozeDialogStore";
import { openGuestShareDialog } from "../components/chat/guestShareDialogState";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { canSnooze, effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  AuthOrchestrationOperateScope,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { pickSnoozePreset, resolveSnoozePresets } from "../components/Sidebar.snooze";
import {
  buildThreadActionMenuItems,
  canMarkThreadUnread,
  threadActionRequiresOperate,
  type ThreadActionMenuId,
} from "../components/threadActionMenu.logic";
import { titleRegenerationToast } from "../components/threadTitleRegenerationToast";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { m } from "../i18n/messages";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope } from "../state/session";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readThreadShell,
  useProjects,
} from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { buildPhysicalToLogicalProjectKeyMap } from "../sidebarProjectGrouping";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { setClubHubTaskStatus, useClubHubRooms, useClubHubState } from "../club/clubHubStore";
import { useCopyToClipboard } from "./useCopyToClipboard";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useClientSettings } from "./useSettings";
import { canTurnThreadIntoProject, useThreadActions } from "./useThreadActions";

function failureToast(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

export function useThreadActionMenu(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
  readonly canRename?: boolean | undefined;
  readonly onStartRename: () => void;
  readonly onFind?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly freshSession?:
    | {
        readonly armed: boolean;
        readonly onToggle: () => void;
      }
    | undefined;
  readonly canShareWithGuest: boolean;
}) {
  const {
    threadRef,
    projectCwd,
    canRename = true,
    onStartRename,
    onFind,
    freshSession,
    canShareWithGuest,
  } = input;
  const router = useRouter();
  const projects = useProjects();
  const hubRooms = useClubHubRooms();
  const hubState = useClubHubState();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const logicalProjectKeyByPhysicalKey = buildPhysicalToLogicalProjectKeyMap({
    projects,
    settings: projectGroupingSettings,
    primaryEnvironmentId,
  });
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    archiveThread,
    deleteThread,
    markThreadUnread,
    turnThreadIntoProject,
  } = useThreadActions();
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const handleNewThread = useNewThreadHandler();
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => failureToast(m(msg("Failed to copy path")), error),
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => failureToast(m(msg("Failed to copy branch")), error),
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => failureToast(m(msg("Failed to copy thread ID")), error),
  });

  const openMenu = (position: { x: number; y: number }) => {
    if (threadRef === null) return;
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const thread = readThreadShell(threadRef);
      if (!thread) {
        failureToast(
          m(msg("Thread actions unavailable")),
          new Error(m(msg("This thread has not loaded yet."))),
        );
        return;
      }
      const now = new Date();
      const clubAgents = appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId)
        ?.settings.clubAgents;
      const threadTitle = resolveClubThreadTitle(thread, clubAgents);
      const isClubDm = thread.club?.kind === "dm";
      const configLoaded = readEnvironmentServerConfigLoaded(threadRef.environmentId);
      const supports = {
        settlement: configLoaded,
        autoSettleOptOut:
          readEnvironmentSupportsAutoSettleOptOut(threadRef.environmentId) &&
          thread.club === undefined,
        snooze: configLoaded,
        pinning: configLoaded,
        titleRegeneration: configLoaded && !isClubDm,
      };
      const isRegeneratingTitle = thread.titleRegeneration != null;
      const snoozePresets = resolveSnoozePresets(now, timestampFormat, threadRef.environmentId);
      const menuHubMeta =
        thread.club?.kind === "task"
          ? resolveLocalClubHubTaskMeta({
              thread,
              hubRoomsById: new Map(hubRooms.map((room) => [room.id, room])),
              currentUserId: hubState.userId,
              resolve: m,
            })
          : null;
      const menuTaskCode =
        menuHubMeta?.taskCode ??
        (thread.club?.kind === "task"
          ? formatClubTaskCode("local", thread.source.taskNumber, m)
          : null);
      const menuHubRoomId =
        menuHubMeta?.hubRoomId ??
        (thread.club?.kind === "task" ? extractClubHubTaskRoomId(thread) : null);
      const items = buildThreadActionMenuItems({
        canOperate: readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
        ...(freshSession ? { freshSession: { armed: freshSession.armed } } : {}),
        canFind: onFind !== undefined,
        branch: thread.branch ?? null,
        projectFilter: null,
        isPinned: thread.pinnedAt != null,
        isSettled: supports.settlement && thread.settledOverride === "settled",
        autoSettleEnabled: thread.autoSettleDisabledAt == null,
        isSnoozed: supports.snooze && effectiveSnoozed(thread, { now: now.toISOString() }),
        canSnoozeNow: canSnooze(thread, { now: now.toISOString() }),
        isRegeneratingTitle,
        isRunning: !threadRuntimeCanArchive(thread.runtime),
        clubTask: thread.club?.kind === "task",
        taskCode: menuTaskCode,
        hubRoomId: menuHubRoomId,
        canMarkUnread: canMarkThreadUnread(thread),
        canRename: canRename && !isClubDm,
        supports,
        snoozePresets,
        canShareWithGuest,
        canTurnIntoProject: canTurnThreadIntoProject(threadRef),
      });
      const clicked = await settlePromise(() => api.contextMenu.show(items, position));
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const action: ThreadActionMenuId = clicked.value;
      if (
        threadActionRequiresOperate(action) &&
        !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
      ) {
        failureToast(
          m(msg("Thread action unavailable")),
          new Error(m(msg("This connection cannot change threads."))),
        );
        return;
      }
      if (action.startsWith("snooze:")) {
        const preset =
          action === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                action.slice("snooze:".length),
                timestampFormat,
                threadRef.environmentId,
              );
        if (!preset) return;
        const result = await snoozeThread(threadRef, preset.snoozedUntil);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          failureToast(m(msg("Failed to snooze thread")), squashAtomCommandFailure(result));
        }
        return;
      }
      const reportFailure = async (
        title: string,
        run: () => Promise<AtomCommandResult<unknown, unknown>>,
      ) => {
        const result = await run();
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          failureToast(title, squashAtomCommandFailure(result));
        }
      };
      switch (action) {
        case "fresh-session":
          freshSession?.onToggle();
          return;
        case "find":
          onFind?.(threadRef);
          return;
        case "project-settings": {
          const project = projects.find(
            (candidate) =>
              candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
          );
          if (!project) return;
          const projectKey =
            logicalProjectKeyByPhysicalKey.get(derivePhysicalProjectKey(project)) ??
            deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
          void router.navigate({
            to: "/projects/$projectKey",
            params: { projectKey },
          });
          return;
        }
        case "new-thread-on-branch": {
          const result = await settlePromise(() =>
            handleNewThread(scopeProjectRef(threadRef.environmentId, thread.projectId), {
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              envMode: thread.worktreePath ? "worktree" : "local",
              startFromOrigin: false,
            }),
          );
          if (result._tag === "Failure") {
            failureToast(m(msg("Could not create thread")), squashAtomCommandFailure(result));
          }
          return;
        }
        case "settle": {
          const change = await changeClubTaskStatus({
            hubRoomId: menuHubRoomId,
            action: "settle",
            settled: thread.settledOverride === "settled",
            writeHub: setClubHubTaskStatus,
            writeLocal: () => settleThread(threadRef),
          });
          if (change.kind === "hub-failed") {
            failureToast(m(msg("Couldn't update group task status")), change.error);
          } else if (change.local._tag === "Failure" && !isAtomCommandInterrupted(change.local)) {
            failureToast(m(msg("Failed to settle thread")), squashAtomCommandFailure(change.local));
          }
          return;
        }
        case "unsettle": {
          const change = await changeClubTaskStatus({
            hubRoomId: menuHubRoomId,
            action: "unsettle",
            settled: thread.settledOverride === "settled",
            writeHub: setClubHubTaskStatus,
            writeLocal: () => unsettleThread(threadRef),
          });
          if (change.kind === "hub-failed") {
            failureToast(m(msg("Couldn't update group task status")), change.error);
          } else if (change.local._tag === "Failure" && !isAtomCommandInterrupted(change.local)) {
            failureToast(
              m(msg("Failed to un-settle thread")),
              squashAtomCommandFailure(change.local),
            );
          }
          return;
        }
        case "unsnooze":
          await reportFailure(m(msg("Failed to wake thread")), () => unsnoozeThread(threadRef));
          return;
        case "pin":
          await reportFailure(m(msg("Failed to pin thread")), () => pinThread(threadRef));
          return;
        case "unpin": {
          await reportFailure(m(msg("Failed to unpin thread")), () =>
            confirmAndUnpinThread(threadRef),
          );
          return;
        }
        case "auto-settle:enabled":
        case "auto-settle:disabled":
          await reportFailure(m(msg("Failed to update auto-settle")), () =>
            setThreadAutoSettle(threadRef, action === "auto-settle:enabled"),
          );
          return;
        case "rename":
          onStartRename();
          return;
        case "regenerate-title": {
          if (isRegeneratingTitle) return;
          const toast = titleRegenerationToast([
            await regenerateThreadTitle({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId },
            }),
          ]);
          if (toast) toastManager.add(toast);
          return;
        }
        case "mark-unread":
          markThreadUnread(threadRef);
          return;
        case "share-guest":
          openGuestShareDialog(threadRef);
          return;
        case "turn-into-project": {
          const result = await turnThreadIntoProject(threadRef);
          if (result._tag === "Success") {
            toastManager.add({
              type: "success",
              title: m(msg("Project created")),
              description: threadTitle,
            });
          } else if (!isAtomCommandInterrupted(result)) {
            failureToast(
              m(msg("Could not turn thread into a project")),
              squashAtomCommandFailure(result),
            );
          }
          return;
        }
        case "copy-path": {
          const workspacePath = thread.worktreePath ?? projectCwd;
          if (!workspacePath) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: m(msg("Path unavailable")),
                description: m(msg("This thread does not have a workspace path to copy.")),
              }),
            );
            return;
          }
          copyPathToClipboard(workspacePath, { path: workspacePath });
          return;
        }
        case "copy-branch":
          if (thread.branch) {
            copyBranchToClipboard(thread.branch, { branch: thread.branch });
          }
          return;
        case "copy-thread":
          void copyThreadReference(
            threadChipCopyTarget(threadRef, threadTitle, configuredHostedAppUrl(), m),
          );
          return;
        case "copy-task-code":
          if (menuTaskCode) {
            void navigator.clipboard.writeText(menuTaskCode).then(
              () =>
                toastManager.add(
                  stackedThreadToast({
                    type: "success",
                    title: m(msg("Task code copied")),
                    description: menuTaskCode,
                  }),
                ),
              () =>
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: m(msg("Couldn't copy task code")),
                  }),
                ),
            );
          }
          return;
        case "copy-hub-room-id":
          if (menuHubRoomId) {
            void navigator.clipboard.writeText(menuHubRoomId).then(
              () =>
                toastManager.add(
                  stackedThreadToast({
                    type: "success",
                    title: m(msg("Task room ID copied")),
                    description: menuHubRoomId,
                  }),
                ),
              () =>
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: m(msg("Couldn't copy task room ID")),
                  }),
                ),
            );
          }
          return;
        case "copy-thread-id":
          copyThreadIdToClipboard(thread.id, { threadId: thread.id });
          return;
        case "archive": {
          if (confirmThreadArchive) {
            const confirmed = await settlePromise(() =>
              api.dialogs.confirm(m(msg('Archive thread "{title}"?', { title: threadTitle }))),
            );
            if (confirmed._tag === "Failure" || !confirmed.value) return;
          }
          let didArchive = false;
          const change = await changeClubTaskStatus({
            hubRoomId: menuHubRoomId,
            action: "archive",
            settled: thread.settledOverride === "settled",
            writeHub: setClubHubTaskStatus,
            writeLocal: () =>
              archiveThread(threadRef, {
                onArchived: () => {
                  didArchive = true;
                },
              }),
          });
          if (change.kind === "hub-failed") {
            failureToast(m(msg("Couldn't update group task status")), change.error);
          } else if (change.local._tag === "Failure" && !isAtomCommandInterrupted(change.local)) {
            failureToast(
              didArchive
                ? m(msg("Thread archived, but navigation failed"))
                : m(msg("Failed to archive thread")),
              squashAtomCommandFailure(change.local),
            );
          }
          return;
        }
        case "delete": {
          if (confirmThreadDelete) {
            const confirmed = await settlePromise(() =>
              api.dialogs.confirm(
                [
                  m(msg('Delete thread "{title}"?', { title: threadTitle })),
                  m(msg("This permanently clears conversation history for this thread.")),
                ].join("\n"),
                { variant: "destructive" },
              ),
            );
            if (confirmed._tag === "Failure" || !confirmed.value) return;
          }
          const deleted = await deleteThread(threadRef);
          if (
            deleted._tag === "Failure" &&
            !isAtomCommandInterrupted(deleted) &&
            // A missing thread means cleanup failed after deletion; deleteThread already toasted that failure.
            readThreadShell(threadRef) !== null
          ) {
            failureToast(m(msg("Failed to delete thread")), squashAtomCommandFailure(deleted));
          }
          return;
        }
        default:
          return;
      }
    })();
  };

  const closeMenu = () => {
    void readLocalApi()?.contextMenu.close();
  };

  return { openMenu, closeMenu };
}
