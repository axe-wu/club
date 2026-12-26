import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  DeviceHostId,
  DeviceHostSummary,
  DeviceId,
  DevicePlatform,
  DeviceServiceState,
  DiscoveredLocalServer,
  EnvironmentId,
  PreviewSessionSnapshot,
  ProjectScript,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { clubBrowserTabLabel } from "../components/preview/clubBrowserPresentation";
import { getConfiguredPreviewUrls } from "../components/preview/previewEmptyStateLogic";
import { m, type MessageResolver } from "../i18n/messages";
import { boundConfiguredLocalServerUrls } from "../portDiscoveryState";

export interface ClubServerProjectLike {
  readonly environmentId: EnvironmentId;
  readonly archivedAt?: string | null | undefined;
  readonly scripts: ReadonlyArray<ProjectScript>;
}

/** Collects bounded, deduplicated local preview URLs configured on active projects in an environment. */
export function collectEnvironmentConfiguredServerUrls(
  projects: ReadonlyArray<ClubServerProjectLike>,
  environmentId: EnvironmentId,
): ReadonlyArray<string> {
  const urls: string[] = [];
  for (const project of projects) {
    if (project.environmentId !== environmentId || project.archivedAt != null) continue;
    urls.push(...getConfiguredPreviewUrls(project.scripts));
  }
  return boundConfiguredLocalServerUrls(urls);
}

export function isOwnedDiscoveredServer(server: DiscoveredLocalServer): boolean {
  return server.terminal !== null || (server.agent ?? null) !== null;
}

export function formatDiscoveredServerSourceMeta(
  server: DiscoveredLocalServer,
  ownerLabel: string | null,
  resolve: MessageResolver = m,
): string {
  const sourceKind =
    server.terminal !== null
      ? resolve(msg("Terminal"))
      : (server.agent ?? null) !== null
        ? "Agent"
        : resolve(msg("Local service"));
  return [sourceKind, server.processName, ownerLabel].filter(Boolean).join(" · ");
}

export interface ClubRunningBrowserEntry {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly snapshot: PreviewSessionSnapshot;
}

export interface ClubRunningDeviceEntry {
  readonly environmentId: EnvironmentId;
  readonly hostId: DeviceHostId;
  readonly hostLabel: string | null;
  readonly hostKind: DeviceHostSummary["kind"] | undefined;
  readonly deviceId: DeviceId;
  readonly platform: DevicePlatform;
  readonly name: string;
  readonly version: string;
  /** `null` when the device is absent from `state.devices` (e.g. unplugged physical device or transient listing miss). */
  readonly physical: boolean | null;
  readonly booted: boolean;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly primaryThreadId: ThreadId | null;
  /** True for a thread-scoped entry when another thread also holds a session on the same device. */
  readonly sharedWithOtherThreads: boolean;
}

export interface EnvironmentDeviceStateInput {
  readonly environmentId: EnvironmentId;
  readonly state: Pick<DeviceServiceState, "hostStatus" | "hosts" | "devices" | "sessions">;
}

export type DeviceQuickCloseMode = "shutdown" | "close-session";

function compareBrowserEntries(a: ClubRunningBrowserEntry, b: ClubRunningBrowserEntry): number {
  return (
    b.snapshot.updatedAt.localeCompare(a.snapshot.updatedAt) ||
    a.environmentId.localeCompare(b.environmentId) ||
    a.threadId.localeCompare(b.threadId) ||
    a.tabId.localeCompare(b.tabId)
  );
}

function compareDeviceEntries(a: ClubRunningDeviceEntry, b: ClubRunningDeviceEntry): number {
  const boundOrder = Number(b.primaryThreadId !== null) - Number(a.primaryThreadId !== null);
  if (boundOrder !== 0) return boundOrder;
  return (
    a.name.localeCompare(b.name) ||
    a.environmentId.localeCompare(b.environmentId) ||
    a.hostId.localeCompare(b.hostId) ||
    a.deviceId.localeCompare(b.deviceId)
  );
}

/** Collects active built-in browser tabs across connected environments from previewStateStore. */
export function collectGlobalRunningBrowsers(
  activeByThreadKey: Readonly<
    Record<string, { readonly sessions: Readonly<Record<string, PreviewSessionSnapshot>> }>
  >,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
): ReadonlyArray<ClubRunningBrowserEntry> {
  const items: ClubRunningBrowserEntry[] = [];
  for (const [threadKey, state] of Object.entries(activeByThreadKey)) {
    const ref = parseScopedThreadKey(threadKey);
    if (ref === null || !connectedEnvironmentIds.has(ref.environmentId)) continue;
    for (const snapshot of Object.values(state.sessions)) {
      items.push({
        environmentId: ref.environmentId,
        threadId: ref.threadId,
        tabId: snapshot.tabId,
        snapshot,
      });
    }
  }
  return items.toSorted(compareBrowserEntries);
}

