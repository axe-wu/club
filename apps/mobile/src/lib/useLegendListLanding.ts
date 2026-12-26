import { useEffect, useRef, useState } from "react";

// Never leave the list hidden if end following stalls short of the end.
const LANDING_FALLBACK_MS = 1000;
const HIDDEN_WHILE_SETTLING = { opacity: 0 } as const;

/**
 * LegendList reports ready while rows measured in its initial scroll can leave it
 * short of the end, so a chat list stays hidden until it lands. Mount it only once
 * its rows exist: an empty first mount consumes initialScrollAtEnd.
 */
export function useLegendListLanding(listKey: string, hasRows: boolean) {
  const [loadedListKey, setLoadedListKey] = useState<string | null>(null);
  const [landedListKey, setLandedListKey] = useState<string | null>(null);
  const settling = hasRows && landedListKey !== listKey;
  const landingFallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the landing fallback timer when the list unmounts
  useEffect(
    () => () => {
      if (landingFallback.current !== null) clearTimeout(landingFallback.current);
    },
    [],
  );
  return {
    /** The list has reported ready for the current key. */
    loaded: loadedListKey === listKey,
    settling,
    /** Spread into the list style: transparent until landed. */
    settlingStyle: settling ? HIDDEN_WHILE_SETTLING : undefined,
    /** LegendList `onReady`. */
    onReady: () => {
      setLoadedListKey(listKey);
      if (landingFallback.current !== null) clearTimeout(landingFallback.current);
      landingFallback.current = setTimeout(() => setLandedListKey(listKey), LANDING_FALLBACK_MS);
    },
    /**
     * Call on every metrics pass. Landed once the list is ready and has reached
     * the end, the reader scrolled away (no longer following), or `force`.
     */
    reportMetrics: (
      state: { readonly distanceFromEnd: number; readonly isFollowingEnd: boolean },
      ready: boolean,
      force = false,
    ) => {
      if (settling && ready && (state.distanceFromEnd <= 2 || !state.isFollowingEnd || force)) {
        setLandedListKey(listKey);
      }
    },
  };
}
