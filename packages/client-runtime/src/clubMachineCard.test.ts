import { describe, expect, it } from "vite-plus/test";

import {
  classifyClubEnvironmentUpdate,
  resolveClubMachineAction,
  summarizeClubComputerUpdates,
} from "./clubMachineCard.ts";

describe("classifyClubEnvironmentUpdate", () => {
  const desktopCapabilities = {
    serverSelfUpdate: "desktop-managed",
    desktopAppUpdate: true,
    serverSelfUpdateIdleRestart: true,
  } as const;

  it("distinguishes auto-updatable, manual, incompatible and waiting machines", () => {
    const desktop = classifyClubEnvironmentUpdate({
      connected: true,
      incompatible: false,
      serverVersion: "0.2.14",
      latestVersion: "0.2.15",
      capabilities: desktopCapabilities,
      updateState: { status: "idle" },
    });
    expect(desktop).toMatchObject({
      kind: "upgradable",
      currentVersion: "0.2.14",
      targetVersion: "0.2.15",
      canAutoUpdate: true,
      supportsIdleRestart: true,
    });

    const manualCli = classifyClubEnvironmentUpdate({
      connected: true,
      incompatible: false,
      serverVersion: "0.2.14",
      latestVersion: "0.2.15",
      capabilities: {},
      updateState: { status: "idle" },
    });
    expect(manualCli).toMatchObject({ kind: "unknown", targetVersion: null, canAutoUpdate: false });

    expect(
      classifyClubEnvironmentUpdate({
        connected: true,
        incompatible: false,
        serverVersion: "0.2.14",
        latestVersion: "0.2.15",
        capabilities: desktopCapabilities,
        updateState: { status: "idle" },
        updatesDenial: "Managed by Acme",
      }).kind,
    ).toBe("manual-update");

    const waiting = classifyClubEnvironmentUpdate({
      connected: true,
      incompatible: false,
      serverVersion: "0.2.14",
      latestVersion: "0.2.15",
      capabilities: desktopCapabilities,
      updateState: {
        status: "running",
        stage: "waiting-for-idle",
        fromVersion: "0.2.14",
        targetVersion: "0.2.15",
        activeTaskCount: 2,
      },
    });
    expect(waiting).toMatchObject({ kind: "waiting-for-idle", activeTaskCount: 2 });

    const incompatible = classifyClubEnvironmentUpdate({
      connected: false,
      incompatible: true,
      serverVersion: null,
      latestVersion: "0.2.15",
      capabilities: null,
      updateState: { status: "idle" },
    });
    expect(incompatible.kind).toBe("incompatible");
    expect(
      classifyClubEnvironmentUpdate({
        connected: false,
        incompatible: true,
        serverVersion: null,
        latestVersion: "0.2.15",
        capabilities: null,
        updateState: {
          status: "running",
          stage: "installing",
          fromVersion: "0.2.10",
          targetVersion: "0.2.15",
        },
      }).kind,
    ).toBe("updating");

    expect(
      classifyClubEnvironmentUpdate({
        connected: true,
        incompatible: false,
        serverVersion: "0.2.15",
        latestVersion: "0.2.15",
        capabilities: desktopCapabilities,
        updateState: { status: "idle" },
      }).kind,
    ).toBe("up-to-date");
    expect(
      classifyClubEnvironmentUpdate({
        connected: false,
        incompatible: false,
        serverVersion: "0.2.14",
        latestVersion: "0.2.15",
        capabilities: desktopCapabilities,
        updateState: { status: "idle" },
      }).kind,
    ).toBe("unknown");

    expect(summarizeClubComputerUpdates([desktop, manualCli])).toMatchObject({
      upgradableCount: 1,
      manualUpdateCount: 0,
      hasAttention: true,
      summaryBadge: "upgradable",
    });
    expect(summarizeClubComputerUpdates([waiting, desktop]).summaryBadge).toBe("waiting-for-idle");
    expect(summarizeClubComputerUpdates([incompatible, waiting]).summaryBadge).toBe("incompatible");
    expect(summarizeClubComputerUpdates([manualCli])).toMatchObject({
      hasAttention: false,
      summaryBadge: null,
    });
  });
});

describe("resolveClubMachineAction", () => {
  const idle = { kind: "up-to-date", targetVersion: null } as const;
  const base = {
    enabled: true,
    phase: "connected",
    update: idle,
    canMaintain: true,
    updateFailed: false,
  } as const;

  it("offers upgrade only when the machine can upgrade remotely", () => {
    const upgradable = { kind: "upgradable", targetVersion: "3.2.0" } as const;
    expect(resolveClubMachineAction({ ...base, update: upgradable })).toEqual({
      kind: "upgrade",
      retry: false,
      targetVersion: "3.2.0",
    });
    expect(
      resolveClubMachineAction({ ...base, update: upgradable, updateFailed: true }),
    ).toMatchObject({ kind: "upgrade", retry: true });
    expect(
      resolveClubMachineAction({ ...base, update: upgradable, canMaintain: false }),
    ).toBeNull();
    for (const kind of ["manual-update", "up-to-date", "unknown"] as const) {
      expect(
        resolveClubMachineAction({ ...base, update: { kind, targetVersion: "3.2.0" } }),
      ).toBeNull();
    }
  });

  it("puts update progress and incompatible upgrades ahead of connection actions", () => {
    for (const kind of ["updating", "waiting-for-idle"] as const) {
      expect(
        resolveClubMachineAction({
          ...base,
          phase: "reconnecting",
          update: { kind, targetVersion: "3.2.0" },
        }),
      ).toEqual({ kind: "progress" });
    }
    expect(
      resolveClubMachineAction({
        ...base,
        phase: "unsupported",
        canMaintain: false,
        update: { kind: "incompatible", targetVersion: null },
      }),
    ).toEqual({ kind: "upgrade-outdated", retry: false });
  });

  it("enables switched-off machines and reconnects idle or failed ones", () => {
    expect(resolveClubMachineAction({ ...base, enabled: false, phase: "available" })).toEqual({
      kind: "enable",
    });
    for (const phase of ["error", "offline", "available"] as const) {
      expect(resolveClubMachineAction({ ...base, phase })).toEqual({
        kind: "reconnect",
      });
    }
    for (const phase of ["connecting", "reconnecting", "connected"] as const) {
      expect(resolveClubMachineAction({ ...base, phase })).toBeNull();
    }
  });
});
