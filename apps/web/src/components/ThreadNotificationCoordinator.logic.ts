import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  clubBackgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { SidebarThreadStatus } from "./Sidebar.logic";

export type ThreadNotificationKind = "input" | "completion";

export type ThreadNotificationStatus = SidebarThreadStatus | "interrupted" | "auth_refresh";

export interface ThreadNotificationAttentionEntry {
  /** Dedup key identifying this specific request or status transition. */
  readonly key: string;
  /** Non-null when backed by a runtime request id (persists across queued run updates). */
  readonly requestId: string | null;
}

export interface ThreadAttentionDescriptor extends ThreadNotificationAttentionEntry {
  readonly status: ThreadNotificationStatus;
  readonly requestEnvironmentId: EnvironmentId;
  readonly requestThreadId: ThreadId;
  readonly isSubagent: boolean;
  readonly confirmId?: string | undefined;
  readonly title?: string | undefined;
  readonly confirmRunId?: string | undefined;
  readonly confirmCreatedAtMs?: number | undefined;
}

export interface ThreadAttentionPresentationTarget {
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly forceLocalThread: boolean;
  /** Any visible thread where the actionable card is rendered, used to mute/close toasts. */
  readonly cardVisibleThreads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>;
}

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** Optional list of distinct pending attention entries (own + subagent requests) for per-request dedup. */
  readonly attentionEntries?: ReadonlyArray<ThreadNotificationAttentionEntry> | undefined;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, if it did. */
  readonly completedAt: number | null;
  /** The latest run id, used to merge short-window confirm + completion notifications. */
  readonly latestRunId?: string | null | undefined;
  /** Active async confirm card's originating run & timestamp for short-window completion dedup. */
  readonly confirmRun?: { readonly runId: string; readonly createdAtMs: number } | null | undefined;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

