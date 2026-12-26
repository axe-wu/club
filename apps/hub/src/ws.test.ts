import type { HubServerFrame } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { HubBroker } from "./broker.ts";

import {
  backpressure,
  gateStreamFrame,
  HUB_WS_HARD_BUFFER_BYTES,
  HUB_WS_MAX_MISSED_HEARTBEATS,
  HUB_WS_SOFT_BUFFER_BYTES,
  nextHeartbeatAction,
} from "./ws.ts";

const delta = (
  runId: string,
  done?: boolean,
): Extract<HubServerFrame, { type: "stream.delta" }> => ({
  type: "stream.delta",
  roomId: "room",
  runId,
  agentId: "agent",
  delta: "片段",
  ...(done ? { done } : {}),
});

it("积压超过软上限时丢弃流式片段并跳过同一轮后续片段，只放行结束帧；超过硬上限断开", () => {
  const dropped = new Set<string>();
  const soft = HUB_WS_SOFT_BUFFER_BYTES + 1;
  expect(backpressure(delta("run-1"), 0, dropped)).toBe("send");
  expect(backpressure(delta("run-1"), soft, dropped)).toBe("drop");
  // 积压回落后同一轮仍跳过，避免客户端拼出缺段文本。
  expect(backpressure(delta("run-1"), 0, dropped)).toBe("drop");
  expect(backpressure(delta("run-2"), 0, dropped)).toBe("send");
  expect(backpressure(delta("run-1", true), soft, dropped)).toBe("send");
  expect(backpressure(delta("run-1"), 0, dropped)).toBe("send");

  const presence: HubServerFrame = {
    type: "presence.update",
    actorKind: "user",
    actorId: "user",
    status: "online",
  };
  expect(backpressure(presence, soft, dropped)).toBe("drop");
  const pong: HubServerFrame = { type: "pong" };
  expect(backpressure(pong, soft, dropped)).toBe("send");
  expect(backpressure(pong, HUB_WS_HARD_BUFFER_BYTES + 1, dropped)).toBe("close");
});

it("未查看的房间每轮只放行首帧、状态变化和结束帧，且去掉正文；查看中的房间原样放行", () => {
  const runs = new Map<string, string | undefined>();
  const frame = (text: string, extra: { status?: string; done?: boolean } = {}) =>
    ({
      type: "stream.delta",
      roomId: "r",
      runId: "run",
      agentId: "a",
      delta: text,
      ...extra,
    }) as const;
  const first = frame("你", { status: "运行中…" });
  expect(gateStreamFrame(first, false, runs)).toEqual({ ...first, delta: "" });
  // 同一帧的裁剪结果复用，序列化缓存可共用。
  expect(gateStreamFrame(first, false, new Map())).toBe(gateStreamFrame(first, false, new Map()));
  expect(gateStreamFrame(frame("好"), false, runs)).toBeUndefined();
  expect(gateStreamFrame(frame("呀", { status: "运行中…" }), false, runs)).toBeUndefined();
  expect(gateStreamFrame(frame("！", { status: "调用工具" }), false, runs)).toEqual(
    frame("", { status: "调用工具" }),
  );
  const focused = frame("正文");
  expect(gateStreamFrame(focused, true, runs)).toBe(focused);
  expect(runs.size).toBe(0);
  expect(gateStreamFrame(frame("x"), false, runs)).toEqual(frame(""));
  expect(gateStreamFrame(frame("", { done: true }), false, runs)).toEqual(
    frame("", { done: true }),
  );
  expect(runs.size).toBe(0);
});

it("心跳容忍单次未响应，连续失联达上限才断开", () => {
  expect(HUB_WS_MAX_MISSED_HEARTBEATS).toBe(2);
  const first = nextHeartbeatAction(0);
  expect(first).toEqual({ action: "ping", missedHeartbeats: 1 });
  const second = nextHeartbeatAction(first.missedHeartbeats);
  expect(second).toEqual({ action: "ping", missedHeartbeats: 2 });
  const third = nextHeartbeatAction(second.missedHeartbeats);
  expect(third).toEqual({ action: "terminate", missedHeartbeats: 2 });
});

it("重开房间补给客户端的流式快照只包含节点最后一次替换后的文字", () => {
  const broker = new HubBroker();
  broker.publish("room", delta("run"));
  broker.publish("room", { ...delta("run"), delta: "当前回复", snapshot: true });
  broker.publish("room", { ...delta("run"), delta: "的末尾" });
  expect(broker.activeStreams("room").map(({ text }) => text)).toEqual(["当前回复的末尾"]);
});
