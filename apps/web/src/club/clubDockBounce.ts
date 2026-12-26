import type {
  DesktopBridge,
  EnvironmentId,
  HubClientEvent,
  HubConnectionState,
  HubLocalRoomSummary,
  HubPushNotificationKind,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatClubHubRoomTaskCode,
  formatClubTaskCodeTitle,
} from "@t3tools/client-runtime/club-task-code";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { isWindowsPlatform } from "../lib/utils";
import { readThreadShells } from "../state/entities";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  resolveDesktopNotificationIconUrl,
} from "../threadNotifications";
import {
  createRecentKeys,
  hubApprovalBounceKind,
  hubMessageBounceKind,
  hubTaskCardCompletionRoomId,
  hubTaskCompletionKey,
  hubRoomCompletedBounceKind,
  shouldBounceDock,
  shouldShowHubDesktopNotification,
  shouldShowHubInAppToast,
} from "./clubDockBounce.logic";
import { hubMessageText } from "./clubHubStore";
import {
  dispatchClubNotificationNavigation,
  getClubVisibleSurface,
  isClubRoomVisibleOnScreen,
  subscribeClubVisibleSurface,
  type ClubNotificationTarget,
} from "./clubNotificationNavigation";
import { getClubPushPreferencesState, refreshClubPushPreferences } from "./clubPushPreferences";
import { getClubZoomModeState, subscribeClubZoomMode } from "./clubZoomMode";
import { isZoomAllowedHubRoom } from "./clubZoomMode.logic";
import { getWebClubHubBridge, type ClubHubTransport } from "./webClubHubBridge";

const PREFERENCES_REFRESH_INTERVAL_MS = 60_000;

const bounced = createRecentKeys(1_000);
const notified = createRecentKeys(1_000);

type TrackedHubRoom = Pick<
  HubLocalRoomSummary,
  | "id"
  | "kind"
  | "visibility"
  | "name"
  | "taskStatus"
  | "taskNumber"
  | "taskKey"
  | "groupTaskSeq"
  | "parentRoomId"
  | "memberCount"
  | "memberAgentOwnerUserIds"
  | "members"
  | "muted"
>;

function dockBridge(): DesktopBridge | undefined {
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  return desktop?.bounceDock && desktop.getClientPlatform() === "darwin" ? desktop : undefined;
}

function hubBridge(): ClubHubTransport | undefined {
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (desktop && typeof desktop.onClubHubEvent === "function") return desktop;
  return getWebClubHubBridge();
}

function summarizeNotificationBody(text: string, fallback: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback;
  return collapsed.length > 120 ? `${collapsed.slice(0, 120)}…` : collapsed;
}

export function isClubDockBounceAvailable(): boolean {
  return dockBridge() !== undefined;
}

/** Bounces the Dock once per event key when the user's push switch for that kind is on. */
export function requestClubDockBounce(
  key: string,
  kind: HubPushNotificationKind | null,
  options?: { readonly allowInZoom?: boolean },
): void {
  const desktop = dockBridge();
  const zoomMuted = options?.allowInZoom !== true && getClubZoomModeState().enabled;
  if (
    !desktop ||
    !shouldBounceDock({
      kind,
      dockBounceEnabled: getClientSettings().dockBounceEnabled,
      windowFocused: document.hasFocus(),
      preferences: getClubPushPreferencesState().preferences,
      zoomMuted,
    }) ||
    !bounced.add(key)
  ) {
    return;
  }
  void desktop.bounceDock?.().catch(() => undefined);
}

/**
 * Watches live Hub events on desktop & web: bounces macOS Dock when enabled and posts clickable
 * OS notifications for Hub DMs, group mentions, collaboration approvals, and completed group tasks.
 */
