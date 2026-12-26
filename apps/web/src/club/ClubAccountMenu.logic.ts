import type { DesktopUpdateState } from "@t3tools/contracts";
import { msg } from "gt-react";

import {
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateManualReinstallMessage,
  getDesktopUpdateManualReinstallUrl,
  resolveDesktopUpdateButtonAction,
} from "../components/desktopUpdate.logic";
import { m, type MessageResolver } from "../i18n/messages";

export interface ClubAccountUpdateView {
  readonly mode: "download" | "downloading" | "install" | "manual-reinstall" | "none";
  readonly version: string | null;
  readonly buttonLabel: string;
  readonly statusTag: string;
  readonly ariaLabel: string;
  readonly downloadPercent?: number | null;
  readonly description?: string;
  readonly manualReinstallUrl?: string;
  readonly manualReinstallHost?: string;
}

export function resolveClubAccountUpdateView(
  state: DesktopUpdateState | null,
  resolve: MessageResolver = m,
): ClubAccountUpdateView {
  if (!state) {
    return {
      mode: "none",
      version: null,
      buttonLabel: "",
      statusTag: "",
      ariaLabel: resolve(msg("Settings")),
    };
  }

  const action = resolveDesktopUpdateButtonAction(state);
  const version = getDesktopUpdateDownloadedVersion(state);
  const manualReinstallUrl = getDesktopUpdateManualReinstallUrl(state);

  if (action === "manual-reinstall" && manualReinstallUrl !== null) {
    const description = getDesktopUpdateManualReinstallMessage(resolve);
    const manualReinstallHost = new URL(manualReinstallUrl).host;
    return {
      mode: "manual-reinstall",
      version,
      buttonLabel: resolve(msg("Download")),
      statusTag: resolve(msg("Reinstall required")),
      ariaLabel: description,
      description,
      manualReinstallUrl,
      manualReinstallHost,
    };
  }

  if (state.status === "downloading") {
    const percent =
      typeof state.downloadPercent === "number" ? Math.floor(state.downloadPercent) : null;
    const buttonLabel =
      percent === null
        ? resolve(msg("Downloading…"))
        : resolve(msg("Downloading {percent}%", { percent }));
    return {
      mode: "downloading",
      version,
      buttonLabel,
      statusTag: resolve(msg("Downloading", { $context: "update status tag" })),
      ariaLabel: resolve(msg("Settings, downloading update…")),
      downloadPercent: percent,
    };
  }

  if (action === "install") {
    return {
      mode: "install",
      version,
      buttonLabel: resolve(msg("Update")),
      statusTag: resolve(msg("Ready to update")),
      ariaLabel: resolve(msg("Settings, update downloaded, click to update")),
    };
  }

  if (action === "download") {
    return {
      mode: "download",
      version,
      buttonLabel: resolve(msg("Update")),
      statusTag: resolve(msg("New version", { $context: "update status tag" })),
      ariaLabel: resolve(msg("Settings, a new version of Club is available")),
    };
  }

  return {
    mode: "none",
    version,
    buttonLabel: "",
    statusTag: "",
    ariaLabel: resolve(msg("Settings")),
  };
}

export function buildClubUpdateConfirmMessage(
  input: {
    readonly version: string | null;
    readonly runningTaskCount: number;
  },
  resolve: MessageResolver = m,
): string {
  const title = input.version
    ? resolve(
        msg("Club {version} has downloaded. Update and restart now?", { version: input.version }),
      )
    : resolve(msg("The update has downloaded. Update and restart now?"));
  const impact =
    input.runningTaskCount > 0
      ? resolve(
          msg(
            "{count, plural, one {Updating interrupts running tasks ({count} task is running now). Make sure it is safe to restart before continuing.} other {Updating interrupts running tasks ({count} tasks are running now). Make sure it is safe to restart before continuing.}}",
            { count: input.runningTaskCount },
          ),
        )
      : resolve(
          msg(
            "Updating interrupts running tasks. No tasks are running now, so you can restart to update.",
          ),
        );
  return `${title}\n\n${impact}`;
}
