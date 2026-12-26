import type {
  DesktopUpdateActionResult,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
} from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { formatClubClock } from "@t3tools/shared/clubDisplayTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import { channelSwitchLabel } from "./sidebar/updateEverything.logic";

export type DesktopUpdateButtonAction = "download" | "install" | "manual-reinstall" | "none";

const DEFAULT_DESKTOP_RELEASE_REPOSITORY = "axe-wu/club";
const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

export function getDesktopUpdateManualReinstallUrl(
  state: Pick<DesktopUpdateState, "manualReinstallUrl"> | null | undefined,
): string | null {
  const raw = state?.manualReinstallUrl?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getDesktopUpdateManualReinstallMessage(resolve: MessageResolver = m): string {
  return resolve(
    msg("Your current version is too old. Please download and reinstall from github.com/axe-wu/club."),
  );
}

function isValidRepositorySegment(value: string | undefined): value is string {
  return (
    value !== undefined && value !== "." && value !== ".." && GITHUB_REPOSITORY_SEGMENT.test(value)
  );
}

function desktopReleaseRepositoryUrl(repository: string | undefined): string {
  const configuredRepository = repository?.trim() ?? "";
  const [owner, name, ...extra] = configuredRepository.split("/");
  const releaseRepository =
    isValidRepositorySegment(owner) && isValidRepositorySegment(name) && extra.length === 0
      ? configuredRepository
      : DEFAULT_DESKTOP_RELEASE_REPOSITORY;
  return `https://github.com/${releaseRepository}/releases`;
}

/** The download RPC can beat the updater's downloadedVersion event; fall back to the requested version. */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

export function getDesktopUpdateReleaseUrl(
  version: string | null,
  repository: string | undefined = import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY,
): string | null {
  const normalizedVersion = version?.trim();
  if (!normalizedVersion) return null;
  return `${desktopReleaseRepositoryUrl(repository)}/tag/v${encodeURIComponent(normalizedVersion)}`;
}

export function getDesktopUpdateReleaseHistoryUrl(
  repository: string | undefined = import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY,
): string {
  return desktopReleaseRepositoryUrl(repository);
}

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (getDesktopUpdateManualReinstallUrl(state) !== null) {
    return "manual-reinstall";
  }
  if (
    state.downloadedVersion &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  ) {
    return "install";
  }
  if (state.status === "available") {
    return "download";
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return state?.status === "downloading";
}

export function getArm64IntelBuildWarningDescription(
  state: DesktopUpdateState,
  resolve: MessageResolver = m,
): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return resolve(msg("This install is using the correct architecture."));
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but Club is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.",
      ),
    );
  }
  if (action === "install") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but Club is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.",
      ),
    );
  }
  return resolve(
    msg(
      "This Mac has Apple Silicon, but Club is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.",
    ),
  );
}

export function getDesktopUpdateButtonTooltip(
  state: DesktopUpdateState,
  resolve: MessageResolver = m,
): string {
  if (getDesktopUpdateManualReinstallUrl(state) !== null) {
    return getDesktopUpdateManualReinstallMessage(resolve);
  }
  if (
    state.notAppliedVersion !== undefined &&
    (state.status === "available" || state.status === "downloaded") &&
    getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
  ) {
    return resolve(
      msg("Update {version} did not apply. Click to retry.", { version: state.notAppliedVersion }),
    );
  }
  if (
    (state.status === "available" || state.status === "error") &&
    state.errorContext === "download" &&
    state.availableVersion
  ) {
    return resolve(
      msg("Download failed for {version}. Click to retry.", { version: state.availableVersion }),
    );
  }
  if (state.status === "available") {
    return state.availableVersion === null
      ? resolve(msg("Update available ready to download"))
      : resolve(msg("Update {version} ready to download", { version: state.availableVersion }));
  }
  if (state.status === "downloading") {
    return typeof state.downloadPercent === "number"
      ? resolve(
          msg("Downloading update ({percent}%)", { percent: Math.floor(state.downloadPercent) }),
        )
      : resolve(msg("Downloading update"));
  }
  if (state.status === "downloaded") {
    const version = state.downloadedVersion ?? state.availableVersion;
    return version === null
      ? resolve(msg("Update ready downloaded. Click to restart and install."))
      : resolve(msg("Update {version} downloaded. Click to restart and install.", { version }));
  }
  if (state.status === "error") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg("Install failed for {version}. Click to retry.", { version: state.downloadedVersion }),
      );
    }
    if (state.downloadedVersion) {
      return resolve(
        msg("Update {version} downloaded. Click to restart and install.", {
          version: state.downloadedVersion,
        }),
      );
    }
    return state.message ?? resolve(msg("Update failed"));
  }
  // The updater discards every release of the other track, so "up to date" would be false here.
  const buildChannel = desktopUpdateChannelOf(state.currentVersion);
  if (state.status === "up-to-date" && buildChannel !== state.channel) {
    return resolve(
      msg(
        "This {build} build ignores {track} releases. Review the update track in Settings to finish the switch.",
        {
          build: channelSwitchLabel(buildChannel, resolve),
          track: channelSwitchLabel(state.channel, resolve),
        },
      ),
    );
  }
  return resolve(msg("Up to date"));
}

