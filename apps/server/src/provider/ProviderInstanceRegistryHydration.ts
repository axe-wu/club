import {
  DEFAULT_SERVER_SETTINGS,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ServerSettings,
} from "@t3tools/contracts";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable, resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ManagedProviders from "../policy/managedProviders.ts";
import { POSIX_USER_BIN_FALLBACK_DIRS } from "../os-jank.ts";
import * as Settings from "../serverSettings.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "./builtInDrivers.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import type * as PortScanner from "../preview/PortScanner.ts";

type ProviderInstanceRegistryHydrationEnv =
  | Exclude<
      BuiltInDriversEnv,
      | ProviderOrchestrationAdapterInfrastructure.ProviderOrchestrationAdapterInfrastructure
      | AcpRegistrySupport.AcpRegistryCatalog
      | ProviderHost.ProviderHost
    >
  | Settings.ServerSettingsService
  | BackgroundPolicy.BackgroundPolicy
  | ServerConfig.ServerConfig
  | Path.Path
  | FileSystem.FileSystem
  // Secret provider reads.
  | SecureRandom.SecureRandom
  // The Claude runner counts its CLIs as running agents for port discovery.
  | PortScanner.PortDiscovery
  // Adapter ids read which subagent threads predate short ids.
  | SqlClient.SqlClient;

export const deriveProviderInstanceConfigMap = (
  settings: ServerSettings,
): ProviderInstanceConfigMap => {
  const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };

  for (const driver of BUILT_IN_DRIVERS) {
    if (driver.metadata.hasDefaultInstance === false) continue;
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (instanceId in merged) continue;
    merged[instanceId] = { driver: driver.driverKind };
  }

  // Probe project-enabled instances even if disabled machine-wide; project threads can still route to them.
  for (const overrides of Object.values(settings.projectSettingsOverrides)) {
    for (const [rawInstanceId, projectOverride] of Object.entries(
      overrides?.providerInstances ?? {},
    )) {
      if (projectOverride.enabled !== true) continue;
      const instanceId = rawInstanceId as ProviderInstanceId;
      const existing = merged[instanceId];
      if (existing === undefined || resolveProviderInstanceEnabled(existing)) continue;
      merged[instanceId] = {
        ...existing,
        enabled: true,
        ...(providerInstanceConfigEnabledFlag(existing.config) === false
          ? { config: { ...(existing.config as Record<string, unknown>), enabled: true } }
          : {}),
      };
    }
  }

  return merged as ProviderInstanceConfigMap;
};

interface LocalAcpProvider {
  readonly id: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  /** The primary CLI takes the acp subcommand. Remaining commands run standalone. */
  readonly commands: readonly string[];
}

const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");
const LOCAL_ACP_PROVIDERS: readonly LocalAcpProvider[] = [
  { id: "omp", displayName: "OMP", aliases: ["oh-my-pi"], commands: ["omp"] },
  {
    id: "hermes",
    displayName: "Hermes Agent",
    aliases: ["hermes-agent"],
    commands: ["hermes", "hermes-acp"],
  },
];

function executableName(command: string) {
  return (
    command
      .trim()
      .split(/[\\/]/)
      .at(-1)
      ?.replace(/\.(cmd|exe|bat)$/i, "")
      .toLowerCase() ?? ""
  );
}

function matchesLocalAcpProvider(
  { driver, config }: ProviderInstanceConfig,
  provider: LocalAcpProvider,
) {
  if (driver !== ACP_DRIVER || !config || typeof config !== "object") return false;
  if (
    "agentId" in config &&
    typeof config.agentId === "string" &&
    (config.agentId === provider.id || provider.aliases.includes(config.agentId))
  )
    return true;
  return (
    "commandPath" in config &&
    typeof config.commandPath === "string" &&
    provider.commands.includes(executableName(config.commandPath))
  );
}

function localAcpCommand(provider: LocalAcpProvider, commandPath: string) {
  return {
    source: "local",
    commandPath: commandPath.trim(),
    commandArgs: provider.commands.slice(1).includes(executableName(commandPath)) ? [] : ["acp"],
  };
}

