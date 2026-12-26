import {
  DEFAULT_CLUB_PUSH_PREFERENCES,
  rollbackClubPushPreferences,
  settleClubPushPreferences,
} from "@t3tools/client-runtime/club-push-preferences";
import type { HubPushPreferences, HubPushPreferencesPatch } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { m } from "../i18n/messages";

import { getClubHubPushPreferences, updateClubHubPushPreferences } from "./clubHubStore";

export interface ClubPushPreferencesState {
  readonly status: "idle" | "loading" | "ready" | "error";
  /** Hub user the preferences belong to; null until the first read. */
  readonly userId: string | null;
  readonly preferences: HubPushPreferences;
  readonly deviceCount: number | null;
  readonly error: string | null;
}

const INITIAL_STATE: ClubPushPreferencesState = {
  status: "idle",
  userId: null,
  preferences: DEFAULT_CLUB_PUSH_PREFERENCES,
  deviceCount: null,
  error: null,
};

let state = INITIAL_STATE;
// Bumped by every write so a read that started earlier cannot overwrite an optimistic toggle.
let generation = 0;
const listeners = new Set<() => void>();

function update(next: Partial<ClubPushPreferencesState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getClubPushPreferencesState(): ClubPushPreferencesState {
  return state;
}

export function useClubPushPreferences(): ClubPushPreferencesState {
  return useSyncExternalStore(subscribe, getClubPushPreferencesState, getClubPushPreferencesState);
}

export async function refreshClubPushPreferences(userId: string): Promise<void> {
  const started = ++generation;
  if (state.userId !== userId) {
    update({ ...INITIAL_STATE, status: "loading", userId });
  } else if (state.status !== "ready") {
    update({ status: "loading", error: null });
  }
  try {
    const result = await getClubHubPushPreferences();
    if (started !== generation || state.userId !== userId) return;
    update({ status: "ready", ...result, error: null });
  } catch (error) {
    if (started !== generation || state.userId !== userId) return;
    update({
      status: state.status === "ready" ? "ready" : "error",
      error: errorMessage(error, m(msg("Couldn't load phone notification settings"))),
    });
  }
}

export async function setClubPushPreferences(patch: HubPushPreferencesPatch): Promise<void> {
  const userId = state.userId;
  const previous = state.preferences;
  generation += 1;
  update({ preferences: { ...previous, ...patch }, error: null });
  try {
    const result = await updateClubHubPushPreferences(patch);
    if (state.userId !== userId) return;
    update({
      status: "ready",
      preferences: settleClubPushPreferences(state.preferences, patch, result.preferences),
      deviceCount: result.deviceCount,
    });
  } catch (error) {
    if (state.userId !== userId) return;
    update({
      preferences: rollbackClubPushPreferences(state.preferences, patch, previous),
      error: errorMessage(error, m(msg("Couldn't save phone notification settings"))),
    });
  }
}
