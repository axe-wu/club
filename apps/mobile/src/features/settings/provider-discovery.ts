import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isManagedDriverAllowed,
  ProviderDriverKind,
  ProviderInstanceId,
  providerInstanceConfigEnabledFlag,
  resolveOfficialAcpRegistryIconUrl,
  type AcpRegistryPrepareResult,
  type AcpRegistrySearchAgent,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

export const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const DRIVER_ORDER = new Map<string, number>(
  providerClients.definitions.map((definition, index) => [definition.driverKind, index]),
);

const FIRST_CLASS_REGISTRY_AGENT_IDS = new Set<string>(
  providerClients.definitions.flatMap((definition) => definition.acpRegistryAgentIds ?? []),
);

export interface LocalAcpPreset {
  readonly id: string;
  readonly displayName: string;
  readonly command: string;
  readonly keywords: ReadonlyArray<string>;
  readonly executables: ReadonlyArray<string>;
}

const KNOWN_LOCAL_ACP_PRESETS: ReadonlyArray<LocalAcpPreset> = [
  {
    id: "hermes",
    displayName: "Hermes Agent",
    command: "hermes acp",
    keywords: ["hermes", "hermes-agent", "hermes-acp", "hermes agent"],
    executables: ["hermes", "hermes-acp"],
  },
  {
    id: "omp",
    displayName: "OMP",
    command: "omp acp",
    keywords: ["omp", "oh-my-pi", "oh my pi"],
    executables: ["omp"],
  },
];

function matchesLocalAcpPresetQuery(query: string, preset: LocalAcpPreset): boolean {
  return preset.keywords.some(
    (keyword) =>
      query === keyword ||
      query.startsWith(`${keyword} `) ||
      query.startsWith(`${keyword}-`) ||
      (query.length >= 3 && keyword.startsWith(query)),
  );
}

/**
 * Matches known local ACP presets when an ACP Registry search query names one
 * that the official registry did not return, gated by managed policy.
 */
export function matchLocalAcpPresets(
  query: string,
  registryAgents: ReadonlyArray<Pick<AcpRegistrySearchAgent, "id" | "name">>,
  managedPolicy: ManagedPolicySummary | undefined,
): ReadonlyArray<LocalAcpPreset> {
  if (!isLocalAcpAllowedByPolicy(managedPolicy)) return [];
  const normalized = query.trim().toLowerCase();
  if (normalized.length < 2) return [];
  const matches: LocalAcpPreset[] = [];
  for (const preset of KNOWN_LOCAL_ACP_PRESETS) {
    if (!matchesLocalAcpPresetQuery(normalized, preset)) continue;
    const returnedByRegistry = registryAgents.some((agent) => {
      const agentId = agent.id.trim().toLowerCase();
      const agentName = agent.name.trim().toLowerCase();
      return preset.keywords.some((keyword) => agentId === keyword || agentName === keyword);
    });
    if (returnedByRegistry) continue;
    const standaloneExecutable = preset.executables
      .slice(1)
      .find((executable) => normalized === executable || normalized.startsWith(`${executable} `));
    matches.push(standaloneExecutable ? { ...preset, command: standaloneExecutable } : preset);
  }
  return matches;
}

export function isAcpRegistryAllowedByPolicy(
  managedPolicy: ManagedPolicySummary | undefined,
): boolean {
  return isManagedDriverAllowed(managedPolicy, ACP_REGISTRY_DRIVER_KIND);
}

export function isLocalAcpAllowedByPolicy(
  managedPolicy: ManagedPolicySummary | undefined,
): boolean {
  if (!isAcpRegistryAllowedByPolicy(managedPolicy)) return false;
  const lockedFields =
    managedPolicy?.limits?.providers?.lockedInstanceFields?.[ACP_REGISTRY_DRIVER_KIND] ?? [];
  return (
    !lockedFields.includes("config.commandPath") && !lockedFields.includes("config.commandArgs")
  );
}

export function isProviderExplicitlyDisabled(
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
): boolean {
  const instance = settings.providerInstances[instanceId];
  return (
    instance?.enabled === false || providerInstanceConfigEnabledFlag(instance?.config) === false
  );
}

