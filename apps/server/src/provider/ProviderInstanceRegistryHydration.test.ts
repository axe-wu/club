import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import {
  DEV_REPLAY_INSTANCE_ID,
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  providerHostLayer,
  seedDevReplayInstance,
  seedInitialClubProviders,
  seedInstalledClubProviders,
} from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("clears a nested config.enabled:false flag when a project enables the instance", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          config: { enabled: false },
        },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: { enabled: true },
    });
  });

  it("does not revive an instance a project override references but settings no longer configure", () => {
    const settings = settingsWith({
      providerInstances: {},
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBeUndefined();
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

const layerAntigravitySeedTest = AntigravityInstallation.AntigravityInstallation.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-seed-" }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request during provider discovery")),
      ),
      Layer.mock(ModelManifest.ModelManifest)({
        current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      }),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
);

effectIt.effect("发现已安装的 Runtime，并保留用户停用的实例", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const platform = yield* HostProcess.Platform;
    const install = Effect.fn(function* (dir: string, command: string) {
      const executable = path.join(dir, platform === "win32" ? `${command}.exe` : command);
      yield* fs.writeFileString(executable, "#!/bin/sh\nexit 0\n");
      yield* fs.chmod(executable, 0o755);
      return executable;
    });
    for (const command of ["codex", "claude", "opencode", "pi", "omp", "hermes", "hermes-acp"]) {
      yield* install(directory, command);
    }

    const settings = yield* ServerSettingsService;
    const discover = (dir: string) =>
      seedInstalledClubProviders().pipe(
        Effect.provideService(HostProcess.Environment, { PATH: dir, PATHEXT: ".EXE" }),
      );
    // Simulate an installation without relying on the developer machine's apps.
    const app = path.join(directory, "Programs", "WorkBuddy");
    const cli = path.join(app, "resources", "app.asar.unpacked", "cli");
    yield* fs.makeDirectory(path.join(cli, "bin"), { recursive: true });
    const executable = path.join(app, "WorkBuddy.exe");
    const entry = path.join(cli, "bin", "codebuddy");
    yield* fs.writeFileString(executable, "");
    yield* fs.writeFileString(entry, "");
    const product = path.join(cli, "product.json");
    const scanWindows = seedInstalledClubProviders().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, {
        LOCALAPPDATA: directory,
        PATH: "",
        PATHEXT: ".EXE",
      }),
    );
    const workbuddy = ProviderInstanceId.make("workbuddy");
    yield* fs.writeFileString(product, '{"dataFolderName":".workbuddy-ai"}');
    yield* scanWindows;
    expect((yield* settings.getSettings).providerInstances[workbuddy]).toBeUndefined();
    yield* fs.writeFileString(product, '{"dataFolderName":".workbuddy"}');
    yield* scanWindows;
    expect((yield* settings.getSettings).providerInstances[workbuddy]).toMatchObject({
      driver: "acpRegistry",
      config: { commandPath: executable, commandArgs: [entry, "--acp"], authMethodId: "internal" },
    });
    yield* settings.updateProviderInstance({ operation: "remove", instanceId: workbuddy });
    const initialize = seedInitialClubProviders().pipe(
      Effect.provideService(HostProcess.Environment, { PATH: directory, PATHEXT: ".EXE" }),
    );
    yield* initialize;
    expect((yield* settings.getSettings).clubInitialProvidersSeeded).toBe(true);
    expect((yield* settings.getSettings).clubDefaultProvidersMigrated).toBe(true);
    const first = (yield* settings.getSettings).providerInstances;
    const codex = ProviderInstanceId.make("codex");
    const claudeAgent = ProviderInstanceId.make("claudeAgent");
    const opencode = ProviderInstanceId.make("opencode");
    const pi = ProviderInstanceId.make("pi");
    const omp = ProviderInstanceId.make("omp");
    const hermes = ProviderInstanceId.make("hermes");
    expect(Object.keys(first).sort()).toEqual([
      "claudeAgent",
      "codex",
      "hermes",
      "omp",
      "opencode",
      "pi",
    ]);
    expect(first[codex]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
    expect(first[claudeAgent]).toEqual({
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
    });
    expect(first[hermes]).toEqual({
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Hermes Agent",
      enabled: true,
      config: { source: "local", commandPath: "hermes", commandArgs: ["acp"] },
    });
    expect(first[opencode]?.enabled).toBe(true);
    expect(first[pi]?.enabled).toBe(true);
    expect(first[omp]).toEqual({
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "OMP",
      enabled: true,
      config: { source: "local", commandPath: "omp", commandArgs: ["acp"] },
    });

    yield* settings.updateProviderInstance({
      operation: "upsert",
      instanceId: pi,
      instance: { ...first[pi]!, enabled: false },
    });
    yield* discover(directory);
    const second = (yield* settings.getSettings).providerInstances;
    expect(second).toEqual({ ...first, pi: { ...first[pi], enabled: false } });

    yield* settings.updateProviderInstance({ operation: "remove", instanceId: hermes });
    yield* initialize;
    expect((yield* settings.getSettings).providerInstances[hermes]).toBeUndefined();
    const standalone = yield* fs.makeTempDirectoryScoped();
    const commandPath = yield* install(standalone, "hermes-acp");
    if (platform !== "win32")
      yield* fs.writeFileString(yield* install(standalone, "hermes"), "#!/bin/sh\nexit 127\n");
    yield* discover(standalone);
    const fallback = (yield* settings.getSettings).providerInstances[hermes]!;
    expect(fallback.config).toEqual({
      source: "local",
      commandPath: "hermes-acp",
      commandArgs: [],
    });

    yield* settings.updateProviderInstance({ operation: "remove", instanceId: hermes });
    const customId = ProviderInstanceId.make("myHermes");
    const custom = {
      ...fallback,
      enabled: false,
      config: { source: "local", commandPath },
    };
    yield* settings.updateProviderInstance({
      operation: "create",
      instanceId: customId,
      instance: custom,
    });
    yield* discover(directory);
    const existing = (yield* settings.getSettings).providerInstances;
    expect(existing[hermes]).toBeUndefined();
    expect(existing[customId]).toEqual(custom);

    yield* settings.updateProviderInstance({ operation: "remove", instanceId: customId });
    yield* discover(yield* fs.makeTempDirectoryScoped());
    expect((yield* settings.getSettings).providerInstances[hermes]).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerAntigravitySeedTest.pipe(Layer.provideMerge(ServerSettingsService.layerTest())),
    ),
  ),
);

