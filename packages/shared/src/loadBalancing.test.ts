import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseLoadBalancedEnvironment,
  evaluateClubTaskLoadBalancing,
  formatClubLoadCloneConfirmDetail,
  isHostUnderHighLoad,
  scoreLoadBalancedEnvironment,
  type ClubLoadBalanceHostProbe,
} from "./loadBalancing.ts";

const NOW = 1_700_000_000_000;
const GB = 1024 * 1024 * 1024;

function resources(overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot {
  return {
    sampledAt: NOW - 1_000,
    cpuUtilization: 0.2,
    cpuCount: 8,
    availableMemoryBytes: 12 * GB,
    totalMemoryBytes: 16 * GB,
    ...overrides,
  };
}

function host(overrides: Partial<ClubLoadBalanceHostProbe> = {}): ClubLoadBalanceHostProbe {
  return {
    environmentId: "env-local",
    label: "MacBook Pro",
    resources: resources(),
    receivedAt: NOW - 1_000,
    weight: 50,
    activeTaskCount: 0,
    providerReady: true,
    hasProject: true,
    projectId: "proj-local",
    ...overrides,
  };
}

describe("loadBalancing", () => {
  it("scores and selects the highest weighted free host, factoring in active tasks", () => {
    const idleRemote = {
      environmentId: "env-vps",
      resources: resources({ cpuUtilization: 0.2, availableMemoryBytes: 12 * GB }),
      receivedAt: NOW - 1_000,
      weight: 50,
      activeTaskCount: 0,
    };
    const busyLocal = {
      environmentId: "env-local",
      resources: resources({ cpuUtilization: 0.2, availableMemoryBytes: 12 * GB }),
      receivedAt: NOW - 1_000,
      weight: 50,
      activeTaskCount: 2,
    };
    expect(chooseLoadBalancedEnvironment([busyLocal, idleRemote], NOW)).toBe("env-vps");
    expect(scoreLoadBalancedEnvironment(busyLocal, NOW)?.score).toBeLessThan(
      scoreLoadBalancedEnvironment(idleRemote, NOW)!.score,
    );
  });

  it("excludes stale, zero-weight, or saturated hosts", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "stale",
            resources: resources(),
            receivedAt: NOW - 20_000,
            weight: 100,
          },
          {
            environmentId: "manual-only",
            resources: resources(),
            receivedAt: NOW - 1_000,
            weight: 0,
          },
          {
            environmentId: "cpu-full",
            resources: resources({ cpuUtilization: 0.96 }),
            receivedAt: NOW - 1_000,
            weight: 100,
          },
          {
            environmentId: "mem-full",
            resources: resources({ availableMemoryBytes: 0.04 * 16 * GB }),
            receivedAt: NOW - 1_000,
            weight: 100,
          },
        ],
        NOW,
      ),
    ).toBeNull();
  });

  it("keeps tasks on local silently when local is idle and optimal (Situation 1)", () => {
    const decision = evaluateClubTaskLoadBalancing({
      enabled: true,
      localOnlyLocked: false,
      hasCloneableRemoteUrl: true,
      local: host({
        resources: resources({ cpuUtilization: 0.15, availableMemoryBytes: 12 * GB }),
        activeTaskCount: 0,
      }),
      remotes: [
        host({
          environmentId: "env-vps",
          label: "VPS-1",
          resources: resources({ cpuUtilization: 0.12, availableMemoryBytes: 12 * GB }),
          hasProject: true,
          projectId: "proj-vps",
        }),
      ],
      now: NOW,
    });
    expect(decision).toEqual({ kind: "local", reason: "local_optimal" });
  });

  it("offloads silently when local is busy and remote already has the project and provider (Situation 2)", () => {
    const local = host({
      resources: resources({ cpuUtilization: 0.82, availableMemoryBytes: 3 * GB }),
      activeTaskCount: 2,
    });
    const remote = host({
      environmentId: "env-vps",
      label: "VPS-1",
      resources: resources({ cpuUtilization: 0.1, availableMemoryBytes: 14 * GB }),
      activeTaskCount: 0,
      hasProject: true,
      projectId: "proj-vps",
    });
    expect(isHostUnderHighLoad(local, NOW)).toBe(true);
    const decision = evaluateClubTaskLoadBalancing({
      enabled: true,
      localOnlyLocked: false,
      hasCloneableRemoteUrl: true,
      local,
      remotes: [remote],
      now: NOW,
    });
    expect(decision.kind).toBe("remote_ready");
    if (decision.kind === "remote_ready") {
      expect(decision.target.environmentId).toBe("env-vps");
      expect(decision.notice).toContain("VPS-1");
    }
  });

  it("requests clone confirmation when local is busy and best remote lacks the repo (Situation 3)", () => {
    const local = host({
      resources: resources({ cpuUtilization: 0.85, availableMemoryBytes: 2 * GB }),
      activeTaskCount: 3,
    });
    const remote = host({
      environmentId: "env-vps",
      label: "Linux-Build",
      resources: resources({
        cpuUtilization: 0.08,
        availableMemoryBytes: 28 * GB,
        totalMemoryBytes: 32 * GB,
      }),
      activeTaskCount: 0,
      providerReady: true,
      hasProject: false,
      projectId: null,
    });
    const decision = evaluateClubTaskLoadBalancing({
      enabled: true,
      localOnlyLocked: false,
      hasCloneableRemoteUrl: true,
      local,
      remotes: [remote],
      now: NOW,
    });
    expect(decision.kind).toBe("remote_needs_clone");
    if (decision.kind === "remote_needs_clone") {
      expect(decision.target.environmentId).toBe("env-vps");
      const detail = formatClubLoadCloneConfirmDetail({
        local: decision.local,
        target: decision.target,
        projectTitle: "club",
        remoteUrl: "git@github.com:axe-wu/club.git",
        destinationPath: "/home/dev/projects/club",
      });
      expect(detail).toContain("CPU 85%");
      expect(detail).toContain("Linux-Build");
      expect(detail).toContain("/home/dev/projects/club");
    }
  });

  it("stays local when project is locked to local or load balancing is disabled", () => {
    const busyLocal = host({
      resources: resources({ cpuUtilization: 0.9 }),
      activeTaskCount: 4,
    });
    const idleRemote = host({
      environmentId: "env-vps",
      label: "VPS-1",
      hasProject: false,
    });
    expect(
      evaluateClubTaskLoadBalancing({
        enabled: true,
        localOnlyLocked: true,
        hasCloneableRemoteUrl: true,
        local: busyLocal,
        remotes: [idleRemote],
        now: NOW,
      }),
    ).toEqual({ kind: "local", reason: "project_locked" });
    expect(
      evaluateClubTaskLoadBalancing({
        enabled: false,
        localOnlyLocked: false,
        hasCloneableRemoteUrl: true,
        local: busyLocal,
        remotes: [idleRemote],
        now: NOW,
      }),
    ).toEqual({ kind: "local", reason: "disabled" });
  });

  it("honors explicit target machine override even when local is idle or project is locked", () => {
    const idleLocal = host({ resources: resources({ cpuUtilization: 0.05 }) });
    const remote = host({
      environmentId: "env-vps",
      label: "VPS-1",
      weight: 0,
      hasProject: true,
      projectId: "proj-vps",
    });
    const decision = evaluateClubTaskLoadBalancing({
      enabled: false,
      localOnlyLocked: true,
      explicitTargetEnvironmentId: "env-vps",
      explicitTargetName: "VPS-1",
      hasCloneableRemoteUrl: true,
      local: idleLocal,
      remotes: [remote],
      now: NOW,
    });
    expect(decision.kind).toBe("remote_ready");
  });

  it("skips remotes whose provider is not ready", () => {
    const busyLocal = host({ resources: resources({ cpuUtilization: 0.9 }), activeTaskCount: 3 });
    const unreadyRemote = host({
      environmentId: "env-vps",
      label: "VPS-1",
      providerReady: false,
      hasProject: true,
    });
    expect(
      evaluateClubTaskLoadBalancing({
        enabled: true,
        localOnlyLocked: false,
        hasCloneableRemoteUrl: true,
        local: busyLocal,
        remotes: [unreadyRemote],
        now: NOW,
      }),
    ).toEqual({ kind: "local", reason: "no_remote_candidates" });
  });

  it("rejects negative CPU utilization, non-finite metrics, and clamps memoryAvailable to 1", () => {
    expect(
      scoreLoadBalancedEnvironment(
        host({ environmentId: "neg-cpu", resources: resources({ cpuUtilization: -0.5 }) }),
        NOW,
      ),
    ).toBeNull();
    expect(
      scoreLoadBalancedEnvironment(
        host({
          environmentId: "inf-cpu",
          resources: resources({ cpuCount: Number.POSITIVE_INFINITY }),
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      scoreLoadBalancedEnvironment(
        host({
          environmentId: "inf-mem",
          resources: resources({ availableMemoryBytes: Number.POSITIVE_INFINITY }),
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      scoreLoadBalancedEnvironment(
        host({ environmentId: "nan-sample", receivedAt: Number.NaN }),
        NOW,
      ),
    ).toBeNull();
    const clamped = scoreLoadBalancedEnvironment(
      host({
        environmentId: "over-mem",
        resources: resources({ totalMemoryBytes: 100, availableMemoryBytes: 250 }),
      }),
      NOW,
    );
    expect(clamped).not.toBeNull();
    expect(clamped!.memoryAvailable).toBe(1);
  });
});
