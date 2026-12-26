import { Linking } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { tryOpenExternalUrl, tryOpenSafeMarkdownUrl } from "./openExternalUrl";

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
}));

const openURL = vi.mocked(Linking.openURL);

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tryOpenExternalUrl", () => {
  it("keeps provider sign-in URLs unchanged and out of failure logs", async () => {
    const url =
      "https://accounts.google.com/o/oauth2/v2/auth?state=private-state&code_challenge=private-challenge&redirect_uri=http%3A%2F%2F127.0.0.1%3A43123%2F";
    openURL.mockRejectedValue(new Error(`Cannot open ${url}`));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(tryOpenExternalUrl(url, "provider-auth")).resolves.toBe(false);

    expect(openURL).toHaveBeenCalledWith(url);
    const diagnostics = JSON.stringify(consoleError.mock.calls);
    expect(diagnostics).toContain("accounts.google.com");
    expect(diagnostics).not.toContain("private-state");
    expect(diagnostics).not.toContain("private-challenge");
    expect(diagnostics).not.toContain("43123");
  });

  it("opens only http/https/mailto/tel markdown URLs and blocks unsafe schemes", async () => {
    openURL.mockResolvedValue(undefined);
    for (const allowed of [
      "https://example.com/docs",
      "http://localhost:3000",
      "mailto:test@example.com",
      "tel:+8613800138000",
    ]) {
      await expect(tryOpenSafeMarkdownUrl(allowed)).resolves.toBe(true);
    }
    expect(openURL).toHaveBeenCalledTimes(4);

    openURL.mockClear();
    for (const blocked of [
      "intent://scan/#Intent;scheme=zxing;end",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "myapp://open?x=1",
      "not a url",
    ]) {
      await expect(tryOpenSafeMarkdownUrl(blocked)).resolves.toBe(false);
    }
    expect(openURL).not.toHaveBeenCalled();
  });
});