export function resolveThreadAttentionEntries(input: {
  readonly environmentId: EnvironmentId;
  readonly rawThread: Pick<OrchestrationV2ThreadShell, "id" | "pendingRuntimeRequest">;
  readonly thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest" | "latestRun"
  >;
  readonly status: ThreadNotificationStatus;
  readonly announcesOutcome: boolean;
  readonly childInputs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly source: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
  }>;
}): ReadonlyArray<ThreadAttentionDescriptor> {
  const { environmentId, rawThread, thread, status, announcesOutcome, childInputs } = input;
  const entries: ThreadAttentionDescriptor[] = [];

  if (rawThread.pendingRuntimeRequest?.kind === "auth_refresh") {
    const requestId = rawThread.pendingRuntimeRequest.id;
    entries.push({
      key: `auth_refresh:${requestId}`,
      requestId,
      status: "auth_refresh",
      requestEnvironmentId: environmentId,
      requestThreadId: rawThread.id,
      isSubagent: false,
    });
  } else if (thread.hasPendingApprovals) {
    const requestId = rawThread.pendingRuntimeRequest?.id ?? null;
    entries.push({
      key:
        requestId !== null ? `approval:${requestId}` : `${thread.latestRun?.runId ?? ""}:approval`,
      requestId,
      status: "approval",
      requestEnvironmentId: environmentId,
      requestThreadId: rawThread.id,
      isSubagent: false,
    });
  } else if (thread.hasPendingUserInput) {
    const pendingReq = rawThread.pendingRuntimeRequest;
    const requestId = pendingReq?.id ?? null;
    const confirmId = pendingReq?.confirmId;
    const title = pendingReq?.title;
    const confirmRunId = pendingReq?.runId;
    const rawCreatedAt = pendingReq?.createdAt;
    const parsedCreatedAt =
      rawCreatedAt == null
        ? Number.NaN
        : DateTime.isDateTime(rawCreatedAt)
          ? DateTime.toEpochMillis(rawCreatedAt)
          : Date.parse(String(rawCreatedAt));
    const confirmCreatedAtMs = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : undefined;
    entries.push({
      key:
        confirmId !== undefined
          ? `confirm:${confirmId}`
          : requestId !== null
            ? `input:${requestId}`
            : `${thread.latestRun?.runId ?? ""}:input`,
      requestId: confirmId ?? requestId,
      status: "input",
      requestEnvironmentId: environmentId,
      requestThreadId: rawThread.id,
      isSubagent: false,
      ...(confirmId !== undefined ? { confirmId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(confirmRunId !== undefined ? { confirmRunId } : {}),
      ...(confirmCreatedAtMs !== undefined ? { confirmCreatedAtMs } : {}),
    });
  } else if (status === "request") {
    entries.push({
      key: `${thread.latestRun?.runId ?? ""}:request`,
      requestId: null,
      status: "request",
      requestEnvironmentId: environmentId,
      requestThreadId: rawThread.id,
      isSubagent: false,
    });
  }

  let addedSubagentEntry = false;
  for (const child of childInputs) {
    const childReq = child.source.pendingRuntimeRequest;
    if (!childReq || childReq.kind === "auth_refresh") continue;
    const childStatus: "approval" | "input" = childReq.kind === "user_input" ? "input" : "approval";
    entries.push({
      key: `subagent:${childStatus}:${child.environmentId}:${child.id}:${childReq.id}`,
      requestId: childReq.id,
      status: childStatus,
      requestEnvironmentId: child.environmentId,
      requestThreadId: child.id,
      isSubagent: true,
    });
    addedSubagentEntry = true;
  }

  if (!addedSubagentEntry && thread.pendingSubagentRequest !== null) {
    const fallbackStatus: "approval" | "input" =
      thread.pendingSubagentRequest === "user_input" ? "input" : "approval";
    entries.push({
      key: `${thread.latestRun?.runId ?? ""}:${fallbackStatus}`,
      requestId: null,
      status: fallbackStatus,
      requestEnvironmentId: environmentId,
      requestThreadId: rawThread.id,
      isSubagent: true,
    });
  }

  if (
    entries.length === 0 &&
    announcesOutcome &&
    (status === "failed" || status === "limited" || status === "interrupted")
  ) {
    entries.push({
      key: `${thread.latestRun?.runId ?? ""}:${status}`,
      requestId: null,
      status,
      requestEnvironmentId: environmentId,
      requestThreadId: rawThread.id,
      isSubagent: false,
    });
  }

  return entries;
}

export function resolveThreadAttentionPresentationTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly club: OrchestrationV2ThreadShell["club"];
  readonly kind: ThreadNotificationKind;
  readonly status: ThreadNotificationStatus;
  readonly entry?: ThreadAttentionDescriptor | undefined;
}): ThreadAttentionPresentationTarget {
  const { environmentId, threadId, club, kind, status, entry } = input;
  const selfRef = { environmentId, threadId };
  const participantClub = club?.kind === "participant" ? club : undefined;

  if (entry?.isSubagent) {
    const childRef = {
      environmentId: entry.requestEnvironmentId,
      threadId: entry.requestThreadId,
    };
    if (entry.status === "input") {
      // Subagent user_input cards only render on the subagent's own thread.
      return {
        targetEnvironmentId: childRef.environmentId,
        targetThreadId: childRef.threadId,
        forceLocalThread: true,
        cardVisibleThreads: [childRef],
      };
    }
    if (participantClub !== undefined) {
      return {
        targetEnvironmentId: environmentId,
        targetThreadId: participantClub.sourceThreadId,
        forceLocalThread: false,
        cardVisibleThreads: [
          { environmentId, threadId: participantClub.sourceThreadId },
          selfRef,
          childRef,
        ],
      };
    }
    return {
      targetEnvironmentId: environmentId,
      targetThreadId: threadId,
      forceLocalThread: club?.kind === "room",
      cardVisibleThreads: [selfRef, childRef],
    };
  }

  if (status === "auth_refresh") {
    // Re-login banners only render on the thread whose provider needs re-authentication.
    return {
      targetEnvironmentId: environmentId,
      targetThreadId: threadId,
      forceLocalThread: club?.kind === "participant" || club?.kind === "room",
      cardVisibleThreads: [selfRef],
    };
  }

  if (participantClub !== undefined) {
    return {
      targetEnvironmentId: environmentId,
      targetThreadId: participantClub.sourceThreadId,
      forceLocalThread: false,
      cardVisibleThreads: [{ environmentId, threadId: participantClub.sourceThreadId }, selfRef],
    };
  }

  return {
    targetEnvironmentId: environmentId,
    targetThreadId: threadId,
    forceLocalThread: kind === "input" && club?.kind === "room",
    cardVisibleThreads: [selfRef],
  };
}

/**
 * 窗口前台聚焦时会抑制 OS 通知；当应用内通知关闭但仍启用了桌面通知时，
 * 阻塞型本机权限审批与重登请求仍需弹出应用内 Toast，避免后台/群聊线程静默卡死。
 */
export function shouldShowFocusedInAppToast(input: {
  readonly inAppNotificationsEnabled: boolean;
  readonly hasDesktopNotifications: boolean;
  readonly kind: ThreadNotificationKind;
  readonly status: ThreadNotificationStatus;
}): boolean {
  if (input.inAppNotificationsEnabled) return true;
  if (!input.hasDesktopNotifications) return false;
  return input.kind === "input" && (input.status === "approval" || input.status === "auth_refresh");
}

/**
 * 群聊主界面底部审批 Dock 仅承接阻塞型权限审批与重新登录（不含普通 user_input）；
 * 仅当请求属于这两种类型且用户正停留在对应群聊且无抽屉遮挡时视为可见，避免误吞普通提问 Toast。
 */
