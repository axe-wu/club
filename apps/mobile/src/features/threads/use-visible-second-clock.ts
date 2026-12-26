import { useIsFocused } from "@react-navigation/native";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { useAppActive } from "../../lib/appState";
import { usePaneRole } from "../../components/ui/Pane";
import type { ActiveRetryCountdown } from "../../lib/threadActivity";

const subscribeNever = () => () => undefined;

/**
 * Retained routes stay mounted when hidden, so an ungated tick would keep
 * re-rendering them. Every visible label shares one module-level tick.
 */
export function useVisibleSecondClock(
  enabled: boolean,
  select?: (nowMs: number) => number,
): number {
  const focused = useIsFocused();
  // The sidebar's route stays unfocused under the page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  const appActive = useAppActive();
  const ticking = enabled && (focused || inSidebar) && appActive;
  const readSnapshot = () => {
    const nowMs = secondTick.getSnapshot();
    return select ? select(nowMs) : nowMs;
  };
  // While paused the snapshot still reads the shared tick, so resuming shows
  // the current second rather than the one the clock stopped on.
  return useSyncExternalStore(
    ticking ? secondTick.subscribe : subscribeNever,
    readSnapshot,
    readSnapshot,
  );
}

export function useRetryCountdownSuffix(
  environmentId: EnvironmentId,
  activeRetry: ActiveRetryCountdown | null,
): string {
  const gt = useGT();
  const remainingSeconds = useVisibleSecondClock(activeRetry !== null, (nowMs) =>
    activeRetry === null
      ? 0
      : Math.ceil(
          Math.max(
            0,
            activeRetry.updatedAtMs +
              activeRetry.retryDelayMs -
              toServerClock(environmentId, nowMs),
          ) / 1_000,
        ),
  );
  return remainingSeconds > 0 ? ` · ${gt("{seconds}s", { seconds: remainingSeconds })}` : "";
}
