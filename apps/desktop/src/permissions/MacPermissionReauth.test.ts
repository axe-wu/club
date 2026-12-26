import { describe, expect, it, vi } from "vite-plus/test";

import {
  macAppBundlePathFromExecutable,
  openMacPermissionSettings,
  parseMacBundleIdFromInfoPlist,
  reauthorizeMacAccessibility,
  reauthorizeMacScreenRecording,
  resolveCurrentMacBundleId,
} from "./MacPermissionReauth.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "./MacPermission.ts";

const SAMPLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>dev.club.desktop</string>
</dict>
</plist>`;

describe("MacPermissionReauth", () => {
  it("resolves valid bundle IDs only for packaged .app executables", async () => {
    expect(macAppBundlePathFromExecutable("/Applications/Club.app/Contents/MacOS/Club")).toBe(
      "/Applications/Club.app",
    );
    expect(macAppBundlePathFromExecutable("/usr/local/bin/electron")).toBeNull();

    expect(parseMacBundleIdFromInfoPlist(SAMPLE_PLIST)).toBe("dev.club.desktop");
    expect(
      parseMacBundleIdFromInfoPlist(
        "<key>CFBundleIdentifier</key><string>bad id; rm -rf /</string>",
      ),
    ).toBeNull();

    const bundleId = await resolveCurrentMacBundleId({
      getExePath: () => "/Applications/Club.app/Contents/MacOS/Club",
      readFile: async (filePath) => {
        expect(filePath).toBe("/Applications/Club.app/Contents/Info.plist");
        return SAMPLE_PLIST;
      },
    });
    expect(bundleId).toBe("dev.club.desktop");

    const unpacked = await resolveCurrentMacBundleId({
      getExePath: () => "/Users/dev/electron/Electron",
      readFile: async () => {
        throw new Error("should not read plist for unpacked exe");
      },
    });
    expect(unpacked).toBeNull();
  });

  it("resets ScreenCapture TCC before prompting and never immediately opens System Settings", async () => {
    const events: string[] = [];
    const openExternal = vi.fn(async () => {
      events.push("openExternal");
    });

    const result = await reauthorizeMacScreenRecording({
      platform: "darwin",
      getExePath: () => "/Applications/Club.app/Contents/MacOS/Club",
      readFile: async () => SAMPLE_PLIST,
      runTccutilReset: async (service, bundleId) => {
        events.push(`tccutil:${service}:${bundleId}`);
      },
      requestScreenSources: async () => {
        events.push("desktopCapturer.getSources");
        return [];
      },
      getScreenAccessStatus: () => {
        events.push("getMediaAccessStatus");
        return "denied";
      },
      openExternal,
    });

    expect(result).toEqual({
      permission: "screen-recording",
      status: "prompted",
      bundleId: "dev.club.desktop",
      resetAttempted: true,
    });
    expect(events).toEqual([
      "tccutil:ScreenCapture:dev.club.desktop",
      "desktopCapturer.getSources",
      "getMediaAccessStatus",
    ]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("resets Accessibility TCC before calling isTrustedAccessibilityClient(true) without opening System Settings", async () => {
    const events: string[] = [];
    const openExternal = vi.fn(async () => {
      events.push("openExternal");
    });

    const result = await reauthorizeMacAccessibility({
      platform: "darwin",
      getExePath: () => "/Applications/Club.app/Contents/MacOS/Club",
      readFile: async () => SAMPLE_PLIST,
      runTccutilReset: async (service, bundleId) => {
        events.push(`tccutil:${service}:${bundleId}`);
      },
      isTrustedAccessibilityClient: (prompt) => {
        events.push(`isTrustedAccessibilityClient:${String(prompt)}`);
        return false;
      },
      openExternal,
    });

    expect(result).toEqual({
      permission: "accessibility",
      status: "prompted",
      bundleId: "dev.club.desktop",
      resetAttempted: true,
    });
    expect(events).toEqual([
      "tccutil:Accessibility:dev.club.desktop",
      "isTrustedAccessibilityClient:true",
    ]);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("skips tccutil reset in unpacked dev runs while still triggering the native prompt", async () => {
    const runTccutilReset = vi.fn(async () => undefined);
    const requestScreenSources = vi.fn(async () => []);
    const isTrustedAccessibilityClient = vi.fn(() => true);

    const screenResult = await reauthorizeMacScreenRecording({
      platform: "darwin",
      getExePath: () => "/Users/dev/node_modules/electron/dist/Electron",
      runTccutilReset,
      requestScreenSources,
      getScreenAccessStatus: () => "granted",
    });
    const axResult = await reauthorizeMacAccessibility({
      platform: "darwin",
      getExePath: () => "/Users/dev/node_modules/electron/dist/Electron",
      runTccutilReset,
      isTrustedAccessibilityClient,
    });

    expect(runTccutilReset).not.toHaveBeenCalled();
    expect(requestScreenSources).toHaveBeenCalledTimes(1);
    expect(isTrustedAccessibilityClient).toHaveBeenCalledWith(true);
    expect(screenResult).toEqual({
      permission: "screen-recording",
      status: "granted",
      bundleId: null,
      resetAttempted: false,
    });
    expect(axResult).toEqual({
      permission: "accessibility",
      status: "granted",
      bundleId: null,
      resetAttempted: false,
    });
  });

  it("returns unavailable on non-macOS and only opens System Settings when explicitly requested", async () => {
    expect(await reauthorizeMacScreenRecording({ platform: "linux" })).toEqual({
      permission: "screen-recording",
      status: "unavailable",
      bundleId: null,
      resetAttempted: false,
    });
    expect(await reauthorizeMacAccessibility({ platform: "win32" })).toEqual({
      permission: "accessibility",
      status: "unavailable",
      bundleId: null,
      resetAttempted: false,
    });

    const openExternal = vi.fn(async () => undefined);
    expect(
      await openMacPermissionSettings("screen-recording", { platform: "linux", openExternal }),
    ).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();

    expect(
      await openMacPermissionSettings("screen-recording", { platform: "darwin", openExternal }),
    ).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(MAC_PERMISSION_SETTINGS_URLS["screen-recording"]);
  });
});
