import type { DesktopUpdateState } from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import type * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";

export const MULTI_BACKEND_IDLE_RESTART_REASON =
  "This desktop app also runs additional backends whose active tasks cannot be tracked for idle restart. Update it on that machine.";

export function hasMultipleBackends(backendCount: number): boolean {
  return backendCount > 1;
}

/** Linux AppImage/deb updaters can block synchronously or prompt for elevation; keep silent auto-install on macOS/Windows. */
function isSilentAutoInstallPlatform(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function isSameTrackAutoEligible(input: {
  readonly policyMode: DesktopUpdatePolicy.UpdatePolicy["mode"];
  readonly state: DesktopUpdateState;
  readonly appVersion: string;
  readonly targetVersion: string;
}): boolean {
  return (
    input.policyMode === "auto" &&
    input.state.manualReinstallUrl === undefined &&
    input.targetVersion !== input.state.notAppliedVersion &&
    input.state.channel === desktopUpdateChannelOf(input.appVersion)
  );
}

export function canAutoDownloadDesktopUpdate(input: {
  readonly policyMode: DesktopUpdatePolicy.UpdatePolicy["mode"];
  readonly state: DesktopUpdateState;
  readonly appVersion: string;
  readonly attemptedVersion: string | null;
}): input is typeof input & {
  readonly state: DesktopUpdateState & { readonly availableVersion: string };
} {
  return (
    input.state.status === "available" &&
    input.state.availableVersion !== null &&
    input.attemptedVersion !== input.state.availableVersion &&
    isSameTrackAutoEligible({
      policyMode: input.policyMode,
      state: input.state,
      appVersion: input.appVersion,
      targetVersion: input.state.availableVersion,
    })
  );
}

export function isSilentAutoInstallEligible(input: {
  readonly platform: NodeJS.Platform;
  readonly policyMode: DesktopUpdatePolicy.UpdatePolicy["mode"];
  readonly updaterConfigured: boolean;
  readonly automaticUpdatesHeld: boolean;
  readonly state: DesktopUpdateState;
  readonly appVersion: string;
  readonly eligibleDownloadedVersion: string | null;
  readonly excludedVersion?: string | null;
}): boolean {
  const downloadedVersion = input.state.downloadedVersion;
  if (
    !isSilentAutoInstallPlatform(input.platform) ||
    !input.updaterConfigured ||
    input.automaticUpdatesHeld ||
    input.state.status !== "downloaded" ||
    downloadedVersion === null ||
    input.eligibleDownloadedVersion !== downloadedVersion ||
    (input.excludedVersion !== undefined && input.excludedVersion === downloadedVersion)
  ) {
    return false;
  }
  return isSameTrackAutoEligible({
    policyMode: input.policyMode,
    state: input.state,
    appVersion: input.appVersion,
    targetVersion: downloadedVersion,
  });
}

export function shouldSkipEventDrivenUpdateCheck(input: {
  readonly nowMs: number;
  readonly nextAllowedAtMs: number;
  readonly state: DesktopUpdateState;
  readonly eligibleDownloadedVersion: string | null;
}): boolean {
  if (input.nowMs < input.nextAllowedAtMs) {
    return true;
  }
  if (
    input.state.status === "disabled" ||
    input.state.status === "checking" ||
    input.state.status === "downloading"
  ) {
    return true;
  }
  if (
    input.state.status === "downloaded" &&
    input.state.downloadedVersion !== null &&
    input.eligibleDownloadedVersion === input.state.downloadedVersion
  ) {
    return true;
  }
  return false;
}