export function getDesktopUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
  resolve: MessageResolver = m,
): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  return version
    ? resolve(
        msg(
          "Install update {version} and restart Club?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.",
          { version },
        ),
      )
    : resolve(
        msg(
          "Install update and restart Club?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.",
        ),
      );
}

export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
  if (!result.accepted || result.completed) return null;
  if (typeof result.state.message !== "string") return null;
  const message = result.state.message.trim();
  return message.length > 0 ? message : null;
}

export function shouldToastDesktopUpdateActionResult(result: DesktopUpdateActionResult): boolean {
  return getDesktopUpdateActionError(result) !== null;
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state || !state.enabled) return false;
  return (
    state.status !== "checking" && state.status !== "downloading" && state.status !== "disabled"
  );
}

/** `managedDenial` is this machine's policy refusing updates (`managedUpdatesDenial`); it wins. */
export function getDesktopUpdateDisabledReason(
  state: Pick<DesktopUpdateState, "enabled" | "status" | "message"> | null,
  managedDenial?: string,
  resolve: MessageResolver = m,
): string | null {
  if (managedDenial !== undefined) return managedDenial;
  if (!state || (state.enabled && state.status !== "disabled")) return null;
  return (
    state.message?.trim() || resolve(msg("Automatic updates are not available in this build."))
  );
}

export function getDesktopUpdateIdleTooltip(
  state: Pick<DesktopUpdateState, "enabled" | "status" | "message"> | null,
  managedDenial?: string,
  resolve: MessageResolver = m,
) {
  const disabledReason = getDesktopUpdateDisabledReason(state, managedDenial, resolve);
  return disabledReason
    ? { title: resolve(msg("Updates unavailable")), detail: disabledReason }
    : { title: resolve(msg("Check for updates")), detail: null };
}

export interface ClubAboutUpdatePresentation {
  readonly buttonLabel: string;
  readonly description: string | undefined;
  readonly descriptionTone: "muted" | "error";
}

export function resolveClubAboutUpdatePresentation(input: {
  readonly state: DesktopUpdateState | null;
  readonly action: DesktopUpdateButtonAction;
  readonly appOffTrack: boolean;
  readonly disabledReason: string | null;
  readonly nowMs?: number;
  readonly resolve?: MessageResolver;
}): ClubAboutUpdatePresentation {
  const { state, action, appOffTrack, disabledReason } = input;
  const resolve = input.resolve ?? m;
  const newVersion = state?.downloadedVersion ?? state?.availableVersion ?? null;

  if (action === "manual-reinstall") {
    return {
      buttonLabel: resolve(msg("Go to download")),
      description: getDesktopUpdateManualReinstallMessage(resolve),
      descriptionTone: "error",
    };
  }
  if (action === "install") {
    const failedInstall = state?.status === "error" && state.errorContext === "install";
    return {
      buttonLabel: resolve(msg("Restart to install")),
      description: failedInstall
        ? resolve(msg("Could not install the update. Try again."))
        : newVersion
          ? resolve(
              msg("Version {version} is downloaded and takes effect after restart", {
                version: newVersion,
              }),
            )
          : resolve(msg("Update downloaded. It takes effect after restart.")),
      descriptionTone: failedInstall ? "error" : "muted",
    };
  }
  if (action === "download") {
    const failedDownload = state?.errorContext === "download";
    return {
      buttonLabel: resolve(msg("Download update")),
      description: failedDownload
        ? newVersion
          ? resolve(msg("Could not download {version}. Try again.", { version: newVersion }))
          : resolve(msg("Could not download the update. Try again."))
        : newVersion
          ? resolve(msg("Update to {version} available", { version: newVersion }))
          : resolve(msg("New version available")),
      descriptionTone: failedDownload ? "error" : "muted",
    };
  }
  if (state?.status === "checking") {
    return {
      buttonLabel: resolve(msg("Checking for updates…")),
      description: resolve(msg("Checking for updates…")),
      descriptionTone: "muted",
    };
  }
  if (state?.status === "downloading") {
    const percent = state.downloadPercent;
    return {
      buttonLabel:
        percent == null
          ? resolve(msg("Downloading…"))
          : resolve(msg("Downloading {percent}%", { percent: Math.floor(percent) })),
      description: newVersion
        ? resolve(msg("Downloading Club {version}…", { version: newVersion }))
        : resolve(msg("Downloading update…")),
      descriptionTone: "muted",
    };
  }
  if (disabledReason) {
    return {
      buttonLabel: resolve(msg("Check for updates")),
      description: disabledReason,
      descriptionTone: "muted",
    };
  }
  if (state?.status === "error") {
    return {
      buttonLabel: resolve(msg("Check for updates")),
      description:
        state.errorContext === "download"
          ? resolve(msg("Could not download the update. Try again later."))
          : state.errorContext === "install"
            ? resolve(msg("Could not install the update. Try again later."))
            : resolve(msg("Could not check for updates. Try again later.")),
      descriptionTone: "error",
    };
  }
  if (state?.status === "up-to-date" && !appOffTrack) {
    const checkedLabel = formatCheckedTimeLabel(state.checkedAt, input.nowMs, resolve);
    return {
      buttonLabel: resolve(msg("Check for updates")),
      description: checkedLabel
        ? resolve(msg("You're on the latest version · {checked}", { checked: checkedLabel }))
        : resolve(msg("You're on the latest version")),
      descriptionTone: "muted",
    };
  }
  return {
    buttonLabel: resolve(msg("Check for updates")),
    description: undefined,
    descriptionTone: "muted",
  };
}

