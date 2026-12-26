import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  DEFAULT_SERVER_SETTINGS,
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  isManagedSettingPath,
  providerInstanceConfigEnabledFlag,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";

/**
 * The same instance write desktop Settings makes, so a provider turned off on the phone is off
 * on that machine everywhere.
 */
export function planProviderEnabledChange(
  settings: Pick<ServerSettings, "providerInstances" | "textGenerationModelSelection">,
  provider: Pick<ServerProvider, "instanceId" | "driver">,
  enabled: boolean,
  canWriteSettings = false,
): { readonly mutation: ProviderInstanceMutation; readonly patch: ServerSettingsPatch } {
  const previous: ProviderInstanceConfig = settings.providerInstances[provider.instanceId] ?? {
    driver: provider.driver,
  };
  // A legacy config-level `enabled: false` would keep the instance off after turning it on.
  const legacyOff = providerInstanceConfigEnabledFlag(previous.config) === false;
  const instance: ProviderInstanceConfig = {
    ...previous,
    enabled,
    ...(enabled && legacyOff
      ? { config: { ...(previous.config as Record<string, unknown>), enabled: true } }
      : {}),
  };
  const patch: ServerSettingsPatch =
    canWriteSettings &&
    !enabled &&
    settings.textGenerationModelSelection.instanceId === provider.instanceId
      ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
      : {};
  return {
    mutation: { operation: "upsert", instanceId: provider.instanceId, instance },
    patch,
  };
}

/**
 * Whether an explicit custom, local, or ACP runtime instance may be removed from mobile settings.
 * Built-in default slots stay turned off rather than deleted, and policy-locked instances cannot
 * be removed.
 */
export function canRemoveProviderInstance(input: {
  readonly provider: Pick<ServerProvider, "instanceId" | "driver">;
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly managedPolicy: ManagedPolicySummary | undefined;
}): boolean {
  const { provider, settings, managedPolicy } = input;
  if (!Object.hasOwn(settings.providerInstances, provider.instanceId)) return false;
  if (!isManagedDriverAllowed(managedPolicy, provider.driver)) return false;
  if (
    isManagedSettingPath(managedPolicy, "providerInstances") ||
    isManagedSettingPath(managedPolicy, `providerInstances.${provider.instanceId}`)
  ) {
    return false;
  }
  const lockedFields = managedPolicy?.limits?.providers?.lockedInstanceFields?.[provider.driver];
  if (lockedFields !== undefined && lockedFields.length > 0) return false;
  const driverClient = providerClients.get(provider.driver);
  const hasDefaultInstance = driverClient?.hasDefaultInstance !== false;
  if (hasDefaultInstance && provider.instanceId === defaultInstanceIdForDriver(provider.driver)) {
    return false;
  }
  return true;
}

export function planProviderRemoval(
  settings: Pick<ServerSettings, "textGenerationModelSelection">,
  provider: Pick<ServerProvider, "instanceId">,
  canWriteSettings: boolean,
): { readonly mutation: ProviderInstanceMutation; readonly patch: ServerSettingsPatch } {
  const patch: ServerSettingsPatch =
    canWriteSettings && settings.textGenerationModelSelection.instanceId === provider.instanceId
      ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
      : {};
  return {
    mutation: { operation: "remove", instanceId: provider.instanceId },
    patch,
  };
}

export function acpRegistryManagedAgentIdToUninstall(
  instance: Pick<ProviderInstanceConfig, "driver" | "config"> | undefined,
): string | null {
  if (!instance || instance.driver !== "acpRegistry") return null;
  if (instance.config === null || typeof instance.config !== "object") return null;
  const config = instance.config as Record<string, unknown>;
  if (config.source === "local") return null;
  const agentId = typeof config.agentId === "string" ? config.agentId.trim() : "";
  return agentId.length > 0 ? agentId : null;
}

/** Club agents that run on the instance and stop working while it is off. */
export function agentsUsingProvider(
  settings: Pick<ServerSettings, "clubAgents">,
  instanceId: string,
): ReadonlyArray<string> {
  return Object.values(settings.clubAgents)
    .filter((agent) => agent.modelSelection?.instanceId === instanceId)
    .map((agent) => agent.name);
}

export function isListedProvider(
  provider: Pick<ServerProvider, "enabled" | "instanceId">,
  instances: ServerSettings["providerInstances"],
) {
  return provider.enabled || Object.hasOwn(instances, provider.instanceId);
}

export function providerListRank(
  provider: Pick<ServerProvider, "enabled" | "status" | "auth">,
): number {
  if (!provider.enabled) return 2;
  return provider.auth.status !== "unauthenticated" && provider.status === "ready" ? 1 : 0;
}
