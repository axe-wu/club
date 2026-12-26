import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  acpRegistryManagedAgentIdToUninstall,
  agentsUsingProvider,
  canRemoveProviderInstance,
  isListedProvider,
  planProviderEnabledChange,
  planProviderRemoval,
  providerListRank,
} from "./provider-enabled";

const codex = ProviderDriverKind.make("codex");
const codex2 = ProviderInstanceId.make("codex_2");

function settings(overrides: Partial<typeof DEFAULT_SERVER_SETTINGS> = {}) {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("planProviderEnabledChange", () => {
  it("writes the same upsert desktop makes and keeps the rest of the instance", () => {
    const plan = planProviderEnabledChange(
      settings({
        providerInstances: { [codex2]: { driver: codex, displayName: "Codex2", enabled: true } },
      }),
      { instanceId: codex2, driver: codex },
      false,
    );
    expect(plan.mutation).toEqual({
      operation: "upsert",
      instanceId: codex2,
      instance: { driver: codex, displayName: "Codex2", enabled: false },
    });
    expect(plan.patch).toEqual({});
  });

  it("clears a legacy config-level off switch when turning on", () => {
    const plan = planProviderEnabledChange(
      settings({
        providerInstances: { [codex2]: { driver: codex, config: { enabled: false, x: 1 } } },
        textGenerationModelSelection: { instanceId: codex2, model: "gpt" },
      }),
      { instanceId: codex2, driver: codex },
      true,
      true,
    );
    expect(plan.mutation).toMatchObject({
      instance: { enabled: true, config: { enabled: true, x: 1 } },
    });
    expect(plan.patch).toEqual({});
  });

  it.each([false, true])(
    "turns off the text-generation instance with settings write = %s",
    (canWriteSettings) => {
      const plan = planProviderEnabledChange(
        settings({
          textGenerationModelSelection: { instanceId: codex2, model: "gpt" },
        }),
        { instanceId: codex2, driver: codex },
        false,
        canWriteSettings,
      );
      expect(plan.mutation).toEqual({
        operation: "upsert",
        instanceId: codex2,
        instance: { driver: codex, enabled: false },
      });
      expect(plan.patch).toEqual(
        canWriteSettings
          ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
          : {},
      );
    },
  );
});

describe("provider list", () => {
  it("keeps configured and enabled instances and hides unconfigured disabled defaults", () => {
    const provider = {
      driver: ProviderDriverKind.make("pi"),
      instanceId: ProviderInstanceId.make("pi"),
      enabled: false,
    };
    expect(isListedProvider(provider, {})).toBe(false);
    expect(isListedProvider({ ...provider, enabled: true }, {})).toBe(true);
    expect(
      isListedProvider(provider, {
        [provider.instanceId]: { driver: provider.driver, enabled: false },
      }),
    ).toBe(true);
    expect(
      isListedProvider({ instanceId: ProviderInstanceId.make("codex"), enabled: false }, {}),
    ).toBe(false);
    expect(
      isListedProvider({ instanceId: ProviderInstanceId.make("claudeAgent"), enabled: false }, {}),
    ).toBe(false);
  });

  it("orders needs attention, then ready, then turned off", () => {
    const ready = { enabled: true, status: "ready", auth: { status: "authenticated" } } as const;
    const signIn = { enabled: true, status: "ready", auth: { status: "unauthenticated" } } as const;
    const off = { enabled: false, status: "disabled", auth: { status: "unknown" } } as const;
    expect([off, signIn, ready].map(providerListRank)).toEqual([2, 0, 1]);
  });

  it("names the agents that run on an instance", () => {
    expect(
      agentsUsingProvider(
        {
          clubAgents: {
            a: {
              name: "Kobe",
              description: "",
              defaultProjectId: null,
              modelSelection: { instanceId: codex2, model: "gpt" },
            },
            b: { name: "Grok", description: "", defaultProjectId: null, modelSelection: null },
          },
        },
        codex2,
      ),
    ).toEqual(["Kobe"]);
  });
});

describe("provider removal", () => {
  const acpDriver = ProviderDriverKind.make("acpRegistry");
  const hermesId = ProviderInstanceId.make("hermes");
  const defaultCodexId = ProviderInstanceId.make("codex");

  it("allows removing explicit ACP and non-default custom instances while protecting built-in defaults and managed policy locks", () => {
    const configuredSettings = settings({
      providerInstances: {
        [hermesId]: {
          driver: acpDriver,
          displayName: "Hermes",
          enabled: true,
          config: { source: "local", commandPath: "Hermes", commandArgs: ["acp"] },
        },
        [codex2]: { driver: codex, displayName: "Codex 2", enabled: true },
        [defaultCodexId]: { driver: codex, enabled: true },
      },
    });

    expect(
      canRemoveProviderInstance({
        provider: { instanceId: hermesId, driver: acpDriver },
        settings: configuredSettings,
        managedPolicy: undefined,
      }),
    ).toBe(true);
    expect(
      canRemoveProviderInstance({
        provider: { instanceId: codex2, driver: codex },
        settings: configuredSettings,
        managedPolicy: undefined,
      }),
    ).toBe(true);
    // Built-in default slot cannot be deleted from mobile settings.
    expect(
      canRemoveProviderInstance({
        provider: { instanceId: defaultCodexId, driver: codex },
        settings: configuredSettings,
        managedPolicy: undefined,
      }),
    ).toBe(false);
    // Unconfigured instance cannot be deleted.
    expect(
      canRemoveProviderInstance({
        provider: { instanceId: ProviderInstanceId.make("missing"), driver: acpDriver },
        settings: configuredSettings,
        managedPolicy: undefined,
      }),
    ).toBe(false);
    // Managed policy locks block removal.
    expect(
      canRemoveProviderInstance({
        provider: { instanceId: hermesId, driver: acpDriver },
        settings: configuredSettings,
        managedPolicy: {
          organization: "Acme",
          lockedSettings: ["providerInstances"],
        },
      }),
    ).toBe(false);
    expect(
      canRemoveProviderInstance({
        provider: { instanceId: hermesId, driver: acpDriver },
        settings: configuredSettings,
        managedPolicy: {
          organization: "Acme",
          lockedSettings: [],
          limits: {
            providers: {
              lockedInstanceFields: { [acpDriver]: ["config.commandPath"] },
            },
          },
        },
      }),
    ).toBe(false);
  });

  it.each([false, true])(
    "removes the text-generation instance with settings write = %s",
    (canWriteSettings) => {
      expect(
        planProviderRemoval(
          settings({ textGenerationModelSelection: { instanceId: hermesId, model: "gpt-5.4" } }),
          { instanceId: hermesId },
          canWriteSettings,
        ),
      ).toEqual({
        mutation: { operation: "remove", instanceId: hermesId },
        patch: canWriteSettings
          ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
          : {},
      });
    },
  );

  it("identifies managed ACP registry binaries", () => {
    expect(
      acpRegistryManagedAgentIdToUninstall({
        driver: acpDriver,
        config: { agentId: "qwen", distribution: "auto" },
      }),
    ).toBe("qwen");
    expect(
      acpRegistryManagedAgentIdToUninstall({
        driver: acpDriver,
        config: { source: "local", commandPath: "hermes", commandArgs: ["acp"] },
      }),
    ).toBeNull();
    expect(acpRegistryManagedAgentIdToUninstall({ driver: codex })).toBeNull();
  });
});
