import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ACP_REGISTRY_DRIVER_KIND,
  buildAcpRegistryInstancePlan,
  buildLocalAcpInstancePlan,
  filterAcpRegistrySearchAgents,
  isAcpRegistryAllowedByPolicy,
  isConfiguredAcpRegistryAgent,
  isLocalAcpAllowedByPolicy,
  listEnableableBuiltInProviders,
  matchLocalAcpPresets,
  parseLocalAcpCommand,
  partitionOnboardingRuntimes,
} from "./provider-discovery";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const pi = ProviderDriverKind.make("pi");

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  const driver = overrides.driver ?? codex;
  return {
    instanceId: overrides.instanceId ?? ProviderInstanceId.make(driver),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeSettings(overrides: Partial<typeof DEFAULT_SERVER_SETTINGS> = {}) {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

const DISALLOW_ACP_POLICY: ManagedPolicySummary = {
  organization: "Club",
  lockedSettings: [],
  limits: { providers: { allowedDrivers: [codex] } },
};

const LOCK_LOCAL_ACP_COMMAND_POLICY: ManagedPolicySummary = {
  organization: "Club",
  lockedSettings: [],
  limits: {
    providers: {
      allowedDrivers: [ACP_REGISTRY_DRIVER_KIND],
      lockedInstanceFields: {
        [ACP_REGISTRY_DRIVER_KIND]: ["config.commandPath"],
      },
    },
  },
};

describe("managed policy guards", () => {
  it("respects allowedDrivers and lockedInstanceFields for ACP Registry and Local ACP", () => {
    expect(isAcpRegistryAllowedByPolicy(undefined)).toBe(true);
    expect(isLocalAcpAllowedByPolicy(undefined)).toBe(true);
    expect(isAcpRegistryAllowedByPolicy(DISALLOW_ACP_POLICY)).toBe(false);
    expect(isLocalAcpAllowedByPolicy(DISALLOW_ACP_POLICY)).toBe(false);
    expect(isAcpRegistryAllowedByPolicy(LOCK_LOCAL_ACP_COMMAND_POLICY)).toBe(true);
    expect(isLocalAcpAllowedByPolicy(LOCK_LOCAL_ACP_COMMAND_POLICY)).toBe(false);
  });
});

describe("listEnableableBuiltInProviders & partitionOnboardingRuntimes", () => {
  it("lists only policy-allowed disabled built-in drivers with installed ones first", () => {
    const providers = [
      makeProvider({ driver: codex, enabled: true, installed: true }),
      makeProvider({ driver: claude, enabled: false, installed: false }),
      makeProvider({ driver: pi, enabled: false, installed: true }),
      makeProvider({
        instanceId: ProviderInstanceId.make("hermes"),
        driver: ACP_REGISTRY_DRIVER_KIND,
        enabled: false,
        installed: true,
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        enabled: false,
        availability: "unavailable",
      }),
    ];
    const policy: ManagedPolicySummary = {
      organization: "Club",
      lockedSettings: [],
      limits: { providers: { allowedDrivers: [codex, claude, pi] } },
    };

    const result = listEnableableBuiltInProviders(providers, makeSettings(), policy);
    expect(result.map((item) => item.driver)).toEqual([pi, claude]);
  });

  it("partitions onboarding runtimes into available and more while enforcing managed policy", () => {
    const hermesProvider = makeProvider({
      instanceId: ProviderInstanceId.make("hermes"),
      driver: ACP_REGISTRY_DRIVER_KIND,
      enabled: true,
      installed: true,
    });
    const codexUnauth = makeProvider({
      driver: codex,
      enabled: true,
      installed: true,
      auth: { status: "unauthenticated" },
    });
    const piDisabledInstalled = makeProvider({
      driver: pi,
      enabled: false,
      installed: true,
    });
    const claudeDisabledUninstalled = makeProvider({
      driver: claude,
      enabled: false,
      installed: false,
    });
    const candidates = [
      { provider: codexUnauth, ready: false, explicitlyDisabled: false },
      { provider: hermesProvider, ready: true, explicitlyDisabled: false },
      { provider: claudeDisabledUninstalled, ready: false, explicitlyDisabled: false },
      { provider: piDisabledInstalled, ready: false, explicitlyDisabled: true },
    ];

    const full = partitionOnboardingRuntimes(candidates, undefined);
    expect(full.available.map((item) => item.provider.instanceId)).toEqual([
      ProviderInstanceId.make("hermes"),
      ProviderInstanceId.make("codex"),
    ]);
    expect(full.more.map((item) => item.provider.instanceId)).toEqual([
      ProviderInstanceId.make("pi"),
      ProviderInstanceId.make("claudeAgent"),
    ]);

    const restricted = partitionOnboardingRuntimes(candidates, {
      organization: "Club",
      lockedSettings: [],
      limits: { providers: { allowedDrivers: [codex, pi] } },
    });
    expect(restricted.available.map((item) => item.provider.instanceId)).toEqual([
      ProviderInstanceId.make("codex"),
    ]);
    expect(restricted.more.map((item) => item.provider.instanceId)).toEqual([
      ProviderInstanceId.make("pi"),
    ]);
  });
});

describe("parseLocalAcpCommand", () => {
  it("parses commands with flags and quoted paths and rejects invalid input", () => {
    expect(parseLocalAcpCommand("hermes acp")).toEqual({
      ok: true,
      commandPath: "hermes",
      commandArgs: ["acp"],
    });
    expect(parseLocalAcpCommand("  hermes-acp  ")).toEqual({
      ok: true,
      commandPath: "hermes-acp",
      commandArgs: [],
    });
    expect(parseLocalAcpCommand('"/opt/my agent/cli" --mode "fast acp"')).toEqual({
      ok: true,
      commandPath: "/opt/my agent/cli",
      commandArgs: ["--mode", "fast acp"],
    });
    expect(parseLocalAcpCommand("C:\\Tools\\hermes.exe acp")).toEqual({
      ok: true,
      commandPath: "C:\\Tools\\hermes.exe",
      commandArgs: ["acp"],
    });
    expect(parseLocalAcpCommand('"C:\\Program Files\\Hermes\\hermes.exe" --acp')).toEqual({
      ok: true,
      commandPath: "C:\\Program Files\\Hermes\\hermes.exe",
      commandArgs: ["--acp"],
    });
    expect(parseLocalAcpCommand("   ")).toEqual({ ok: false, reason: "empty" });
    expect(parseLocalAcpCommand('hermes "acp')).toEqual({ ok: false, reason: "unclosed_quote" });
  });
});

describe("ACP Registry & Local ACP instance builders", () => {
  it("filters first-class registry agents and checks configured registry instances", () => {
    const filtered = filterAcpRegistrySearchAgents([
      {
        id: "codex-acp",
        name: "Codex",
        version: "1.0.0",
        description: "",
        authors: [],
        license: null,
        distribution: "binary",
        integrity: "registry",
        icon: null,
        repository: null,
        website: null,
      },
      {
        id: "hermes-agent",
        name: "Hermes Agent",
        version: "0.2.0",
        description: "",
        authors: [],
        license: null,
        distribution: "uvx",
        integrity: "registry",
        icon: null,
        repository: null,
        website: null,
      },
    ]);
    expect(filtered.map((item) => item.id)).toEqual(["hermes-agent"]);

    const instances = {
      localHermes: {
        driver: ACP_REGISTRY_DRIVER_KIND,
        config: { source: "local", agentId: "hermes-agent", commandPath: "hermes" },
      },
      registryGoose: {
        driver: ACP_REGISTRY_DRIVER_KIND,
        config: { agentId: "goose", distribution: "auto" },
      },
    };
    expect(isConfiguredAcpRegistryAgent(instances, "hermes-agent")).toBe(false);
    expect(isConfiguredAcpRegistryAgent(instances, "goose")).toBe(true);
  });

  it("matches local ACP presets when official registry omits them and enforces managed policy", () => {
    const unrelatedRegistry = [{ id: "goose", name: "Goose" }];
    expect(matchLocalAcpPresets("hermes", [], undefined).map((preset) => preset.id)).toEqual([
      "hermes",
    ]);
    expect(
      matchLocalAcpPresets("hermes-agent", unrelatedRegistry, undefined).map(
        (preset) => preset.command,
      ),
    ).toEqual(["hermes acp"]);
    expect(matchLocalAcpPresets("hermes-acp", [], undefined).map((p) => p.command)).toEqual([
      "hermes-acp",
    ]);
    expect(matchLocalAcpPresets("omp", unrelatedRegistry, undefined).map((p) => p.id)).toEqual([
      "omp",
    ]);
    expect(matchLocalAcpPresets("oh-my-pi", [], undefined).map((p) => p.command)).toEqual([
      "omp acp",
    ]);
    expect(matchLocalAcpPresets("hermes acp", [], undefined).map((p) => p.id)).toEqual(["hermes"]);

    // Official registry already returned Hermes Agent -> no duplicate Local ACP shortcut.
    expect(
      matchLocalAcpPresets("hermes", [{ id: "hermes-agent", name: "Hermes Agent" }], undefined),
    ).toEqual([]);

    // Empty, unrelated, or non-boundary queries must not trigger presets.
    expect(matchLocalAcpPresets("", [], undefined)).toEqual([]);
    expect(matchLocalAcpPresets("goose", [], undefined)).toEqual([]);
    expect(matchLocalAcpPresets("omphalos", [], undefined)).toEqual([]);

    // Managed policy locking Local ACP suppresses presets completely.
    expect(matchLocalAcpPresets("hermes", [], LOCK_LOCAL_ACP_COMMAND_POLICY)).toEqual([]);
    expect(matchLocalAcpPresets("omp", [], DISALLOW_ACP_POLICY)).toEqual([]);
  });

  it("allocates collision-free instance IDs and builds valid create mutations", () => {
    const existing = makeSettings({
      providerInstances: {
        [ProviderInstanceId.make("acpRegistry_hermes_agent")]: {
          driver: ACP_REGISTRY_DRIVER_KIND,
          displayName: "Hermes Agent",
          enabled: true,
          config: { source: "local", commandPath: "hermes", commandArgs: ["acp"] },
        },
      },
    });

    const registryPlan = buildAcpRegistryInstancePlan({
      settings: existing,
      agent: {
        id: "hermes-agent",
        name: "Hermes Agent",
        icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/hermes-agent.svg",
      },
      prepared: { agentId: "hermes-agent" },
    });
    expect(registryPlan.instanceId).toBe(ProviderInstanceId.make("acpRegistry_hermes_agent_2"));
    expect(registryPlan.mutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("acpRegistry_hermes_agent_2"),
      instance: {
        driver: ACP_REGISTRY_DRIVER_KIND,
        enabled: true,
        displayName: "Hermes Agent 2",
        config: {
          agentId: "hermes-agent",
          distribution: "auto",
          registryIconUrl:
            "https://cdn.agentclientprotocol.com/registry/v1/latest/hermes-agent.svg",
        },
      },
    });

    const localPlan = buildLocalAcpInstancePlan({
      settings: existing,
      commandPath: "/home/ubuntu/.local/bin/hermes",
      commandArgs: ["acp"],
    });
    expect(localPlan.instanceId).toBe(ProviderInstanceId.make("acpRegistry_hermes_agent_2"));
    expect(localPlan.mutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("acpRegistry_hermes_agent_2"),
      instance: {
        driver: ACP_REGISTRY_DRIVER_KIND,
        enabled: true,
        displayName: "Hermes Agent 2",
        config: {
          source: "local",
          commandPath: "/home/ubuntu/.local/bin/hermes",
          commandArgs: ["acp"],
        },
      },
    });
  });
});
