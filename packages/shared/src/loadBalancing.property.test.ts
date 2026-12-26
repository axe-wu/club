import { describe, expect, it } from "vite-plus/test";

import {
  chooseLoadBalancedEnvironment,
  evaluateClubTaskLoadBalancing,
  isHostUnderHighLoad,
  scoreLoadBalancedEnvironment,
  type ClubLoadBalanceHostProbe,
  type LoadBalancingCandidate,
} from "./loadBalancing.ts";
import { arb, forAll } from "./testing/propertyCheck.ts";

const NOW = 1_765_000_000_000;
const STALE_MS = 15_000;

const healthyResourcesArb = arb.record({
  cpuCount: arb.int(1, 64),
  cpuUtilization: arb.float(0.01, 0.94),
  totalMemoryBytes: arb.int(1, 256),
  memAvailRatio: arb.float(0.06, 0.99),
  ageMs: arb.int(0, STALE_MS),
});

function toResources(r: {
  readonly cpuCount: number;
  readonly cpuUtilization: number;
  readonly totalMemoryBytes: number;
  readonly memAvailRatio: number;
  readonly ageMs: number;
}) {
  const totalBytes = r.totalMemoryBytes * 1024 * 1024 * 1024;
  return {
    cpuCount: r.cpuCount,
    cpuUtilization: r.cpuUtilization,
    totalMemoryBytes: totalBytes,
    availableMemoryBytes: Math.floor(totalBytes * r.memAvailRatio),
    sampledAt: NOW - r.ageMs,
  };
}

