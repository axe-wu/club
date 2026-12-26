import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentServerConfigsAtom } from "../../state/server";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import {
  buildAndroidHubNotificationPayload,
  buildAndroidThreadTransitionPayloads,
  deliverAndroidOnlineNotification,
  extractThreadNotificationState,
  type TrackedThreadNotificationState,
} from "./clubAndroidOnlineNotifications";
import { subscribeClubHubLiveNotificationEvents } from "./clubHubClient";
import { isClubMobileApp } from "./clubMode";

/**
 * Delivers lightweight online/local Android notifications while the app process is connected
 * (foreground or background): Hub DMs, group/task @mentions, approvals, group task completions,
 * and local machine Club DM/task approvals & completions.
 */
export function ClubAndroidOnlineNotificationsCoordinator() {
  const enabled = Platform.OS === "android" && isClubMobileApp();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const seededThreadsRef = useRef(false);
  const trackedThreadsRef = useRef<Map<string, TrackedThreadNotificationState>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to live Club Hub WebSocket notification events on Android
  useEffect(() => {
    if (!enabled) return;
    return subscribeClubHubLiveNotificationEvents((event) => {
      const payload = buildAndroidHubNotificationPayload(event);
      if (payload !== null) {
        void deliverAndroidOnlineNotification(payload);
      }
    });
  }, [enabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- compares live thread shells against prior snapshots to post local Android alerts only on new transitions
  useEffect(() => {
    if (!enabled) return;
    const tracked = trackedThreadsRef.current;
    if (!seededThreadsRef.current) {
      for (const thread of threads) {
        tracked.set(
          scopedThreadKey(thread.environmentId, thread.id),
          extractThreadNotificationState(thread),
        );
      }
      if (threads.length > 0) {
        seededThreadsRef.current = true;
      }
      return;
    }

    const activeKeys = new Set<string>();
    for (const thread of threads) {
      const key = scopedThreadKey(thread.environmentId, thread.id);
      activeKeys.add(key);
      const previous = tracked.get(key);
      const nextState = extractThreadNotificationState(thread, previous);
      tracked.set(key, nextState);
      if (!previous) continue;
      for (const payload of buildAndroidThreadTransitionPayloads({
        previous,
        thread,
        clubAgents: serverConfigs.get(thread.environmentId)?.settings.clubAgents,
      })) {
        void deliverAndroidOnlineNotification(payload);
      }
    }

    for (const existingKey of tracked.keys()) {
      if (!activeKeys.has(existingKey)) {
        tracked.delete(existingKey);
      }
    }
  }, [enabled, serverConfigs, threads]);

  return null;
}