/** Collects active built-in browser tabs owned by a single thread. */
export function collectThreadRunningBrowsers(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>>,
): ReadonlyArray<ClubRunningBrowserEntry> {
  return Object.values(sessions)
    .map((snapshot) => ({
      environmentId,
      threadId,
      tabId: snapshot.tabId,
      snapshot,
    }))
    .toSorted(compareBrowserEntries);
}

function formatCompactBrowserUrl(
  snapshot: Pick<PreviewSessionSnapshot, "navStatus">,
): string | null {
  if (snapshot.navStatus._tag === "Idle") return null;
  try {
    const parsed = new URL(snapshot.navStatus.url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}` || snapshot.navStatus.url;
  } catch {
    return snapshot.navStatus.url;
  }
}

export function formatRunningBrowserTitle(
  snapshot: Pick<PreviewSessionSnapshot, "navStatus">,
  resolve: MessageResolver = m,
): string {
  return clubBrowserTabLabel(snapshot, resolve(msg("Built-in browser")));
}

export function formatRunningBrowserMeta(
  snapshot: Pick<PreviewSessionSnapshot, "navStatus">,
  ownerLabel: string | null,
  resolve: MessageResolver = m,
  options?: { readonly showKind?: boolean },
): string {
  const showKind = options?.showKind ?? true;
  const browserKind = showKind ? resolve(msg("Built-in browser")) : null;
  if (ownerLabel !== null) {
    return [browserKind, ownerLabel].filter(Boolean).join(" · ");
  }
  const primaryTitle = formatRunningBrowserTitle(snapshot, resolve);
  const compactUrl = formatCompactBrowserUrl(snapshot);
  const urlPart = compactUrl && compactUrl !== primaryTitle ? compactUrl : null;
  return [browserKind, urlPart].filter(Boolean).join(" · ");
}

/**
 * Collects active device sessions and booted unbound virtual simulators across environments,
 * deduplicated by `environmentId + hostId + deviceId`.
 */
export function collectGlobalRunningDevices(
  inputs: ReadonlyArray<EnvironmentDeviceStateInput>,
): ReadonlyArray<ClubRunningDeviceEntry> {
  const byKey = new Map<string, ClubRunningDeviceEntry>();

  for (const { environmentId, state } of inputs) {
    if (state.hostStatus === "disabled") continue;
    const hostById = new Map(state.hosts.map((host) => [host.id, host] as const));
    const deviceByKey = new Map(
      state.devices.map((device) => [`${device.hostId}\u0000${device.id}`, device] as const),
    );

    const sessionsByDeviceKey = new Map<string, Array<(typeof state.sessions)[number]>>();
    for (const session of state.sessions) {
      const key = `${environmentId}\u0000${session.hostId}\u0000${session.deviceId}`;
      const list = sessionsByDeviceKey.get(key);
      if (list) list.push(session);
      else sessionsByDeviceKey.set(key, [session]);
    }

    for (const [key, sessions] of sessionsByDeviceKey) {
      const sorted = sessions.toSorted((a, b) => b.openedAt.localeCompare(a.openedAt));
      const latest = sorted[0]!;
      const threadIds: ThreadId[] = [];
      for (const session of sorted) {
        if (!threadIds.includes(session.threadId)) threadIds.push(session.threadId);
      }
      const device = deviceByKey.get(`${latest.hostId}\u0000${latest.deviceId}`);
      const host = hostById.get(latest.hostId);
      byKey.set(key, {
        environmentId,
        hostId: latest.hostId,
        hostLabel: host?.label ?? null,
        hostKind: host?.kind,
        deviceId: latest.deviceId,
        platform: device?.platform ?? latest.platform,
        name: device?.name ?? latest.deviceId,
        version: device?.version ?? "",
        physical: device ? device.physical : null,
        booted: device?.booted ?? false,
        threadIds,
        primaryThreadId: threadIds[0] ?? null,
        sharedWithOtherThreads: false,
      });
    }

    for (const device of state.devices) {
      if (!device.booted || device.physical) continue;
      const key = `${environmentId}\u0000${device.hostId}\u0000${device.id}`;
      if (byKey.has(key)) continue;
      const host = hostById.get(device.hostId);
      byKey.set(key, {
        environmentId,
        hostId: device.hostId,
        hostLabel: host?.label ?? null,
        hostKind: host?.kind,
        deviceId: device.id,
        platform: device.platform,
        name: device.name,
        version: device.version,
        physical: false,
        booted: true,
        threadIds: [],
        primaryThreadId: null,
        sharedWithOtherThreads: false,
      });
    }
  }

  return [...byKey.values()].toSorted(compareDeviceEntries);
}

/** Collects active devices bound to a single thread, deduplicated by `hostId + deviceId`. */
export function collectThreadRunningDevices(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  state: Pick<DeviceServiceState, "hostStatus" | "hosts" | "devices" | "sessions"> | null,
): ReadonlyArray<ClubRunningDeviceEntry> {
  if (!state || state.hostStatus === "disabled") return [];
  const hostById = new Map(state.hosts.map((host) => [host.id, host] as const));
  const deviceByKey = new Map<string, DeviceServiceState["devices"][number]>(
    state.devices.map((device) => [`${device.hostId}\u0000${device.id}`, device]),
  );
  const byKey = new Map<string, ClubRunningDeviceEntry>();
  const threadSessions = state.sessions
    .filter((session) => session.threadId === threadId)
    .toSorted((a, b) => b.openedAt.localeCompare(a.openedAt));

  for (const session of threadSessions) {
    const key = `${session.hostId}\u0000${session.deviceId}`;
    if (byKey.has(key)) continue;
    const device = deviceByKey.get(key);
    const host = hostById.get(session.hostId);
    const sharedWithOtherThreads = state.sessions.some(
      (other) =>
        other.hostId === session.hostId &&
        other.deviceId === session.deviceId &&
        other.threadId !== threadId,
    );
    byKey.set(key, {
      environmentId,
      hostId: session.hostId,
      hostLabel: host?.label ?? null,
      hostKind: host?.kind,
      deviceId: session.deviceId,
      platform: device?.platform ?? session.platform,
      name: device?.name ?? session.deviceId,
      version: device?.version ?? "",
      physical: device ? device.physical : null,
      booted: device?.booted ?? false,
      threadIds: [threadId],
      primaryThreadId: threadId,
      sharedWithOtherThreads,
    });
  }

  return [...byKey.values()].toSorted(compareDeviceEntries);
}

export type DeviceQuickCloseAction =
  | { readonly kind: "shutdown" }
  | { readonly kind: "close-if-unused"; readonly threadId: ThreadId }
  | { readonly kind: "close-session"; readonly threadIds: ReadonlyArray<ThreadId> };

/**
 * Confirmed virtual simulators (`physical === false`) and Simlock leases power off / return to pool
 * when unshared. Physical devices, devices absent from `state.devices` (`physical === null`), and
 * thread-scoped views shared with another thread only end the targeted session(s).
 */
export function resolveDeviceQuickCloseMode(input: {
  readonly physical: boolean | null;
  readonly hostKind: DeviceHostSummary["kind"] | undefined;
  readonly sharedWithOtherThreads?: boolean;
}): DeviceQuickCloseMode {
  if (input.sharedWithOtherThreads) return "close-session";
  if (input.hostKind === "simlock") return "shutdown";
  return input.physical === false ? "shutdown" : "close-session";
}

/**
 * Thread scope always routes confirmed virtual/Simlock entries through `device.close({ shutdownIfUnused: true })`
 * so the server decides under `lifecycleLock`; global scope shuts down directly.
 */
export function resolveDeviceQuickCloseAction(
  entry: Pick<
    ClubRunningDeviceEntry,
    "physical" | "hostKind" | "sharedWithOtherThreads" | "primaryThreadId" | "threadIds"
  >,
  scope: "global" | "thread",
): DeviceQuickCloseAction {
  const canShutdown = entry.hostKind === "simlock" || entry.physical === false;
  if (scope === "thread" && entry.primaryThreadId !== null) {
    return canShutdown
      ? { kind: "close-if-unused", threadId: entry.primaryThreadId }
      : { kind: "close-session", threadIds: [entry.primaryThreadId] };
  }
  const mode = resolveDeviceQuickCloseMode({
    physical: entry.physical,
    hostKind: entry.hostKind,
    sharedWithOtherThreads: entry.sharedWithOtherThreads,
  });
  return mode === "shutdown"
    ? { kind: "shutdown" }
    : { kind: "close-session", threadIds: entry.threadIds };
}

export function formatRunningDeviceMeta(
  entry: Pick<
    ClubRunningDeviceEntry,
    "platform" | "version" | "hostKind" | "hostLabel" | "threadIds"
  >,
  options: {
    readonly showOwnership: boolean;
    readonly ownerLabel: string | null;
  },
  resolve: MessageResolver = m,
): string {
  const platformMeta = entry.version.trim() || (entry.platform === "ios" ? "iOS" : "Android");
  const remoteHost = entry.hostKind && entry.hostKind !== "local" ? entry.hostLabel : null;
  const ownership = !options.showOwnership
    ? null
    : entry.threadIds.length === 0
      ? resolve(msg("Not bound to a task"))
      : entry.threadIds.length > 1 && options.ownerLabel
        ? `${options.ownerLabel} (+${entry.threadIds.length - 1})`
        : options.ownerLabel;
  return [platformMeta, remoteHost, ownership].filter(Boolean).join(" · ");
}

export function countClubRunningResources(counts: {
  readonly servers: number;
  readonly browsers: number;
  readonly devices: number;
}): number {
  return counts.servers + counts.browsers + counts.devices;
}