export function isClubRoomApprovalDockVisible(
  surface: {
    readonly navigationMode: string;
    readonly activeGroupId: string | null;
    readonly taskOpen: boolean;
  } | null,
  hubRoomId: string | null | undefined,
  notification?: {
    readonly kind: ThreadNotificationKind;
    readonly status: ThreadNotificationStatus;
  },
): boolean {
  if (
    notification !== undefined &&
    !(
      notification.kind === "input" &&
      (notification.status === "approval" || notification.status === "auth_refresh")
    )
  ) {
    return false;
  }
  return (
    hubRoomId !== null &&
    hubRoomId !== undefined &&
    surface !== null &&
    surface.navigationMode === "messages" &&
    surface.activeGroupId === hubRoomId &&
    !surface.taskOpen
  );
}

type ThreadNotificationSubject = Pick<
  OrchestrationV2ThreadShell,
  "club" | "latestRunStopRequested" | "latestRunBackgroundWake" | "pendingBackgroundTasks"
> &
  Partial<Pick<OrchestrationV2ThreadShell, "id">>;

/**
 * Like the Club push relay, an agent's turns in a group chat and implicit watch runs report
 * through Hub messages, so only their approval and input requests alert, never their outcome.
 */
export function announcesThreadOutcome(thread: ThreadNotificationSubject): boolean {
  if (
    thread.club?.kind === "room" ||
    thread.club?.kind === "watch" ||
    thread.club?.kind === "participant"
  ) {
    return false;
  }
  // 群任务的 Hub 派发线程：完成由 Hub 的群任务完成提醒统一发出（与节点推送一致），本地不再重复提醒。
  return !(thread.club?.kind === "task" && thread.id?.startsWith("club-hub:") === true);
}

/**
 * Whether background work still holds a completed run's alert. Club threads follow the push
 * relay: the alert waits until no Monitor or other background work is running.
 */
export function backgroundWorkHoldsCompletionAlert(thread: ThreadNotificationSubject): boolean {
  return (
    monitorHoldsWakeCompletion(thread) ||
    (thread.club !== undefined &&
      clubBackgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []))
  );
}

/** A run that ended interrupted without the user stopping it alerts like a failure. */
export function isUnexpectedInterruption(
  thread: ThreadNotificationSubject,
  latestRunStatus: string | undefined,
): boolean {
  return latestRunStatus === "interrupted" && thread.latestRunStopRequested !== true;
}

/** Matches the push relay's completion confirmation: a final wake can start right after a progress wake. */
const RELEASED_COMPLETION_GRACE_MS = 5_000;
/** Matches ClubHubBridge: short-window completion after an async confirm card merges into the confirm alert. */
const CONFIRM_COMPLETION_MERGE_WINDOW_MS = 30_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind, attentionKey?: string) => void,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Wake completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<
    Key,
    { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const release = (key: Key, at: number) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion");
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  // Originating run of an async confirm card that already alerted, to suppress stale completion chimes.
  const confirmRuns = new Map<Key, { readonly runId: string; readonly createdAtMs: number }>();
  const entriesOf = (
    obs: ThreadNotificationObservation | undefined,
  ): ReadonlyArray<ThreadNotificationAttentionEntry> => {
    if (!obs) return [];
    if (obs.attentionEntries !== undefined) return obs.attentionEntries;
    return obs.attention !== null ? [{ key: obs.attention, requestId: obs.requestId }] : [];
  };
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): ReadonlyArray<string> => {
    const nextEntries = entriesOf(next);
    if (nextEntries.length === 0) {
      attended.delete(key);
      return [];
    }
    const priorNoIdKeys = new Set(
      entriesOf(prior)
        .filter((entry) => entry.requestId === null)
        .map((entry) => entry.key),
    );
    let seen = attended.get(key);
    const fresh: string[] = [];
    for (const entry of nextEntries) {
      if (entry.requestId === null) {
        if (!priorNoIdKeys.has(entry.key)) fresh.push(entry.key);
        continue;
      }
      if (seen?.has(entry.key)) continue;
      if (!seen) {
        seen = new Set<string>();
        attended.set(key, seen);
      }
      seen.add(entry.key);
      fresh.push(entry.key);
    }
    return fresh;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // The grace survives updates that keep the wake's completion; anything else cancels it.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const freshKeys = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (next.confirmRun != null) {
        confirmRuns.set(key, next.confirmRun);
      }
      if (freshKeys.length > 0) {
        for (const attentionKey of freshKeys) {
          notify(key, "input", attentionKey);
        }
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      const recentConfirm = confirmRuns.get(key);
      if (recentConfirm !== undefined) {
        confirmRuns.delete(key);
        const elapsedMs = at - recentConfirm.createdAtMs;
        if (
          next.latestRunId === recentConfirm.runId &&
          elapsedMs >= 0 &&
          elapsedMs <= CONFIRM_COMPLETION_MERGE_WINDOW_MS
        ) {
          handled.set(key, at);
          return;
        }
      }
      if (next.backgroundWake) {
        release(key, at);
        return;
      }
      handled.set(key, at);
      notify(key, "completion");
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, { at, timer }] of releases) {
        clearTimeout(timer);
        releases.set(key, { at, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
      for (const key of confirmRuns.keys()) if (!keys.has(key)) confirmRuns.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
      confirmRuns.clear();
    },
  };
}
