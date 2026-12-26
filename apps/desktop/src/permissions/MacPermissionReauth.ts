// @effect-diagnostics nodeBuiltinImport:off -- macOS TCC reset and Info.plist inspection run at the native OS boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Electron from "electron";

import { MAC_PERMISSION_SETTINGS_URLS, type MacPermission } from "./MacPermission.ts";

const MAC_TCCUTIL_BIN = "/usr/bin/tccutil";
const MAC_TCCUTIL_TIMEOUT_MS = 3_000;
const VALID_MAC_BUNDLE_ID = /^[A-Za-z0-9.-]+$/;

export type MacReauthorizablePermission = "screen-recording" | "accessibility";

export type MacTccService = "ScreenCapture" | "Accessibility";

export interface MacPermissionReauthResult {
  readonly permission: MacReauthorizablePermission;
  readonly status: "granted" | "prompted" | "unavailable";
  readonly bundleId: string | null;
  readonly resetAttempted: boolean;
}

export interface MacPermissionReauthDeps {
  readonly platform?: NodeJS.Platform;
  readonly getExePath?: () => string;
  readonly readFile?: (filePath: string) => Promise<string>;
  readonly runTccutilReset?: (service: MacTccService, bundleId: string) => Promise<void>;
  readonly requestScreenSources?: () => Promise<unknown>;
  readonly getScreenAccessStatus?: () => ReturnType<
    typeof Electron.systemPreferences.getMediaAccessStatus
  >;
  readonly isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
  readonly openExternal?: (url: string) => Promise<void>;
}

const defaultRunTccutilReset = (service: MacTccService, bundleId: string): Promise<void> =>
  new Promise<void>((resolve) => {
    NodeChildProcess.execFile(
      MAC_TCCUTIL_BIN,
      ["reset", service, bundleId],
      { timeout: MAC_TCCUTIL_TIMEOUT_MS },
      () => resolve(),
    );
  });

export function parseMacBundleIdFromInfoPlist(plistText: string): string | null {
  const idMatch = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plistText);
  const bundleId = idMatch?.[1]?.trim();
  if (bundleId && VALID_MAC_BUNDLE_ID.test(bundleId)) {
    return bundleId;
  }
  return null;
}

export function macAppBundlePathFromExecutable(executable: string): string | null {
  return /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1] ?? null;
}

export async function resolveCurrentMacBundleId(
  deps: Pick<MacPermissionReauthDeps, "getExePath" | "readFile"> = {},
): Promise<string | null> {
  try {
    const exePath = (deps.getExePath ?? (() => Electron.app.getPath("exe")))();
    const bundlePath = macAppBundlePathFromExecutable(exePath);
    if (!bundlePath) return null;
    const plistPath = NodePath.join(bundlePath, "Contents", "Info.plist");
    const readFile = deps.readFile ?? ((filePath: string) => NodeFSP.readFile(filePath, "utf8"));
    const plistText = await readFile(plistPath);
    return parseMacBundleIdFromInfoPlist(plistText);
  } catch {
    // Ignore unreadable plist in unpacked dev runs.
    return null;
  }
}

async function resetTccForBundlePath(
  bundlePath: string,
  service: MacTccService,
  deps: Pick<MacPermissionReauthDeps, "readFile" | "runTccutilReset">,
): Promise<{ readonly bundleId: string | null; readonly resetAttempted: boolean }> {
  let bundleId: string | null = null;
  try {
    const plistPath = NodePath.join(bundlePath, "Contents", "Info.plist");
    const readFile = deps.readFile ?? ((filePath: string) => NodeFSP.readFile(filePath, "utf8"));
    bundleId = parseMacBundleIdFromInfoPlist(await readFile(plistPath));
  } catch {
    bundleId = null;
  }
  if (!bundleId) {
    return { bundleId: null, resetAttempted: false };
  }
  const runReset = deps.runTccutilReset ?? defaultRunTccutilReset;
  try {
    await runReset(service, bundleId);
  } catch {
    // Best-effort reset; still proceed to trigger the native OS prompt.
  }
  return { bundleId, resetAttempted: true };
}

