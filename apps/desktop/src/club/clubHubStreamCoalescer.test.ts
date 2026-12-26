import type { HubClientEvent } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeClubHubStreamCoalescer } from "./clubHubStreamCoalescer.ts";

const delta = (
  runId: string,
  text: string,
  extra: { status?: string; done?: boolean; snapshot?: boolean } = {},
) =>
  ({
    type: "stream.delta",
    roomId: "room",
    runId,
    agentId: "agent",
    delta: text,
    ...extra,
  }) as const;

it("同一轮片段合并为一次转发，结束帧和其他事件前先送出积压片段", () => {
  const forwarded: HubClientEvent[] = [];
  let timer: (() => void) | undefined;
  const coalescer = makeClubHubStreamCoalescer(
    (event) => forwarded.push(event),
    (flush) => {
      timer = flush;
      return () => {
        timer = undefined;
      };
    },
  );
  coalescer.push(delta("a", "你", { status: "运行中…" }));
  coalescer.push(delta("a", "好"));
  coalescer.push(delta("b", "嗨"));
  expect(forwarded).toEqual([]);
  timer?.();
  expect(forwarded).toEqual([delta("a", "你好", { status: "运行中…" }), delta("b", "嗨")]);

  forwarded.length = 0;
  coalescer.push(delta("a", "旧"));
  coalescer.push(delta("a", "整段", { snapshot: true }));
  coalescer.push(delta("a", "续"));
  const message = { type: "sync", roomIds: ["room"] } as const;
  coalescer.push(message);
  expect(forwarded).toEqual([delta("a", "整段续", { snapshot: true }), message]);
  expect(timer).toBeUndefined();

  forwarded.length = 0;
  coalescer.push(delta("a", "尾"));
  coalescer.push(delta("a", "", { done: true }));
  expect(forwarded).toEqual([delta("a", "尾", { done: true })]);
});