function driverOrderRank(driver: ProviderDriverKind): number {
  return DRIVER_ORDER.get(driver) ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Built-in (non-ACP) drivers that the machine exposes as disabled defaults or turned-off instances
 * and that the managed policy permits enabling in place.
 */
export function listEnableableBuiltInProviders(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances">,
  managedPolicy: ManagedPolicySummary | undefined,
): ReadonlyArray<ServerProvider> {
  return providers
    .filter(
      (provider) =>
        provider.driver !== ACP_REGISTRY_DRIVER_KIND &&
        isManagedDriverAllowed(managedPolicy, provider.driver) &&
        provider.availability !== "unavailable" &&
        (!provider.enabled || isProviderExplicitlyDisabled(settings, provider.instanceId)),
    )
    .sort((left, right) => {
      if (left.installed !== right.installed) return left.installed ? -1 : 1;
      const rankDelta = driverOrderRank(left.driver) - driverOrderRank(right.driver);
      if (rankDelta !== 0) return rankDelta;
      return resolveProviderInstanceDisplayName(left).localeCompare(
        resolveProviderInstanceDisplayName(right),
      );
    });
}

export interface OnboardingRuntimeCandidateLike {
  readonly provider: ServerProvider;
  readonly ready: boolean;
  readonly explicitlyDisabled: boolean;
}

/**
 * Splits policy-allowed runtimes into:
 * - `available`: ready runtimes first, followed by enabled runtimes that still need sign-in or setup.
 * - `more`: unenabled built-in drivers or turned-off instances, installed ones first.
 */
export function partitionOnboardingRuntimes<T extends OnboardingRuntimeCandidateLike>(
  candidates: ReadonlyArray<T>,
  managedPolicy: ManagedPolicySummary | undefined,
): { readonly available: ReadonlyArray<T>; readonly more: ReadonlyArray<T> } {
  const allowed = candidates.filter((candidate) =>
    isManagedDriverAllowed(managedPolicy, candidate.provider.driver),
  );
  const available: T[] = [];
  const more: T[] = [];
  for (const candidate of allowed) {
    if (candidate.provider.enabled && !candidate.explicitlyDisabled) {
      available.push(candidate);
    } else {
      more.push(candidate);
    }
  }
  available.sort((left, right) => {
    if (left.ready !== right.ready) return left.ready ? -1 : 1;
    if (left.provider.installed !== right.provider.installed) {
      return left.provider.installed ? -1 : 1;
    }
    return driverOrderRank(left.provider.driver) - driverOrderRank(right.provider.driver);
  });
  more.sort((left, right) => {
    if (left.provider.installed !== right.provider.installed) {
      return left.provider.installed ? -1 : 1;
    }
    return driverOrderRank(left.provider.driver) - driverOrderRank(right.provider.driver);
  });
  return { available, more };
}

export function filterAcpRegistrySearchAgents(
  agents: ReadonlyArray<AcpRegistrySearchAgent>,
): ReadonlyArray<AcpRegistrySearchAgent> {
  return agents.filter((agent) => !FIRST_CLASS_REGISTRY_AGENT_IDS.has(agent.id));
}

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, Pick<ProviderInstanceConfig, "driver" | "config">>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (
      instance.driver !== ACP_REGISTRY_DRIVER_KIND ||
      !instance.config ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.source !== "local" && config.agentId === agentId;
  });
}

export type ParsedLocalAcpCommand =
  | {
      readonly ok: true;
      readonly commandPath: string;
      readonly commandArgs: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly reason: "empty" | "unclosed_quote" };

/**
 * Splits a single-line local ACP command such as `hermes acp` or `"/opt/my agent/cli" --acp`
 * into an executable path and argument array without invoking a shell.
 */
export function parseLocalAcpCommand(raw: string): ParsedLocalAcpCommand {
  const input = raw.trim();
  if (!input) return { ok: false, reason: "empty" };

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && index + 1 < input.length) {
        const next = input[index + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          index += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && index + 1 < input.length) {
      const next = input[index + 1]!;
      // Only escape whitespace or quotes outside quotes so Windows paths like C:\Tools\hermes.exe stay intact.
      if (/\s/.test(next) || next === '"' || next === "'") {
        current += next;
        inToken = true;
        index += 1;
        continue;
      }
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, reason: "unclosed_quote" };
  }
  if (inToken) {
    tokens.push(current);
  }
  const [commandPath, ...commandArgs] = tokens;
  if (!commandPath) {
    return { ok: false, reason: "empty" };
  }
  return { ok: true, commandPath, commandArgs };
}

