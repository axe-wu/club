import { readThreadShell } from "../state/entities";
import { msg } from "gt-react";
import { m } from "../i18n/messages";
import { CLUB_TASK_STATUS_LABELS } from "@t3tools/client-runtime/club-task-labels";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { isClubDockBounceAvailable, requestClubDockBounce } from "../club/clubDockBounce";
import { createRecentKeys, threadNotificationBounceKind } from "../club/clubDockBounce.logic";
import { readEffectiveZoom, subscribeClubZoomMode } from "../club/clubZoomMode";
import { shouldAllowThreadNotificationInZoom } from "../club/clubZoomMode.logic";
import {
  dispatchClubNotificationNavigation,
  getClubVisibleSurface,
  isClubThreadVisibleOnScreen,
  subscribeClubVisibleSurface,
} from "../club/clubNotificationNavigation";
import { formatClubThreadPlainPreview } from "../club/clubSidebarMode";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  resolveDesktopNotificationIconUrl,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveSidebarThreadStatus } from "./Sidebar.logic";
import {
  announcesThreadOutcome,
  backgroundWorkHoldsCompletionAlert,
  createThreadNotificationGate,
  isClubRoomApprovalDockVisible,
  isSnoozedForNotification,
  isUnexpectedInterruption,
  resolveThreadAttentionEntries,
  resolveThreadAttentionPresentationTarget,
  shouldShowFocusedInAppToast,
  type ThreadAttentionDescriptor,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
  type ThreadNotificationStatus,
} from "./ThreadNotificationCoordinator.logic";
import { toastManager } from "./ui/toast";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadNotificationStatus;
  readonly attentionEntries: ReadonlyArray<ThreadAttentionDescriptor>;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface OpenToastEntry {
  readonly toastId: ToastId;
  readonly threadKeys: ReadonlyArray<string>;
  readonly environmentId?: EnvironmentId;
  readonly sourceThreadId?: ThreadId;
  readonly hubRoomId?: string | undefined;
  readonly attentionKey?: string | undefined;
}

