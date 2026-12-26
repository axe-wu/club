import { useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

import { useWorkspaceState } from "../../state/workspace";
import { useClubHubHealth } from "./clubHubClient";
import {
  resolveClubEnvironmentConnectionStatus,
  resolveClubGlobalConnectionStatus,
  resolveClubHubRoomConnectionStatus,
  resolveDebouncedConnectionTransition,
  type ClubConnectionIndicator,
  type DebouncedConnectionSnapshot,
} from "./clubConnectionStatusModel";

export {
  resolveClubEnvironmentConnectionStatus,
  resolveClubGlobalConnectionStatus,
  resolveClubHubRoomConnectionStatus,
  resolveDebouncedConnectionTransition,
  type ClubConnectionIndicator,
  type DebouncedConnectionSnapshot,
};

/**
 * 轻量防抖 + 滞回：短暂切网不闪烁，恢复后稍稳片刻再收起（若外部显式推进 immediateClearKey 可立即清除）。
 */
export function useDebouncedClubConnectionLabel(
  raw: ClubConnectionIndicator | null,
  options?: { readonly immediateClearKey?: number },
): string | null {
  const clearKey = options?.immediateClearKey ?? 0;
  const [shown, setShown] = useState<DebouncedConnectionSnapshot>(() =>
    raw?.immediate
      ? { kind: raw.kind, label: raw.label, clearKey }
      : { kind: null, label: null, clearKey },
  );

  const rawKind = raw?.kind ?? null;
  const rawLabel = raw?.label ?? null;
  const rawImmediate = raw?.immediate ?? false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives one-shot show/clear hysteresis timers only when target differs from shown
  useEffect(() => {
    const target: ClubConnectionIndicator | null =
      rawKind !== null && rawLabel !== null
        ? { kind: rawKind, label: rawLabel, immediate: rawImmediate }
        : null;
    const transition = resolveDebouncedConnectionTransition(shown, target, clearKey);
    if (transition === null) return;
    const timer = setTimeout(() => {
      setShown(transition.next);
    }, transition.delayMs);
    return () => clearTimeout(timer);
  }, [rawKind, rawLabel, rawImmediate, clearKey, shown]);

  if (raw !== null && raw.immediate) {
    return raw.label;
  }
  if (raw === null && shown.clearKey !== clearKey) {
    return null;
  }
  if (raw !== null && shown.kind !== null) {
    return raw.label;
  }
  return shown.label;
}

export function useClubGlobalConnectionLabel(): string | null {
  const resolve = useMessages();
  const { state } = useWorkspaceState();
  const hubHealth = useClubHubHealth();
  const raw = resolveClubGlobalConnectionStatus(
    {
      networkStatus: state.networkStatus,
      hasConnections: state.hasConnections,
      hasReadyEnvironment: state.hasReadyEnvironment,
      hasConnectingEnvironment: state.hasConnectingEnvironment,
      hubHealth,
    },
    resolve,
  );
  return useDebouncedClubConnectionLabel(raw);
}