// Probe with `--help` rather than `--version`: CLIs such as Hermes run a
// synchronous network update check on `--version` that can block >15s.
const LOCAL_ACP_PROBE_ARGS = ["--help"] as const;
const LOCAL_ACP_PROBE_TIMEOUT = "10 seconds";

const findLocalAcpCommand = Effect.fn("findLocalAcpCommand")(function* (
  commands: readonly string[],
  environment: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const candidates: string[] = [...commands];
  const home = environment.HOME?.trim();
  if ((platform === "darwin" || platform === "linux") && home) {
    for (const commandName of commands) {
      for (const relDir of POSIX_USER_BIN_FALLBACK_DIRS) {
        candidates.push(path.join(home, relDir, commandName));
      }
    }
  }
  const probed = new Set<string>();
  for (const commandPath of candidates) {
    const resolved = yield* resolveCommandPath(commandPath, { env: environment });
    if (resolved === null || probed.has(resolved)) continue;
    probed.add(resolved);
    const command = yield* resolveSpawnCommand(commandPath, LOCAL_ACP_PROBE_ARGS, {
      env: environment,
    });
    const probeResult = yield* spawner
      .exitCode(
        ChildProcess.make(command.command, command.args, {
          shell: command.shell,
          env: environment,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      .pipe(Effect.timeoutOption(LOCAL_ACP_PROBE_TIMEOUT), Effect.result);
    if (Result.isFailure(probeResult)) {
      yield* Effect.logWarning("Local ACP command probe failed", {
        commandPath,
        resolvedPath: resolved,
        reason: "spawn_error",
        cause: probeResult.failure,
      });
      continue;
    }
    if (Option.isNone(probeResult.success)) {
      yield* Effect.logWarning("Local ACP command probe timed out", {
        commandPath,
        resolvedPath: resolved,
        reason: "timeout",
        timeout: LOCAL_ACP_PROBE_TIMEOUT,
      });
      continue;
    }
    const exitCode = Number(probeResult.success.value);
    if (exitCode !== 0) {
      yield* Effect.logWarning("Local ACP command probe exited with non-zero status", {
        commandPath,
        resolvedPath: resolved,
        reason: "non_zero_exit",
        exitCode,
      });
      continue;
    }
    return commandPath;
  }
  return null;
});

export const seedInstalledClubProviders = Effect.fn(
  "ProviderInstanceRegistryHydration.seedInstalledClubProviders",
)(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings;
  const environment = ManagedProviders.providerHostEnvironment(
    serverSettings.managedPolicy,
    yield* HostProcess.Environment,
  );
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const configured = Object.values(settings.providerInstances);
  const commandAvailable = (command: string) => isCommandAvailable(command, { env: environment });
  const candidates = BUILT_IN_DRIVERS.flatMap<{
    instanceId: ProviderInstanceId;
    instance: ProviderInstanceConfig;
    available: ReturnType<typeof commandAvailable>;
  }>((driver) => {
    const instance = { driver: driver.driverKind, enabled: true };
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance === false ||
      resolveProviderInstanceEnabled({ driver: instance.driver }) ||
      configured.some((entry) => entry.driver === instance.driver) ||
      ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, instance.driver)
    )
      return [];
    if (instance.driver === "antigravity") {
      return [
        {
          instanceId,
          instance,
          available: Effect.isSuccess(antigravityInstallation.resolve(undefined, environment)),
        },
      ];
    }
    const config = driver.defaultConfig();
    const command =
      config && typeof config === "object" && "binaryPath" in config
        ? config.binaryPath
        : undefined;
    return typeof command === "string" && command.trim()
      ? [{ instanceId, instance, available: commandAvailable(command) }]
      : [];
  });

  const available = (yield* Effect.filter(candidates, (candidate) => candidate.available, {
    concurrency: 4,
  })).map(({ instanceId, instance }) => ({ instanceId, instance }));

  const lockedAcpFields =
    serverSettings.managedPolicy?.limits?.providers?.lockedInstanceFields?.[ACP_DRIVER] ?? [];
  const localAcpAllowed =
    !ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, ACP_DRIVER) &&
    !lockedAcpFields.includes("config.commandPath") &&
    !lockedAcpFields.includes("config.commandArgs");

  if (localAcpAllowed) {
    if (!Object.hasOwn(settings.providerInstances, "workbuddy")) {
      const app = yield* AcpRegistrySupport.discoverWorkBuddy(environment);
      if (
        app &&
        !configured.some(
          ({ driver, config }) =>
            driver === ACP_DRIVER &&
            config &&
            typeof config === "object" &&
            "commandPath" in config &&
            config.commandPath === app.commandPath,
        )
      ) {
        available.push({
          instanceId: ProviderInstanceId.make("workbuddy"),
          instance: {
            driver: ACP_DRIVER,
            displayName: "WorkBuddy",
            enabled: true,
            config: { ...app, agentId: "workbuddy" },
          },
        });
      }
    }
    for (const provider of LOCAL_ACP_PROVIDERS) {
      const { id, displayName, commands } = provider;
      const instanceId = ProviderInstanceId.make(id);
      if (Object.hasOwn(settings.providerInstances, instanceId)) continue;
      if (configured.some((instance) => matchesLocalAcpProvider(instance, provider))) continue;
      const commandPath = yield* findLocalAcpCommand(commands, environment);
      if (!commandPath) continue;
      available.push({
        instanceId,
        instance: {
          driver: ACP_DRIVER,
          displayName,
          enabled: true,
          config: localAcpCommand(provider, commandPath),
        },
      });
    }
  }
  for (const { instanceId, instance } of available) {
    yield* serverSettings
      .updateProviderInstance({ operation: "create", instanceId, instance })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("未能登记已安装的运行程序", { instanceId, cause }),
        ),
      );
  }
  return available.length > 0;
});

