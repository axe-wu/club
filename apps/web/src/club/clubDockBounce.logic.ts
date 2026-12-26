import { clubPushPreferenceKey } from "@t3tools/client-runtime/club-push-preferences";
import type {
  HubAgentApproval,
  HubLocalMessage,
  HubPushNotificationKind,
  HubPushPreferences,
  HubRoom,
  OrchestrationV2ClubThread,
} from "@t3tools/contracts";

/**
 * Mirrors what the Hub pushes to the phone for a live room message: a DM from another person
 * or another user's Agent (`dm_human` / `dm_agent`, excluding own Agent replies), or an @ of me
 * in a group or task. Muted DMs only alert when explicitly @mentioning the user.
 */
export function hubMessageBounceKind(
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

/**
 * A group task's recap card @-mentions the requester, but it announces the same completion as the
 * task room turning done. Like the Hub's APNs (one completion push, no @ push for the card), both
 * share one key so only the first to arrive alerts. Returns the task room id for a card that
 * @-mentions me, null for any other message.
 */
export function hubTaskCardCompletionRoomId(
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
  )
    return null;
  const body = message.body;
  const taskRoomId =
    body && typeof body === "object" && !Array.isArray(body) && "taskRoomId" in body
      ? body.taskRoomId
      : null;
  return typeof taskRoomId === "string" && taskRoomId ? taskRoomId : null;
}

/** Shared by the room-done event and the recap card so one completion alerts once. */
export function hubTaskCompletionKey(taskRoomId: string): string {
  return `room-done:${taskRoomId}:done`;
}

/** Someone else asking to use my Agent. */
export function hubApprovalBounceKind(
  approval: Pick<HubAgentApproval, "status" | "ownerUserId" | "requesterUserId">,
  myUserId: string,
): "approval" | null {
  return approval.status === "pending" &&
    approval.ownerUserId === myUserId &&
    approval.requesterUserId !== myUserId
    ? "approval"
    : null;
}

/**
 * Mirrors the local push relay: Club DM, task, group and participant threads only. Requests always
 * count as approvals; outcomes are completions, except a finished DM turn, which is an Agent DM reply.
 * Group and participant threads report outcomes through their room/task, never as standalone alerts.
 */
export function threadNotificationBounceKind(
  club: OrchestrationV2ClubThread | undefined,
  kind: "input" | "completion",
  status: string,
): HubPushNotificationKind | null {
  if (
    club?.kind !== "dm" &&
    club?.kind !== "group" &&
    club?.kind !== "task" &&
    club?.kind !== "room" &&
    club?.kind !== "participant"
  ) {
    return null;
  }
  if (
    kind === "input" &&
    (status === "approval" ||
      status === "input" ||
      status === "request" ||
      status === "auth_refresh")
  ) {
    return "approval";
  }
  if (club.kind === "room" || club.kind === "participant") return null;
  return kind === "completion" && (club.kind === "dm" || club.kind === "group")
    ? "message"
    : "completed";
}

export function shouldBounceDock(input: {
  readonly kind: HubPushNotificationKind | null;
  readonly dockBounceEnabled: boolean;
  readonly windowFocused: boolean;
  readonly preferences: HubPushPreferences;
  readonly zoomMuted?: boolean;
}): boolean {
  return (
    input.zoomMuted !== true &&
    input.kind !== null &&
    input.dockBounceEnabled &&
    !input.windowFocused &&
    input.preferences[clubPushPreferenceKey(input.kind)]
  );
}

/** 群任务由进行中转为已完成时提醒成员。 */
export function hubRoomCompletedBounceKind(
  previousTaskStatus: HubRoom["taskStatus"] | undefined,
  room: Pick<HubRoom, "kind" | "taskStatus">,
): "completed" | null {
  return room.kind === "task" && previousTaskStatus === "open" && room.taskStatus === "done"
    ? "completed"
    : null;
}

export function shouldShowHubDesktopNotification(input: {
  readonly kind: HubPushNotificationKind | null;
  readonly desktopNotificationsEnabled: boolean;
  readonly windowVisibleAndFocused: boolean;
  readonly preferences: HubPushPreferences;
  readonly zoomMuted?: boolean;
}): boolean {
  return (
    input.zoomMuted !== true &&
    input.kind !== null &&
    input.desktopNotificationsEnabled &&
    !input.windowVisibleAndFocused &&
    input.preferences[clubPushPreferenceKey(input.kind)]
  );
}

/** Foreground in-app toast for Hub events from another room; strictly paused in Zoom mode. */
export function shouldShowHubInAppToast(input: {
  readonly kind: HubPushNotificationKind | null;
  readonly inAppNotificationsEnabled: boolean;
  readonly windowVisibleAndFocused: boolean;
  readonly roomVisibleOnScreen: boolean;
  readonly preferences: HubPushPreferences;
  readonly zoomMuted?: boolean;
}): boolean {
  return (
    input.zoomMuted !== true &&
    input.kind !== null &&
    input.inAppNotificationsEnabled &&
    input.windowVisibleAndFocused &&
    !input.roomVisibleOnScreen &&
    input.preferences[clubPushPreferenceKey(input.kind)]
  );
}

/** Remembers the most recent keys so a replayed event bounces once. */
export function createRecentKeys(limit: number) {
  const keys = new Set<string>();
  return {
    /** True the first time a key is seen. */
    add(key: string): boolean {
      if (keys.has(key)) return false;
      keys.add(key);
      if (keys.size > limit) keys.delete(keys.values().next().value!);
      return true;
    },
    clear: () => keys.clear(),
  };
}
