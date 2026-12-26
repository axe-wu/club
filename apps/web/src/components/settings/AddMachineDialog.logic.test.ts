import { describe, expect, it } from "vite-plus/test";

import {
  buildHeadlessMachineConnectCommand,
  normalizeClubHubUrlForGuide,
} from "./AddMachineDialog.logic";

describe("AddMachineDialog.logic", () => {
  it("generates Linux and Windows one-line commands passing CLUB_ENROLL_CODE via env", () => {
    const linuxCommand = buildHeadlessMachineConnectCommand({
      system: "Linux",
      hubUrl: "https://staging.example.test/club/",
      enrollCode: "cme_unique_code_123",
    });
    expect(linuxCommand).toBe(
      "curl -fsSL 'https://staging.example.test/club/api/hub/computers/install.sh' | env CLUB_ENROLL_CODE='cme_unique_code_123' sh",
    );
    // Enrollment code is passed via env, never in the URL query string.
    expect(linuxCommand).not.toContain("?code=");

    const windowsCommand = buildHeadlessMachineConnectCommand({
      system: "Windows",
      hubUrl: "https://club.example.test/club",
      enrollCode: "cme_win_code_789",
    });
    expect(windowsCommand).toBe(
      "$env:CLUB_ENROLL_CODE='cme_win_code_789'; irm 'https://club.example.test/club/api/hub/computers/install.ps1' | iex",
    );
  });

  it("sanitizes invalid Hub URLs back to the production Club Hub URL", () => {
    expect(normalizeClubHubUrlForGuide("javascript:alert(1)")).toBe("https://club.example.test/club");
    expect(normalizeClubHubUrlForGuide("")).toBe("https://club.example.test/club");
    expect(normalizeClubHubUrlForGuide("https://club.example.test/club/")).toBe(
      "https://club.example.test/club",
    );
  });

  it("escapes single quotes safely for both POSIX sh and PowerShell", () => {
    expect(
      buildHeadlessMachineConnectCommand({
        system: "Linux",
        hubUrl: "https://club.example.test/club",
        enrollCode: "a'b",
      }),
    ).toContain("CLUB_ENROLL_CODE='a'\\''b'");
    expect(
      buildHeadlessMachineConnectCommand({
        system: "Windows",
        hubUrl: "https://club.example.test/club",
        enrollCode: "a'b",
      }),
    ).toContain("$env:CLUB_ENROLL_CODE='a''b'");
  });
});
