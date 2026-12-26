import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["club", "t3code", "t3code-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
    },
  );
  it.each([
    ["https://club.example.test", "/welcome"],
    ["https://staging.example.test", "/club/welcome"],
    ["http://localhost:5173", "/club/welcome"],
    ["https://custom.example", "/pilot/welcome"],
  ])("sanitizes web destinations at %s%s", (origin, path) => {
    const url = origin + path;
    expect(
      providerAuthReturnUrl(url + "?code=secret#agents:machine-id", [
        "https://custom.example/pilot/",
      ]),
    ).toBe(url + "#agents:machine-id");
  });
  it("keeps the selected settings instance on Club staging", () => {
    const url = "https://staging.example.test/club/settings/providers";
    expect(providerAuthReturnUrl(url + "?instanceId=work&code=secret#private")).toBe(
      url + "?instanceId=work",
    );
  });
  it.each([
    "club://attacker/welcome",
    "https://staging.example.test/club-other/welcome",
    "https://staging.example.test/club/club/welcome",
    "https://club.example.test@attacker.example/club/welcome",
    "https://app.t3.codes/welcome",
    "t3code://attacker/welcome",
    "t3code://app/welcome/../evil",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
