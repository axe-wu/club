import type { HubLocalMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clubHubLocalMessagesEqual,
  createClubHubReadCoalescer,
  mergeClubHubMessage,
  mergeClubHubMessages,
} from "./clubHubMessages.ts";
import { makeHubLocalMessage } from "./clubHubTestFixtures.ts";

const message = (overrides: Partial<HubLocalMessage> = {}): HubLocalMessage =>
  makeHubLocalMessage({ createdAt: "2026-12-01T00:00:00.000Z", ...overrides });

describe("mergeClubHubMessage", () => {
  it("appends, acks pending messages, preserves reference on identical echo, replaces on edit, and sorts pending last", () => {
    const existing = [message()];
    expect(
      mergeClubHubMessage(existing, message({ id: "m2", seq: 2 })).map((item) => item.id),
    ).toEqual(["m1", "m2"]);

    const pending = message({ id: "local", seq: null, clientMsgId: "c1", state: "pending" });
    const pendingList = [pending];
    const acked = mergeClubHubMessage(pendingList, {
      ...pending,
      id: "m1",
      seq: 1,
      state: "committed",
    });
    expect(acked).not.toBe(pendingList);
    expect(acked).toHaveLength(1);
    // Hub 回推的同一条消息键顺序不同、没有 error 键。
    const echoed: HubLocalMessage = {
      state: "committed",
      createdAt: pending.createdAt,
      mentions: [],
      replyToSeq: null,
      body: { text: "hi" },
      msgType: "text",
      senderId: "u1",
      senderKind: "user",
      clientMsgId: "c1",
      seq: 1,
      roomId: "room",
      id: "m1",
    };
    expect(mergeClubHubMessage(acked, echoed)).toBe(acked);

    const edited = mergeClubHubMessage(existing, message({ body: { text: "edited" } }));
    expect(edited).not.toBe(existing);
    expect(edited[0]!.body).toEqual({ text: "edited" });

    const pendingTail = message({ id: "p", seq: null, clientMsgId: "c9", state: "pending" });
    expect(
      mergeClubHubMessage([pendingTail], message({ id: "m5", seq: 5 })).map((item) => item.id),
    ).toEqual(["m5", "p"]);
  });

  it("protects committed messages from pending/failed overwrites, scopes clientMsgId per sender, and dedupes by seq", () => {
    const committed = message({ clientMsgId: "c1" });
    const existing = [committed];
    expect(
      mergeClubHubMessage(existing, { ...committed, id: "local", seq: null, state: "pending" }),
    ).toBe(existing);
    expect(mergeClubHubMessage(existing, { ...committed, state: "failed", error: "boom" })).toBe(
      existing,
    );

    const mine = message({ id: "a", seq: 1, clientMsgId: "c1" });
    const other = message({
      id: "b",
      seq: 2,
      clientMsgId: "c1",
      senderKind: "agent",
      senderId: "x",
    });
    expect(mergeClubHubMessage([mine], other).map((item) => item.id)).toEqual(["a", "b"]);

    expect(
      mergeClubHubMessage([message({ id: "old" })], message({ id: "new" })).map((item) => item.id),
    ).toEqual(["new"]);
  });
});

describe("mergeClubHubMessages", () => {
  it("批量合并去重并排序，无变化时返回原数组", () => {
    const existing = [message({ id: "m1", seq: 1 }), message({ id: "m3", seq: 3 })];
    const next = mergeClubHubMessages(existing, [
      message({ id: "m2", seq: 2 }),
      message({ id: "m3", seq: 3 }),
    ]);
    expect(next.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(mergeClubHubMessages(next, [message({ id: "m2", seq: 2 }), message({ id: "m1" })])).toBe(
      next,
    );
  });

  it("批量里同样保护已提交消息", () => {
    const committed = message({ clientMsgId: "c1" });
    const existing = [committed];
    expect(
      mergeClubHubMessages(existing, [
        { ...committed, state: "failed", error: "x" },
        { ...committed, id: "local", seq: null, state: "pending" },
      ]),
    ).toBe(existing);
  });
});

describe("clubHubLocalMessagesEqual", () => {
  it("忽略值为 undefined 的键", () => {
    expect(
      clubHubLocalMessagesEqual(message(), {
        ...message(),
        error: undefined,
      } as unknown as HubLocalMessage),
    ).toBe(true);
    expect(clubHubLocalMessagesEqual(message(), { ...message(), error: "x" })).toBe(false);
  });
});

describe("createClubHubReadCoalescer", () => {
  it("gates non-advancing requests and keeps one in-flight frame per room with post-ack catch-up", () => {
    const reads = createClubHubReadCoalescer();
    expect(reads.request("r", 5, 5)).toBe(false);
    expect(reads.request("r", 6, 5)).toBe(true);
    expect(reads.request("r", 6)).toBe(false);
    expect(reads.take("r")).toBe(6);
    expect(reads.request("r", 6)).toBe(false);

    reads.request("r", 7);
    reads.request("r", 9);
    expect(reads.take("r")).toBeNull();
    expect(reads.ack("r", 6)).toBe(true);
    expect(reads.take("r")).toBe(9);
    expect(reads.ack("r", 9)).toBe(false);
    expect(reads.pending("r")).toBeUndefined();
    expect(reads.take("r")).toBeNull();
  });

  it("retains pending progress across disconnect reset, clears on server confirm, and drops on forget", () => {
    const reads = createClubHubReadCoalescer();
    reads.request("a", 2);
    reads.request("b", 9);
    expect(reads.take("a")).toBe(2);
    reads.resetInFlight();
    expect(reads.takeAll()).toEqual([
      ["a", 2],
      ["b", 9],
    ]);

    const confirmed = createClubHubReadCoalescer();
    confirmed.request("r", 4);
    confirmed.confirm("r", 3);
    expect(confirmed.pending("r")).toBe(4);
    confirmed.confirm("r", 4);
    expect(confirmed.pending("r")).toBeUndefined();
    confirmed.request("r", 8);
    confirmed.take("r");
    confirmed.forget("r");
    expect(confirmed.isInFlight("r")).toBe(false);
    expect(confirmed.take("r")).toBeNull();
  });
});
