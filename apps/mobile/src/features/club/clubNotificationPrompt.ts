import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

import type { ClubPushPermissionState } from "./clubPushNotifications";

export const CLUB_NOTIFICATION_PROMPT_DISMISSED_KEY = "club.notifications.prompt-dismissed.v1";

export interface ClubNotificationPromptPrefs {
  readonly hydrated: boolean;
  readonly dismissed: boolean;
}

const INITIAL_STATE: ClubNotificationPromptPrefs = {
  hydrated: false,
  dismissed: false,
};

let state: ClubNotificationPromptPrefs = INITIAL_STATE;
let hydrating = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function hydrateOnce() {
  if (state.hydrated || hydrating) return;
  hydrating = true;
  void SecureStore.getItemAsync(CLUB_NOTIFICATION_PROMPT_DISMISSED_KEY)
    .catch(() => null)
    .then((raw) => {
      hydrating = false;
      // Preserve an explicit dismissal made before hydration finished.
      state = {
        hydrated: true,
        dismissed: state.dismissed || raw === "1",
      };
      emit();
    });
}

function subscribe(listener: () => void): () => void {
  hydrateOnce();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useClubNotificationPromptPrefs(): ClubNotificationPromptPrefs {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => INITIAL_STATE,
  );
}

/** Persists the user's choice to skip the first-open notification prompt. */
export function dismissClubNotificationPrompt(): void {
  state = { hydrated: true, dismissed: true };
  emit();
  void SecureStore.setItemAsync(CLUB_NOTIFICATION_PROMPT_DISMISSED_KEY, "1").catch(() => undefined);
}

export type ClubNotificationPromptAction = "request-permission" | "open-settings";

export function resolveClubNotificationPromptAction(
  permission: ClubPushPermissionState,
): ClubNotificationPromptAction | null {
  if (permission === "undetermined") return "request-permission";
  if (permission === "denied") return "open-settings";
  return null;
}

export function shouldShowClubNotificationPrompt(input: {
  readonly isClubApp: boolean;
  readonly showcaseEnabled: boolean;
  readonly signedIn: boolean;
  readonly hydrated: boolean;
  readonly dismissed: boolean;
  readonly permission: ClubPushPermissionState;
}): boolean {
  if (!input.isClubApp || input.showcaseEnabled || !input.signedIn) return false;
  if (!input.hydrated || input.dismissed) return false;
  return resolveClubNotificationPromptAction(input.permission) !== null;
}
