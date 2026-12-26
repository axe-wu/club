import {
  clubHubMessagePreviewText,
  clubHubPreviewLabels,
} from "@t3tools/client-runtime/club-hub-message-preview";
import { clubPushPreferenceKey } from "@t3tools/client-runtime/club-push-preferences";
import {
  formatClubHubRoomTaskCode,
  formatClubTaskCodeTitle,
} from "@t3tools/client-runtime/club-task-code";
import { isActiveLocalGroupClub } from "@t3tools/client-runtime/club-local-group";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveClubThreadTitle, type ClubNamedAgentMap } from "@t3tools/shared/clubThreadTitle";
import * as DateTime from "effect/DateTime";
import type {
  HubAgentApproval,
  HubLocalMessage,
  HubLocalRoomSummary,
  HubPushNotificationKind,
  HubPushPreferences,
  HubRoom,
} from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { getAgentNotificationDeepLinkOnScreen } from "../agent-awareness/notificationNavigation";
import { stripNotificationDeepLinkQuery } from "../agent-awareness/notificationPayload";
import type { ClubHubLiveNotificationEvent } from "./clubHubClient";
import { isClubThreadApprovalPending } from "./clubNotificationBadge";
import {
  CLUB_ANDROID_CHANNEL_APPROVALS,
  CLUB_ANDROID_CHANNEL_COMPLETIONS,
  CLUB_ANDROID_CHANNEL_MESSAGES,
  ensureClubAndroidNotificationChannels,
  getClubPushNotificationSnapshot,
} from "./clubPushNotifications";
import { isTopLevelClubTask } from "./clubTaskPresentation";

export interface ClubAndroidLocalNotificationPayload {
  readonly dedupeKey: string;
  readonly kind: HubPushNotificationKind;
  readonly channelId: string;
  readonly title: string;
  readonly body: string;
  readonly deepLink: string;
  readonly data: Record<string, string | number>;
}

export interface TrackedThreadNotificationState {
  readonly hasApproval: boolean;
  readonly approvalKey: string | null;
  readonly terminalRunKey: string | null;
  readonly confirmNotifiedRunId: string | null;
  readonly confirmNotifiedAtMs: number | null;
}

function summarizeNotificationBody(text: string, fallback: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback;
  return collapsed.length > 120 ? `${collapsed.slice(0, 120)}…` : collapsed;
}

export function channelIdForNotificationKind(kind: HubPushNotificationKind): string {
  if (kind === "approval") return CLUB_ANDROID_CHANNEL_APPROVALS;
  if (kind === "completed") return CLUB_ANDROID_CHANNEL_COMPLETIONS;
  return CLUB_ANDROID_CHANNEL_MESSAGES;
}

function encodeRoomDeepLink(roomId: string, focusSeq?: number | null): string {
  const base = `/club/rooms/${encodeURIComponent(roomId)}`;
  return focusSeq != null && Number.isInteger(focusSeq) && focusSeq > 0
    ? `${base}?focusSeq=${focusSeq}`
    : base;
}