function existingInstanceLabels(
  providerInstances: ServerSettings["providerInstances"],
): ReadonlySet<string> {
  const labels = new Set<string>();
  for (const instance of Object.values(providerInstances)) {
    const label = instance.displayName?.trim() || providerClients.get(instance.driver)?.label || "";
    if (label) labels.add(label);
  }
  return labels;
}

function deriveAutoIncrementLabel(baseLabel: string, existingLabels: ReadonlySet<string>): string {
  const trimmed = baseLabel.trim();
  if (!trimmed) return "";
  const normalized = new Set(Array.from(existingLabels, (label) => label.trim().toLowerCase()));
  if (!normalized.has(trimmed.toLowerCase())) return trimmed;
  const separator = trimmed.includes(" ") ? " " : "";
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${trimmed}${separator}${suffix}`;
    if (!normalized.has(candidate.toLowerCase())) return candidate;
  }
}

export function deriveLocalAcpDefaultLabel(commandPath: string): string {
  const base =
    commandPath
      .trim()
      .split(/[\\/]/)
      .at(-1)
      ?.replace(/\.(cmd|exe|bat)$/i, "") ?? "";
  if (!base) return "ACP";
  const normalized = base.toLowerCase();
  const known = KNOWN_LOCAL_ACP_PRESETS.find((preset) => preset.executables.includes(normalized));
  if (known) return known.displayName;
  return base;
}

export function buildAcpRegistryInstancePlan(input: {
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly agent: Pick<AcpRegistrySearchAgent, "id" | "name" | "icon">;
  readonly prepared?: Pick<AcpRegistryPrepareResult, "agentId">;
}): {
  readonly instanceId: ProviderInstanceId;
  readonly mutation: ProviderInstanceMutation;
} {
  const existingIds = new Set(Object.keys(input.settings.providerInstances));
  const existingLabels = existingInstanceLabels(input.settings.providerInstances);
  const agentId = input.prepared?.agentId ?? input.agent.id;
  const displayName = deriveAutoIncrementLabel(input.agent.name || agentId, existingLabels);
  const rawId = deriveAvailableInstanceId(
    (label) =>
      deriveInstanceId(ACP_REGISTRY_DRIVER_KIND, label) || `${ACP_REGISTRY_DRIVER_KIND}_custom`,
    input.agent.name || agentId,
    existingIds,
  );
  const instanceId = ProviderInstanceId.make(rawId);
  const registryIconUrl = resolveOfficialAcpRegistryIconUrl(input.agent.icon);
  const instance: ProviderInstanceConfig = {
    driver: ACP_REGISTRY_DRIVER_KIND,
    enabled: true,
    ...(displayName ? { displayName } : {}),
    config: {
      agentId,
      distribution: "auto",
      ...(registryIconUrl ? { registryIconUrl } : {}),
    },
  };
  return {
    instanceId,
    mutation: { operation: "create", instanceId, instance },
  };
}

export function buildLocalAcpInstancePlan(input: {
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly commandPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly displayName?: string;
}): {
  readonly instanceId: ProviderInstanceId;
  readonly mutation: ProviderInstanceMutation;
} {
  const existingIds = new Set(Object.keys(input.settings.providerInstances));
  const existingLabels = existingInstanceLabels(input.settings.providerInstances);
  const requestedName = input.displayName?.trim() || deriveLocalAcpDefaultLabel(input.commandPath);
  const displayName = input.displayName?.trim()
    ? requestedName
    : deriveAutoIncrementLabel(requestedName, existingLabels);
  const rawId = deriveAvailableInstanceId(
    (label) =>
      deriveInstanceId(ACP_REGISTRY_DRIVER_KIND, label) || `${ACP_REGISTRY_DRIVER_KIND}_local`,
    requestedName,
    existingIds,
  );
  const instanceId = ProviderInstanceId.make(rawId);
  const instance: ProviderInstanceConfig = {
    driver: ACP_REGISTRY_DRIVER_KIND,
    enabled: true,
    ...(displayName ? { displayName } : {}),
    config: {
      source: "local",
      commandPath: input.commandPath.trim(),
      commandArgs: [...input.commandArgs],
    },
  };
  return {
    instanceId,
    mutation: { operation: "create", instanceId, instance },
  };
}
