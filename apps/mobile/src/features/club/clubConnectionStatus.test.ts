import { describe, expect, it } from "vite-plus/test";

import {
  CLUB_CONNECTION_CLEAR_HOLD_MS,
  CLUB_CONNECTION_SHOW_DELAY_MS,
  resolveClubEnvironmentConnectionStatus,
  resolveClubGlobalConnectionStatus,
  resolveClubHubRoomConnectionStatus,
  resolveDebouncedConnectionTransition,
  type ClubHubConnectionHealth,
  type DebouncedConnectionSnapshot,
} from "./clubConnectionStatusModel";

const healthyHub: ClubHubConnectionHealth = {
  status: "connected",
  hasSession: true,
  networkOffline: false,
  probingSlow: false,
};

describe("clubConnectionStatus", () => {
  it("resolves global, Hub room, and Host environment connection states across network and health transitions", () => {
    // Global: single offline machine does not surface error when another is ready and Hub is healthy; offline network is immediate
    expect(
      resolveClubGlobalConnectionStatus({
        networkStatus: "online",
        hasConnections: true,
        hasReadyEnvironment: true,
        hasConnectingEnvironment: true,
        hubHealth: healthyHub,
      }),
    ).toBeNull();
    expect(
      resolveClubGlobalConnectionStatus({
        networkStatus: "offline",
        hasConnections: true,
        hasReadyEnvironment: true,
        hasConnectingEnvironment: false,
        hubHealth: healthyHub,
      }),
    ).toMatchObject({ kind: "offline", immediate: true });

    // Hub room: depends only on Hub and system network status
    expect(
      resolveClubHubRoomConnectionStatus({
        networkStatus: "online",
        hubHealth: { ...healthyHub, probingSlow: true },
      }),
    ).toMatchObject({ kind: "slow", immediate: true });
    expect(
      resolveClubHubRoomConnectionStatus({
        networkStatus: "online",
        hubHealth: { ...healthyHub, status: "disconnected" },
      }),
    ).toMatchObject({ kind: "connecting", immediate: false });

    // Host environment decision table
    const hostCases = [
      [
        { networkStatus: "offline", connectionState: "connected", probingSlow: false },
        { kind: "offline", immediate: true },
      ],
      [
        { networkStatus: "online", connectionState: "offline", probingSlow: false },
        { kind: "offline", immediate: true },
      ],
      [
        { networkStatus: "online", connectionState: "connected", probingSlow: true },
        { kind: "slow", immediate: true },
      ],
      [
        { networkStatus: "online", connectionState: "reconnecting", probingSlow: false },
        { kind: "connecting", immediate: false },
      ],
      [{ networkStatus: "online", connectionState: "connected", probingSlow: false }, null],
    ] as const;
    for (const [input, expected] of hostCases) {
      const actual = resolveClubEnvironmentConnectionStatus(input);
      if (expected === null) {
        expect(actual).toBeNull();
      } else {
        expect(actual).toMatchObject(expected);
      }
    }
  });

  it("连接提示防抖转换在稳定态严格返回 null，不形成 0ms 更新循环", () => {
    const connecting = { kind: "connecting" as const, label: "Connecting…", immediate: false };
    let shown: DebouncedConnectionSnapshot = { kind: null, label: null, clearKey: 0 };

    const t1 = resolveDebouncedConnectionTransition(shown, connecting, 0);
    expect(t1).toEqual({
      delayMs: CLUB_CONNECTION_SHOW_DELAY_MS,
      next: { kind: "connecting", label: "Connecting…", clearKey: 0 },
    });
    shown = t1!.next;

    // 状态不变后必须收敛停止，不得再调度任何定时器。
    expect(resolveDebouncedConnectionTransition(shown, connecting, 0)).toBeNull();

    // 恢复正常：滞回 1500ms 后清除，清除完再无后续调度。
    const t2 = resolveDebouncedConnectionTransition(shown, null, 0);
    expect(t2).toEqual({
      delayMs: CLUB_CONNECTION_CLEAR_HOLD_MS,
      next: { kind: null, label: null, clearKey: 0 },
    });
    expect(resolveDebouncedConnectionTransition(t2!.next, null, 0)).toBeNull();

    // 若恢复同时房间序号前进（clearKey 变化），立刻 0ms 清除并收敛。
    const t3 = resolveDebouncedConnectionTransition(shown, null, 1);
    expect(t3).toEqual({
      delayMs: 0,
      next: { kind: null, label: null, clearKey: 1 },
    });
    expect(resolveDebouncedConnectionTransition(t3!.next, null, 1)).toBeNull();
  });
});
