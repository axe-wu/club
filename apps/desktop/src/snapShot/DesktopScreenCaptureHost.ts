// @effect-diagnostics nodeBuiltinImport:off -- Main-process desktop screen proxy uses Electron desktopCapturer and writes PNG files.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  ClubToolHostAction,
  ClubToolHostResult,
  DesktopScreenDisplay,
  DesktopScreenWindow,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { reauthorizeMacScreenRecording } from "../permissions/MacPermissionReauth.ts";

export type DesktopScreenHostAction = Extract<
  ClubToolHostAction,
  { readonly kind: "desktop_screen_list" | "desktop_screen_capture" }
>;

export type DesktopScreenHostResult = Extract<
  ClubToolHostResult,
  { readonly status: "desktop_screen_list" | "desktop_screen_capture" | "desktop_screen_error" }
>;

interface CapturerSourceLike {
  readonly id: string;
  readonly name: string;
  readonly display_id: string;
  readonly thumbnail: {
    readonly isEmpty: () => boolean;
    readonly getSize: () => { readonly width: number; readonly height: number };
    readonly toPNG: () => Buffer;
  };
}

interface DisplayLike {
  readonly id: number;
  readonly label?: string;
  readonly bounds: { readonly width: number; readonly height: number };
  readonly scaleFactor?: number;
}

interface MacWindowMetadata {
  readonly windowId: number;
  readonly ownerName: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
}

export interface DesktopScreenCaptureDeps {
  readonly platform: NodeJS.Platform;
  readonly allowedOutputRoot?: string;
  readonly getScreenAccessStatus?: () => ReturnType<
    typeof Electron.systemPreferences.getMediaAccessStatus
  >;
  readonly reauthorizeScreenRecording?: () => Promise<{
    readonly status: "granted" | "prompted" | "unavailable";
  }>;
  readonly getSources?: (
    options: Electron.SourcesOptions,
  ) => Promise<ReadonlyArray<CapturerSourceLike>>;
  readonly getAllDisplays?: () => ReadonlyArray<DisplayLike>;
  readonly getPrimaryDisplay?: () => DisplayLike;
  readonly listMacWindowMetadata?: () => Promise<ReadonlyMap<number, MacWindowMetadata>>;
  readonly writeCaptureFile?: (outputDir: string, fileName: string, png: Buffer) => Promise<string>;
  readonly now?: () => number;
  readonly randomId?: () => string;
}

const DEFAULT_MAX_WIDTH = 1_920;
const DEFAULT_MAX_HEIGHT = 1_200;
const MAC_WINDOW_META_TIMEOUT_MS = 1_500;
const MIN_WINDOW_DIM = 24;

const MacWindowMetadataListSchema = Schema.Array(
  Schema.Struct({
    windowId: Schema.Int,
    ownerName: Schema.String,
    title: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
  }),
);
const decodeMacWindowMetadataList = Schema.decodeUnknownOption(
  Schema.fromJsonString(MacWindowMetadataListSchema),
);

const MAC_WINDOW_LIST_SCRIPT = `
ObjC.import("CoreGraphics");
function run() {
  const list = $.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
    $.kCGNullWindowID,
  );
  if (!list) return "[]";
  $.CFMakeCollectable(list);
  const count = $.CFArrayGetCount(list);
  const out = [];
  for (let i = 0; i < count; i++) {
    const w = ObjC.castRefToObject($.CFArrayGetValueAtIndex(list, i));
    if (w.objectForKey("kCGWindowLayer").js !== 0) continue;
    if (w.objectForKey("kCGWindowAlpha").js <= 0) continue;
    const b = ObjC.deepUnwrap(w.objectForKey("kCGWindowBounds"));
    if (!b || b.Width < ${MIN_WINDOW_DIM} || b.Height < ${MIN_WINDOW_DIM}) continue;
    out.push({
      windowId: Math.round(w.objectForKey("kCGWindowNumber").js),
      ownerName: String(ObjC.unwrap(w.objectForKey("kCGWindowOwnerName")) || ""),
      title: String(ObjC.unwrap(w.objectForKey("kCGWindowName")) || ""),
      width: Math.round(b.Width),
      height: Math.round(b.Height),
    });
  }
  return JSON.stringify(out);
}`;

