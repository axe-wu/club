import { describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("disables upstream Clerk config and rejects insecure relay URLs", () => {
    expect(
      resolveCloudPublicConfig({
        clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
        relay: { url: "http://relay.example.test" },
        observability: {
          tracesUrl: "https://traces.example.test/v1/traces",
          tracesDataset: "club-mobile",
          tracesToken: "token-1",
        },
      }),
    ).toEqual({
      clerk: {
        publishableKey: null,
        jwtTemplate: null,
      },
      relay: {
        url: null,
      },
      observability: {
        tracesUrl: "https://traces.example.test/v1/traces",
        tracesDataset: "club-mobile",
        tracesToken: "token-1",
      },
    });
    expect(hasCloudPublicConfig()).toBe(false);
  });
});
