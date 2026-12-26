import { msg } from "gt-react";
import { EraserIcon, RotateCcwIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Shown while `/clear` or `/new` is armed; dismissing it keeps the current conversation. */
export function freshSessionBannerItem(
  onUndo: () => void,
  resolve: MessageResolver = m,
  options?: { readonly club?: boolean; readonly running?: boolean },
): ComposerBannerStackItem {
  if (options?.club) {
    return {
      id: "fresh-session",
      variant: "info",
      icon: <RotateCcwIcon />,
      title: options.running
        ? resolve(msg("After the current reply finishes, your next message starts a new session"))
        : resolve(msg("Your next message starts a new session")),
      description: resolve(msg("History is kept; earlier context is not carried over")),
      dismissLabel: resolve(msg("Cancel")),
      onDismiss: onUndo,
    };
  }
  return {
    id: "fresh-session",
    variant: "info",
    icon: <EraserIcon />,
    title: resolve(msg("Your next message starts a fresh session")),
    description: resolve(msg("The agent won't see earlier messages in this thread.")),
    dismissLabel: resolve(msg("Keep the current session")),
    onDismiss: onUndo,
  };
}