async function defaultListMacWindowMetadata(): Promise<ReadonlyMap<number, MacWindowMetadata>> {
  const map = new Map<number, MacWindowMetadata>();
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      NodeChildProcess.execFile(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", MAC_WINDOW_LIST_SCRIPT],
        { timeout: MAC_WINDOW_META_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
        (error, out) => {
          if (error) reject(error);
          else resolve(out);
        },
      );
    });
    const decoded = decodeMacWindowMetadataList(stdout.trim());
    if (decoded._tag === "Some") {
      for (const item of decoded.value) {
        map.set(item.windowId, item);
      }
    }
  } catch {
    // Best-effort enrichment only; desktopCapturer sources remain authoritative.
  }
  return map;
}

export function parseDesktopWindowId(sourceId: string): number | null {
  const match = /^window:(\d+):/.exec(sourceId);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

async function resolveRealOrExistingPath(targetPath: string): Promise<string> {
  const normalized = NodePath.resolve(targetPath);
  const tail: string[] = [];
  let cursor = normalized;
  while (true) {
    try {
      const real = await NodeFSP.realpath(cursor);
      return tail.length > 0 ? NodePath.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return normalized;
      tail.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${NodePath.sep}`);
}

async function defaultWriteCaptureFile(
  outputDir: string,
  fileName: string,
  png: Buffer,
  allowedOutputRoot?: string,
): Promise<string> {
  if (!NodePath.isAbsolute(outputDir)) {
    throw new Error("Capture output directory must be an absolute path.");
  }
  if (!allowedOutputRoot || !NodePath.isAbsolute(allowedOutputRoot)) {
    throw new Error("Controlled capture artifacts root directory is not configured.");
  }
  if (NodePath.basename(fileName) !== fileName) {
    throw new Error("Capture file name must not contain path separators.");
  }
  const [resolvedDir, resolvedRoot] = await Promise.all([
    resolveRealOrExistingPath(outputDir),
    resolveRealOrExistingPath(allowedOutputRoot),
  ]);
  if (!isPathInsideRoot(resolvedDir, resolvedRoot)) {
    throw new Error(
      "Capture output directory must stay inside the controlled artifacts directory.",
    );
  }
  await NodeFSP.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
  const [finalDir, finalRoot] = await Promise.all([
    NodeFSP.realpath(resolvedDir),
    NodeFSP.realpath(resolvedRoot),
  ]);
  if (!isPathInsideRoot(finalDir, finalRoot)) {
    throw new Error(
      "Capture output directory must stay inside the controlled artifacts directory.",
    );
  }
  const targetPath = NodePath.join(finalDir, fileName);
  await NodeFSP.writeFile(targetPath, png, { mode: 0o600 });
  return targetPath;
}

function buildDisplays(deps: DesktopScreenCaptureDeps): ReadonlyArray<DesktopScreenDisplay> {
  const getAllDisplays = deps.getAllDisplays ?? (() => Electron.screen.getAllDisplays());
  const getPrimaryDisplay = deps.getPrimaryDisplay ?? (() => Electron.screen.getPrimaryDisplay());
  try {
    const primary = getPrimaryDisplay();
    return getAllDisplays().map((display, index) => ({
      displayId: String(display.id),
      name: display.label?.trim() || `Display ${index + 1}`,
      width: Math.max(1, Math.round(display.bounds.width)),
      height: Math.max(1, Math.round(display.bounds.height)),
      primary: display.id === primary.id,
    }));
  } catch {
    return [];
  }
}

async function checkMacScreenPermission(
  platform: NodeJS.Platform,
  triggerReauthorize: boolean | undefined,
  deps: DesktopScreenCaptureDeps,
): Promise<Extract<DesktopScreenHostResult, { readonly status: "desktop_screen_error" }> | null> {
  if (platform !== "darwin") return null;
  let granted = false;
  try {
    const getStatus =
      deps.getScreenAccessStatus ??
      (() => Electron.systemPreferences.getMediaAccessStatus("screen"));
    granted = getStatus() === "granted";
  } catch {
    granted = false;
  }
  if (granted) return null;

  let reauthorizationPrompted = false;
  if (triggerReauthorize) {
    try {
      const reauth =
        deps.reauthorizeScreenRecording ?? (() => reauthorizeMacScreenRecording({ platform }));
      const outcome = await reauth();
      if (outcome.status === "granted") return null;
      reauthorizationPrompted = outcome.status === "prompted";
    } catch {
      reauthorizationPrompted = false;
    }
  }

  return {
    status: "desktop_screen_error",
    code: "screen_recording_permission_required",
    message: reauthorizationPrompted
      ? "Screen Recording permission is required for Club.app. A native macOS authorization prompt was triggered; after allowing Club, restart Club for Screen Recording changes to take effect."
      : "Screen Recording permission is not granted to Club.app. Grant Screen Recording permission in macOS (or retry with triggerReauthorize=true), then restart Club.",
    ...(reauthorizationPrompted ? { reauthorizationPrompted: true } : {}),
    requiresRestart: true,
  };
}

function resolveWindowMatch(
  windows: ReadonlyArray<{
    readonly source: CapturerSourceLike;
    readonly windowId: number;
    readonly title: string;
    readonly appName: string | undefined;
  }>,
  criteria: { readonly windowId?: number; readonly appName?: string },
) {
  if (criteria.windowId !== undefined) {
    return windows.find((entry) => entry.windowId === criteria.windowId);
  }
  const needle = criteria.appName?.trim().toLowerCase();
  if (!needle) return undefined;
  return (
    windows.find((entry) => entry.appName?.trim().toLowerCase() === needle) ??
    windows.find((entry) => entry.appName?.toLowerCase().includes(needle)) ??
    windows.find((entry) => entry.title.toLowerCase().includes(needle))
  );
}

export async function runDesktopScreenCaptureAction(
  action: DesktopScreenHostAction,
  deps: DesktopScreenCaptureDeps,
): Promise<DesktopScreenHostResult> {
  const { platform } = deps;
  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
    return {
      status: "desktop_screen_error",
      code: "unsupported_platform",
      message: `Desktop screen capture is not supported on platform "${platform}".`,
    };
  }

  const permissionError = await checkMacScreenPermission(platform, action.triggerReauthorize, deps);
  if (permissionError) return permissionError;

  const getSources =
    deps.getSources ??
    ((options: Electron.SourcesOptions) => Electron.desktopCapturer.getSources(options));
  const listMacMeta =
    platform === "darwin"
      ? (deps.listMacWindowMetadata ?? defaultListMacWindowMetadata)
      : async () => new Map<number, MacWindowMetadata>();

  if (action.kind === "desktop_screen_list") {
    try {
      const [sources, macMeta] = await Promise.all([
        getSources({ types: ["window"], thumbnailSize: { width: 1, height: 1 } }),
        listMacMeta(),
      ]);
      const windows: DesktopScreenWindow[] = [];
      for (const source of sources) {
        const windowId = parseDesktopWindowId(source.id);
        if (windowId === null) continue;
        const meta = macMeta.get(windowId);
        const title = source.name.trim() || meta?.title.trim() || "";
        const appName = meta?.ownerName.trim() || undefined;
        if (!title && !appName) continue;
        windows.push({
          windowId,
          sourceId: source.id,
          title,
          ...(appName ? { appName } : {}),
          ...(source.display_id ? { displayId: source.display_id } : {}),
        });
      }
      return {
        status: "desktop_screen_list",
        platform,
        screens: buildDisplays(deps),
        windows,
      };
    } catch (error) {
      return {
        status: "desktop_screen_error",
        code: "capture_failed",
        message:
          error instanceof Error
            ? `Failed to enumerate desktop windows: ${error.message}`
            : "Failed to enumerate desktop windows.",
      };
    }
  }

  const maxWidth = action.maxWidth ?? DEFAULT_MAX_WIDTH;
  const maxHeight = action.maxHeight ?? DEFAULT_MAX_HEIGHT;
  const writeCaptureFile =
    deps.writeCaptureFile ??
    ((outputDir: string, fileName: string, png: Buffer) =>
      defaultWriteCaptureFile(outputDir, fileName, png, deps.allowedOutputRoot));
  const now = deps.now;
  const randomId = deps.randomId ?? (() => NodeCrypto.randomUUID().slice(0, 8));

  const targetIsWindow = action.windowId !== undefined || action.appName !== undefined;
  try {
    if (targetIsWindow) {
      const [sources, macMeta] = await Promise.all([
        getSources({ types: ["window"], thumbnailSize: { width: maxWidth, height: maxHeight } }),
        listMacMeta(),
      ]);
      const candidates = sources.flatMap((source) => {
        const windowId = parseDesktopWindowId(source.id);
        if (windowId === null) return [];
        const meta = macMeta.get(windowId);
        return [
          {
            source,
            windowId,
            title: source.name.trim() || meta?.title.trim() || "",
            appName: meta?.ownerName.trim() || undefined,
          },
        ];
      });
      const matched = resolveWindowMatch(candidates, {
        ...(action.windowId !== undefined ? { windowId: action.windowId } : {}),
        ...(action.appName !== undefined ? { appName: action.appName } : {}),
      });
      if (!matched) {
        return {
          status: "desktop_screen_error",
          code: "window_not_found",
          message:
            action.windowId !== undefined
              ? `No open window matched windowId ${action.windowId}. Call list_windows to see current windows.`
              : `No open window matched appName "${action.appName ?? ""}". Call list_windows to see current windows.`,
        };
      }
      if (matched.source.thumbnail.isEmpty()) {
        return {
          status: "desktop_screen_error",
          code: "capture_failed",
          message: "Desktop capturer returned an empty image for the selected window.",
        };
      }
      const png = matched.source.thumbnail.toPNG();
      if (png.byteLength === 0) {
        return {
          status: "desktop_screen_error",
          code: "capture_failed",
          message: "Desktop capturer encoded an empty PNG for the selected window.",
        };
      }
      const size = matched.source.thumbnail.getSize();
      const fileName = `desktop-capture-win-${matched.windowId}-${(now?.() ?? 0).toString(36)}-${randomId()}.png`;
      const savedPath = await writeCaptureFile(action.outputDir, fileName, png);
      return {
        status: "desktop_screen_capture",
        path: savedPath,
        width: Math.max(1, size.width),
        height: Math.max(1, size.height),
        sizeBytes: png.byteLength,
        targetKind: "window",
        windowId: matched.windowId,
        title: matched.title,
        ...(matched.appName ? { appName: matched.appName } : {}),
        ...(matched.source.display_id ? { displayId: matched.source.display_id } : {}),
      };
    }

    const displays = buildDisplays(deps);
    const desiredDisplayId =
      action.displayId ?? displays.find((display) => display.primary)?.displayId;
    const sources = await getSources({
      types: ["screen"],
      thumbnailSize: { width: maxWidth, height: maxHeight },
    });
    const matchedScreen =
      desiredDisplayId !== undefined
        ? (sources.find((source) => source.display_id === desiredDisplayId) ??
          (action.displayId === undefined ? sources[0] : undefined))
        : sources[0];
    if (!matchedScreen) {
      return {
        status: "desktop_screen_error",
        code: "display_not_found",
        message:
          action.displayId !== undefined
            ? `No display matched displayId "${action.displayId}". Call list_windows to see current displays.`
            : "No display is available for capture.",
      };
    }
    if (matchedScreen.thumbnail.isEmpty()) {
      return {
        status: "desktop_screen_error",
        code: "capture_failed",
        message: "Desktop capturer returned an empty image for the selected display.",
      };
    }
    const png = matchedScreen.thumbnail.toPNG();
    if (png.byteLength === 0) {
      return {
        status: "desktop_screen_error",
        code: "capture_failed",
        message: "Desktop capturer encoded an empty PNG for the selected display.",
      };
    }
    const size = matchedScreen.thumbnail.getSize();
    const displayId = matchedScreen.display_id || desiredDisplayId || "primary";
    const fileName = `desktop-capture-screen-${(now?.() ?? 0).toString(36)}-${randomId()}.png`;
    const savedPath = await writeCaptureFile(action.outputDir, fileName, png);
    return {
      status: "desktop_screen_capture",
      path: savedPath,
      width: Math.max(1, size.width),
      height: Math.max(1, size.height),
      sizeBytes: png.byteLength,
      targetKind: "screen",
      title: matchedScreen.name || `Display ${displayId}`,
      displayId,
    };
  } catch (error) {
    return {
      status: "desktop_screen_error",
      code: "capture_failed",
      message:
        error instanceof Error
          ? `Desktop capture failed: ${error.message}`
          : "Desktop capture failed.",
    };
  }
}

export class DesktopScreenCaptureHost extends Context.Service<
  DesktopScreenCaptureHost,
  {
    readonly runAction: (action: DesktopScreenHostAction) => Effect.Effect<DesktopScreenHostResult>;
  }
>()("@t3tools/desktop/snapShot/DesktopScreenCaptureHost") {}

export const layer = Layer.effect(
  DesktopScreenCaptureHost,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return DesktopScreenCaptureHost.of({
      runAction: Effect.fn("DesktopScreenCaptureHost.runAction")(function* (action) {
        const nowMs = yield* Clock.currentTimeMillis;
        return yield* Effect.promise(() =>
          runDesktopScreenCaptureAction(action, {
            platform: environment.platform,
            allowedOutputRoot: environment.browserArtifactsDir,
            now: () => nowMs,
          }),
        );
      }),
    });
  }),
);
