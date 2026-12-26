import {
  DEFAULT_QUICK_COMPOSER_SHORTCUT,
  type DesktopQuickComposerShortcutAvailability,
  type DesktopQuickComposerState,
  type QuickComposerShortcut,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { sameSnapShotShortcut, snapShotKeybindingConflict } from "../../lib/snapShotShortcut";

export function sameQuickComposerShortcut(
  left: QuickComposerShortcut,
  right: QuickComposerShortcut,
): boolean {
  return sameSnapShotShortcut(left, right);
}

export function isDefaultQuickComposerShortcut(shortcut: QuickComposerShortcut): boolean {
  return sameQuickComposerShortcut(shortcut, DEFAULT_QUICK_COMPOSER_SHORTCUT);
}

export function quickComposerKeybindingConflict(
  shortcut: QuickComposerShortcut,
  keybindings: ResolvedKeybindingsConfig,
) {
  return snapShotKeybindingConflict(shortcut, keybindings);
}

export function quickComposerStatus(
  state: DesktopQuickComposerState | null,
  enabled: boolean,
  m: MessageResolver,
): string | undefined {
  if (!state) return undefined;
  if (!state.supported) {
    return state.shortcutMessage ?? m(msg("Global shortcuts are not supported on this platform."));
  }
  if (!enabled) return undefined;
  if (state.shortcutMessage) return state.shortcutMessage;
  if (!state.shortcutRegistered) {
    return m(msg("Shortcut is not registered yet."));
  }
  return undefined;
}

export function quickComposerShortcutStatus(
  input: {
    readonly state: DesktopQuickComposerState | null;
    readonly changed: boolean;
    readonly checking: boolean;
    readonly availability: DesktopQuickComposerShortcutAvailability | null;
    readonly conflictCommandLabel: string | null;
  },
  m: MessageResolver,
): string | undefined {
  if (input.conflictCommandLabel) {
    return m(msg("Already used by {command}.", { command: input.conflictCommandLabel }));
  }
  if (input.checking) {
    return m(msg("Checking shortcut…"));
  }
  if (input.changed && input.availability) {
    if (!input.availability.available) {
      return (
        input.availability.message ??
        m(msg("This shortcut is already used by the system or another app."))
      );
    }
    return input.availability.message ?? m(msg("Shortcut is available. Click Save to apply."));
  }
  return input.state?.shortcutMessage ?? undefined;
}