function formatCheckedTimeLabel(
  checkedAt: string | null,
  nowMs: number | undefined,
  resolve: MessageResolver,
): string | null {
  if (!checkedAt) return null;
  const checkedMs = Date.parse(checkedAt);
  if (Number.isNaN(checkedMs)) return null;
  const referenceMs = nowMs ?? Date.now();
  if (Math.abs(referenceMs - checkedMs) < 60_000) return resolve(msg("Checked just now"));
  return resolve(msg("Checked at {time}", { time: formatClubClock(checkedMs) }));
}

export interface ClubUpdateCheckToast {
  readonly type: "info" | "error";
  readonly title: string;
  readonly description: string;
}

export function resolveClubManualCheckToast(input: {
  readonly result: DesktopUpdateCheckResult;
  readonly updatesDenial?: string | undefined;
  readonly appOffTrack: boolean;
  readonly resolve?: MessageResolver;
}): ClubUpdateCheckToast | null {
  const { result, updatesDenial, appOffTrack } = input;
  const resolve = input.resolve ?? m;
  if (!result.checked) {
    return {
      type: "error",
      title: resolve(msg("Could not check for updates")),
      description:
        updatesDenial ??
        result.state.message ??
        resolve(msg("This build doesn't support automatic updates yet.")),
    };
  }
  if (getDesktopUpdateManualReinstallUrl(result.state) !== null) {
    return {
      type: "error",
      title: resolve(msg("Reinstall required")),
      description: getDesktopUpdateManualReinstallMessage(resolve),
    };
  }
  if (result.state.status === "error") {
    return {
      type: "error",
      title: resolve(msg("Update check failed")),
      description:
        result.state.message ?? resolve(msg("Could not get update info. Try again later.")),
    };
  }
  if (result.state.status === "up-to-date" && !appOffTrack) {
    return {
      type: "info",
      title: resolve(msg("Up to date")),
      description: resolve(
        msg("Club {version} is the latest version.", {
          version: result.state.currentVersion,
        }),
      ),
    };
  }
  if (result.state.status === "available") {
    return {
      type: "info",
      title: resolve(msg("New version available")),
      description: result.state.availableVersion
        ? resolve(
            msg("Club {version} is available.", {
              version: result.state.availableVersion,
            }),
          )
        : resolve(msg("A new version is ready to download.")),
    };
  }
  if (result.state.status === "downloaded") {
    const version = result.state.downloadedVersion ?? result.state.availableVersion;
    return {
      type: "info",
      title: resolve(msg("Update ready")),
      description: version
        ? resolve(msg("Club {version} is downloaded. Restart to install.", { version }))
        : resolve(msg("The update is downloaded. Restart to install.")),
    };
  }
  return null;
}
