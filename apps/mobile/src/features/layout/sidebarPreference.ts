import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

// Whether the user keeps the split-view sidebar open. It outlives the layout, which remounts
// with the app, so a sidebar the user closed stays closed after a restart.
const STORAGE_KEY = "club.workspace.sidebar-visible.v1";

let visible = true;
let changedBeforeHydration = false;
let hydration: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function hydrateOnce() {
  hydration ??= SecureStore.getItemAsync(STORAGE_KEY)
    .catch(() => null)
    .then((raw) => {
      if (changedBeforeHydration || raw === null) return;
      visible = raw !== "false";
      emit();
    });
}

export function setSidebarPreferredVisible(next: boolean) {
  changedBeforeHydration = true;
  if (next === visible) return;
  visible = next;
  emit();
  void SecureStore.setItemAsync(STORAGE_KEY, String(next)).catch(() => undefined);
}

function subscribe(listener: () => void) {
  hydrateOnce();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidebarPreferredVisible(): boolean {
  return useSyncExternalStore(subscribe, () => visible);
}
