import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  DeviceHostId,
  DeviceId,
  EnvironmentId,
  PreviewTabId,
  ThreadId,
  type DeviceHostSummary,
  type DeviceSession,
  type DeviceSummary,
  type DiscoveredLocalServer,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectEnvironmentConfiguredServerUrls,
  collectGlobalRunningBrowsers,
  collectGlobalRunningDevices,
  collectThreadRunningBrowsers,
  collectThreadRunningDevices,
  countClubRunningResources,
  formatDiscoveredServerSourceMeta,
  isOwnedDiscoveredServer,
  resolveDeviceQuickCloseAction,
  resolveDeviceQuickCloseMode,
  type ClubServerProjectLike,
} from "./clubServers.logic";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_OTHER = EnvironmentId.make("env-other");
const THREAD_ID = ThreadId.make("thread-1");
const THREAD_OTHER = ThreadId.make("thread-2");
const HOST_LOCAL = DeviceHostId.make("local");
const HOST_SSH = DeviceHostId.make("ssh-mac");

function script(previewUrl?: string) {
  return {
    id: "dev",
    name: "Dev",
    command: "pnpm dev",
    icon: "play" as const,
    runOnWorktreeCreate: false,
    ...(previewUrl === undefined ? {} : { previewUrl }),
  };
}

function previewSnapshot(
  threadId: ThreadId,
  tabId: string,
  updatedAt: string,
  url = "http://localhost:5173",
  title = "App",
): PreviewSessionSnapshot {
  return {
    threadId,
    tabId: PreviewTabId.make(tabId),
    navStatus: { _tag: "Success", url, title },
    canGoBack: false,
    canGoForward: false,
    updatedAt,
  };
}

function deviceSummary(overrides: Partial<DeviceSummary> & { id: string }): DeviceSummary {
  return {
    hostId: HOST_LOCAL,
    platform: "ios",
    name: "iPhone Duo",
    version: "iOS 18.2",
    booted: true,
    physical: false,
    ...overrides,
    id: DeviceId.make(overrides.id),
  };
}

function deviceSession(overrides: Partial<DeviceSession> & { deviceId: string }): DeviceSession {
  return {
    threadId: THREAD_ID,
    hostId: HOST_LOCAL,
    platform: "ios",
    openedAt: "2026-12-25T10:00:00.000Z",
    ...overrides,
    deviceId: DeviceId.make(overrides.deviceId),
  };
}

