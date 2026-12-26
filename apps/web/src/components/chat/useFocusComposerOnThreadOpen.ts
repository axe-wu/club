import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";

import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";
import { canAutoFocusComposer } from "./composerAutoFocus.logic";

/** Restores thread focus as soon as the composer mounts. */
export function useFocusComposerOnThreadOpen(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly root: HTMLElement | null;
  readonly enabled: boolean;
  readonly suppressed: boolean;
  readonly preserveTerminalFocus: boolean;
  readonly terminalOpen: boolean;
  readonly focusComposer: () => void;
}) {
  const {
    threadRef,
    root,
    enabled,
    suppressed,
    preserveTerminalFocus,
    terminalOpen,
    focusComposer,
  } = input;
  const isSuppressed = useEffectEvent(() => suppressed);
  const focusIfAllowed = useEffectEvent((targetRoot: HTMLElement) => {
    if (isSuppressed() || !canAutoFocusComposer(targetRoot)) return;
    focusComposer();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useEffect(() => {
    if (!threadRef || !enabled || !root) return;
    if (isSuppressed()) return;
    if (!preserveTerminalFocus) {
      focusIfAllowed(root);
      return;
    }
    return restoreFocusOnThreadEnter(threadRef, {
      root,
      focusComposer: () => focusIfAllowed(root),
    });
  }, [
    threadRef,
    root,
    enabled,
    preserveTerminalFocus,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
  ]);
}
