import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  previewStreamControlLabel,
  type PreviewStreamControl,
  type PreviewStreamTimeout,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { DeviceSession, PreviewSessionSnapshot } from "@t3tools/contracts";

import type { ClubExpandedPreview } from "~/club/ClubWorkspaceLayout";

export function isClubBrowserExpandedForThread(input: {
  readonly expandedPreview: ClubExpandedPreview | null;
  readonly threadKey: string | null;
  readonly sessions: Readonly<Record<string, PreviewSessionSnapshot>>;
}): boolean {
  const { expandedPreview, threadKey, sessions } = input;
  if (!expandedPreview || expandedPreview.kind !== "browser" || !threadKey) return false;
  if (scopedThreadKey(expandedPreview.threadRef) !== threadKey) return false;
  return Boolean(sessions[expandedPreview.tabId]);
}

export function isClubDeviceExpandedForThread(input: {
  readonly expandedPreview: ClubExpandedPreview | null;
  readonly threadKey: string | null;
  readonly deviceSessions: ReadonlyArray<Pick<DeviceSession, "threadId" | "hostId" | "deviceId">>;
}): boolean {
  const { expandedPreview, threadKey, deviceSessions } = input;
  if (!expandedPreview || expandedPreview.kind !== "device" || !threadKey) return false;
  if (scopedThreadKey(expandedPreview.threadRef) !== threadKey) return false;
  return deviceSessions.some(
    (session) =>
      session.threadId === expandedPreview.threadRef.threadId &&
      session.hostId === expandedPreview.hostId &&
      session.deviceId === expandedPreview.deviceId,
  );
}

export function shouldDismissExpandedClubBrowser(input: {
  readonly listLoaded: boolean;
  readonly closing: boolean;
  readonly sessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  readonly tabId: string;
}): boolean {
  return input.listLoaded && !input.closing && !input.sessions[input.tabId];
}

export function nextClubBrowserTabIdAfterClose(
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
  closingTabId: string,
): string | null {
  const index = sessions.findIndex((session) => session.tabId === closingTabId);
  if (index === -1) return sessions[0]?.tabId ?? null;
  const remaining = sessions.filter((session) => session.tabId !== closingTabId);
  if (remaining.length === 0) return null;
  return remaining[Math.min(index, remaining.length - 1)]?.tabId ?? null;
}

export function clubBrowserTabLabel(
  snapshot: Pick<PreviewSessionSnapshot, "navStatus"> | null | undefined,
  fallback: string,
): string {
  if (!snapshot || snapshot.navStatus._tag === "Idle") return fallback;
  if (snapshot.navStatus.title.trim().length > 0) return snapshot.navStatus.title;
  try {
    return new URL(snapshot.navStatus.url).host || fallback;
  } catch {
    return fallback;
  }
}

export function resolveServerBrowserStatusLabel(input: {
  readonly streamPhase: "connecting" | "waiting" | "ready";
  readonly streamTimeout: PreviewStreamTimeout | null;
  readonly control: PreviewStreamControl | null;
  readonly activationLabel?: string | undefined;
  readonly labels: {
    readonly connectionTimedOut: string;
    readonly firstFrameTimedOut: string;
    readonly waitingForFrames: string;
    readonly agentHasControl: string;
    readonly anotherViewerHasControl: string;
  };
  readonly resolveControlLabel: Parameters<typeof previewStreamControlLabel>[1];
}): string {
  if (input.streamTimeout === "connection") return input.labels.connectionTimedOut;
  if (input.streamTimeout === "frame") return input.labels.firstFrameTimedOut;
  if (input.streamPhase === "waiting") return input.labels.waitingForFrames;
  if (input.activationLabel && input.control && !input.control.canOperate) {
    if (input.control.controller === "agent") return input.labels.agentHasControl;
    if (input.control.controller === "another-viewer") return input.labels.anotherViewerHasControl;
    return input.activationLabel;
  }
  return previewStreamControlLabel(input.control, input.resolveControlLabel);
}
