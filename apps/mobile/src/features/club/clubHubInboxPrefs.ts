import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

const HUB_PINNED_ROOMS_STORAGE_KEY = "club.inbox.pinned-hub-rooms.v1";
const HUB_HIDDEN_ROOMS_STORAGE_KEY = "club.inbox.hidden-hub-rooms.v1";

export interface ClubHubInboxPrefs {
  readonly pinnedHubRoomIds: Readonly<Record<string, boolean>>;
  readonly hiddenHubRoomSeqs: Readonly<Record<string, number>>;
}

const INITIAL_PREFS: ClubHubInboxPrefs = {
  pinnedHubRoomIds: {},
  hiddenHubRoomSeqs: {},
};

let prefs: ClubHubInboxPrefs = INITIAL_PREFS;
let hydrated = false;
let hydrating = false;
const listeners = new Set<() => void>();

function parseStoredRecord<T>(raw: string | null): Record<string, T> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, T>;
    }
  } catch {
    return null;
  }
  return null;
}

function emit() {
  for (const listener of listeners) listener();
}

function hydrateOnce() {
  if (hydrated || hydrating) return;
  hydrating = true;
  void Promise.all([
    SecureStore.getItemAsync(HUB_PINNED_ROOMS_STORAGE_KEY).catch(() => null),
    SecureStore.getItemAsync(HUB_HIDDEN_ROOMS_STORAGE_KEY).catch(() => null),
  ]).then(([rawPinned, rawHidden]) => {
    hydrated = true;
    hydrating = false;
    const pinned = parseStoredRecord<boolean>(rawPinned);
    const hidden = parseStoredRecord<number>(rawHidden);
    if (!pinned && !hidden) return;
    // 合并时保留水合完成前的本地操作，避免覆盖用户刚做的置顶或隐藏。
    prefs = {
      pinnedHubRoomIds: pinned ? { ...pinned, ...prefs.pinnedHubRoomIds } : prefs.pinnedHubRoomIds,
      hiddenHubRoomSeqs: hidden
        ? { ...hidden, ...prefs.hiddenHubRoomSeqs }
        : prefs.hiddenHubRoomSeqs,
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

export { isClubHubRoomHidden } from "./clubNotificationBadge";

export function useClubHubInboxPrefs(): ClubHubInboxPrefs {
  return useSyncExternalStore(
    subscribe,
    () => prefs,
    () => INITIAL_PREFS,
  );
}

export function toggleClubHubRoomPinned(roomId: string): void {
  const nextPinned = { ...prefs.pinnedHubRoomIds };
  if (nextPinned[roomId]) delete nextPinned[roomId];
  else nextPinned[roomId] = true;
  prefs = { ...prefs, pinnedHubRoomIds: nextPinned };
  emit();
  void SecureStore.setItemAsync(HUB_PINNED_ROOMS_STORAGE_KEY, JSON.stringify(nextPinned)).catch(
    () => undefined,
  );
}

export function hideClubHubRoom(roomId: string, lastSeq: number): void {
  const nextHidden = { ...prefs.hiddenHubRoomSeqs, [roomId]: lastSeq };
  const hasPin = Boolean(prefs.pinnedHubRoomIds[roomId]);
  const nextPinned = hasPin ? { ...prefs.pinnedHubRoomIds } : prefs.pinnedHubRoomIds;
  if (hasPin) {
    delete (nextPinned as Record<string, boolean>)[roomId];
  }
  prefs = { pinnedHubRoomIds: nextPinned, hiddenHubRoomSeqs: nextHidden };
  emit();
  void SecureStore.setItemAsync(HUB_HIDDEN_ROOMS_STORAGE_KEY, JSON.stringify(nextHidden)).catch(
    () => undefined,
  );
  if (hasPin) {
    void SecureStore.setItemAsync(HUB_PINNED_ROOMS_STORAGE_KEY, JSON.stringify(nextPinned)).catch(
      () => undefined,
    );
  }
}
