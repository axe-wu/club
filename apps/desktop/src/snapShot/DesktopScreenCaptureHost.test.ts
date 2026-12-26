// @effect-diagnostics nodeBuiltinImport:off -- Unit test exercises real filesystem symlinks and temp directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { parseDesktopWindowId, runDesktopScreenCaptureAction } from "./DesktopScreenCaptureHost.ts";

const makeThumbnail = (pngBytes = Buffer.from("fake-png-bytes"), width = 1280, height = 720) => ({
  isEmpty: () => pngBytes.byteLength === 0,
  getSize: () => ({ width, height }),
  toPNG: () => pngBytes,
});

describe("DesktopScreenCaptureHost", () => {
  it("parses numeric window ids from Electron desktopCapturer source ids", () => {
    expect(parseDesktopWindowId("window:4219:0")).toBe(4219);
    expect(parseDesktopWindowId("screen:1:0")).toBeNull();
    expect(parseDesktopWindowId("window:0:0")).toBeNull();
  });

  it("refuses capture and list_windows on macOS without Screen Recording permission instead of returning wallpaper", async () => {
    const getSources = vi.fn(async () => []);
    const reauthorizeScreenRecording = vi.fn(async () => ({ status: "prompted" as const }));

    const listResult = await runDesktopScreenCaptureAction(
      { kind: "desktop_screen_list" },
      {
        platform: "darwin",
        getScreenAccessStatus: () => "denied",
        getSources,
        reauthorizeScreenRecording,
      },
    );
    expect(listResult).toEqual({
      status: "desktop_screen_error",
      code: "screen_recording_permission_required",
      message: expect.stringContaining("Screen Recording permission is not granted"),
      requiresRestart: true,
    });
    expect(getSources).not.toHaveBeenCalled();
    expect(reauthorizeScreenRecording).not.toHaveBeenCalled();

    const captureWithReauth = await runDesktopScreenCaptureAction(
      {
        kind: "desktop_screen_capture",
        outputDir: "/tmp/club-captures",
        triggerReauthorize: true,
      },
      {
        platform: "darwin",
        getScreenAccessStatus: () => "denied",
        getSources,
        reauthorizeScreenRecording,
      },
    );
    expect(captureWithReauth).toEqual({
      status: "desktop_screen_error",
      code: "screen_recording_permission_required",
      message: expect.stringContaining("native macOS authorization prompt was triggered"),
      reauthorizationPrompted: true,
      requiresRestart: true,
    });
    expect(reauthorizeScreenRecording).toHaveBeenCalledTimes(1);
    expect(getSources).not.toHaveBeenCalled();
  });

  it("enumerates displays and windows enriched with macOS app metadata", async () => {
    const result = await runDesktopScreenCaptureAction(
      { kind: "desktop_screen_list" },
      {
        platform: "darwin",
        getScreenAccessStatus: () => "granted",
        getAllDisplays: () => [
          { id: 1, label: "Built-in Retina", bounds: { width: 1728, height: 1117 } },
          { id: 2, label: "Studio Display", bounds: { width: 2560, height: 1440 } },
        ],
        getPrimaryDisplay: () => ({ id: 1, bounds: { width: 1728, height: 1117 } }),
        getSources: async () => [
          {
            id: "window:101:0",
            name: "Pull Requests — GitHub",
            display_id: "1",
            thumbnail: makeThumbnail(),
          },
          {
            id: "window:202:0",
            name: "notes.md",
            display_id: "2",
            thumbnail: makeThumbnail(),
          },
        ],
        listMacWindowMetadata: async () =>
          new Map([
            [
              101,
              {
                windowId: 101,
                ownerName: "Google Chrome",
                title: "Pull Requests — GitHub",
                width: 1400,
                height: 900,
              },
            ],
          ]),
      },
    );

    expect(result).toEqual({
      status: "desktop_screen_list",
      platform: "darwin",
      screens: [
        { displayId: "1", name: "Built-in Retina", width: 1728, height: 1117, primary: true },
        { displayId: "2", name: "Studio Display", width: 2560, height: 1440, primary: false },
      ],
      windows: [
        {
          windowId: 101,
          sourceId: "window:101:0",
          title: "Pull Requests — GitHub",
          appName: "Google Chrome",
          displayId: "1",
        },
        {
          windowId: 202,
          sourceId: "window:202:0",
          title: "notes.md",
          displayId: "2",
        },
      ],
    });
  });

  it("captures a target window by appName or windowId and writes PNG into the controlled directory", async () => {
    const writes: Array<{ outputDir: string; fileName: string; size: number }> = [];
    const deps = {
      platform: "darwin" as const,
      getScreenAccessStatus: () => "granted" as const,
      getSources: async () => [
        {
          id: "window:555:0",
          name: "Inbox — Chrome",
          display_id: "1",
          thumbnail: makeThumbnail(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 1440, 900),
        },
      ],
      listMacWindowMetadata: async () =>
        new Map([
          [
            555,
            {
              windowId: 555,
              ownerName: "Google Chrome",
              title: "Inbox — Chrome",
              width: 1440,
              height: 900,
            },
          ],
        ]),
      writeCaptureFile: async (outputDir: string, fileName: string, png: Buffer) => {
        writes.push({ outputDir, fileName, size: png.byteLength });
        return `${outputDir}/${fileName}`;
      },
      now: () => 1_700_000_000_000,
      randomId: () => "abcd1234",
    };

    const byApp = await runDesktopScreenCaptureAction(
      {
        kind: "desktop_screen_capture",
        appName: "google chrome",
        outputDir: "/tmp/club/browser-artifacts",
      },
      deps,
    );
    expect(byApp).toEqual({
      status: "desktop_screen_capture",
      path: "/tmp/club/browser-artifacts/desktop-capture-win-555-loyw3v28-abcd1234.png",
      width: 1440,
      height: 900,
      sizeBytes: 4,
      targetKind: "window",
      windowId: 555,
      title: "Inbox — Chrome",
      appName: "Google Chrome",
      displayId: "1",
    });
    expect(writes).toHaveLength(1);

    const missing = await runDesktopScreenCaptureAction(
      {
        kind: "desktop_screen_capture",
        windowId: 9999,
        outputDir: "/tmp/club/browser-artifacts",
      },
      deps,
    );
    expect(missing).toEqual({
      status: "desktop_screen_error",
      code: "window_not_found",
      message: expect.stringContaining("9999"),
    });
  });

  it("captures the primary display when no window or displayId is specified", async () => {
    const result = await runDesktopScreenCaptureAction(
      {
        kind: "desktop_screen_capture",
        outputDir: "/tmp/club/browser-artifacts",
      },
      {
        platform: "darwin",
        getScreenAccessStatus: () => "granted",
        getAllDisplays: () => [
          { id: 10, label: "Main", bounds: { width: 1920, height: 1080 } },
          { id: 20, label: "Side", bounds: { width: 1920, height: 1080 } },
        ],
        getPrimaryDisplay: () => ({ id: 20, bounds: { width: 1920, height: 1080 } }),
        getSources: async () => [
          { id: "screen:10:0", name: "Main", display_id: "10", thumbnail: makeThumbnail() },
          {
            id: "screen:20:0",
            name: "Side",
            display_id: "20",
            thumbnail: makeThumbnail(Buffer.from("screen-20"), 1920, 1080),
          },
        ],
        writeCaptureFile: async (outputDir, fileName) => `${outputDir}/${fileName}`,
        now: () => 1_700_000_000_000,
        randomId: () => "ef567890",
      },
    );

    expect(result).toEqual({
      status: "desktop_screen_capture",
      path: "/tmp/club/browser-artifacts/desktop-capture-screen-loyw3v28-ef567890.png",
      width: 1920,
      height: 1080,
      sizeBytes: 9,
      targetKind: "screen",
      title: "Side",
      displayId: "20",
    });
  });

  it("restricts capture file writes strictly inside allowedOutputRoot and blocks prefix/symlink escapes", async () => {
    const tempBase = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "club-capture-root-"));
    const allowedRoot = NodePath.join(tempBase, "browser-artifacts");
    const siblingPrefixEscape = NodePath.join(tempBase, "browser-artifacts-evil");
    const outsideTarget = NodePath.join(tempBase, "outside");
    const symlinkEscape = NodePath.join(allowedRoot, "link-out");
    await NodeFSP.mkdir(allowedRoot, { recursive: true });
    await NodeFSP.mkdir(outsideTarget, { recursive: true });
    await NodeFSP.symlink(outsideTarget, symlinkEscape);

    try {
      const baseDeps = {
        platform: "darwin" as const,
        allowedOutputRoot: allowedRoot,
        getScreenAccessStatus: () => "granted" as const,
        getAllDisplays: () => [{ id: 1, label: "Main", bounds: { width: 1280, height: 720 } }],
        getPrimaryDisplay: () => ({ id: 1, bounds: { width: 1280, height: 720 } }),
        getSources: async () => [
          {
            id: "screen:1:0",
            name: "Main",
            display_id: "1",
            thumbnail: makeThumbnail(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 1280, 720),
          },
        ],
        now: () => 1_700_000_000_000,
        randomId: () => "safe1234",
      };

      const prefixBlocked = await runDesktopScreenCaptureAction(
        { kind: "desktop_screen_capture", outputDir: siblingPrefixEscape },
        baseDeps,
      );
      expect(prefixBlocked).toEqual({
        status: "desktop_screen_error",
        code: "capture_failed",
        message: expect.stringContaining("controlled artifacts directory"),
      });

      const symlinkBlocked = await runDesktopScreenCaptureAction(
        { kind: "desktop_screen_capture", outputDir: symlinkEscape },
        baseDeps,
      );
      expect(symlinkBlocked).toEqual({
        status: "desktop_screen_error",
        code: "capture_failed",
        message: expect.stringContaining("controlled artifacts directory"),
      });

      const allowed = await runDesktopScreenCaptureAction(
        { kind: "desktop_screen_capture", outputDir: allowedRoot },
        baseDeps,
      );
      expect(allowed.status).toBe("desktop_screen_capture");
      if (allowed.status === "desktop_screen_capture") {
        const realAllowedRoot = await NodeFSP.realpath(allowedRoot);
        expect(allowed.path.startsWith(`${realAllowedRoot}${NodePath.sep}`)).toBe(true);
        const bytes = await NodeFSP.readFile(allowed.path);
        expect(bytes.byteLength).toBe(4);
      }
    } finally {
      await NodeFSP.rm(tempBase, { recursive: true, force: true });
    }
  });
});
