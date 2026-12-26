import type { EnvironmentConnectionPhase, NetworkStatus } from "@t3tools/client-runtime/connection";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ClubHubConnectionHealth {
  readonly status: "disconnected" | "connecting" | "connected";
  readonly hasSession: boolean;
  readonly networkOffline: boolean;
  readonly probingSlow: boolean;
}

export interface ClubConnectionIndicator {
  readonly kind: "offline" | "connecting" | "slow";
  readonly label: string;
  readonly immediate: boolean;
}

export const CLUB_CONNECTION_SHOW_DELAY_MS = 800;
export const CLUB_CONNECTION_CLEAR_HOLD_MS = 1_500;

export interface DebouncedConnectionSnapshot {
  readonly kind: ClubConnectionIndicator["kind"] | null;
  readonly label: string | null;
  readonly clearKey: number;
}

/** 计算下一次状态收敛所需的延迟；返回 null 表示已与目标一致，无需再调度更新。 */
export function resolveDebouncedConnectionTransition(
  shown: DebouncedConnectionSnapshot,
  raw: ClubConnectionIndicator | null,
  clearKey: number,
): { readonly delayMs: number; readonly next: DebouncedConnectionSnapshot } | null {
  if (raw === null) {
    if (shown.kind === null && shown.clearKey === clearKey) return null;
    const forceClear = shown.kind !== null && shown.clearKey !== clearKey;
    return {
      delayMs: shown.kind === null || forceClear ? 0 : CLUB_CONNECTION_CLEAR_HOLD_MS,
      next: { kind: null, label: null, clearKey },
    };
  }
  if (shown.kind === raw.kind && shown.label === raw.label && shown.clearKey === clearKey) {
    return null;
  }
  const delayMs = raw.immediate || shown.kind !== null ? 0 : CLUB_CONNECTION_SHOW_DELAY_MS;
  return {
    delayMs,
    next: { kind: raw.kind, label: raw.label, clearKey },
  };
}

/**
 * 一级 Tab 顶栏只报影响全局的连接异常（物理断网、消息服务断连/慢探活、或全部已配电脑不可达）；
 * 单台电脑离线不上浮到全局，只更新电脑图标与对应会话。
 */
export function resolveClubGlobalConnectionStatus(
  input: {
    readonly networkStatus: NetworkStatus;
    readonly hasConnections: boolean;
    readonly hasReadyEnvironment: boolean;
    readonly hasConnectingEnvironment: boolean;
    readonly hubHealth: ClubHubConnectionHealth;
  },
  resolve: MessageResolver = m,
): ClubConnectionIndicator | null {
  if (input.networkStatus === "offline" || input.hubHealth.networkOffline) {
    return {
      kind: "offline",
      label: resolve(msg("Network offline")),
      immediate: true,
    };
  }
  if (input.hubHealth.hasSession) {
    if (input.hubHealth.status !== "connected") {
      return {
        kind: "connecting",
        label: resolve(msg("Connecting…")),
        immediate: false,
      };
    }
    if (input.hubHealth.probingSlow) {
      return {
        kind: "slow",
        label: resolve(msg("Slow connection")),
        immediate: true,
      };
    }
  }
  if (input.hasConnections && !input.hasReadyEnvironment && input.hasConnectingEnvironment) {
    return {
      kind: "connecting",
      label: resolve(msg("Connecting…")),
      immediate: false,
    };
  }
  return null;
}

export function resolveClubHubRoomConnectionStatus(
  input: {
    readonly networkStatus: NetworkStatus;
    readonly hubHealth: ClubHubConnectionHealth;
  },
  resolve: MessageResolver = m,
): ClubConnectionIndicator | null {
  if (input.networkStatus === "offline" || input.hubHealth.networkOffline) {
    return {
      kind: "offline",
      label: resolve(msg("Network offline")),
      immediate: true,
    };
  }
  if (!input.hubHealth.hasSession) return null;
  if (input.hubHealth.status !== "connected") {
    return {
      kind: "connecting",
      label: resolve(msg("Connecting…")),
      immediate: false,
    };
  }
  if (input.hubHealth.probingSlow) {
    return {
      kind: "slow",
      label: resolve(msg("Slow connection")),
      immediate: true,
    };
  }
  return null;
}

export function resolveClubEnvironmentConnectionStatus(
  input: {
    readonly networkStatus: NetworkStatus;
    readonly connectionState: EnvironmentConnectionPhase | undefined;
    readonly probingSlow: boolean;
  },
  resolve: MessageResolver = m,
): ClubConnectionIndicator | null {
  if (input.networkStatus === "offline") {
    return {
      kind: "offline",
      label: resolve(msg("Network offline")),
      immediate: true,
    };
  }
  if (input.connectionState === undefined) return null;
  if (input.connectionState === "connected") {
    if (input.probingSlow) {
      return {
        kind: "slow",
        label: resolve(msg("Slow connection")),
        immediate: true,
      };
    }
    return null;
  }
  if (
    input.connectionState === "offline" ||
    input.connectionState === "error" ||
    input.connectionState === "unsupported"
  ) {
    return {
      kind: "offline",
      label: resolve(msg("Computer offline")),
      immediate: true,
    };
  }
  return {
    kind: "connecting",
    label: resolve(msg("Connecting…")),
    immediate: false,
  };
}
