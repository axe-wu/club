import type { HostResourcesSnapshot } from "@t3tools/contracts";

const HOST_RESOURCES_FRESH_MS = 15_000;
const HOST_RESOURCES_MAX_FUTURE_SKEW_MS = 5_000;
const DISQUALIFIED_CPU_UTILIZATION = 0.95;
const DISQUALIFIED_MEMORY_AVAILABLE = 0.05;
const ACTIVE_TASK_PENALTY_WEIGHT = 0.5;
const HIGH_LOAD_CPU_UTILIZATION = 0.7;
const HIGH_LOAD_MIN_MEMORY_AVAILABLE = 0.2;
const HIGH_LOAD_ACTIVE_TASKS = 2;
const OFFLOAD_SCORE_RATIO_THRESHOLD = 1.5;

export interface LoadBalancingCandidate {
  readonly environmentId: string;
  readonly resources: HostResourcesSnapshot | null;
  /** Client or probe receipt time avoids comparing clocks on different machines. */
  readonly receivedAt?: number;
  readonly weight: number;
  /** Active running/queued task count on this machine; boosts offload preference when busy. */
  readonly activeTaskCount?: number;
}

export interface ScoredLoadBalancedEnvironment {
  readonly environmentId: string;
  readonly score: number;
  readonly memoryAvailable: number;
  readonly cpuUtilization: number;
  readonly activeTaskCount: number;
}

export function scoreLoadBalancedEnvironment(
  candidate: LoadBalancingCandidate,
  now: number,
): ScoredLoadBalancedEnvironment | null {
  const { environmentId, resources, receivedAt, weight } = candidate;
  const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
  if (
    !resources ||
    !Number.isFinite(weight) ||
    weight <= 0 ||
    !Number.isFinite(now) ||
    !Number.isFinite(sampledAt) ||
    now - sampledAt > HOST_RESOURCES_FRESH_MS ||
    sampledAt > now + HOST_RESOURCES_MAX_FUTURE_SKEW_MS ||
    resources.cpuUtilization === null ||
    !Number.isFinite(resources.cpuUtilization) ||
    resources.cpuUtilization < 0 ||
    resources.cpuUtilization >= DISQUALIFIED_CPU_UTILIZATION ||
    !Number.isFinite(resources.totalMemoryBytes) ||
    !Number.isFinite(resources.availableMemoryBytes) ||
    resources.totalMemoryBytes <= 0 ||
    resources.availableMemoryBytes <= 0 ||
    !Number.isFinite(resources.cpuCount) ||
    resources.cpuCount <= 0
  ) {
    return null;
  }
  const memoryAvailable = Math.min(1, resources.availableMemoryBytes / resources.totalMemoryBytes);
  if (memoryAvailable <= DISQUALIFIED_MEMORY_AVAILABLE) return null;
  const activeTaskCount =
    candidate.activeTaskCount !== undefined && Number.isFinite(candidate.activeTaskCount)
      ? Math.max(0, Math.floor(candidate.activeTaskCount))
      : 0;
  const baseScore = weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
  const score = baseScore / (1 + activeTaskCount * ACTIVE_TASK_PENALTY_WEIGHT);
  if (!Number.isFinite(score) || score <= 0) return null;
  return {
    environmentId,
    score,
    memoryAvailable,
    cpuUtilization: resources.cpuUtilization,
    activeTaskCount,
  };
}

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancingCandidate>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const scored = scoreLoadBalancedEnvironment(candidate, now);
    if (scored && scored.score > bestScore) {
      selected = scored.environmentId;
      bestScore = scored.score;
    }
  }
  return selected;
}

export function isHostUnderHighLoad(candidate: LoadBalancingCandidate, now: number): boolean {
  if (!Number.isFinite(candidate.weight) || candidate.weight <= 0) return true;
  const scored = scoreLoadBalancedEnvironment(candidate, now);
  if (scored === null) return true;
  return (
    scored.cpuUtilization >= HIGH_LOAD_CPU_UTILIZATION ||
    scored.memoryAvailable <= HIGH_LOAD_MIN_MEMORY_AVAILABLE ||
    scored.activeTaskCount >= HIGH_LOAD_ACTIVE_TASKS
  );
}

export interface ClubLoadBalanceHostProbe extends LoadBalancingCandidate {
  readonly label: string;
  readonly providerReady: boolean;
  readonly hasProject: boolean;
  readonly projectId?: string | null;
  readonly defaultCloneBaseDirectory?: string | null;
}

export type ClubTaskLoadBalancingDecision =
  | {
      readonly kind: "local";
      readonly reason:
        | "disabled"
        | "project_locked"
        | "local_exclusive"
        | "no_remote_candidates"
        | "local_optimal";
    }
  | {
      readonly kind: "remote_ready";
      readonly target: ClubLoadBalanceHostProbe;
      readonly local: ClubLoadBalanceHostProbe;
      readonly notice: string;
    }
  | {
      readonly kind: "remote_needs_clone";
      readonly target: ClubLoadBalanceHostProbe;
      readonly local: ClubLoadBalanceHostProbe;
    }
  | {
      readonly kind: "explicit_target_unavailable";
      readonly message: string;
    };

export interface EvaluateClubTaskLoadBalancingInput {
  readonly enabled: boolean;
  readonly localOnlyLocked: boolean;
  readonly explicitTargetEnvironmentId?: string | null;
  readonly explicitTargetName?: string | null;
  readonly preferRemote?: boolean;
  readonly localExclusiveReason?: string | null;
  readonly hasCloneableRemoteUrl: boolean;
  readonly local: ClubLoadBalanceHostProbe;
  readonly remotes: ReadonlyArray<ClubLoadBalanceHostProbe>;
  readonly now: number;
}