const MIGRATED_DEFAULT_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("claudeAgent"),
]);

function hasActiveDefaultProviderReference(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): boolean {
  if (
    Object.values(settings.clubAgents).some(
      (agent) => agent.modelSelection?.instanceId === instanceId,
    )
  ) {
    return true;
  }
  for (const selection of [
    settings.defaultModelSelection,
    settings.fallbackModelSelection,
    settings.sourceControlWriterModelSelection,
    settings.reviewGuideModelSelection,
    settings.speechPostProcessingModelSelection,
  ]) {
    if (selection?.instanceId === instanceId) return true;
  }
  if (
    settings.textGenerationModelSelection.instanceId === instanceId &&
    !NodeUtil.isDeepStrictEqual(
      settings.textGenerationModelSelection,
      DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
    )
  ) {
    return true;
  }
  for (const override of Object.values(settings.projectSettingsOverrides)) {
    if (!override) continue;
    if (
      override.defaultModelSelection?.instanceId === instanceId ||
      override.textGenerationModelSelection?.instanceId === instanceId ||
      override.sourceControlWriterModelSelection?.instanceId === instanceId ||
      override.reviewGuideModelSelection?.instanceId === instanceId ||
      override.providerInstances?.[instanceId]?.enabled === true
    ) {
      return true;
    }
  }
  return false;
}