effectIt.effect(
  "无头 Linux VM 探测 ~/.hermes/hermes-agent/.hermes/bin（绕过坏 wrapper 且不触发 --version 联网）并遵守显式停用",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vmHome = yield* fs.makeTempDirectoryScoped();
      const localBinDir = path.join(vmHome, ".local", "bin");
      yield* fs.makeDirectory(localBinDir, { recursive: true });
      const brokenWrapper = path.join(localBinDir, "hermes");
      yield* fs.writeFileString(
        brokenWrapper,
        `#!/bin/sh\nexec "${path.join(vmHome, "missing-hermes")}" "$@"\n`,
      );
      yield* fs.chmod(brokenWrapper, 0o755);

      const hermes = ProviderInstanceId.make("hermes");
      const settings = yield* ServerSettingsService;

      // A broken wrapper alone must be filtered out instead of falsely registered,
      // and must emit a structured warning log for troubleshooting.
      const probeWarnings: Array<unknown> = [];
      const captureWarnings = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") probeWarnings.push(message);
      });
      yield* seedInstalledClubProviders().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { HOME: vmHome, PATH: localBinDir }),
        Effect.provide(Logger.layer([captureWarnings])),
      );
      expect((yield* settings.getSettings).providerInstances[hermes]).toBeUndefined();
      expect(probeWarnings).toContainEqual([
        "Local ACP command probe exited with non-zero status",
        expect.objectContaining({
          commandPath: "hermes",
          resolvedPath: brokenWrapper,
          reason: "non_zero_exit",
          exitCode: expect.any(Number),
        }),
      ]);

      // Real Hermes installed under ~/.hermes/hermes-agent/.hermes/bin/hermes:
      // reject `--version` to prove discovery probes with `--help` without triggering update checks.
      const vmHermesDir = path.join(vmHome, ".hermes", "hermes-agent", ".hermes", "bin");
      yield* fs.makeDirectory(vmHermesDir, { recursive: true });
      const vmHermesBin = path.join(vmHermesDir, "hermes");
      yield* fs.writeFileString(
        vmHermesBin,
        '#!/bin/sh\nif [ "$1" = "--help" ]; then exit 0; fi\nexit 1\n',
      );
      yield* fs.chmod(vmHermesBin, 0o755);

      yield* seedInstalledClubProviders().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { HOME: vmHome, PATH: localBinDir }),
      );
      expect((yield* settings.getSettings).providerInstances[hermes]).toEqual({
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Hermes Agent",
        enabled: true,
        config: { source: "local", commandPath: vmHermesBin, commandArgs: ["acp"] },
      });

      // Explicitly disabling hermes must be preserved on subsequent discovery scans.
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId: hermes,
        instance: {
          ...(yield* settings.getSettings).providerInstances[hermes]!,
          enabled: false,
        },
      });
      yield* seedInstalledClubProviders().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { HOME: vmHome, PATH: localBinDir }),
      );
      expect((yield* settings.getSettings).providerInstances[hermes]?.enabled).toBe(false);
    }).pipe(
      Effect.provide(
        layerAntigravitySeedTest.pipe(Layer.provideMerge(ServerSettingsService.layerTest())),
      ),
    ),
);