function remoteLaunchNotice(
  target: ClubLoadBalanceHostProbe,
  explicit: boolean,
  preferRemote: boolean,
): string {
  if (explicit) return `指定「${target.label}」`;
  if (preferRemote) return `「${target.label}」更空闲。`;
  return `本机忙，已选「${target.label}」。`;
}

export function evaluateClubTaskLoadBalancing(
  input: EvaluateClubTaskLoadBalancingInput,
): ClubTaskLoadBalancingDecision {
  const { local, remotes, now } = input;

  if (input.explicitTargetEnvironmentId) {
    if (input.explicitTargetEnvironmentId === local.environmentId) {
      return { kind: "local", reason: "local_optimal" };
    }
    const target = remotes.find(
      (candidate) => candidate.environmentId === input.explicitTargetEnvironmentId,
    );
    if (!target) {
      return {
        kind: "explicit_target_unavailable",
        message: `指定的机器「${input.explicitTargetName ?? input.explicitTargetEnvironmentId}」当前不可达或未关联。`,
      };
    }
    if (!target.providerReady) {
      return {
        kind: "explicit_target_unavailable",
        message: `机器「${target.label}」未安装或未登录所需运行程序，无法直接运行此任务。`,
      };
    }
    if (target.hasProject) {
      return {
        kind: "remote_ready",
        target,
        local,
        notice: remoteLaunchNotice(target, true, false),
      };
    }
    if (!input.hasCloneableRemoteUrl) {
      return {
        kind: "explicit_target_unavailable",
        message: `机器「${target.label}」尚未检出当前项目，且当前项目没有可克隆的 Git 远程仓库地址。`,
      };
    }
    return { kind: "remote_needs_clone", target, local };
  }

  const preferRemote = input.preferRemote === true;
  if (!preferRemote) {
    if (!input.enabled) return { kind: "local", reason: "disabled" };
    if (input.localOnlyLocked) return { kind: "local", reason: "project_locked" };
    if (input.localExclusiveReason) return { kind: "local", reason: "local_exclusive" };
  }

  const scoredRemotes = remotes.flatMap((remote) => {
    if (!remote.providerReady) return [];
    if (!remote.hasProject && !input.hasCloneableRemoteUrl) return [];
    const effectiveWeight = preferRemote && remote.weight <= 0 ? 50 : remote.weight;
    const scored = scoreLoadBalancedEnvironment({ ...remote, weight: effectiveWeight }, now);
    return scored === null ? [] : [{ remote, scored }];
  });

  if (scoredRemotes.length === 0) {
    return preferRemote
      ? {
          kind: "explicit_target_unavailable",
          message: "当前没有可用的在线远程机器（需已关联、运行程序已就绪且资源充足）。",
        }
      : { kind: "local", reason: "no_remote_candidates" };
  }

  scoredRemotes.sort((left, right) => {
    if (right.scored.score !== left.scored.score) return right.scored.score - left.scored.score;
    if (left.remote.hasProject !== right.remote.hasProject) return left.remote.hasProject ? -1 : 1;
    return left.remote.environmentId.localeCompare(right.remote.environmentId);
  });

  const best = scoredRemotes[0]!;
  if (!preferRemote) {
    const localScored = scoreLoadBalancedEnvironment(local, now);
    const localBusy = isHostUnderHighLoad(local, now);
    if (localScored !== null) {
      if (best.scored.score <= localScored.score) {
        return { kind: "local", reason: "local_optimal" };
      }
      if (!localBusy && best.scored.score < localScored.score * OFFLOAD_SCORE_RATIO_THRESHOLD) {
        return { kind: "local", reason: "local_optimal" };
      }
    }
  }

  if (best.remote.hasProject) {
    return {
      kind: "remote_ready",
      target: best.remote,
      local,
      notice: remoteLaunchNotice(best.remote, false, preferRemote),
    };
  }
  return { kind: "remote_needs_clone", target: best.remote, local };
}

function formatMemoryGb(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  return gb >= 10 ? `${gb.toFixed(0)} GB` : `${gb.toFixed(1)} GB`;
}

function formatHostLoadLine(
  probe: Pick<
    ClubLoadBalanceHostProbe,
    "label" | "resources" | "activeTaskCount" | "providerReady"
  >,
  roleLabel: string,
): string {
  const cpuText =
    probe.resources?.cpuUtilization === null || probe.resources?.cpuUtilization === undefined
      ? "CPU 未知"
      : `CPU ${Math.round(probe.resources.cpuUtilization * 100)}%`;
  const memText = probe.resources
    ? `可用内存 ${formatMemoryGb(probe.resources.availableMemoryBytes)} / ${formatMemoryGb(probe.resources.totalMemoryBytes)}`
    : "内存未知";
  const taskCount = Math.max(0, Math.floor(probe.activeTaskCount ?? 0));
  const providerText = probe.providerReady ? "运行程序已就绪" : "运行程序未就绪";
  return `${roleLabel}「${probe.label}」：${cpuText} · ${memText} · 运行中任务 ${taskCount} 个 · ${providerText}`;
}

export function formatClubLoadCloneConfirmDetail(input: {
  readonly local: ClubLoadBalanceHostProbe;
  readonly target: ClubLoadBalanceHostProbe;
  readonly projectTitle: string;
  readonly remoteUrl: string;
  readonly destinationPath: string;
}): string {
  return [
    formatHostLoadLine(input.local, "本机"),
    formatHostLoadLine(input.target, "候选机"),
    `缺仓说明：候选机「${input.target.label}」尚未检出项目「${input.projectTitle}」（${input.remoteUrl}），同意后将先预检 Git 访问权限，再克隆至 ${input.destinationPath} 并立即启动任务。`,
  ].join("\n");
}
