import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  isSameProviderRuntime,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
} from "./providerInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(ProviderInstanceEnvironmentVariable);

describe("ProviderInstanceEnvironmentVariable", () => {
  it("treats a stored reference as sensitive even when the flag is missing or false", () => {
    const secret = { provider: "onepassword", reference: "op://Private/item/field" };
    expect(decodeEnvironmentVariable({ name: "API_KEY", secret })).toMatchObject({
      value: secret,
      sensitive: true,
    });
    expect(decodeEnvironmentVariable({ name: "API_KEY", sensitive: false, secret }).sensitive).toBe(
      true,
    );
  });
});

describe("isSameProviderRuntime", () => {
  const providerInstances = {
    antigravity: { driver: ProviderDriverKind.make("antigravity") },
    antigravity_2: { driver: ProviderDriverKind.make("antigravity") },
    codex_2: { driver: ProviderDriverKind.make("codex") },
    acp_devin_1: {
      driver: ProviderDriverKind.make("acpRegistry"),
      config: { agentId: "devin", distribution: "auto" },
    },
    acp_devin_2: {
      driver: ProviderDriverKind.make("acpRegistry"),
      config: { agentId: "devin", distribution: "auto" },
    },
    acp_other: {
      driver: ProviderDriverKind.make("acpRegistry"),
      config: { agentId: "mistral-vibe", distribution: "auto" },
    },
    acp_local: {
      driver: ProviderDriverKind.make("acpRegistry"),
      config: { source: "local", commandPath: "/usr/local/bin/my-acp" },
    },
  };

  it("allows switching between different account instances of the same runtime", () => {
    expect(
      isSameProviderRuntime({
        leftInstanceId: ProviderInstanceId.make("antigravity"),
        rightInstanceId: ProviderInstanceId.make("antigravity_2"),
        providerInstances,
      }),
    ).toBe(true);
    expect(
      isSameProviderRuntime({
        leftInstanceId: ProviderInstanceId.make("codex"),
        rightInstanceId: ProviderInstanceId.make("codex_2"),
        providerInstances,
      }),
    ).toBe(true);
    expect(
      isSameProviderRuntime({
        leftInstanceId: ProviderInstanceId.make("acp_devin_1"),
        rightInstanceId: ProviderInstanceId.make("acp_devin_2"),
        providerInstances,
      }),
    ).toBe(true);
  });

  it("rejects switching across different runtimes or distinct ACP agents", () => {
    expect(
      isSameProviderRuntime({
        leftInstanceId: ProviderInstanceId.make("antigravity"),
        rightInstanceId: ProviderInstanceId.make("codex_2"),
        providerInstances,
      }),
    ).toBe(false);
    expect(
      isSameProviderRuntime({
        leftInstanceId: ProviderInstanceId.make("acp_devin_1"),
        rightInstanceId: ProviderInstanceId.make("acp_other"),
        providerInstances,
      }),
    ).toBe(false);
    expect(
      isSameProviderRuntime({
        leftInstanceId: ProviderInstanceId.make("acp_devin_1"),
        rightInstanceId: ProviderInstanceId.make("acp_local"),
        providerInstances,
      }),
    ).toBe(false);
  });
});
