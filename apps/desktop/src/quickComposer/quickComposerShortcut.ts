import {
  isModifierPairShortcut,
  type DesktopQuickComposerShortcutAvailability,
  type QuickComposerShortcut,
  type SnapShotShortcut,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import {
  sameSnapShotShortcut,
  snapShotShortcutSystemConflict,
  toElectronAccelerator,
} from "../snapShot/snapShot.ts";

export function sameQuickComposerShortcut(
  left: QuickComposerShortcut,
  right: QuickComposerShortcut,
): boolean {
  return toElectronAccelerator(left) === toElectronAccelerator(right);
}

export function quickComposerAccelerator(shortcut: QuickComposerShortcut): string {
  return toElectronAccelerator(shortcut);
}

function macSystemSpaceShortcutConflict(shortcut: QuickComposerShortcut): string | null {
  if (shortcut.key !== " ") return null;
  if (shortcut.ctrlKey && !shortcut.shiftKey && !shortcut.metaKey && !shortcut.modKey) {
    return shortcut.altKey
      ? m(msg("macOS uses Control+Option+Space to switch input sources."))
      : m(msg("macOS uses Control+Space to switch input sources."));
  }
  if ((shortcut.metaKey || shortcut.modKey) && !shortcut.ctrlKey && !shortcut.shiftKey) {
    return m(msg("macOS uses this shortcut for Spotlight or Finder search."));
  }
  return null;
}

export function quickComposerShortcutConflict(
  shortcut: QuickComposerShortcut,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly snapShotEnabled?: boolean;
    readonly snapShotShortcut?: SnapShotShortcut;
  },
): string | null {
  const systemConflict = snapShotShortcutSystemConflict(shortcut);
  if (systemConflict !== null) return systemConflict;
  if (options?.platform === "darwin") {
    const macConflict = macSystemSpaceShortcutConflict(shortcut);
    if (macConflict !== null) return macConflict;
  }
  if (
    options?.snapShotEnabled &&
    options.snapShotShortcut &&
    !isModifierPairShortcut(options.snapShotShortcut) &&
    sameSnapShotShortcut(shortcut, options.snapShotShortcut)
  ) {
    return m(msg("This shortcut is already used by SnapShots."));
  }
  return null;
}

export function checkQuickComposerShortcutAvailability(
  shortcut: QuickComposerShortcut,
  options: {
    readonly supported: boolean;
    readonly platform?: NodeJS.Platform;
    readonly currentAccelerator: string | undefined;
    readonly snapShotEnabled: boolean;
    readonly snapShotShortcut: SnapShotShortcut;
    readonly probeAccelerator: (accelerator: string) => DesktopQuickComposerShortcutAvailability;
  },
): DesktopQuickComposerShortcutAvailability {
  if (!options.supported) {
    return {
      available: false,
      message: m(msg("Quick Composer global shortcuts are not supported on this platform.")),
    };
  }
  const conflict = quickComposerShortcutConflict(shortcut, {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    snapShotEnabled: options.snapShotEnabled,
    snapShotShortcut: options.snapShotShortcut,
  });
  if (conflict !== null) {
    return { available: false, message: conflict };
  }
  const accelerator = quickComposerAccelerator(shortcut);
  if (options.currentAccelerator === accelerator) {
    return { available: true, message: null };
  }
  return options.probeAccelerator(accelerator);
}