function encodeThreadDeepLink(environmentId: string, threadId: string): string {
  return `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

function hubMessageAlertKind(
  message: Pick<HubLocalMessage, "state" | "senderKind" | "senderId" | "mentions">,
  roomKind: HubRoom["kind"] | undefined,
  myUserId: string,
  options?: {
    readonly muted?: boolean | undefined;
    readonly senderOwnerUserId?: string | null | undefined;
  },
): "message" | "mention" | null {
  if (message.state !== "committed" || message.senderKind === "system") return null;
  if (message.senderKind === "user" && message.senderId === myUserId) return null;
  const mentionsMe = message.mentions.some(
    ({ actorKind, actorId }) => actorKind === "user" && actorId === myUserId,
  );
  if (roomKind === "dm_human" || roomKind === "dm_agent") {
    if (message.senderKind === "agent" && options?.senderOwnerUserId === myUserId) return null;
    if (options?.muted && !mentionsMe) return null;
    return "message";
  }
  if (roomKind !== "group" && roomKind !== "task") return null;
  return mentionsMe ? "mention" : null;
}

function hubTaskCardCompletionRoomId(
  message: Pick<
    HubLocalMessage,
    "state" | "senderKind" | "senderId" | "mentions" | "msgType" | "body"
  >,
  myUserId: string,
): string | null {
  if (message.msgType !== "task_card" || message.state !== "committed") return null;
  if (message.senderKind === "user" && message.senderId === myUserId) return null;
  if (
    !message.mentions.some(({ actorKind, actorId }) => actorKind === "user" && actorId === myUserId)
  ) {
    return null;
  }
  const body = message.body;
  const taskRoomId =
    body && typeof body === "object" && !Array.isArray(body) && "taskRoomId" in body
      ? body.taskRoomId
      : null;
  return typeof taskRoomId === "string" && taskRoomId.length > 0 ? taskRoomId : null;
}

function hubApprovalAlertKind(
  approval: Pick<HubAgentApproval, "status" | "ownerUserId" | "requesterUserId">,
  myUserId: string,
): "approval" | null {
  return approval.status === "pending" &&
    approval.ownerUserId === myUserId &&
    approval.requesterUserId !== myUserId
    ? "approval"
    : null;
}

function buildHubTaskCompletionPayload(input: {
  readonly taskRoomId: string;
  readonly room: HubLocalRoomSummary | null;
  readonly parentTaskKey: string | null;
  readonly summaryText?: string;
  readonly resolve: MessageResolver;
}): ClubAndroidLocalNotificationPayload {
  const { resolve } = input;
  const roomTitle = input.room?.name?.trim() || resolve(msg("Group task"));
  const roomTaskCode = input.room
    ? formatClubHubRoomTaskCode(input.room, resolve, input.parentTaskKey)
    : null;
  const title = formatClubTaskCodeTitle(
    "group",
    input.room?.taskNumber,
    roomTitle,
    resolve,
    roomTaskCode,
  );
  const deepLink = encodeRoomDeepLink(input.taskRoomId);
  return {
    dedupeKey: `room-done:${input.taskRoomId}:done`,
    kind: "completed",
    channelId: channelIdForNotificationKind("completed"),
    title,
    body: summarizeNotificationBody(
      input.summaryText ?? "",
      resolve(msg("The group task is complete. Tap to view the result.")),
    ),
    deepLink,
    data: {
      deepLink,
      roomId: input.taskRoomId,
    },
  };
}

/** Builds a local Android notification payload from a live Club Hub WebSocket event, or null if silent. */
export function buildAndroidHubNotificationPayload(
  event: ClubHubLiveNotificationEvent,
  resolve: MessageResolver = m,
): ClubAndroidLocalNotificationPayload | null {
  switch (event.type) {
    case "message": {
      if (event.message.msgType === "task_card") {
        const taskRoomId = hubTaskCardCompletionRoomId(event.message, event.userId);
        if (taskRoomId === null) return null;
        return buildHubTaskCompletionPayload({
          taskRoomId,
          room: event.taskCardRoom,
          parentTaskKey: event.taskCardParentTaskKey,
          summaryText: clubHubMessagePreviewText(event.message, clubHubPreviewLabels(resolve)),
          resolve,
        });
      }
      const kind = hubMessageAlertKind(event.message, event.room?.kind, event.userId, {
        muted: event.room?.muted,
        senderOwnerUserId: event.senderOwnerUserId,
      });
      if (kind === null) return null;
      const isDirect = event.room?.kind === "dm_human" || event.room?.kind === "dm_agent";
      const roomTitle =
        (isDirect ? event.senderName?.trim() : undefined) ||
        event.room?.name?.trim() ||
        (isDirect
          ? resolve(msg("Direct message"))
          : event.room?.kind === "task"
            ? resolve(msg("Group task"))
            : resolve(msg("Group chat")));
      const title =
        kind === "mention"
          ? resolve(msg("{room} · Someone @mentioned me", { room: roomTitle }))
          : roomTitle;
      const focusSeq = event.message.seq ?? undefined;
      const deepLink = encodeRoomDeepLink(event.message.roomId, focusSeq);
      const previewText = clubHubMessagePreviewText(event.message, clubHubPreviewLabels(resolve));
      return {
        dedupeKey: `message:${event.message.id}`,
        kind,
        channelId: channelIdForNotificationKind(kind),
        title,
        body: summarizeNotificationBody(previewText, resolve(msg("You received a new message"))),
        deepLink,
        data: {
          deepLink,
          roomId: event.message.roomId,
          ...(focusSeq !== undefined ? { focusSeq } : {}),
        },
      };
    }

    case "approval": {
      const kind = hubApprovalAlertKind(event.approval, event.userId);
      if (kind === null) return null;
      const isDirectDm =
        event.approval.kind === "direct_dm" || event.approval.outreach !== undefined;
      const isInvite = event.approval.kind === "invite";
      if (isDirectDm) {
        const deepLink = "/club/inbox";
        const requester = event.approval.requesterName?.trim();
        return {
          dedupeKey: `approval:${event.approval.id}`,
          kind,
          channelId: channelIdForNotificationKind(kind),
          title: resolve(msg("Direct message · Awaiting approval")),
          body: requester
            ? resolve(msg("{requester} wants to message your Agent. Tap to review.", { requester }))
            : resolve(msg("Someone wants to message your Agent. Tap to review.")),
          deepLink,
          data: { deepLink },
        };
      }
      const targetRoomId = event.approval.taskRoomId ?? event.approval.roomId;
      const focusSeq = event.approval.taskRoomId ? undefined : event.approval.requestSeq;
      const deepLink = encodeRoomDeepLink(targetRoomId, focusSeq);
      const roomTitle =
        event.room?.name?.trim() ||
        event.approval.roomName?.trim() ||
        (event.room?.kind === "task" ? resolve(msg("Group task")) : resolve(msg("Group chat")));
      return {
        dedupeKey: `approval:${event.approval.id}`,
        kind,
        channelId: channelIdForNotificationKind(kind),
        title: isInvite
          ? resolve(msg("{room} · Agent invite", { room: roomTitle }))
          : resolve(msg("{room} · Awaiting approval", { room: roomTitle })),
        body: isInvite
          ? resolve(msg("Someone invited your Agent to join this group. Tap to review."))
          : resolve(msg("Someone asked to collaborate with your Agent. Tap to review.")),
        deepLink,
        data: {
          deepLink,
          roomId: targetRoomId,
          ...(focusSeq !== undefined ? { focusSeq } : {}),
        },
      };
    }

    case "room-done":
      return buildHubTaskCompletionPayload({
        taskRoomId: event.room.id,
        room: event.room,
        parentTaskKey: event.parentTaskKey,
        resolve,
      });
  }
}

const ANDROID_CONFIRM_COMPLETION_MERGE_WINDOW_MS = 30_000;

export function extractThreadNotificationState(
  thread: EnvironmentThreadShell,
  previous?: TrackedThreadNotificationState,
): TrackedThreadNotificationState {
  const status = thread.latestRun?.status;
  const isTerminal = status === "completed" || status === "failed" || status === "interrupted";
  const terminalRunKey =
    isTerminal && thread.latestRun ? `${thread.latestRun.runId}:${status}` : null;
  const pendingReq = thread.source.pendingRuntimeRequest;
  const hasApproval = isClubThreadApprovalPending(thread);
  const approvalKey = hasApproval
    ? pendingReq?.confirmId
      ? `confirm:${pendingReq.confirmId}`
      : pendingReq?.id
        ? `req:${pendingReq.id}`
        : `run:${thread.latestRun?.runId ?? "pending"}`
    : null;
  let confirmNotifiedRunId = previous?.confirmNotifiedRunId ?? null;
  let confirmNotifiedAtMs = previous?.confirmNotifiedAtMs ?? null;
  if (pendingReq?.confirmId !== undefined && pendingReq.runId !== undefined) {
    confirmNotifiedRunId = pendingReq.runId;
    const rawCreatedAt = pendingReq.createdAt;
    const parsedCreatedAt = DateTime.isDateTime(rawCreatedAt)
      ? DateTime.toEpochMillis(rawCreatedAt)
      : Date.parse(String(rawCreatedAt));
    confirmNotifiedAtMs = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : null;
  } else if (!hasApproval && previous?.confirmNotifiedRunId !== thread.latestRun?.runId) {
    confirmNotifiedRunId = null;
    confirmNotifiedAtMs = null;
  }
  return {
    hasApproval,
    approvalKey,
    terminalRunKey,
    confirmNotifiedRunId,
    confirmNotifiedAtMs,
  };
}

/**
 * Compares previous vs current local machine thread state and emits Android local notifications
 * only for newly transitioned approvals or completed/failed/interrupted runs.
 */
export function buildAndroidThreadTransitionPayloads(input: {
  readonly previous: TrackedThreadNotificationState | undefined;
  readonly thread: EnvironmentThreadShell;
  readonly clubAgents?: ClubNamedAgentMap | undefined;
  readonly resolve?: MessageResolver;
}): ClubAndroidLocalNotificationPayload[] {
  const { previous, thread } = input;
  const resolve = input.resolve ?? m;
  if (!previous || thread.deletedAt || thread.archivedAt) return [];
  const clubKind = thread.club?.kind;
  const isActiveLocalGroup = isActiveLocalGroupClub(thread.club);
  if (clubKind !== "dm" && clubKind !== "task" && clubKind !== "room" && !isActiveLocalGroup) {
    return [];
  }

  const next = extractThreadNotificationState(thread, previous);
  const payloads: ClubAndroidLocalNotificationPayload[] = [];
  const deepLink = encodeThreadDeepLink(thread.environmentId, thread.id);
  const titleBase =
    resolveClubThreadTitle(thread, input.clubAgents).trim() ||
    (clubKind === "dm"
      ? resolve(msg("Direct message"))
      : isActiveLocalGroup
        ? resolve(msg("Group chat"))
        : resolve(msg("Task")));
  const pendingReq = thread.source.pendingRuntimeRequest;

  if (next.hasApproval && next.approvalKey !== null && previous.approvalKey !== next.approvalKey) {
    const dedupeKey =
      pendingReq?.confirmId !== undefined
        ? `thread-confirm:${thread.environmentId}:${pendingReq.confirmId}`
        : `thread-approval:${thread.environmentId}:${thread.id}:${next.approvalKey}`;
    payloads.push({
      dedupeKey,
      kind: "approval",
      channelId: channelIdForNotificationKind("approval"),
      title: resolve(msg("{title} · Confirmation needed", { title: titleBase })),
      body:
        pendingReq?.title?.trim() ||
        resolve(msg("Your agent is waiting for your confirmation. Tap to review.")),
      deepLink,
      data: {
        deepLink,
        environmentId: thread.environmentId,
        threadId: thread.id,
      },
    });
  }

  if (
    clubKind !== "room" &&
    next.terminalRunKey !== null &&
    previous.terminalRunKey !== next.terminalRunKey &&
    (clubKind === "dm" || isActiveLocalGroup || isTopLevelClubTask(thread))
  ) {
    const status = thread.latestRun?.status;
    const completedAtMs = Date.parse(thread.latestRun?.completedAt ?? "");
    const mergedWithPendingConfirm =
      status === "completed" &&
      next.hasApproval &&
      pendingReq?.confirmId !== undefined &&
      next.confirmNotifiedRunId === thread.latestRun?.runId &&
      next.confirmNotifiedAtMs !== null &&
      Number.isFinite(completedAtMs) &&
      completedAtMs - next.confirmNotifiedAtMs >= 0 &&
      completedAtMs - next.confirmNotifiedAtMs <= ANDROID_CONFIRM_COMPLETION_MERGE_WINDOW_MS;
    if (mergedWithPendingConfirm) {
      return payloads;
    }
    const kind: HubPushNotificationKind =
      clubKind === "dm" && status === "completed" ? "message" : "completed";
    const body =
      clubKind === "dm" && status === "completed"
        ? resolve(msg("Your agent replied. Tap to open."))
        : status === "failed"
          ? resolve(msg("The task failed. Tap to inspect."))
          : status === "interrupted"
            ? resolve(msg("The task stopped. Tap to inspect."))
            : resolve(msg("The task finished. Tap to view the result."));
    payloads.push({
      dedupeKey: `thread-run:${thread.environmentId}:${thread.id}:${next.terminalRunKey}`,
      kind,
      channelId: channelIdForNotificationKind(kind),
      title: titleBase,
      body,
      deepLink,
      data: {
        deepLink,
        environmentId: thread.environmentId,
        threadId: thread.id,
      },
    });
  }

  return payloads;
}

export function shouldDeliverAndroidOnlineNotification(input: {
  readonly kind: HubPushNotificationKind;
  readonly permissionGranted: boolean;
  readonly preferences: HubPushPreferences;
  readonly appState: string;
  readonly deepLinkOnScreen: string | null;
  readonly targetDeepLink: string;
}): boolean {
  if (!input.permissionGranted) return false;
  if (!input.preferences[clubPushPreferenceKey(input.kind)]) return false;
  if (
    input.appState === "active" &&
    input.deepLinkOnScreen !== null &&
    stripNotificationDeepLinkQuery(input.targetDeepLink) === input.deepLinkOnScreen
  ) {
    return false;
  }
  return true;
}

export function createRecentNotificationKeys(limit = 500) {
  const keys = new Set<string>();
  return {
    add(key: string): boolean {
      if (keys.has(key)) return false;
      keys.add(key);
      if (keys.size > limit) {
        const oldest = keys.values().next().value;
        if (oldest !== undefined) keys.delete(oldest);
      }
      return true;
    },
    clear() {
      keys.clear();
    },
  };
}

const deliveredKeys = createRecentNotificationKeys(500);

export async function deliverAndroidOnlineNotification(
  payload: ClubAndroidLocalNotificationPayload,
): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  const push = getClubPushNotificationSnapshot();
  if (
    !shouldDeliverAndroidOnlineNotification({
      kind: payload.kind,
      permissionGranted: push.permission === "granted",
      preferences: push.preferences,
      appState: AppState.currentState ?? "unknown",
      deepLinkOnScreen: getAgentNotificationDeepLinkOnScreen(),
      targetDeepLink: payload.deepLink,
    })
  ) {
    return false;
  }
  if (!deliveredKeys.add(payload.dedupeKey)) {
    return false;
  }
  try {
    await ensureClubAndroidNotificationChannels();
    await Notifications.scheduleNotificationAsync({
      content: {
        title: payload.title,
        body: payload.body,
        sound: true,
        data: payload.data,
        threadIdentifier: stripNotificationDeepLinkQuery(payload.deepLink),
      },
      trigger: { channelId: payload.channelId },
    });
    return true;
  } catch {
    return false;
  }
}