function resolvePackagedBundlePath(
  deps: Pick<MacPermissionReauthDeps, "getExePath">,
): string | null {
  try {
    const exePath = (deps.getExePath ?? (() => Electron.app.getPath("exe")))();
    return macAppBundlePathFromExecutable(exePath);
  } catch {
    return null;
  }
}

/**
 * Resets stale Screen Recording TCC state for the packaged .app bundle (if any) and triggers
 * the native macOS Screen Recording prompt without immediately opening System Settings on top of it.
 */
export async function reauthorizeMacScreenRecording(
  deps: MacPermissionReauthDeps = {},
): Promise<MacPermissionReauthResult> {
  if ((deps.platform ?? "darwin") !== "darwin") {
    return {
      permission: "screen-recording",
      status: "unavailable",
      bundleId: null,
      resetAttempted: false,
    };
  }
  const bundlePath = resolvePackagedBundlePath(deps);
  const { bundleId, resetAttempted } = bundlePath
    ? await resetTccForBundlePath(bundlePath, "ScreenCapture", deps)
    : { bundleId: null, resetAttempted: false };
  try {
    const requestSources =
      deps.requestScreenSources ??
      (() =>
        Electron.desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: 1, height: 1 },
        }));
    await requestSources();
  } catch {
    // Expected when the user has not yet accepted the fresh system prompt.
  }
  let granted = false;
  try {
    const getStatus =
      deps.getScreenAccessStatus ??
      (() => Electron.systemPreferences.getMediaAccessStatus("screen"));
    granted = getStatus() === "granted";
  } catch {
    granted = false;
  }
  return {
    permission: "screen-recording",
    status: granted ? "granted" : "prompted",
    bundleId,
    resetAttempted,
  };
}

/**
 * Resets stale Accessibility TCC state for the packaged .app bundle (if any) and triggers
 * the native macOS Accessibility prompt without immediately opening System Settings on top of it.
 */
export async function reauthorizeMacAccessibility(
  deps: MacPermissionReauthDeps = {},
): Promise<MacPermissionReauthResult> {
  if ((deps.platform ?? "darwin") !== "darwin") {
    return {
      permission: "accessibility",
      status: "unavailable",
      bundleId: null,
      resetAttempted: false,
    };
  }
  const bundlePath = resolvePackagedBundlePath(deps);
  const { bundleId, resetAttempted } = bundlePath
    ? await resetTccForBundlePath(bundlePath, "Accessibility", deps)
    : { bundleId: null, resetAttempted: false };
  let trusted = false;
  try {
    const checkTrusted =
      deps.isTrustedAccessibilityClient ??
      ((prompt: boolean) => Electron.systemPreferences.isTrustedAccessibilityClient(prompt));
    trusted = checkTrusted(true);
  } catch {
    trusted = false;
  }
  return {
    permission: "accessibility",
    status: trusted ? "granted" : "prompted",
    bundleId,
    resetAttempted,
  };
}

export function reauthorizeMacPermission(
  permission: MacReauthorizablePermission,
  deps: MacPermissionReauthDeps = {},
): Promise<MacPermissionReauthResult> {
  return permission === "screen-recording"
    ? reauthorizeMacScreenRecording(deps)
    : reauthorizeMacAccessibility(deps);
}

export async function openMacPermissionSettings(
  permission: MacPermission,
  deps: Pick<MacPermissionReauthDeps, "platform" | "openExternal"> = {},
): Promise<boolean> {
  if ((deps.platform ?? "darwin") !== "darwin") return false;
  const openExternal = deps.openExternal ?? ((url: string) => Electron.shell.openExternal(url));
  try {
    await openExternal(MAC_PERMISSION_SETTINGS_URLS[permission]);
    return true;
  } catch {
    return false;
  }
}
