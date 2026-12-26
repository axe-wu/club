import type {
  ClubComputerUpdatesBadge,
  ClubComputerUpgradeRestart,
  ClubNodeMode,
} from "@t3tools/client-runtime/club-machine-card";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export function clubComputerUpdatesBadgeText(
  badge: ClubComputerUpdatesBadge,
  resolve: MessageResolver,
) {
  switch (badge) {
    case "incompatible":
      return resolve(msg("Upgrade required"));
    case "waiting-for-idle":
      return resolve(msg("Restart pending to update"));
    case "upgradable":
      return resolve(msg("New version available"));
  }
}

export function clubNodeModeText(mode: ClubNodeMode, resolve: MessageResolver) {
  switch (mode) {
    case "desktop-auto-update":
      return resolve(msg("Desktop app (updates automatically)"));
    case "service-auto-update":
      return resolve(msg("Managed command-line service (updates automatically)"));
    case "manual-cli":
      return resolve(msg("Standalone command-line node (update manually)"));
  }
}

/** The confirmation shown before upgrading a machine remotely. */
export function clubComputerUpgradePromptText(
  input: {
    readonly label: string | null | undefined;
    readonly targetVersion: string;
    readonly restart: ClubComputerUpgradeRestart;
  },
  resolve: MessageResolver,
): { readonly title: string; readonly message: string } {
  const version = input.targetVersion;
  const title = input.label
    ? resolve(msg("Upgrade {label}?"), { label: input.label })
    : resolve(msg("Upgrade this machine?"));
  switch (input.restart) {
    case "when-idle":
      return {
        title,
        message: resolve(
          msg(
            "Club {version} will be downloaded and verified in the background. If no tasks are running on this machine, it restarts to update right away; otherwise it waits for running tasks to finish before restarting, so they are not interrupted.",
          ),
          { version },
        ),
      };
    case "desktop-restart":
      return {
        title,
        message: resolve(
          msg(
            "Club {version} will be installed. Club restarts and reconnects automatically; running tasks may be interrupted.",
          ),
          { version },
        ),
      };
    case "service-restart":
      return {
        title,
        message: resolve(
          msg("The Club service on this machine will be upgraded to {version} and restarted."),
          { version },
        ),
      };
  }
}