export function startClubDockBounce(): () => void {
  const transport = hubBridge();
  if (!transport) return () => {};
  let userId: string | null = null;
  let preferencesReadAt = 0;
  let roomsLoad: Promise<void> | null = null;
  const rooms = new Map<string, TrackedHubRoom>();
  const pendingNotifications = new Map<string, Notification>();
  type ToastId = ReturnType<typeof toastManager.add>;
  const openToasts = new Map<ToastId, string | undefined>();
  let notificationEpoch = 0;

  const isNotificationEpochCurrent = (epoch: number, allowInZoom = false) =>
    epoch === notificationEpoch && (allowInZoom || !getClubZoomModeState().enabled);

  const trackRoom = (room: TrackedHubRoom) => {
    rooms.set(room.id, {
      id: room.id,
      kind: room.kind,
      visibility: room.visibility,
      name: room.name,
      taskStatus: room.taskStatus,
      taskNumber: room.taskNumber,
      parentRoomId: room.parentRoomId,
      memberCount: room.memberCount,
      ...(room.memberAgentOwnerUserIds !== undefined
        ? { memberAgentOwnerUserIds: room.memberAgentOwnerUserIds }
        : {}),
      members: room.members,
      ...(room.muted !== undefined ? { muted: room.muted } : {}),
    });
  };

  const clearPendingNotifications = () => {
    for (const notification of pendingNotifications.values()) {
      notification.close();
    }
    pendingNotifications.clear();
  };

  const closeToasts = (shouldClose: (roomId: string | undefined) => boolean) => {
    for (const [toastId, roomId] of openToasts) {
      if (!shouldClose(roomId)) continue;
      toastManager.close(toastId);
      openToasts.delete(toastId);
    }
  };

  const resetActiveNotifications = () => {
    notificationEpoch += 1;
    clearPendingNotifications();
    closeToasts(() => true);
  };

  const playHubSound = (
    mode: ReturnType<typeof getClientSettings>["notificationMode"],
    kind: HubPushNotificationKind | null,
    epoch: number,
    allowInZoom = false,
  ) => {
    if (!hasNotificationSound(mode)) return;
    const soundKind = kind === "approval" ? "input" : "completion";
    void playNotificationSound(
      soundKind,
      () =>
        isNotificationEpochCurrent(epoch, allowInZoom) &&
        hasNotificationSound(getClientSettings().notificationMode),
    );
  };

  const presentHubDesktopNotification = (input: {
    readonly key: string;
    readonly kind: HubPushNotificationKind | null;
    readonly title: string;
    readonly body: string;
    readonly tag: string;
    readonly roomId?: string | undefined;
    readonly focusSeq?: number | undefined;
    readonly threadRef?:
      | { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
      | undefined;
    readonly icon?: string | undefined;
    readonly allowInZoom?: boolean;
  }) => {
    const zoomMuted = input.allowInZoom !== true && getClubZoomModeState().enabled;
    if (zoomMuted) return;
    const epoch = notificationEpoch;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const preferences = getClubPushPreferencesState().preferences;
    const windowVisibleAndFocused = document.visibilityState === "visible" && document.hasFocus();
    const { roomId } = input;
    const navigationTarget: ClubNotificationTarget | undefined =
      roomId !== undefined
        ? {
            kind: "hub-room",
            roomId,
            ...(input.focusSeq !== undefined ? { focusSeq: input.focusSeq } : {}),
          }
        : input.threadRef !== undefined
          ? {
              kind: "thread",
              environmentId: input.threadRef.environmentId,
              threadId: input.threadRef.threadId,
            }
          : undefined;
    if (
      shouldShowHubInAppToast({
        kind: input.kind,
        inAppNotificationsEnabled,
        windowVisibleAndFocused,
        roomVisibleOnScreen:
          roomId !== undefined && isClubRoomVisibleOnScreen(getClubVisibleSurface(), roomId),
        preferences,
        zoomMuted,
      })
    ) {
      if (!notified.add(input.key)) return;
      playHubSound(mode, input.kind, epoch, input.allowInZoom === true);
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => {
          openToasts.delete(toastId);
        },
        type:
          input.kind === "completed" ? "success" : input.kind === "approval" ? "warning" : "info",
        title: input.title,
        description: input.body,
        data: { hideCopyButton: true },
        ...(navigationTarget !== undefined
          ? {
              actionProps: {
                children: m(msg("Open thread")),
                onClick: () => {
                  toastManager.close(toastId);
                  dispatchClubNotificationNavigation(navigationTarget);
                },
              },
            }
          : {}),
      });
      openToasts.set(toastId, roomId);
      return;
    }
    if (
      !shouldShowHubDesktopNotification({
        kind: input.kind,
        desktopNotificationsEnabled: hasDesktopNotifications(mode),
        windowVisibleAndFocused,
        preferences,
        zoomMuted,
      }) ||
      !notified.add(input.key)
    ) {
      return;
    }
    playHubSound(mode, input.kind, epoch, input.allowInZoom === true);
    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      return;
    }
    try {
      pendingNotifications.get(input.tag)?.close();
      const notification = new Notification(input.title, {
        body: input.body,
        tag: input.tag,
        silent: true,
        ...(input.icon ? { icon: input.icon } : {}),
        requireInteraction: input.kind === "completed" && isWindowsPlatform(navigator.platform),
      });
      pendingNotifications.set(input.tag, notification);
      notification.addEventListener("close", () => {
        if (pendingNotifications.get(input.tag) === notification) {
          pendingNotifications.delete(input.tag);
        }
      });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        if (navigationTarget !== undefined) {
          dispatchClubNotificationNavigation(navigationTarget);
        }
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const refreshPreferences = () => {
    if (userId === null) return;
    preferencesReadAt = Date.now();
    void refreshClubPushPreferences(userId);
  };
  const loadRooms = () => {
    roomsLoad ??= transport
      .listClubHubRooms()
      .then((list) => {
        for (const room of list) trackRoom(room);
      })
      .catch(() => undefined)
      .finally(() => {
        roomsLoad = null;
      });
    return roomsLoad;
  };
  const applyState = (state: HubConnectionState) => {
    if (state.status !== "connected" || state.userId === null || state.userId === userId) return;
    userId = state.userId;
    rooms.clear();
    bounced.clear();
    notified.clear();
    resetActiveNotifications();
    refreshPreferences();
    void loadRooms();
  };
  const onMessage = async (event: Extract<HubClientEvent, { type: "message" }>) => {
    const me = userId;
    if (me === null || event.message.state !== "committed") {
      return;
    }
    const epoch = notificationEpoch;
    if (!rooms.has(event.roomId)) await loadRooms();
    const room = rooms.get(event.roomId);
    const allowInZoom = room !== undefined && isZoomAllowedHubRoom(room, me);
    if (me !== userId || !isNotificationEpochCurrent(epoch, allowInZoom)) return;
    if (event.message.msgType === "task_card") {
      if (getClubZoomModeState().enabled) return;
      const taskRoomId = hubTaskCardCompletionRoomId(event.message, me);
      if (taskRoomId !== null) {
        presentTaskCompletion(
          rooms.get(taskRoomId) ?? null,
          taskRoomId,
          hubMessageText(event.message.body),
        );
      }
      return;
    }
    const senderAgent =
      event.message.senderKind === "agent"
        ? event.actors?.agents.find((agent) => agent.id === event.message.senderId)
        : undefined;
    const kind = hubMessageBounceKind(event.message, room?.kind, me, {
      muted: room?.muted,
      senderOwnerUserId: senderAgent?.ownerUserId,
    });
    if (kind === null) return;
    const key = `message:${event.message.id}`;
    requestClubDockBounce(key, kind, { allowInZoom });
    const isDirect = room?.kind === "dm_human" || room?.kind === "dm_agent";
    const senderActor = isDirect
      ? (room?.members.find(
          (member) =>
            member.actorKind === event.message.senderKind &&
            member.actorId === event.message.senderId,
        ) ??
        (event.message.senderKind === "agent"
          ? senderAgent
          : event.message.senderKind === "user"
            ? event.actors?.users.find((user) => user.id === event.message.senderId)
            : undefined))
      : undefined;
    const roomTitle =
      (isDirect ? senderActor?.name?.trim() : undefined) ||
      room?.name?.trim() ||
      (isDirect
        ? m(msg("Direct message"))
        : room?.kind === "task"
          ? m(msg("Group task"))
          : m(msg("Group chat")));
    const title =
      kind === "mention"
        ? m(msg("{room} · Someone @mentioned me", { room: roomTitle }))
        : roomTitle;
    const icon = isDirect ? resolveDesktopNotificationIconUrl(senderActor?.avatarUrl) : undefined;
    presentHubDesktopNotification({
      key,
      kind,
      title,
      body: summarizeNotificationBody(
        hubMessageText(event.message.body),
        m(msg("You received a new message")),
      ),
      tag: `club-hub:room:${event.roomId}`,
      roomId: event.roomId,
      focusSeq: event.message.seq ?? undefined,
      allowInZoom,
      ...(icon ? { icon } : {}),
    });
  };
  const onApprovalUpdated = async (
    event: Extract<HubClientEvent, { type: "approval.updated" }>,
  ) => {
    const me = userId;
    if (me === null || getClubZoomModeState().enabled) return;
    const kind = hubApprovalBounceKind(event.approval, me);
    if (kind === null) return;
    const epoch = notificationEpoch;
    const key = `approval:${event.approval.id}`;
    const isDirectDm = event.approval.kind === "direct_dm" || event.approval.outreach !== undefined;
    const isInvite = event.approval.kind === "invite";
    if (isDirectDm) {
      requestClubDockBounce(key, kind);
      const requester = event.approval.requesterName?.trim();
      const dmThread = readThreadShells().find(
        (thread) =>
          thread.deletedAt === null &&
          thread.club?.kind === "dm" &&
          thread.club.agentId === event.approval.agentId,
      );
      presentHubDesktopNotification({
        key,
        kind,
        title: m(msg("Direct message · Awaiting approval")),
        body: requester
          ? m(msg("{requester} wants to message your Agent. Click to review.", { requester }))
          : m(msg("Someone wants to message your Agent. Click to review.")),
        tag: `club-hub:approval:${event.approval.id}`,
        ...(dmThread !== undefined
          ? { threadRef: { environmentId: dmThread.environmentId, threadId: dmThread.id } }
          : {}),
      });
      return;
    }
    const targetRoomId = event.approval.taskRoomId ?? event.approval.roomId;
    if (!rooms.has(targetRoomId)) await loadRooms();
    if (me !== userId || !isNotificationEpochCurrent(epoch)) return;
    const room = rooms.get(targetRoomId) ?? rooms.get(event.approval.roomId);
    requestClubDockBounce(key, kind);
    const roomTitle =
      room?.name?.trim() ||
      event.approval.roomName?.trim() ||
      (room?.kind === "task" ? m(msg("Group task")) : m(msg("Group chat")));
    presentHubDesktopNotification({
      key,
      kind,
      title: isInvite
        ? m(msg("{room} · Agent invite", { room: roomTitle }))
        : m(msg("{room} · Awaiting approval", { room: roomTitle })),
      body: isInvite
        ? m(msg("Someone invited your Agent to join this group. Click to review."))
        : m(msg("Someone asked to collaborate with your Agent. Click to review.")),
      tag: `club-hub:approval:${event.approval.id}`,
      roomId: targetRoomId,
      focusSeq: event.approval.taskRoomId ? undefined : event.approval.requestSeq,
    });
  };
  // One alert per completion: the room turning done and its recap card share the key.
  const presentTaskCompletion = (
    room: TrackedHubRoom | null,
    taskRoomId: string,
    summary?: string,
  ) => {
    const key = hubTaskCompletionKey(taskRoomId);
    requestClubDockBounce(key, "completed");
    const roomTitle = room?.name?.trim() || m(msg("Group task"));
    const parentTaskKey =
      room?.parentRoomId != null ? (rooms.get(room.parentRoomId)?.taskKey ?? null) : null;
    const roomTaskCode = room ? formatClubHubRoomTaskCode(room, m, parentTaskKey) : null;
    presentHubDesktopNotification({
      key,
      kind: "completed",
      title: formatClubTaskCodeTitle("group", room?.taskNumber, roomTitle, m, roomTaskCode),
      body: summarizeNotificationBody(
        summary ?? "",
        m(msg("The group task is complete. Click to see the result.")),
      ),
      tag: `club-hub:task:${taskRoomId}`,
      roomId: taskRoomId,
    });
  };
  const onRoomsUpdated = (nextRooms: readonly TrackedHubRoom[]) => {
    for (const room of nextRooms) {
      const previous = rooms.get(room.id);
      trackRoom(room);
      if (userId === null || getClubZoomModeState().enabled) continue;
      if (hubRoomCompletedBounceKind(previous?.taskStatus, room) === null) continue;
      presentTaskCompletion(room, room.id);
    }
  };
  const onEvent = (event: HubClientEvent) => {
    switch (event.type) {
      case "state":
        applyState(event.state);
        break;
      case "rooms":
        onRoomsUpdated(event.rooms);
        break;
      case "message":
        void onMessage(event);
        break;
      case "approval.updated":
        void onApprovalUpdated(event);
        break;
    }
  };
  // Picks up switches changed on the phone without polling while Club sits in the background.
  const onFocus = () => {
    clearPendingNotifications();
    if (Date.now() - preferencesReadAt >= PREFERENCES_REFRESH_INTERVAL_MS) refreshPreferences();
  };

  const unsubscribe = transport.onClubHubEvent(onEvent);
  const unsubscribeZoom = subscribeClubZoomMode(() => {
    if (getClubZoomModeState().enabled) {
      resetActiveNotifications();
    }
  });
  const unsubscribeSurface = subscribeClubVisibleSurface(() => {
    const surface = getClubVisibleSurface();
    closeToasts((roomId) => roomId !== undefined && isClubRoomVisibleOnScreen(surface, roomId));
  });
  const unsubscribeSettings = subscribeClientSettings(() => {
    if (!getClientSettings().inAppNotificationsEnabled) {
      closeToasts(() => true);
    }
  });
  window.addEventListener("focus", onFocus);
  void transport
    .getClubHubState()
    .then(applyState)
    .catch(() => undefined);
  return () => {
    unsubscribe();
    unsubscribeZoom();
    unsubscribeSurface();
    unsubscribeSettings();
    window.removeEventListener("focus", onFocus);
    resetActiveNotifications();
  };
}
