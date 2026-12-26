import {
  type ClubAgent,
  type ClubMemoryDreamAgentResolution,
  type ClubMemoryDreamingSettings,
  DEFAULT_CLUB_MEMORY_DREAMING_SETTINGS,
  type ServerProvider,
  isProviderAvailable,
  isProviderTextGenerationCapable,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export interface ClubAgentActivitySample {
  readonly agentId: string;
  readonly ownerMessageCount: number;
  readonly latestActivityAt: string | null;
}

export interface ClubMemoryDreamSelectionResult {
  readonly effectiveEnabled: boolean;
  readonly selectionMode: ClubMemoryDreamingSettings["selectionMode"];
  readonly configuredAgentId: string | null;
  readonly resolvedAgentId: string | null;
  readonly resolvedAgentName: string | null;
  readonly resolution: ClubMemoryDreamAgentResolution;
  readonly unavailableReason: string | null;
}

function isClubAgentDreamingReady(
  agent: ClubAgent,
  providersByInstanceId: ReadonlyMap<string, ServerProvider>,
  nowMs: number,
): { readonly ready: true } | { readonly ready: false; readonly reason: string } {
  if (agent.setupStep !== undefined && agent.setupStep !== "done") {
    return { ready: false, reason: `Agent「${agent.name}」尚未完成初始配置。` };
  }
  const selection = agent.modelSelection;
  if (!selection) {
    return { ready: false, reason: `Agent「${agent.name}」未绑定运行程序。` };
  }
  const provider = providersByInstanceId.get(selection.instanceId);
  if (!provider) {
    return { ready: false, reason: `Agent「${agent.name}」绑定的运行程序不存在。` };
  }
  if (!provider.enabled) {
    return { ready: false, reason: `Agent「${agent.name}」绑定的运行程序已停用。` };
  }
  if (!provider.installed) {
    return { ready: false, reason: `Agent「${agent.name}」绑定的运行程序尚未安装。` };
  }
  if (provider.status === "error" || provider.status === "disabled") {
    return { ready: false, reason: `Agent「${agent.name}」绑定的运行程序状态异常。` };
  }
  if (provider.auth.status === "unauthenticated") {
    return { ready: false, reason: `Agent「${agent.name}」绑定的运行程序尚未登录认证。` };
  }
  if (!isProviderAvailable(provider) || !isProviderTextGenerationCapable(provider)) {
    return { ready: false, reason: `Agent「${agent.name}」绑定的运行程序当前不可用。` };
  }
  if (exhaustedUsageWindow(provider, nowMs, selection.model)) {
    return { ready: false, reason: `Agent「${agent.name}」当前配额已受限，暂缓做梦。` };
  }
  return { ready: true };
}

/** 唯一值班做梦 Agent 选择器：手动关闭永不自动重开；manual 不可用时暂停不换人；auto 按近 14 天活跃度择优。 */
export function selectClubMemoryDreamAgent(input: {
  readonly settings: ClubMemoryDreamingSettings | undefined;
  readonly clubAgents: Readonly<Record<string, ClubAgent>>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly activity: ReadonlyArray<ClubAgentActivitySample>;
  readonly nowMs: number;
}): ClubMemoryDreamSelectionResult {
  const config = input.settings ?? DEFAULT_CLUB_MEMORY_DREAMING_SETTINGS;
  const providersByInstanceId = new Map(
    input.providers.map((provider) => [provider.instanceId, provider]),
  );
  const activityByAgent = new Map(input.activity.map((sample) => [sample.agentId, sample]));
  const entries = Object.entries(input.clubAgents);
  const readyEntries = entries.filter(
    ([, agent]) => isClubAgentDreamingReady(agent, providersByInstanceId, input.nowMs).ready,
  );

  // 用户手动关闭：永久尊重，不自动重开。
  if (config.enabled === false) {
    return {
      effectiveEnabled: false,
      selectionMode: config.selectionMode,
      configuredAgentId: config.agentId,
      resolvedAgentId: null,
      resolvedAgentName: null,
      resolution: "disabled",
      unavailableReason: null,
    };
  }

  const effectiveEnabled = config.enabled === true || readyEntries.length > 0;
  if (!effectiveEnabled) {
    return {
      effectiveEnabled: false,
      selectionMode: config.selectionMode,
      configuredAgentId: config.agentId,
      resolvedAgentId: null,
      resolvedAgentName: null,
      resolution: "no_ready_agent",
      unavailableReason: "尚未配置可用的自有 Agent。",
    };
  }

  if (config.selectionMode === "manual") {
    if (!config.agentId) {
      return {
        effectiveEnabled: true,
        selectionMode: "manual",
        configuredAgentId: null,
        resolvedAgentId: null,
        resolvedAgentName: null,
        resolution: "manual_unavailable",
        unavailableReason: "已设为手动指定，但尚未选择做梦 Agent。",
      };
    }
    const target = Object.hasOwn(input.clubAgents, config.agentId)
      ? input.clubAgents[config.agentId]
      : undefined;
    if (!target) {
      return {
        effectiveEnabled: true,
        selectionMode: "manual",
        configuredAgentId: config.agentId,
        resolvedAgentId: null,
        resolvedAgentName: null,
        resolution: "manual_unavailable",
        unavailableReason: "手动指定的做梦 Agent 已被删除，请重新选择或切换为自动选择。",
      };
    }
    const check = isClubAgentDreamingReady(target, providersByInstanceId, input.nowMs);
    if (!check.ready) {
      return {
        effectiveEnabled: true,
        selectionMode: "manual",
        configuredAgentId: config.agentId,
        resolvedAgentId: null,
        resolvedAgentName: target.name,
        resolution: "manual_unavailable",
        unavailableReason: check.reason,
      };
    }
    return {
      effectiveEnabled: true,
      selectionMode: "manual",
      configuredAgentId: config.agentId,
      resolvedAgentId: config.agentId,
      resolvedAgentName: target.name,
      resolution: "ready",
      unavailableReason: null,
    };
  }

  if (readyEntries.length === 0) {
    return {
      effectiveEnabled: true,
      selectionMode: "auto",
      configuredAgentId: config.agentId,
      resolvedAgentId: null,
      resolvedAgentName: null,
      resolution: "no_ready_agent",
      unavailableReason: "当前没有可用的自有 Agent，暂缓记忆做梦。",
    };
  }

  const ranked = [...readyEntries].toSorted(([idA, agentA], [idB, agentB]) => {
    const actA = activityByAgent.get(idA);
    const actB = activityByAgent.get(idB);
    const countDiff = (actB?.ownerMessageCount ?? 0) - (actA?.ownerMessageCount ?? 0);
    if (countDiff !== 0) return countDiff;
    const timeA = actA?.latestActivityAt ?? "";
    const timeB = actB?.latestActivityAt ?? "";
    if (timeA !== timeB) return timeB.localeCompare(timeA);
    const nameDiff = agentA.name.localeCompare(agentB.name);
    if (nameDiff !== 0) return nameDiff;
    return idA.localeCompare(idB);
  });

  const [winnerId, winner] = ranked[0]!;
  return {
    effectiveEnabled: true,
    selectionMode: "auto",
    configuredAgentId: config.agentId,
    resolvedAgentId: winnerId,
    resolvedAgentName: winner.name,
    resolution: "ready",
    unavailableReason: null,
  };
}