effectIt.effect("受管策略锁定 commandPath 时不探测或登记本地 ACP 运行程序", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vmHome = yield* fs.makeTempDirectoryScoped();
    const vmHermesDir = path.join(vmHome, ".hermes", "bin");
    yield* fs.makeDirectory(vmHermesDir, { recursive: true });
    const marker = path.join(vmHome, "probed");
    const vmHermesBin = path.join(vmHermesDir, "hermes");
    yield* fs.writeFileString(vmHermesBin, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`);
    yield* fs.chmod(vmHermesBin, 0o755);

    yield* seedInstalledClubProviders().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { HOME: vmHome, PATH: vmHermesDir }),
    );

    const settings = yield* ServerSettingsService;
    expect((yield* settings.getSettings).providerInstances).toEqual({});
    expect(yield* fs.exists(marker)).toBe(false);
  }).pipe(
    Effect.provide(
      layerAntigravitySeedTest.pipe(
        Layer.provideMerge(
          ServerSettingsService.layerTest(
            {},
            {
              organization: "Club",
              lockedSettings: [],
              limits: {
                providers: {
                  allowedDrivers: [ProviderDriverKind.make("acpRegistry")],
                  lockedInstanceFields: {
                    [ProviderDriverKind.make("acpRegistry")]: ["config.commandPath"],
                  },
                },
              },
            },
          ),
        ),
      ),
    ),
  ),
);

describe("seedInstalledClubProviders 的 Antigravity 登记", () => {
  effectIt.effect.each(["PATH", "受管安装", "未安装", "用户已停用", "策略禁用"])(
    "%s",
    (scenario) => {
      const driver = ProviderDriverKind.make("antigravity");
      const defaultId = ProviderInstanceId.make(driver);
      const customId = ProviderInstanceId.make("antigravity-personal");
      const configured =
        scenario === "用户已停用" ? { [customId]: { driver, enabled: false } } : {};
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const bin = yield* fs.makeTempDirectoryScoped();
        if (scenario === "受管安装") {
          const installation = yield* AntigravityInstallation.AntigravityInstallation;
          const releaseId = "1".repeat(64);
          const release = path.join(installation.managedDirectory, "versions", releaseId);
          const name = platform === "win32" ? "agy.exe" : "antigravity";
          yield* fs.makeDirectory(release, { recursive: true });
          yield* fs.writeFileString(path.join(release, name), "agy", { mode: 0o755 });
          yield* fs.writeFileString(
            path.join(release, ".install-complete.json"),
            JSON.stringify({
              releaseId,
              version: "1.5.7",
              executable: { name, bytes: 3 },
              harness: null,
            }),
          );
          yield* fs.writeFileString(
            path.join(installation.managedDirectory, "active.json"),
            JSON.stringify({ releaseId }),
          );
        } else if (scenario !== "未安装") {
          const executable = path.join(bin, platform === "win32" ? "agy.exe" : "agy");
          yield* fs.writeFileString(executable, "agy", { mode: 0o755 });
        }

        yield* seedInstalledClubProviders().pipe(
          Effect.provideService(HostProcess.Environment, { PATH: bin, PATHEXT: ".EXE" }),
        );

        const settings = yield* ServerSettingsService;
        expect((yield* settings.getSettings).providerInstances).toEqual(
          scenario === "PATH" || scenario === "受管安装"
            ? { [defaultId]: { driver, enabled: true } }
            : configured,
        );
      }).pipe(
        Effect.provide(
          layerAntigravitySeedTest.pipe(
            Layer.provideMerge(
              ServerSettingsService.layerTest(
                { providerInstances: configured },
                scenario === "策略禁用"
                  ? {
                      organization: "Club",
                      lockedSettings: [],
                      limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
                    }
                  : undefined,
              ),
            ),
          ),
        ),
      );
    },
  );
});

describe("migrateDefaultBuiltinProviders 一次性升级迁移", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");

  effectIt.effect(
    "老环境只迁移已安装或配置引用的 codex/claudeAgent，不重扫其他驱动且不误判默认文本模型",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const bin = yield* fs.makeTempDirectoryScoped();
        for (const command of ["claude", "pi"]) {
          const executable = path.join(bin, platform === "win32" ? `${command}.exe` : command);
          yield* fs.writeFileString(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        }

        yield* seedInitialClubProviders().pipe(
          Effect.provideService(HostProcess.Environment, { PATH: bin, PATHEXT: ".EXE" }),
        );

        const settings = yield* ServerSettingsService;
        const current = yield* settings.getSettings;
        expect(current.clubDefaultProvidersMigrated).toBe(true);
        // claude binary installed -> enabled; pi installed -> NOT rescanned; codex uninstalled & unreferenced (default textGenerationModelSelection ignored) -> NOT enabled.
        expect(current.providerInstances).toEqual({
          [claudeId]: { driver: claudeDriver, enabled: true },
        });

        // Removing claudeAgent after migration must not resurrect it on the next startup.
        yield* settings.updateProviderInstance({ operation: "remove", instanceId: claudeId });
        yield* seedInitialClubProviders().pipe(
          Effect.provideService(HostProcess.Environment, { PATH: bin, PATHEXT: ".EXE" }),
        );
        expect((yield* settings.getSettings).providerInstances[claudeId]).toBeUndefined();
      }).pipe(
        Effect.provide(
          layerAntigravitySeedTest.pipe(
            Layer.provideMerge(
              ServerSettingsService.layerTest({
                clubInitialProvidersSeeded: true,
              }),
            ),
          ),
        ),
      ),
  );

  effectIt.effect("尊重显式关闭，同时补齐未写 enabled 的既有实例与 Agent 引用", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const emptyBin = yield* fs.makeTempDirectoryScoped();

      yield* seedInitialClubProviders().pipe(
        Effect.provideService(HostProcess.Environment, { PATH: emptyBin, PATHEXT: ".EXE" }),
      );

      const settings = yield* ServerSettingsService;
      const current = yield* settings.getSettings;
      expect(current.clubDefaultProvidersMigrated).toBe(true);
      expect(current.providerInstances).toEqual({
        [codexId]: { driver: codexDriver, enabled: false },
        [claudeId]: { driver: claudeDriver, enabled: true },
        [ProviderInstanceId.make("codex_custom")]: {
          driver: codexDriver,
          enabled: true,
          config: { binaryPath: "/custom/codex" },
        },
      });
    }).pipe(
      Effect.provide(
        layerAntigravitySeedTest.pipe(
          Layer.provideMerge(
            ServerSettingsService.layerTest({
              clubInitialProvidersSeeded: true,
              providerInstances: {
                [codexId]: { driver: codexDriver, enabled: false },
                [ProviderInstanceId.make("codex_custom")]: {
                  driver: codexDriver,
                  config: { binaryPath: "/custom/codex" },
                },
              },
              clubAgents: {
                reviewer: {
                  name: "Reviewer",
                  description: "",
                  defaultProjectId: null,
                  modelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
                },
              },
            }),
          ),
        ),
      ),
    ),
  );

  effectIt.effect("无安装且无引用的无头环境不自动启用 codex/claudeAgent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const emptyBin = yield* fs.makeTempDirectoryScoped();

      yield* seedInitialClubProviders().pipe(
        Effect.provideService(HostProcess.Environment, { PATH: emptyBin, PATHEXT: ".EXE" }),
      );

      const settings = yield* ServerSettingsService;
      const current = yield* settings.getSettings;
      expect(current.clubDefaultProvidersMigrated).toBe(true);
      expect(current.providerInstances).toEqual({
        [ProviderInstanceId.make("hermes")]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { source: "local", commandPath: "hermes", commandArgs: ["acp"] },
        },
      });
    }).pipe(
      Effect.provide(
        layerAntigravitySeedTest.pipe(
          Layer.provideMerge(
            ServerSettingsService.layerTest({
              clubInitialProvidersSeeded: true,
              providerInstances: {
                [ProviderInstanceId.make("hermes")]: {
                  driver: ProviderDriverKind.make("acpRegistry"),
                  enabled: true,
                  config: { source: "local", commandPath: "hermes", commandArgs: ["acp"] },
                },
              },
            }),
          ),
        ),
      ),
    ),
  );
});

describe("seedDevReplayInstance", () => {
  const seed = (devUrl: URL | undefined) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* seedDevReplayInstance().pipe(
        Effect.provideService(ServerConfig.ServerConfig, { ...config, devUrl }),
      );
      const settings = yield* ServerSettingsService;
      return (yield* settings.getSettings).providerInstances[DEV_REPLAY_INSTANCE_ID];
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-dev-replay-seed-" }),
          ServerSettingsService.layerTest({
            providerInstances: {
              [DEV_REPLAY_INSTANCE_ID]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "My replay",
                enabled: false,
                config: { source: "local", commandPath: "/old/node" },
              },
            },
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  effectIt.effect("leaves settings alone outside dev", () =>
    seed(undefined).pipe(
      Effect.map((instance) =>
        expect(instance?.config).toEqual({ source: "local", commandPath: "/old/node" }),
      ),
    ),
  );

  effectIt.effect("points a dev server at the replay agent and keeps user edits", () =>
    seed(new URL("http://localhost:5733")).pipe(
      Effect.map((instance) => {
        expect(instance?.displayName).toBe("My replay");
        expect(instance?.enabled).toBe(false);
        expect(instance?.config).toMatchObject({
          source: "local",
          commandArgs: [expect.stringMatching(/scripts[/\\]dev-replay-agent\.ts$/)],
        });
      }),
    ),
  );
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "compares a change queued during startup with the settings the registry started from",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const started = yield* settings.getSettings;
        const saved = yield* settings.updateSettings({ secretProviders: provider("Personal") });
        const { reloads, change } = yield* watch(started);

        yield* change(saved);

        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

describe("providerHostLayer", () => {
  const layerHostDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-host-hydration-test",
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );

  effectIt.effect(
    "gives drivers trackAgent when a host without PortDiscovery was built first",
    () =>
      Effect.gen(function* () {
        const seen = new Map<string, ProviderHost.ProviderHost["Service"]>();
        const capture = (label: string) =>
          Layer.effectDiscard(
            Effect.map(ProviderHost.ProviderHost, (host) => {
              seen.set(label, host);
            }),
          );
        // Like server.ts: the ACP registry builds ProviderHostLive.layer before PortDiscovery exists.
        const early = capture("early").pipe(
          Layer.provide(ProviderHostLive.layer),
          Layer.provide(layerHostDeps),
        );
        const hydrated = capture("hydrated").pipe(
          Layer.provide(providerHostLayer),
          Layer.provide(
            Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
          ),
          Layer.provide(layerHostDeps),
        );
        // Build in order on one memo map, so a reused early host would fail the hydrated check.
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        yield* Layer.buildWithMemoMap(early, memoMap, scope);
        yield* Layer.buildWithMemoMap(hydrated, memoMap, scope);
        expect(seen.size).toBe(2);
        expect(seen.get("early")?.trackAgent).toBeUndefined();
        expect(seen.get("hydrated")?.trackAgent).toBeTypeOf("function");
      }),
  );
});
