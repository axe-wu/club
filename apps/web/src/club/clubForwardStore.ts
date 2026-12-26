import type { ClubForwardPayload } from "@t3tools/client-runtime/club-forward";
import { useSyncExternalStore } from "react";

let currentPayload: ClubForwardPayload | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function openClubForward(payload: ClubForwardPayload): void {
  currentPayload = payload;
  notify();
}

export function closeClubForward(): void {
  if (currentPayload === null) return;
  currentPayload = null;
  notify();
}

export function useClubForwardPayload(): ClubForwardPayload | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => currentPayload,
    () => null,
  );
}