function hostSummary(
  id: DeviceHostId,
  kind: DeviceHostSummary["kind"],
  label: string,
): DeviceHostSummary {
  return {
    id,
    kind,
    label,
    platforms: [],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
}

describe("clubServers.logic", () => {
  it("collects loopback preview URLs from active projects in the target environment only", () => {
    const projects: ClubServerProjectLike[] = [
      {
        environmentId: ENV_LOCAL,
        archivedAt: null,
        scripts: [
          script("http://localhost:5173/app"),
          script("http://127.0.0.1:3000"),
          script("https://example.com/not-local"),
          script("http://localhost:5173/app#dup"),
        ],
      },
      {
        environmentId: ENV_LOCAL,
        archivedAt: "2026-11-01T00:00:00.000Z",
        scripts: [script("http://localhost:4000")],
      },
      {
        environmentId: ENV_OTHER,
        archivedAt: null,
        scripts: [script("http://localhost:8080")],
      },
    ];

    expect(collectEnvironmentConfiguredServerUrls(projects, ENV_LOCAL)).toEqual([
      "http://localhost:5173/app",
      "http://127.0.0.1:3000/",
    ]);
  });

  it("distinguishes terminal, agent, and configured local server metadata and ownership", () => {
    const base: DiscoveredLocalServer = {
      host: "localhost",
      port: 5173,
      url: "http://localhost:5173",
      processName: "node",
      pid: 1234,
      terminal: null,
      agent: null,
    };

    expect(isOwnedDiscoveredServer(base)).toBe(false);
    expect(formatDiscoveredServerSourceMeta(base, null)).toBe("Local service · node");

    const agentServer: DiscoveredLocalServer = {
      ...base,
      agent: { threadId: THREAD_ID },
    };
    expect(isOwnedDiscoveredServer(agentServer)).toBe(true);
    expect(formatDiscoveredServerSourceMeta(agentServer, "小助手")).toBe("Agent · node · 小助手");

    const terminalServer: DiscoveredLocalServer = {
      ...base,
      terminal: { threadId: THREAD_ID, terminalId: "term-1" },
    };
    expect(isOwnedDiscoveredServer(terminalServer)).toBe(true);
    expect(formatDiscoveredServerSourceMeta(terminalServer, "任务 A")).toBe(
      "Terminal · node · 任务 A",
    );
  });

  it("collects built-in browser tabs only for connected environments and per thread", () => {
    const localKey = scopedThreadKey(scopeThreadRef(ENV_LOCAL, THREAD_ID));
    const offlineKey = scopedThreadKey(scopeThreadRef(ENV_OTHER, THREAD_OTHER));
    const tabOld = previewSnapshot(THREAD_ID, "tab-old", "2026-12-25T10:00:00.000Z");
    const tabNew = previewSnapshot(THREAD_ID, "tab-new", "2026-12-25T10:05:00.000Z");
    const tabOffline = previewSnapshot(THREAD_OTHER, "tab-offline", "2026-12-25T10:06:00.000Z");

    const globalBrowsers = collectGlobalRunningBrowsers(
      {
        [localKey]: { sessions: { "tab-old": tabOld, "tab-new": tabNew } },
        [offlineKey]: { sessions: { "tab-offline": tabOffline } },
        "invalid-key": { sessions: { broken: tabOffline } },
      },
      new Set([ENV_LOCAL]),
    );
    expect(globalBrowsers.map((entry) => entry.tabId)).toEqual(["tab-new", "tab-old"]);

    const threadBrowsers = collectThreadRunningBrowsers(ENV_LOCAL, THREAD_ID, {
      "tab-old": tabOld,
      "tab-new": tabNew,
    });
    expect(threadBrowsers.map((entry) => entry.tabId)).toEqual(["tab-new", "tab-old"]);
  });

  it("deduplicates global devices by environmentId+hostId+deviceId and separates bound vs unbound virtual simulators", () => {
    const devices = collectGlobalRunningDevices([
      {
        environmentId: ENV_LOCAL,
        state: {
          hostStatus: "ready",
          hosts: [
            hostSummary(HOST_LOCAL, "local", "This machine"),
            hostSummary(HOST_SSH, "ssh", "Mac Mini"),
          ],
          devices: [
            // Bound to two threads -> deduplicated into one entry with latest thread primary
            deviceSummary({ id: "sim-bound", name: "iPhone Duo" }),
            // Booted virtual simulator with no bound thread -> included as unbound
            deviceSummary({ id: "sim-unbound", name: "iPhone 16" }),
            // Shut down virtual simulator -> excluded
            deviceSummary({ id: "sim-off", name: "iPhone 15", booted: false }),
            // Physical phone without bound session -> excluded
            deviceSummary({ id: "usb-idle", name: "My iPhone", physical: true }),
            // Physical phone WITH bound session -> included
            deviceSummary({ id: "usb-bound", name: "Work iPhone", physical: true }),
            // Same deviceId on a different host -> kept distinct
            deviceSummary({
              id: "sim-unbound",
              hostId: HOST_SSH,
              name: "Remote Pixel",
              platform: "android",
            }),
          ],
          sessions: [
            deviceSession({
              deviceId: "sim-bound",
              threadId: THREAD_ID,
              openedAt: "2026-12-25T10:00:00.000Z",
            }),
            deviceSession({
              deviceId: "sim-bound",
              threadId: THREAD_OTHER,
              openedAt: "2026-12-25T10:10:00.000Z",
            }),
            deviceSession({
              deviceId: "usb-bound",
              threadId: THREAD_ID,
              openedAt: "2026-12-25T10:05:00.000Z",
            }),
          ],
        },
      },
      {
        // Disabled host status should contribute nothing
        environmentId: ENV_OTHER,
        state: {
          hostStatus: "disabled",
          hosts: [hostSummary(HOST_LOCAL, "local", "Remote")],
          devices: [deviceSummary({ id: "sim-disabled", name: "Ignored Sim" })],
          sessions: [deviceSession({ deviceId: "sim-disabled" })],
        },
      },
    ]);

    expect(
      devices.map((entry) => ({
        env: entry.environmentId,
        host: entry.hostId,
        id: entry.deviceId,
        primaryThreadId: entry.primaryThreadId,
        threadIds: entry.threadIds,
        physical: entry.physical,
      })),
    ).toEqual([
      {
        env: ENV_LOCAL,
        host: HOST_LOCAL,
        id: DeviceId.make("sim-bound"),
        primaryThreadId: THREAD_OTHER,
        threadIds: [THREAD_OTHER, THREAD_ID],
        physical: false,
      },
      {
        env: ENV_LOCAL,
        host: HOST_LOCAL,
        id: DeviceId.make("usb-bound"),
        primaryThreadId: THREAD_ID,
        threadIds: [THREAD_ID],
        physical: true,
      },
      {
        env: ENV_LOCAL,
        host: HOST_LOCAL,
        id: DeviceId.make("sim-unbound"),
        primaryThreadId: null,
        threadIds: [],
        physical: false,
      },
      {
        env: ENV_LOCAL,
        host: HOST_SSH,
        id: DeviceId.make("sim-unbound"),
        primaryThreadId: null,
        threadIds: [],
        physical: false,
      },
    ]);
  });

  it("collects only bound devices for a thread, tracks shared sessions, and sums badge counts", () => {
    const state = {
      hostStatus: "ready" as const,
      hosts: [hostSummary(HOST_LOCAL, "local", "This machine")],
      devices: [
        deviceSummary({ id: "sim-sole", name: "iPhone Duo" }),
        deviceSummary({ id: "sim-shared", name: "iPhone 17 Pro" }),
        deviceSummary({ id: "sim-other", name: "iPhone 16" }),
      ],
      sessions: [
        deviceSession({ deviceId: "sim-sole", threadId: THREAD_ID }),
        deviceSession({ deviceId: "sim-shared", threadId: THREAD_ID }),
        deviceSession({ deviceId: "sim-shared", threadId: THREAD_OTHER }),
        deviceSession({ deviceId: "sim-other", threadId: THREAD_OTHER }),
        // Retained session whose device is absent from `state.devices` (e.g. unplugged physical phone)
        deviceSession({ deviceId: "missing-usb", threadId: THREAD_ID }),
      ],
    };

    const threadDevices = collectThreadRunningDevices(ENV_LOCAL, THREAD_ID, state);
    expect(
      threadDevices.map((entry) => ({
        id: entry.deviceId,
        physical: entry.physical,
        sharedWithOtherThreads: entry.sharedWithOtherThreads,
        closeMode: resolveDeviceQuickCloseMode(entry),
      })),
    ).toEqual([
      {
        id: DeviceId.make("sim-shared"),
        physical: false,
        sharedWithOtherThreads: true,
        closeMode: "close-session",
      },
      {
        id: DeviceId.make("sim-sole"),
        physical: false,
        sharedWithOtherThreads: false,
        closeMode: "shutdown",
      },
      {
        id: DeviceId.make("missing-usb"),
        physical: null,
        sharedWithOtherThreads: false,
        closeMode: "close-session",
      },
    ]);

    // Global view also keeps an absent device in `close-session` mode rather than assuming virtual
    const globalMissing = collectGlobalRunningDevices([{ environmentId: ENV_LOCAL, state }]).find(
      (entry) => entry.deviceId === DeviceId.make("missing-usb"),
    );
    expect(globalMissing?.physical).toBeNull();
    expect(globalMissing ? resolveDeviceQuickCloseMode(globalMissing) : null).toBe("close-session");

    expect(
      collectThreadRunningDevices(ENV_LOCAL, THREAD_ID, { ...state, hostStatus: "disabled" }),
    ).toEqual([]);
    expect(
      countClubRunningResources({ servers: 2, browsers: 1, devices: threadDevices.length }),
    ).toBe(6);
  });

  it("chooses shutdown only for confirmed unshared virtual simulators or unshared Simlock leases", () => {
    const modeCases: ReadonlyArray<
      readonly [
        Parameters<typeof resolveDeviceQuickCloseMode>[0],
        ReturnType<typeof resolveDeviceQuickCloseMode>,
      ]
    > = [
      [{ physical: false, hostKind: "local" }, "shutdown"],
      [{ physical: false, hostKind: "ssh" }, "shutdown"],
      [{ physical: false, hostKind: "eas" }, "shutdown"],
      [{ physical: false, hostKind: "simlock" }, "shutdown"],
      [{ physical: null, hostKind: "simlock" }, "shutdown"],
      [{ physical: true, hostKind: "simlock" }, "shutdown"],
      [{ physical: true, hostKind: "local" }, "close-session"],
      [{ physical: true, hostKind: "ssh" }, "close-session"],
      [{ physical: null, hostKind: "local" }, "close-session"],
      [{ physical: null, hostKind: "ssh" }, "close-session"],
      [{ physical: null, hostKind: undefined }, "close-session"],
      [{ physical: false, hostKind: "local", sharedWithOtherThreads: true }, "close-session"],
      [{ physical: false, hostKind: "simlock", sharedWithOtherThreads: true }, "close-session"],
    ];
    for (const [input, expected] of modeCases) {
      expect(resolveDeviceQuickCloseMode(input)).toBe(expected);
    }

    // Thread scope routes all confirmed virtual/Simlock entries (even when currently shared, so
    // concurrent closes cannot leak a booted simulator or lease) through `close-if-unused`;
    // physical and absent non-Simlock devices stay `close-session`. Global scope keeps direct
    // `shutdown` for confirmed virtual/Simlock and `close-session` for physical/absent.
    const baseTarget = {
      physical: false as boolean | null,
      hostKind: "local" as DeviceHostSummary["kind"],
      sharedWithOtherThreads: false,
      primaryThreadId: THREAD_ID as ThreadId | null,
      threadIds: [THREAD_ID] as ReadonlyArray<ThreadId>,
    };
    const actionCases: ReadonlyArray<
      readonly [
        Partial<typeof baseTarget>,
        Parameters<typeof resolveDeviceQuickCloseAction>[1],
        ReturnType<typeof resolveDeviceQuickCloseAction>,
      ]
    > = [
      [{}, "thread", { kind: "close-if-unused", threadId: THREAD_ID }],
      [
        { sharedWithOtherThreads: true },
        "thread",
        { kind: "close-if-unused", threadId: THREAD_ID },
      ],
      [
        { physical: null, hostKind: "simlock", sharedWithOtherThreads: true },
        "thread",
        { kind: "close-if-unused", threadId: THREAD_ID },
      ],
      [{ physical: null }, "thread", { kind: "close-session", threadIds: [THREAD_ID] }],
      [{ physical: true }, "thread", { kind: "close-session", threadIds: [THREAD_ID] }],
      [{ primaryThreadId: null, threadIds: [] }, "global", { kind: "shutdown" }],
      [
        { physical: null, threadIds: [THREAD_ID, THREAD_OTHER] },
        "global",
        { kind: "close-session", threadIds: [THREAD_ID, THREAD_OTHER] },
      ],
    ];
    for (const [overrides, scope, expected] of actionCases) {
      expect(resolveDeviceQuickCloseAction({ ...baseTarget, ...overrides }, scope)).toEqual(
        expected,
      );
    }
  });
});