const migrateDefaultBuiltinProviders = Effect.fn(
  "ProviderInstanceRegistryHydration.migrateDefaultBuiltinProviders",
)(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings;
  if (settings.clubDefaultProvidersMigrated) return;

  const environment = ManagedProviders.providerHostEnvironment(
    serverSettings.managedPolicy,
    yield* HostProcess.Environment,
  );
  const configured = Object.values(settings.providerInstances);
  let failed = false;

  // Preserve existing codex/claudeAgent instances whose enabled state was previously implicit.
  for (const [rawInstanceId, entry] of Object.entries(settings.providerInstances)) {
    if (
      !MIGRATED_DEFAULT_DRIVERS.has(entry.driver) ||
      ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, entry.driver)
    ) {
      continue;
    }
    if (
      entry.enabled !== undefined ||
      providerInstanceConfigEnabledFlag(entry.config) !== undefined
    ) {
      continue;
    }
    const instanceId = rawInstanceId as ProviderInstanceId;
    yield* serverSettings
      .updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: { ...entry, enabled: true },
      })
      .pipe(
        Effect.catchCause((cause) => {
          failed = true;
          return Effect.logWarning("未能迁移已配置的默认运行程序", { instanceId, cause });
        }),
      );
  }

  // Seed unconfigured default codex/claudeAgent slots once when actively referenced or installed.
  for (const driver of BUILT_IN_DRIVERS) {
    if (
      driver.metadata.hasDefaultInstance === false ||
      !MIGRATED_DEFAULT_DRIVERS.has(driver.driverKind) ||
      ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, driver.driverKind)
    ) {
      continue;
    }
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (Object.hasOwn(settings.providerInstances, instanceId)) continue;

    const referenced = hasActiveDefaultProviderReference(settings, instanceId);
    let shouldEnable = referenced;
    if (!shouldEnable && !configured.some((entry) => entry.driver === driver.driverKind)) {
      const config = driver.defaultConfig();
      const command =
        config && typeof config === "object" && "binaryPath" in config
          ? config.binaryPath
          : undefined;
      if (typeof command === "string" && command.trim()) {
        shouldEnable = yield* isCommandAvailable(command, { env: environment });
      }
    }
    if (!shouldEnable) continue;

    yield* serverSettings
      .updateProviderInstance({
        operation: "create",
        instanceId,
        instance: { driver: driver.driverKind, enabled: true },
      })
      .pipe(
        Effect.catchCause((cause) => {
          failed = true;
          return Effect.logWarning("未能迁移默认运行程序", { instanceId, cause });
        }),
      );
  }

  if (!failed) {
    yield* serverSettings.updateSettings({ clubDefaultProvidersMigrated: true });
  }
});

export const seedInitialClubProviders = Effect.fn("seedInitialClubProviders")(function* () {
  const service = yield* Settings.ServerSettingsService;
  const settings = yield* service.getSettings;
  if (!settings.clubInitialProvidersSeeded) {
    if (
      !Object.keys(settings.providerInstances).length &&
      !Object.keys(settings.clubAgents).length
    ) {
      yield* seedInstalledClubProviders();
      const hasLegacyRef = Array.from(MIGRATED_DEFAULT_DRIVERS).some((driver) =>
        hasActiveDefaultProviderReference(settings, defaultInstanceIdForDriver(driver)),
      );
      if (!hasLegacyRef) {
        yield* service.updateSettings({
          clubInitialProvidersSeeded: true,
          clubDefaultProvidersMigrated: true,
        });
        return;
      }
    }
    yield* service.updateSettings({ clubInitialProvidersSeeded: true });
  }
  yield* migrateDefaultBuiltinProviders();
});

export const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");

/**
 * Dev servers run from source keep a free ACP agent that replays recorded turns, so UI checks
 * need no paid model. Bundled servers, such as desktop dev, have no agent script and skip it.
 */
export const seedDevReplayInstance = Effect.fn(
  "ProviderInstanceRegistryHydration.seedDevReplayInstance",
)(function* () {
  const config = yield* ServerConfig.ServerConfig;
  if (config.devUrl === undefined) return;
  const path = yield* Path.Path;
  const agentPath = yield* path.fromFileUrl(
    new URL("../../scripts/dev-replay-agent.ts", import.meta.url),
  );
  if (!(yield* (yield* FileSystem.FileSystem).exists(agentPath))) return;
  const commandPath = yield* HostProcess.ExecutablePath;
  const serverSettings = yield* Settings.ServerSettingsService;
  const existing = (yield* serverSettings.getSettings).providerInstances[DEV_REPLAY_INSTANCE_ID];
  const existingConfig = existing?.config as Record<string, unknown> | undefined;
  // Rewritten only when stale: the node and checkout paths can move.
  if (
    existingConfig?.commandPath === commandPath &&
    (existingConfig.commandArgs as ReadonlyArray<unknown> | undefined)?.[0] === agentPath
  ) {
    return;
  }
  // Keeps user edits, such as turning the provider off.
  const instance: ProviderInstanceConfig = {
    displayName: "Replay (dev)",
    ...existing,
    driver: ProviderDriverKind.make("acpRegistry"),
    config: { ...existingConfig, source: "local", commandPath, commandArgs: [agentPath] },
  };
  yield* serverSettings.updateProviderInstance({
    operation: "upsert",
    instanceId: DEV_REPLAY_INSTANCE_ID,
    instance,
  });
});