interface WatchedEnvironment {
  unsubscribe: () => void;
  reobserve: () => void;
  hasSubagentRequests: boolean;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      sourceThreadId: ThreadId;
      attentionKey?: string | undefined;
      notification: Notification;
    }
  >();
  const notifiedConfirmIds = createRecentKeys(256);
  const watched = new Map<EnvironmentId, WatchedEnvironment>();

  const trackNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    sourceThreadId: ThreadId,
    notification: Notification,
    attentionKey?: string,
  ) => {
    pending.get(notification.tag)?.notification.close();
    pending.set(notification.tag, {
      environmentId,
      threadId,
      sourceThreadId,
      ...(attentionKey !== undefined ? { attentionKey } : {}),
      notification,
    });
    setNotificationBadge(pending.size);
  };
  // Toast ids with all thread keys where their card is visible, so opening or hiding closes them.
  const openToasts = new Map<ToastId, OpenToastEntry>();
  const forgetToast = (toastId: ToastId) => {
    openToasts.delete(toastId);
  };
  const closeToasts = (shouldClose: (entry: OpenToastEntry) => boolean) => {
    for (const [toastId, entry] of openToasts) {
      if (!shouldClose(entry)) continue;
      toastManager.close(toastId);
      openToasts.delete(toastId);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const isThreadVisible = (environmentId: EnvironmentId, threadId: ThreadId) =>
    isClubThreadVisibleOnScreen({
      surface: getClubVisibleSurface(),
      routeParams: activeThread(),
      environmentId,
      threadId,
    });
  const closeOpenedThreadToasts = () => {
    const surface = getClubVisibleSurface();
    closeToasts(
      (entry) =>
        isClubRoomApprovalDockVisible(surface, entry.hubRoomId) ||
        entry.threadKeys.some((key) => {
          const parsed = parseThreadKey(key);
          return parsed !== null && isThreadVisible(parsed.environmentId, parsed.threadId);
        }),
    );
  };
  const openNotifiedThread = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    forceLocalThread: boolean,
  ) => {
    dispatchClubNotificationNavigation(
      {
        kind: "thread",
        environmentId,
        threadId,
        ...(forceLocalThread ? { forceLocalThread: true } : {}),
      },
      () => {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId },
        });
      },
    );
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldCloseKey = (key: string) => hidden.has(key) || (live !== null && !live.has(key));
    closeToasts((entry) => entry.threadKeys.some(shouldCloseKey));
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!shouldCloseKey(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    setNotificationBadge(0);
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    attentionKey?: string,
  ) => {
    const { thread } = state;
    const entry =
      attentionKey !== undefined
        ? state.attentionEntries.find((candidate) => candidate.key === attentionKey)
        : state.attentionEntries[0];
    const status = entry?.status ?? state.status;
    const target = resolveThreadAttentionPresentationTarget({
      environmentId,
      threadId: thread.id,
      club: state.raw.club,
      kind,
      status,
      entry,
    });
    const participantClub = state.raw.club?.kind === "participant" ? state.raw.club : undefined;
    const hiddenKeys = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    if (
      hiddenKeys.has(threadKey({ environmentId, threadId: thread.id })) ||
      hiddenKeys.has(
        threadKey({ environmentId: target.targetEnvironmentId, threadId: target.targetThreadId }),
      )
    )
      return;
    const zoomState = readEffectiveZoom();
    if (
      !shouldAllowThreadNotificationInZoom({
        zoomEnabled: zoomState.enabled,
        zoomProjectId: zoomState.projectId,
        zoomEnvironmentId: zoomState.environmentId,
        environmentId,
        parent:
          state.raw.club?.kind === "participant"
            ? readThreadShell({ environmentId, threadId: state.raw.club.sourceThreadId })
            : null,
        threadId: thread.id,
        projectId: state.raw.projectId,
        club: state.raw.club,
        status,
      })
    ) {
      return;
    }
    // Primary and mirrored Club confirm cards share one confirmId; alert once across threads.
    if (kind === "input" && entry?.confirmId !== undefined) {
      if (!notifiedConfirmIds.add(`${environmentId}:${entry.confirmId}`)) return;
    }
    const bounceDedupeKey =
      kind === "completion"
        ? String(state.completedAt)
        : entry?.confirmId !== undefined
          ? `confirm:${entry.confirmId}`
          : (attentionKey ?? String(state.attention));
    const bounceScopeKey =
      kind === "input" && entry?.confirmId !== undefined
        ? `confirm:${environmentId}:${entry.confirmId}`
        : `thread:${threadKey({ environmentId, threadId: thread.id })}:${kind}:${bounceDedupeKey}`;
    requestClubDockBounce(
      bounceScopeKey,
      threadNotificationBounceKind(state.raw.club, kind, status),
      { allowInZoom: true },
    );
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const isClubDm = state.raw.club?.kind === "dm";
    const isClubLocalGroup = state.raw.club?.kind === "group";
    const isClubInbox = isClubDm || isClubLocalGroup;
    const clubAgents = registry.get(environmentServerConfigsAtom).get(environmentId)
      ?.settings.clubAgents;
    const dmAgentId = isClubDm ? state.raw.club?.agentId : undefined;
    const dmAgent = dmAgentId !== undefined ? clubAgents?.[dmAgentId] : undefined;
    const dmAgentName = isClubLocalGroup ? thread.title : dmAgent?.name?.trim() || thread.title;
    const dmIcon = isClubDm ? resolveDesktopNotificationIconUrl(dmAgent?.avatarUrl) : undefined;
    const dmReplyPreview = isClubInbox
      ? formatClubThreadPlainPreview(state.raw.latestVisibleMessage).trim()
      : "";
    const participantAgent =
      participantClub !== undefined ? clubAgents?.[participantClub.agentId] : undefined;
    const participantAgentName = participantAgent?.name?.trim() || thread.title;
    const participantSourceTitle =
      participantClub !== undefined
        ? watched.get(environmentId)?.previous.get(participantClub.sourceThreadId)?.thread.title
        : undefined;
    const title =
      isClubInbox && kind === "completion"
        ? dmAgentName
        : kind === "completion"
          ? m(msg("Thread completed"))
          : status === "auth_refresh"
            ? m(CLUB_TASK_STATUS_LABELS["auth-refresh"])
            : status === "approval"
              ? m(msg("Approval needed"))
              : status === "limited"
                ? m(msg("Usage limit reached"))
                : status === "failed"
                  ? m(msg("Thread failed"))
                  : status === "interrupted"
                    ? m(msg("Thread interrupted"))
                    : status === "request"
                      ? m(msg("Guest request"))
                      : entry?.confirmId !== undefined
                        ? m(msg("Confirmation needed"))
                        : m(msg("Input needed"));
    const body =
      isClubInbox && kind === "completion"
        ? dmReplyPreview.length > 120
          ? `${dmReplyPreview.slice(0, 120)}…`
          : dmReplyPreview || m(msg("You received a new message"))
        : kind === "input" && entry?.title
          ? entry.title
          : participantClub !== undefined
            ? participantSourceTitle
              ? `${participantAgentName} · ${participantSourceTitle}`
              : participantAgentName
            : isClubDm
              ? dmAgentName
              : thread.title;
    if (hasNotificationSound(mode)) {
      void playNotificationSound(kind, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const roomApprovalDockHubRoomId =
      state.raw.club?.kind === "room" &&
      kind === "input" &&
      (status === "approval" || status === "auth_refresh")
        ? state.raw.club.hubRoomId
        : undefined;
    const cardAlreadyVisible =
      target.cardVisibleThreads.some((ref) => isThreadVisible(ref.environmentId, ref.threadId)) ||
      isClubRoomApprovalDockVisible(getClubVisibleSurface(), roomApprovalDockHubRoomId, {
        kind,
        status,
      });
    if (
      shouldShowFocusedInAppToast({
        inAppNotificationsEnabled,
        hasDesktopNotifications: hasDesktopNotifications(mode),
        kind,
        status,
      }) &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      !cardAlreadyVisible
    ) {
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastId),
        type:
          kind === "completion"
            ? "success"
            : status === "failed" || status === "interrupted" || status === "auth_refresh"
              ? "error"
              : "warning",
        title,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" || status === "interrupted" || status === "auth_refresh" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            openNotifiedThread(
              target.targetEnvironmentId,
              target.targetThreadId,
              target.forceLocalThread,
            );
          },
        },
      });
      openToasts.set(toastId, {
        toastId,
        threadKeys: target.cardVisibleThreads.map(threadKey),
        environmentId,
        sourceThreadId: thread.id,
        ...(roomApprovalDockHubRoomId !== undefined
          ? { hubRoomId: roomApprovalDockHubRoomId }
          : {}),
        ...(kind === "input" && (entry?.key ?? attentionKey) !== undefined
          ? { attentionKey: entry?.key ?? attentionKey }
          : {}),
      });
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const tagSeedThreadId =
        entry !== undefined && entry.isSubagent && entry.requestId !== null
          ? (`${entry.requestThreadId}:${entry.requestId}` as ThreadId)
          : entry !== undefined && entry.requestId !== null && entry.status === "auth_refresh"
            ? (`${thread.id}:${entry.requestId}` as ThreadId)
            : thread.id;
      const notification = new Notification(title, {
        body,
        tag: threadNotificationTag(
          entry?.isSubagent ? entry.requestEnvironmentId : environmentId,
          tagSeedThreadId,
        ),
        silent: true,
        ...(dmIcon ? { icon: dmIcon } : {}),
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && isWindowsPlatform(navigator.platform),
      });
      trackNotification(
        target.targetEnvironmentId,
        target.targetThreadId,
        thread.id,
        notification,
        kind === "input" ? (entry?.key ?? attentionKey) : undefined,
      );
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openNotifiedThread(
          target.targetEnvironmentId,
          target.targetThreadId,
          target.forceLocalThread,
        );
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    let hasSubagentRequests = false;
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (subagentRequest !== null) hasSubagentRequests = true;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === null &&
        subagentRequest === null
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status: NotificationState["status"] =
        rawThread.pendingRuntimeRequest?.kind === "auth_refresh"
          ? "auth_refresh"
          : resolveSidebarThreadStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      else if (status === "ready" && isUnexpectedInterruption(rawThread, thread.latestRun?.status))
        status = "interrupted";
      const announcesOutcome = announcesThreadOutcome(rawThread);
      const childInputs =
        subagentRequest !== null
          ? registry.get(
              environmentThreadShells.childThreadInputsAtom({
                environmentId,
                threadId: rawThread.id,
              }),
            )
          : [];
      const attentionEntries = resolveThreadAttentionEntries({
        environmentId,
        rawThread,
        thread,
        status,
        announcesOutcome,
        childInputs,
      });
      const primaryAttention = attentionEntries[0] ?? null;
      const confirmRun =
        primaryAttention?.confirmRunId !== undefined &&
        primaryAttention.confirmCreatedAtMs !== undefined
          ? {
              runId: primaryAttention.confirmRunId,
              createdAtMs: primaryAttention.confirmCreatedAtMs,
            }
          : null;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !backgroundWorkHoldsCompletionAlert(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state: NotificationState = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention: primaryAttention?.key ?? null,
        requestId: primaryAttention?.requestId ?? null,
        attentionEntries,
        settled,
        completedAt: settled ? completedAt : null,
        latestRunId: thread.latestRun?.runId ?? null,
        confirmRun,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
    }
    entry.hasSubagentRequests = hasSubagentRequests;
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    // Auto-dismiss stale OS notifications & in-app toasts once their pending request/confirm card resolves or expires.
    const activeAttentionKeysByThread = new Map<ThreadId, ReadonlySet<string>>();
    for (const [threadId, state] of next) {
      if (state.attentionEntries.length > 0) {
        activeAttentionKeysByThread.set(
          threadId,
          new Set(state.attentionEntries.map((item) => item.key)),
        );
      }
    }
    closeToasts((toast) => {
      if (
        toast.environmentId !== environmentId ||
        toast.sourceThreadId === undefined ||
        toast.attentionKey === undefined
      ) {
        return false;
      }
      return !(
        activeAttentionKeysByThread.get(toast.sourceThreadId)?.has(toast.attentionKey) ?? false
      );
    });
    const pendingCountBefore = pending.size;
    for (const [tag, tracked] of pending) {
      if (tracked.environmentId !== environmentId || tracked.attentionKey === undefined) continue;
      if (
        !(
          activeAttentionKeysByThread.get(tracked.sourceThreadId)?.has(tracked.attentionKey) ??
          false
        )
      ) {
        tracked.notification.close();
        pending.delete(tag);
      }
    }
    if (pendingCountBefore !== pending.size) {
      setNotificationBadge(pending.size);
    }
    // Observe primary confirm-card threads (confirmRun !== null) before mirror DM threads so confirmId dedup prefers primary.
    changed.sort(
      ([, left], [, right]) => Number(right.confirmRun !== null) - Number(left.confirmRun !== null),
    );
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet: state.raw.latestRunStopRequested === true || !announcesThreadOutcome(state.raw),
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      hasSubagentRequests: false,
      unsubscribe: () => {},
      reobserve: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind, attentionKey) => {
        const state = entry.previous.get(threadId);
        if (state) present(environmentId, state, kind, attentionKey);
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    entry.reobserve = reobserve;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          observeThreads(environmentId, entry, threads);
          // Delegated child requests on linked environments can add a second request without
          // changing the parent's aggregate pendingSubagentRequestsAtom kind.
          for (const [otherId, otherEntry] of watched) {
            if (otherId !== environmentId && otherEntry.hasSubagentRequests) {
              otherEntry.reobserve();
            }
          }
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled, dockBounceEnabled } = getClientSettings();
    const enabled =
      notificationMode !== "off" ||
      inAppNotificationsEnabled ||
      (dockBounceEnabled && isClubDockBounceAvailable());
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((entry) =>
      entry.threadKeys.some((key) => !activeIds.has(parseThreadKey(key).environmentId)),
    );
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearPending);
      window.addEventListener("focus", clearPending);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearPending);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const onSettings = () => {
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  const unsubscribeSurface = subscribeClubVisibleSurface(closeOpenedThreadToasts);
  const unsubscribeZoom = subscribeClubZoomMode(() => {
    const zoom = readEffectiveZoom();
    if (!zoom.enabled) return;
    const isOutOfZoom = (environmentId: EnvironmentId, sourceThreadId: ThreadId) => {
      const previous = watched.get(environmentId)?.previous.get(sourceThreadId);
      if (previous === undefined) return true;
      return !shouldAllowThreadNotificationInZoom({
        zoomEnabled: true,
        zoomProjectId: zoom.projectId,
        zoomEnvironmentId: zoom.environmentId,
        environmentId,
        parent:
          previous.raw.club?.kind === "participant"
            ? readThreadShell({ environmentId, threadId: previous.raw.club.sourceThreadId })
            : null,
        threadId: previous.thread.id,
        projectId: previous.raw.projectId,
        club: previous.raw.club,
        status: previous.status,
      });
    };
    closeToasts((entry) =>
      entry.environmentId === undefined || entry.sourceThreadId === undefined
        ? true
        : isOutOfZoom(entry.environmentId, entry.sourceThreadId),
    );
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!isOutOfZoom(entry.environmentId, entry.sourceThreadId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  });
  onSettings();

  return () => {
    unsubscribeSettings();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    unsubscribeSurface();
    unsubscribeZoom();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