describe("propertyCheck shrinker sanity", () => {
  it("deterministically shrinks counterexamples to minimal failing input", () => {
    let message = "";
    try {
      forAll(arb.array(arb.int(0, 100), 1, 20), (xs) => xs.every((x) => x < 10), {
        seed: 42,
        numRuns: 200,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("seed=42");
    expect(message).toContain("Counterexample: [10]");
  });
});

describe("loadBalancing property-based invariants", () => {
  it("P1.1: score is strictly monotonic in positive weight and null for weight <= 0", () => {
    forAll(
      arb.record({
        res: healthyResourcesArb,
        w1: arb.float(0.1, 10),
        delta: arb.float(0.01, 10),
        activeTaskCount: arb.int(0, 10),
      }),
      ({ res, w1, delta, activeTaskCount }) => {
        const resources = toResources(res);
        const s1 = scoreLoadBalancedEnvironment(
          { environmentId: "env-a", resources, weight: w1, activeTaskCount },
          NOW,
        );
        const s2 = scoreLoadBalancedEnvironment(
          { environmentId: "env-a", resources, weight: w1 + delta, activeTaskCount },
          NOW,
        );
        const sZero = scoreLoadBalancedEnvironment(
          { environmentId: "env-a", resources, weight: 0, activeTaskCount },
          NOW,
        );
        const sNeg = scoreLoadBalancedEnvironment(
          { environmentId: "env-a", resources, weight: -w1, activeTaskCount },
          NOW,
        );
        expect(sZero).toBeNull();
        expect(sNeg).toBeNull();
        expect(s1).not.toBeNull();
        expect(s2).not.toBeNull();
        expect(s2!.score).toBeGreaterThan(s1!.score);
      },
      { seed: 101, numRuns: 300 },
    );
  });

  it("P1.2: score is strictly decreasing as activeTaskCount increases", () => {
    forAll(
      arb.record({
        res: healthyResourcesArb,
        weight: arb.float(0.1, 10),
        tasks: arb.int(0, 20),
        extra: arb.int(1, 10),
      }),
      ({ res, weight, tasks, extra }) => {
        const resources = toResources(res);
        const sLow = scoreLoadBalancedEnvironment(
          { environmentId: "env-a", resources, weight, activeTaskCount: tasks },
          NOW,
        );
        const sHigh = scoreLoadBalancedEnvironment(
          { environmentId: "env-a", resources, weight, activeTaskCount: tasks + extra },
          NOW,
        );
        expect(sLow).not.toBeNull();
        expect(sHigh).not.toBeNull();
        expect(sHigh!.score).toBeLessThan(sLow!.score);
      },
      { seed: 102, numRuns: 300 },
    );
  });

  it("P1.3: stale telemetry (> 15s) or excessive future skew (> 5s) always disqualifies candidate", () => {
    forAll(
      arb.record({
        res: healthyResourcesArb,
        weight: arb.float(0.1, 10),
        overAgeMs: arb.int(1, 1_000_000),
        futureSkewMs: arb.int(5_001, 1_000_000),
      }),
      ({ res, weight, overAgeMs, futureSkewMs }) => {
        const base = toResources(res);
        const stale = scoreLoadBalancedEnvironment(
          {
            environmentId: "env-stale",
            resources: { ...base, sampledAt: NOW - STALE_MS - overAgeMs },
            weight,
          },
          NOW,
        );
        const future = scoreLoadBalancedEnvironment(
          {
            environmentId: "env-future",
            resources: { ...base, sampledAt: NOW + futureSkewMs },
            weight,
          },
          NOW,
        );
        expect(stale).toBeNull();
        expect(future).toBeNull();
      },
      { seed: 103, numRuns: 300 },
    );
  });

  it("P1.4: CPU >= 0.95 or availableMemory <= 5% always disqualifies and marks high load", () => {
    forAll(
      arb.record({
        res: healthyResourcesArb,
        weight: arb.float(0.1, 10),
        highCpu: arb.float(0.95, 1.0),
        lowMemRatio: arb.float(0, 0.05),
      }),
      ({ res, weight, highCpu, lowMemRatio }) => {
        const base = toResources(res);
        const cpuCandidate: LoadBalancingCandidate = {
          environmentId: "env-cpu",
          resources: { ...base, cpuUtilization: highCpu },
          weight,
        };
        const memCandidate: LoadBalancingCandidate = {
          environmentId: "env-mem",
          resources: {
            ...base,
            availableMemoryBytes: Math.floor(base.totalMemoryBytes * lowMemRatio),
          },
          weight,
        };
        expect(scoreLoadBalancedEnvironment(cpuCandidate, NOW)).toBeNull();
        expect(isHostUnderHighLoad(cpuCandidate, NOW)).toBe(true);
        expect(scoreLoadBalancedEnvironment(memCandidate, NOW)).toBeNull();
        expect(isHostUnderHighLoad(memCandidate, NOW)).toBe(true);
      },
      { seed: 104, numRuns: 300 },
    );
  });

  it("P1.5: chooseLoadBalancedEnvironment always picks the strict maximum-scoring eligible candidate", () => {
    const candidateArb = arb.record({
      id: arb.oneOf(["env-1", "env-2", "env-3", "env-4", "env-5"] as const),
      res: healthyResourcesArb,
      weight: arb.float(0, 5),
      activeTaskCount: arb.int(0, 8),
      stale: arb.bool(),
    });
    forAll(
      arb.array(candidateArb, 0, 8),
      (items) => {
        const candidates: LoadBalancingCandidate[] = items.map((item, idx) => {
          const base = toResources(item.res);
          return {
            environmentId: `${item.id}-${idx}`,
            resources: item.stale ? { ...base, sampledAt: NOW - STALE_MS - 5000 } : base,
            weight: item.weight,
            activeTaskCount: item.activeTaskCount,
          };
        });
        const chosen = chooseLoadBalancedEnvironment(candidates, NOW);
        const scored = candidates
          .map((c) => scoreLoadBalancedEnvironment(c, NOW))
          .filter((s): s is NonNullable<typeof s> => s !== null);
        if (scored.length === 0) {
          expect(chosen).toBeNull();
        } else {
          expect(chosen).not.toBeNull();
          const chosenScore = scored.find((s) => s.environmentId === chosen)!.score;
          for (const entry of scored) {
            expect(chosenScore).toBeGreaterThanOrEqual(entry.score);
          }
        }
      },
      { seed: 105, numRuns: 300 },
    );
  });

  it("P1.6: evaluateClubTaskLoadBalancing stays local whenever disabled, locked, or local-exclusive (without preferRemote)", () => {
    forAll(
      arb.record({
        localRes: healthyResourcesArb,
        remoteRes: healthyResourcesArb,
        mode: arb.oneOf(["disabled", "locked", "local_exclusive"] as const),
        localActive: arb.int(0, 10),
      }),
      ({ localRes, remoteRes, mode, localActive }) => {
        const local: ClubLoadBalanceHostProbe = {
          environmentId: "local",
          label: "Local",
          resources: toResources(localRes),
          weight: 1,
          activeTaskCount: localActive,
          providerReady: true,
          hasProject: true,
        };
        const remote: ClubLoadBalanceHostProbe = {
          environmentId: "remote-1",
          label: "Remote 1",
          resources: toResources(remoteRes),
          weight: 5,
          activeTaskCount: 0,
          providerReady: true,
          hasProject: true,
        };
        const decision = evaluateClubTaskLoadBalancing({
          enabled: mode !== "disabled",
          localOnlyLocked: mode === "locked",
          localExclusiveReason: mode === "local_exclusive" ? "local_gui_required" : null,
          hasCloneableRemoteUrl: true,
          local,
          remotes: [remote],
          now: NOW,
        });
        expect(decision.kind).toBe("local");
      },
      { seed: 106, numRuns: 200 },
    );
  });
});