// A label is display-only, so only kind and config can change what a vault returns.
const vaultConfigs = (settings: ServerSettings) =>
  Object.entries(settings.secretProviders).map(([id, { kind, config }]) => [id, kind, config]);

// A host built earlier (for the ACP registry) lacks PortDiscovery; build this one fresh.
export const providerHostLayer = Layer.fresh(ProviderHostLive.layer);

export const layerSettingsWatcher = (
  settingsChanges: Stream.Stream<ServerSettings>,
  // The settings the registry was built from: a change queued during startup differs from these.
  initialSettings: ServerSettings | undefined,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
      const serverSettings = yield* Settings.ServerSettingsService;
      let secretProviders = initialSettings && vaultConfigs(initialSettings);
      yield* settingsChanges.pipe(
        Stream.runForEach(() =>
          // The subscription predates the seed read, so a queued change can be
          // older than the seed. A failed current read must leave the registry intact.
          serverSettings.getSettings.pipe(
            Effect.flatMap((current) =>
              Effect.gen(function* () {
                yield* mutator.reconcile(deriveProviderInstanceConfigMap(current));
                // Reconcile leaves instances parked on an unreadable secret alone,
                // and a corrected secret provider is what can make them readable.
                const next = vaultConfigs(current);
                if (!NodeUtil.isDeepStrictEqual(secretProviders, next)) {
                  secretProviders = next;
                  yield* mutator.reloadSecrets();
                }
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("ProviderInstanceRegistry reconcile failed", cause),
            ),
          ),
        ),
        Effect.forkScoped,
      );
    }),
  );

export const layer: Layer.Layer<
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  ProviderInstanceRegistryHydrationEnv
> = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    yield* seedInitialClubProviders().pipe(
      Effect.catchCause((cause) => Effect.logWarning("无法检测已安装的运行程序", cause)),
    );
    yield* seedDevReplayInstance().pipe(
      Effect.catchCause((cause) => Effect.logWarning("Dev replay agent unavailable", cause)),
    );
    // Subscribe before the seed read so saves during registry construction are queued.
    const settingsChanges = yield* serverSettings.subscribeChanges;
    const initialSettings: ServerSettings | undefined = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const initialConfigMap =
      initialSettings === undefined
        ? ({} as ProviderInstanceConfigMap)
        : deriveProviderInstanceConfigMap(initialSettings);

    // Drivers launch from the host environment, minus launch overrides a policy ignores.
    const hostEnvironment = ManagedProviders.providerHostEnvironment(
      serverSettings.managedPolicy,
      yield* HostProcess.Environment,
    );
    // Instances of drivers the policy leaves out stay listed, as unavailable, so their threads
    // explain why instead of losing their provider.
    const layerMutable = ProviderInstanceRegistry.layer({
      drivers: BUILT_IN_DRIVERS,
      configMap: initialConfigMap,
      blockedReason: (driver) =>
        ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, driver),
    }).pipe(
      Layer.provide(ProviderOrchestrationAdapterInfrastructure.layer),
      Layer.provide(AcpRegistrySupport.layerFromHost),
      Layer.provide(providerHostLayer),
      Layer.provide(Layer.succeed(HostProcess.Environment, hostEnvironment)),
      Layer.provide(SecretResolver.layer),
    );

    return layerSettingsWatcher(settingsChanges, initialSettings).pipe(
      Layer.provideMerge(layerMutable),
    );
  }),
) as Layer.Layer<
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  ProviderInstanceRegistryHydrationEnv
>;
