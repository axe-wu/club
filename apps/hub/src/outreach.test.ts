import {
  HubOutreachBlockResult,
  HubOutreachListResult,
  HubOutreachMessagesResult,
  HubOutreachPublicResult,
  HubOutreachResult,
  HubRoomListResult,
  type HubNodeServerFrame,
  type HubRoom,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { PushNotice } from "./apns.ts";
import { expectJson, type TestNode, type UserHandle, withHub } from "./server.testFixture.ts";

const GOAL = "确认周五能否交付报表-机密目标";
const createInput = (targetUserId: string, overrides: Record<string, unknown> = {}) => ({
  agentId: "scout",
  targetUserId,
  goal: GOAL,
  openingText: "你好，我是代理，想问下报表进度",
  maxTurns: 15,
  ttlMs: 2 * 60 * 60_000,
  ...overrides,
});
const errorText = async (response: Response) => JSON.stringify(await response.json());

type Dispatch = Extract<HubNodeServerFrame, { type: "input.dispatch" }>;

const registerScout = (owner: UserHandle, outreach = true) =>
  owner.registerNode({
    nodeId: "owner-node",
    name: "Owner 机器",
    relayCapabilities: { binary: false },
    ...(outreach ? { outreachCapability: { runtimes: ["codex"] } } : {}),
    agents: [{ id: "scout", name: "小探" }],
  });

const commitScout = (
  node: TestNode,
  dispatch: Dispatch,
  clientMsgId: string,
  text: string,
  outreachEnd?: { reason: "goal" | "abuse" | "exhausted"; summary: string; flagged?: string },
  outreachSummary?: string,
) =>
  node.send({
    type: "msg.commit",
    agentId: "scout",
    dispatchId: dispatch.dispatchId,
    roomId: dispatch.message.roomId,
    clientMsgId,
    msgType: "text",
    body: { text },
    requestAck: true,
    ...(outreachEnd ? { outreachEnd } : {}),
    ...(outreachSummary ? { outreachSummary } : {}),
  });

async function agentDmSocket(user: UserHandle) {
  const socket = await user.openSocket();
  const delta = await socket.sync({}, null, undefined, 4, ["agentDm"]);
  return { socket, delta };
}

it("外派创建校验、同事准入、Owner 只读记录，未声明 agentDm 的客户端看不到 dm_agent", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, target, other] = await Promise.all([
      createUser("outreach-owner", "王 Owner"),
      createUser("outreach-target", "李同事"),
      createUser("outreach-other"),
    ]);
    const legacy = await target.openSocket();
    await legacy.sync();
    const { socket: modern } = await agentDmSocket(target);
    let node = await registerScout(owner, false);

    // 未通过外派沙箱自检的机器不能外派。
    const incapable = await owner.request("/api/hub/outreaches", createInput(target.user.id));
    expect(incapable.status).toBe(403);
    expect(await errorText(incapable)).toContain("版本过旧");
    await node.close();
    node = await registerScout(owner);

    expect((await other.request("/api/hub/outreaches", createInput(target.user.id))).status).toBe(
      404,
    );
    expect((await owner.request("/api/hub/outreaches", createInput(owner.user.id))).status).toBe(
      400,
    );
    expect(
      (await owner.request("/api/hub/outreaches", createInput(target.user.id, { ttlMs: 60_000 })))
        .status,
    ).toBe(400);

    // 同事拒收后不能再外派，解除后恢复。
    expect(
      await expectJson(
        await target.request("/api/hub/agents/scout/outreach-block", {}),
        HubOutreachBlockResult,
      ),
    ).toEqual({ agentId: "scout", blocked: true });
    expect(
      await expectJson(
        await target.request("/api/hub/agents/scout/outreach-block"),
        HubOutreachBlockResult,
      ),
    ).toEqual({ agentId: "scout", blocked: true });
    const blocked = await owner.request("/api/hub/outreaches", createInput(target.user.id));
    expect(blocked.status).toBe(403);
    expect(await errorText(blocked)).toContain("不再接收");
    expect(
      await expectJson(
        await target.del("/api/hub/agents/scout/outreach-block"),
        HubOutreachBlockResult,
      ),
    ).toEqual({
      agentId: "scout",
      blocked: false,
    });
    expect(
      await expectJson(
        await target.request("/api/hub/agents/scout/outreach-block"),
        HubOutreachBlockResult,
      ),
    ).toEqual({ agentId: "scout", blocked: false });

    const { outreach } = await expectJson(
      await owner.request("/api/hub/outreaches", createInput(target.user.id)),
      HubOutreachResult,
    );
    expect(outreach).toMatchObject({
      state: "active",
      usedTurns: 0,
      maxTurns: 15,
      goal: GOAL,
      startSeq: 1,
      targetUserId: target.user.id,
    });
    const duplicate = await owner.request("/api/hub/outreaches", createInput(target.user.id));
    expect(duplicate.status).toBe(409);

    // 同事看到普通私聊，只带轮次与时限，绝不含目标、结论或结束原因。
    const joined = await modern.next("room.joined", (frame) => frame.room.kind === "dm_agent");
    expect(joined.room.id).toBe(outreach.roomId);
    expect(Object.keys(joined.room.outreach ?? {}).toSorted()).toEqual(
      ["agentId", "expiresAt", "id", "maxTurns", "open", "ownerUserId", "usedTurns"].toSorted(),
    );
    expect(joined.room.outreach).toMatchObject({ open: true, usedTurns: 0, maxTurns: 15 });
    expect(JSON.stringify(joined)).not.toContain(GOAL);
    expect(joined.messages.map((message) => message.senderId)).toEqual(["scout"]);
    // Owner 不是成员，但同事端要显示「王 Owner 的代理」，房间帧与同步都带上 Owner 资料。
    expect(joined.actors.users.map((user) => user.name)).toContain("王 Owner");
    expect(joined.members.some((member) => member.actorId === owner.user.id)).toBe(false);
    const { socket: fresh, delta } = await agentDmSocket(target);
    await fresh.close();
    expect(delta.rooms.some((room) => room.id === outreach.roomId)).toBe(true);
    expect(delta.actors.users.some((user) => user.id === owner.user.id)).toBe(true);
    legacy.send({ type: "ping" });
    await legacy.next("pong");
    expect(legacy.frames.some((frame) => JSON.stringify(frame).includes(outreach.roomId))).toBe(
      false,
    );
    expect((await legacy.sync()).rooms.some((room: HubRoom) => room.id === outreach.roomId)).toBe(
      false,
    );
    const httpRooms = await expectJson(await target.request("/api/hub/rooms"), HubRoomListResult);
    expect(httpRooms.rooms.some((room) => room.id === outreach.roomId)).toBe(false);

    const ownerSend = await owner.request(`/api/hub/rooms/${outreach.roomId}/messages`, {
      clientMsgId: "owner-1",
      body: { text: "我插一句" },
    });
    expect(ownerSend.status).toBe(403);
    expect(await errorText(ownerSend)).toContain("Owner 不能在代理私聊中发言");
    expect(
      (
        await other.request(`/api/hub/rooms/${outreach.roomId}/messages`, {
          clientMsgId: "other-1",
          body: { text: "路过" },
        })
      ).status,
    ).toBe(403);
    await target.sendMessage(outreach.roomId, {
      clientMsgId: "target-1",
      body: { text: "周五可以" },
    });
    const dispatch = await node.nextOf("input.dispatch");
    expect(dispatch).toMatchObject({
      roomKind: "dm_agent",
      message: { clientMsgId: "target-1" },
      outreach: {
        id: outreach.id,
        phase: "reply",
        goal: GOAL,
        ownerName: "王 Owner",
        targetName: "李同事",
        usedTurns: 0,
        startSeq: 1,
      },
    });
    expect(dispatch.contextMessages.map((message) => message.seq)).toEqual([1, 2]);
    expect(dispatch.roomMemory).toBeUndefined();
    await modern.next("msg.new", (frame) => frame.message.clientMsgId === "target-1");
    legacy.send({ type: "ping" });
    await legacy.next("pong");
    expect(legacy.frames.some((frame) => frame.type === "msg.new")).toBe(false);

    const transcript = await expectJson(
      await owner.request(`/api/hub/outreaches/${outreach.id}/messages`),
      HubOutreachMessagesResult,
    );
    expect(transcript.messages.map((message) => message.seq)).toEqual([1, 2]);
    expect(
      await expectJson(
        await owner.request(`/api/hub/outreaches/${outreach.id}/messages?afterSeq=1`),
        HubOutreachMessagesResult,
      ),
    ).toMatchObject({ messages: [{ seq: 2 }], hasMore: false });
    expect((await target.request(`/api/hub/outreaches/${outreach.id}/messages`)).status).toBe(404);
    expect((await other.request(`/api/hub/outreaches/${outreach.id}`)).status).toBe(404);
    expect(
      (await expectJson(await owner.request("/api/hub/outreaches"), HubOutreachListResult))
        .outreaches,
    ).toMatchObject([{ id: outreach.id }]);
  });
});

it("同事连发合并成一轮，在途时只在提交后补一轮；轮次用尽进入 exhausted 并推送 Owner", async () => {
  const deliveries: PushNotice[] = [];
  await withHub(
    true,
    async ({ createUser, query }) => {
      const [owner, target] = await Promise.all([
        createUser("merge-owner"),
        createUser("merge-target"),
      ]);
      await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "b".repeat(64) });
      // 同事收到的是普通私聊推送：开场白和 Agent 每条回复都推，自己发的不推。
      await target.registerPushDevice({ deviceId: "target-iphone", pushToken: "c".repeat(64) });
      const { socket: ownerModern } = await agentDmSocket(owner);
      const ownerLegacy = await owner.openSocket();
      await ownerLegacy.sync();
      let node = await registerScout(owner);

      const { outreach } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id, { maxTurns: 2 })),
        HubOutreachResult,
      );
      await node.close();
      await expect
        .poll(() => query("SELECT connection_id IS NULL FROM hub_nodes WHERE id = 'owner-node'"))
        .toBe("t");
      const say = (clientMsgId: string, text: string) =>
        target.request(`/api/hub/rooms/${outreach.roomId}/messages`, {
          clientMsgId,
          body: { text },
        });
      for (const [index, text] of ["在吗", "周五可以", "不过要等数据"].entries()) {
        expect((await say(`rapid-${index}`, text)).status).toBe(200);
      }
      // 同事的新消息也通知 Owner（刷新 updatedAt），Owner 端据此增量拉取记录而不是定时轮询。
      const noted = await ownerModern.next(
        "outreach.updated",
        (frame) => frame.outreach.updatedAt > outreach.updatedAt,
      );
      expect(noted.outreach).toMatchObject({ id: outreach.id, state: "active", usedTurns: 0 });
      expect(
        await query(
          `SELECT count(*) || ':' || max(trigger_seq) FROM hub_node_dispatches WHERE room_id = '${outreach.roomId}'`,
        ),
      ).toBe("1:4");

      node = await registerScout(owner);
      const first = await node.nextOf("input.dispatch");
      expect(first.message.clientMsgId).toBe("rapid-2");
      expect(first.contextMessages.map((message) => message.seq)).toEqual([1, 2, 3, 4]);
      expect(first.outreach?.phase).toBe("reply");

      // 回复在途时同事又发一条：先不排，提交后补一轮，且只补一轮。
      expect((await say("late", "对了还有图表")).status).toBe(200);
      expect(
        await query(
          `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${outreach.roomId}'`,
        ),
      ).toBe("1");
      commitScout(node, first, "reply-1", "好的，收到");
      await node.nextOf("msg.ack");
      const followUp = await node.nextOf("input.dispatch");
      expect(followUp.message.clientMsgId).toBe("late");
      expect(followUp.outreach).toMatchObject({ phase: "final", usedTurns: 1 });
      expect(
        await query(
          `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${outreach.roomId}' AND status IN ('queued', 'sent', 'acked')`,
        ),
      ).toBe("1");

      commitScout(node, followUp, "reply-2", "那就周五见");
      await node.nextOf("msg.ack");
      const exhausted = await ownerModern.next(
        "outreach.updated",
        (frame) => frame.outreach.state === "exhausted",
      );
      expect(exhausted.outreach).toMatchObject({ usedTurns: 2, endReason: "exhausted" });
      ownerLegacy.send({ type: "ping" });
      await ownerLegacy.next("pong");
      expect(ownerLegacy.frames.some((frame) => frame.type === "outreach.updated")).toBe(false);
      const ended = await say("after-end", "还有一件事");
      expect(ended.status).toBe(403);
      expect(await errorText(ended)).toContain("对话已结束");
    },
    {
      apnsSender: async (_target, notice) => {
        deliveries.push(notice);
      },
    },
  );
  expect(deliveries.map(({ kind, body }) => [kind, body]).toSorted()).toEqual(
    [
      ["completed", "已用完 2 轮对话"],
      ["message", "你好，我是代理，想问下报表进度"],
      ["message", "好的，收到"],
      ["message", "那就周五见"],
    ].toSorted(),
  );
});

it("Agent 声明达成目标或对方恶意即结束；房间跨外派复用，Owner 只读本次记录；同事拒收即静默结束", async () => {
  const deliveries: PushNotice[] = [];
  await withHub(
    true,
    async ({ createUser }) => {
      const [owner, target] = await Promise.all([
        createUser("goal-owner"),
        createUser("goal-target"),
      ]);
      await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "b".repeat(64) });
      const { socket: targetModern } = await agentDmSocket(target);
      const node = await registerScout(owner);

      const { outreach: first } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id)),
        HubOutreachResult,
      );
      await target.sendMessage(first.roomId, {
        clientMsgId: "t-1",
        body: { text: "可以交付" },
      });
      commitScout(node, await node.nextOf("input.dispatch"), "goal-reply", "太好了，谢谢！", {
        reason: "goal",
        summary: "对方确认周五交付",
      });
      await node.nextOf("msg.ack");
      const { outreach: done } = await expectJson(
        await owner.request(`/api/hub/outreaches/${first.id}`),
        HubOutreachResult,
      );
      expect(done).toMatchObject({
        state: "done",
        endReason: "goal",
        usedTurns: 1,
        summary: "对方确认周五交付",
      });
      const closed = await targetModern.next(
        "room.updated",
        (frame) => frame.room.id === first.roomId && frame.room.outreach?.open === false,
      );
      expect(JSON.stringify(closed)).not.toContain("对方确认周五交付");
      expect(JSON.stringify(closed)).not.toContain(GOAL);

      const { outreach: second } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id)),
        HubOutreachResult,
      );
      expect(second.roomId).toBe(first.roomId);
      expect(second.startSeq).toBe(4);
      await target.sendMessage(second.roomId, {
        clientMsgId: "t-2",
        body: { text: "别烦我" },
      });
      commitScout(node, await node.nextOf("input.dispatch"), "abuse-reply", "打扰了，再见", {
        reason: "abuse",
        summary: "对方拒绝沟通",
        flagged: "辱骂",
      });
      await node.nextOf("msg.ack");
      expect(
        (
          await expectJson(
            await owner.request(`/api/hub/outreaches/${second.id}`),
            HubOutreachResult,
          )
        ).outreach,
      ).toMatchObject({ state: "aborted", endReason: "abuse", flagged: "辱骂" });
      // 每次外派的记录各自独立：第一次只读到第二次开场白之前。
      expect(
        (
          await expectJson(
            await owner.request(`/api/hub/outreaches/${first.id}/messages`),
            HubOutreachMessagesResult,
          )
        ).messages.map((message) => message.seq),
      ).toEqual([1, 2, 3]);

      const { outreach: third } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id)),
        HubOutreachResult,
      );
      expect(
        await expectJson(
          await target.request("/api/hub/agents/scout/outreach-block", {}),
          HubOutreachBlockResult,
        ),
      ).toEqual({ agentId: "scout", blocked: true });
      expect(
        (
          await expectJson(
            await owner.request(`/api/hub/outreaches/${third.id}`),
            HubOutreachResult,
          )
        ).outreach,
      ).toMatchObject({ state: "terminated", endReason: "blocked" });
      expect(
        (
          await target.request(`/api/hub/rooms/${third.roomId}/messages`, {
            clientMsgId: "t-3",
            body: { text: "嗯？" },
          })
        ).status,
      ).toBe(403);
    },
    {
      apnsSender: async (_target, notice) => {
        deliveries.push(notice);
      },
    },
  );
  expect(deliveries.map(({ body }) => body)).toEqual([
    "已达成目标：对方确认周五交付",
    "对话已中止：对方拒绝沟通",
    "对方已不再接收该 Agent 的外派",
  ]);
});

it("最后一轮可带 exhausted 与结论收口；非最后一轮拒绝 exhausted；最后一轮达成目标仍为 done", async () => {
  const deliveries: PushNotice[] = [];
  await withHub(
    true,
    async ({ createUser }) => {
      const [owner, target] = await Promise.all([
        createUser("final-owner"),
        createUser("final-target"),
      ]);
      await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "b".repeat(64) });
      const node = await registerScout(owner);
      const read = async (id: string) =>
        (await expectJson(await owner.request(`/api/hub/outreaches/${id}`), HubOutreachResult))
          .outreach;

      const { outreach } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id, { maxTurns: 2 })),
        HubOutreachResult,
      );
      const say = (clientMsgId: string, text: string) =>
        target.sendMessage(outreach.roomId, { clientMsgId, body: { text } });
      await say("f-1", "在的");
      const first = await node.nextOf("input.dispatch");
      expect(first.outreach?.phase).toBe("reply");
      commitScout(node, first, "early-exhausted", "那先这样", {
        reason: "exhausted",
        summary: "不该在这一轮结束",
      });
      expect(await node.nextOf("error")).toMatchObject({ code: "invalid_request" });
      expect(await read(outreach.id)).toMatchObject({ state: "active", usedTurns: 0 });

      commitScout(node, first, "reply-1", "周五能交付吗？");
      await node.nextOf("msg.ack");
      await say("f-2", "还要看数据");
      const final = await node.nextOf("input.dispatch");
      expect(final.outreach?.phase).toBe("final");
      commitScout(node, final, "reply-2", "好的，我先转告，回头再确认", {
        reason: "exhausted",
        summary: "对方要等数据才能确认周五交付",
      });
      await node.nextOf("msg.ack");
      expect(await read(outreach.id)).toMatchObject({
        state: "exhausted",
        endReason: "exhausted",
        usedTurns: 2,
        summary: "对方要等数据才能确认周五交付",
      });

      const { outreach: second } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id, { maxTurns: 1 })),
        HubOutreachResult,
      );
      await say("f-3", "数据好了，周五可以");
      const only = await node.nextOf("input.dispatch");
      expect(only.outreach?.phase).toBe("final");
      commitScout(node, only, "reply-3", "太好了，谢谢！", {
        reason: "goal",
        summary: "周五可以交付",
      });
      await node.nextOf("msg.ack");
      expect(await read(second.id)).toMatchObject({
        state: "done",
        endReason: "goal",
        usedTurns: 1,
        summary: "周五可以交付",
      });
    },
    {
      apnsSender: async (_target, notice) => {
        deliveries.push(notice);
      },
    },
  );
  expect(deliveries.map(({ body }) => body)).toEqual([
    "已用完 2 轮对话：对方要等数据才能确认周五交付",
    "已达成目标：周五可以交付",
  ]);
});

it("Owner 终止：在线时作废在途回复并派告别，离线时立即结束；到期与告别超时由扫描收口", async () => {
  const deliveries: PushNotice[] = [];
  await withHub(
    true,
    async ({ createUser, query, sweepOutreaches }) => {
      const [owner, target, quiet] = await Promise.all([
        createUser("end-owner"),
        createUser("end-target"),
        createUser("end-quiet"),
      ]);
      await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "b".repeat(64) });
      let node = await registerScout(owner);
      const read = async (id: string) =>
        (await expectJson(await owner.request(`/api/hub/outreaches/${id}`), HubOutreachResult))
          .outreach;

      const { outreach: live } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id)),
        HubOutreachResult,
      );
      await target.sendMessage(live.roomId, { clientMsgId: "t-1", body: { text: "说吧" } });
      const inFlight = await node.nextOf("input.dispatch");
      const { outreach: closing } = await expectJson(
        await owner.request(`/api/hub/outreaches/${live.id}/terminate`, {}),
        HubOutreachResult,
      );
      expect(closing).toMatchObject({ state: "closing", endReason: "terminated" });
      const farewell = await node.nextOf("input.dispatch");
      expect(farewell.dispatchId).not.toBe(inFlight.dispatchId);
      expect(farewell.outreach).toMatchObject({ phase: "farewell", endReason: "terminated" });
      commitScout(node, inFlight, "stale", "迟到的回复");
      expect(await node.nextOf("error")).toMatchObject({ code: "forbidden" });
      commitScout(node, farewell, "bye", "先聊到这，回头再说", undefined, "对方已回应，待后续跟进");
      await node.nextOf("msg.ack");
      expect(await read(live.id)).toMatchObject({
        state: "terminated",
        usedTurns: 0,
        summary: "对方已回应，待后续跟进",
      });

      // 节点离线时没有人能说告别，立即结束。
      const { outreach: offline } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id)),
        HubOutreachResult,
      );
      await node.close();
      await expect
        .poll(() => query("SELECT connection_id IS NULL FROM hub_nodes WHERE id = 'owner-node'"))
        .toBe("t");
      expect(
        (
          await expectJson(
            await owner.request(`/api/hub/outreaches/${offline.id}/terminate`, {}),
            HubOutreachResult,
          )
        ).outreach,
      ).toMatchObject({ state: "terminated", endReason: "terminated" });
      node = await registerScout(owner);

      // 到期：同事回过话的进入告别，没回过的静默结束。
      const { outreach: replied } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id)),
        HubOutreachResult,
      );
      const { outreach: silent } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(quiet.user.id)),
        HubOutreachResult,
      );
      await target.sendMessage(replied.roomId, { clientMsgId: "t-2", body: { text: "我想想" } });
      await node.nextOf("input.dispatch");
      await query(
        "UPDATE hub_outreaches SET expires_at = now() - interval '1 second' WHERE state = 'active'",
      );
      await sweepOutreaches();
      expect(await read(replied.id)).toMatchObject({ state: "closing", endReason: "expired" });
      expect(await read(silent.id)).toMatchObject({ state: "expired", endReason: "expired" });
      expect((await node.nextOf("input.dispatch")).outreach).toMatchObject({
        phase: "farewell",
        endReason: "expired",
      });
      // 告别迟迟不来时强制结束。
      await query(
        `UPDATE hub_outreaches SET closing_at = now() - interval '6 minutes' WHERE id = '${replied.id}'`,
      );
      await sweepOutreaches();
      expect(await read(replied.id)).toMatchObject({ state: "expired" });
      expect(
        await query(
          `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${replied.roomId}' AND status IN ('queued', 'sent', 'acked')`,
        ),
      ).toBe("0");
    },
    {
      apnsSender: async (_target, notice) => {
        deliveries.push(notice);
      },
    },
  );
  // Owner 自己终止的不推送，到期的推送。
  expect(deliveries.map(({ body }) => body).toSorted()).toEqual(["对话已到期", "对话已到期"]);
});

it("同事发送附件透出给 Owner 并可下载；Owner 可动态调整目标/轮数/时长；同事可主动结束本次对话而不拉黑", async () => {
  const deliveries: PushNotice[] = [];
  await withHub(
    true,
    async ({ createUser }) => {
      const [owner, target] = await Promise.all([createUser("ux-owner"), createUser("ux-target")]);
      await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "b".repeat(64) });
      const { socket: ownerSocket } = await agentDmSocket(owner);
      const node = await registerScout(owner);

      const { outreach } = await expectJson(
        await owner.request("/api/hub/outreaches", createInput(target.user.id, { maxTurns: 5 })),
        HubOutreachResult,
      );

      // 1. 同事发送附件后，Owner 外派详情/列表与附件下载接口均可直接获取。
      const form = new FormData();
      form.set("message", JSON.stringify({ clientMsgId: "att-ppt-1", text: "PPT 发你了" }));
      form.append(
        "file",
        new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02])], {
          type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        }),
        "季度汇报.pptx",
      );
      const uploadRes = await target.postForm(
        `/api/hub/rooms/${outreach.roomId}/attachment-messages`,
        form,
      );
      expect(uploadRes.status).toBe(200);
      const afterAttachment = await ownerSocket.next(
        "outreach.updated",
        (frame) => (frame.outreach.attachments?.length ?? 0) > 0,
      );
      expect(afterAttachment.outreach.attachments).toHaveLength(1);
      const file = afterAttachment.outreach.attachments![0]!;
      expect(file.name).toBe("季度汇报.pptx");

      const dlRes = await owner.request(`/api/hub/rooms/${outreach.roomId}/attachments/${file.id}`);
      expect(dlRes.status).toBe(200);
      expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(
        new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]),
      );

      // 先跑完一轮使 usedTurns = 1，测试动态更新校验。
      commitScout(node, await node.nextOf("input.dispatch"), "ack-ppt", "收到 PPT 啦");
      await node.nextOf("msg.ack");

      // 2. Owner 可动态调整目标、轮数、剩余时长；轮数不能小于等于已聊轮数；同事不能调 update。
      expect(
        (
          await target.request(`/api/hub/outreaches/${outreach.id}/update`, {
            goal: "篡改目标",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await owner.request(`/api/hub/outreaches/${outreach.id}/update`, {
            maxTurns: 1,
          })
        ).status,
      ).toBe(400);
      const { outreach: updated } = await expectJson(
        await owner.request(`/api/hub/outreaches/${outreach.id}/update`, {
          goal: "确认 PPT 最新版与交付时间",
          maxTurns: 8,
          ttlMs: 45 * 60_000,
        }),
        HubOutreachResult,
      );
      expect(updated.goal).toBe("确认 PPT 最新版与交付时间");
      expect(updated.maxTurns).toBe(8);
      expect(updated.attachments?.map((item) => item.name)).toEqual(["季度汇报.pptx"]);

      // 3. 同事主动结束本次对话：只返回公开视图（绝不泄露 Owner 目标），通知 Owner，但不拉黑 Agent。
      expect((await owner.request(`/api/hub/outreaches/${outreach.id}/end`, {})).status).toBe(404);
      const { outreach: endedPublic } = await expectJson(
        await target.request(`/api/hub/outreaches/${outreach.id}/end`, {}),
        HubOutreachPublicResult,
      );
      expect(endedPublic.open).toBe(false);
      expect("goal" in endedPublic).toBe(false);
      expect("summary" in endedPublic).toBe(false);

      const endedFrame = await ownerSocket.next(
        "outreach.updated",
        (frame) => frame.outreach.endReason === "target_ended",
      );
      expect(endedFrame.outreach.state).toBe("terminated");
      expect(endedFrame.outreach.endReason).toBe("target_ended");

      // 同事仅结束本次对话、未拉黑 Agent，Owner 后续仍可发起新外派。
      const { outreach: second } = await expectJson(
        await owner.request(
          "/api/hub/outreaches",
          createInput(target.user.id, { maxTurns: 1, ttlMs: 10 * 60_000 }),
        ),
        HubOutreachResult,
      );
      expect(second.state).toBe("active");

      // 4. 在途 final 轮次期间 Owner 动态提高 maxTurns：提交过期 exhausted 不得回滚死锁，应继续保持 active。
      await target.sendMessage(second.roomId, {
        clientMsgId: "race-1",
        body: { text: "刚看到消息" },
      });
      const finalDispatch = await node.nextOf("input.dispatch");
      expect(finalDispatch.outreach?.phase).toBe("final");
      const { outreach: raised } = await expectJson(
        await owner.request(`/api/hub/outreaches/${second.id}/update`, { maxTurns: 3 }),
        HubOutreachResult,
      );
      expect(raised.maxTurns).toBe(3);
      commitScout(node, finalDispatch, "race-reply-1", "收到，咱们继续聊", {
        reason: "exhausted",
        summary: "旧的最后一轮收尾",
      });
      await node.nextOf("msg.ack");
      const { outreach: afterRace } = await expectJson(
        await owner.request(`/api/hub/outreaches/${second.id}`),
        HubOutreachResult,
      );
      expect(afterRace).toMatchObject({ state: "active", usedTurns: 1, maxTurns: 3 });

      // 后续同事消息仍能正常派发，不死锁。
      await target.sendMessage(second.roomId, {
        clientMsgId: "race-2",
        body: { text: "补充下周五时间" },
      });
      const nextDispatch = await node.nextOf("input.dispatch");
      expect(nextDispatch.outreach?.phase).toBe("reply");
    },
    {
      apnsSender: async (_target, notice) => {
        deliveries.push(notice);
      },
    },
  );
  expect(deliveries.some((notice) => notice.body === "对方已主动结束对话")).toBe(true);
});

it("跨 Owner 外派找他人 Agent：待对方 Owner 审批→批准后双边轮替→接收方透明围观脱敏 goal→一键终止撤权", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, peer] = await Promise.all([
      createUser("oa-owner", "吴桐"),
      createUser("oa-peer", "王磊"),
    ]);
    const ownerNode = await registerScout(owner, true);
    // 接收方节点故意不声明 outreachCapability，验证对方 Agent 走原生工作区沙箱不受 macOS 外派沙箱限制。
    const peerNode = await peer.registerNode({
      nodeId: "peer-node",
      name: "王磊电脑",
      relayCapabilities: { binary: false },
      agents: [{ id: "xiaoma", name: "小码" }],
    });

    // 未开放协同时拒绝发起。
    const denied = await owner.request("/api/hub/outreaches", {
      agentId: "scout",
      targetKind: "agent",
      targetAgentId: "xiaoma",
      goal: GOAL,
      openingText: "你好小码，想对齐一下审批接口字段",
      maxTurns: 5,
      ttlMs: 60 * 60_000,
    });
    expect(denied.status).toBe(403);

    // 通过正式协同开关接口开放协同后创建外派 → 初始为 pending_approval，接收方同步拿到带 outreach 元数据的审批单。
    await peer.enableCollaboration("xiaoma");

    const { outreach: created } = await expectJson(
      await owner.request("/api/hub/outreaches", {
        agentId: "scout",
        targetKind: "agent",
        targetAgentId: "xiaoma",
        goal: GOAL,
        openingText: "你好小码，想对齐一下审批接口字段",
        maxTurns: 5,
        ttlMs: 60 * 60_000,
      }),
      HubOutreachResult,
    );
    expect(created).toMatchObject({
      targetKind: "agent",
      targetUserId: peer.user.id,
      targetAgentId: "xiaoma",
      mode: "outreach",
      state: "pending_approval",
    });
    expect(created.approvalId).toBeTruthy();

    // 王磊同步拉取审批单（无需加入该 dm_agent 房），直接带出 outreach 摘要。
    const synced = await agentDmSocket(peer);
    const approval = synced.delta.approvals?.find((a) => a.id === created.approvalId);
    expect(approval).toMatchObject({
      status: "pending",
      agentId: "xiaoma",
      ownerUserId: peer.user.id,
      outreach: {
        id: created.id,
        mode: "outreach",
        maxTurns: 5,
        sourceAgentId: "scout",
        sourceAgentName: "小探",
        openingText: "你好小码，想对齐一下审批接口字段",
      },
    });

    // 王磊批准会话 → 外派转 active，小码收到 target_agent 派发且不泄露发起方机密 goal。
    await peer.decideApproval(created.roomId, created.approvalId!, "approved", "thread");

    const peerDispatch = await peerNode.nextOf("input.dispatch");
    expect(peerDispatch.agentId).toBe("xiaoma");
    expect(peerDispatch.triggerFromAgentOwner).toBe(false);
    expect(peerDispatch.outreach).toMatchObject({
      id: created.id,
      role: "target_agent",
      mode: "outreach",
      goal: "",
    });

    // 小码在沙箱内查完回复 → Hub 自动轮转派给发起方小探（带机密 goal）。
    peerNode.send({
      type: "msg.commit",
      dispatchId: peerDispatch.dispatchId,
      roomId: peerDispatch.message.roomId,
      agentId: "xiaoma",
      clientMsgId: "peer-reply-1",
      msgType: "text",
      body: { text: "查了 store.ts，直接复用 hub_agent_approvals 即可。" },
      requestAck: true,
    });
    await peerNode.nextOf("msg.ack");

    const sourceDispatch = await ownerNode.nextOf("input.dispatch");
    expect(sourceDispatch.agentId).toBe("scout");
    expect(sourceDispatch.outreach).toMatchObject({
      id: created.id,
      role: "source_agent",
      goal: GOAL,
    });

    // 王磊透明围观外派详情与对话，但看不到吴桐的机密 goal。
    const { outreach: peerView } = await expectJson(
      await peer.request(`/api/hub/outreaches/${created.id}`),
      HubOutreachResult,
    );
    expect(peerView.goal).toBe("");
    expect(peerView.state).toBe("active");
    const { messages: peerMessages } = await expectJson(
      await peer.request(`/api/hub/outreaches/${created.id}/messages`),
      HubOutreachMessagesResult,
    );
    expect(peerMessages.map((m) => m.seq)).toEqual([1, 2]);

    // 王磊一键终止并撤权 → 状态转 terminated(revoked)。
    const { outreach: revoked } = await expectJson(
      await peer.request(`/api/hub/outreaches/${created.id}/terminate`, {}),
      HubOutreachResult,
    );
    expect(revoked).toMatchObject({ state: "terminated", endReason: "revoked" });
  });
});

it("跨 Owner 单轮传话（mode=once）：发起方无需 macOS 外派沙箱，对方批准答复 1 轮即收口带回", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, peer] = await Promise.all([
      createUser("once-owner", "吴桐"),
      createUser("once-peer", "陈默"),
    ]);
    // 发起方节点不声明 outreachCapability，验证单轮 0 追问无需外派沙箱。
    await registerScout(owner, false);
    const peerNode = await peer.registerNode({
      nodeId: "ops-node",
      name: "陈默电脑",
      relayCapabilities: { binary: false },
      agents: [{ id: "ops", name: "运维助手", mentionable: true }],
    });
    await peer.enableCollaboration("ops");

    const { outreach: created } = await expectJson(
      await owner.request("/api/hub/outreaches", {
        agentId: "scout",
        targetKind: "agent",
        targetAgentId: "ops",
        mode: "once",
        goal: "问下昨晚 Redis 告警恢复了没",
        openingText: "请问昨晚线上 Redis 主从切换告警恢复了吗？",
        maxTurns: 1,
        ttlMs: 30 * 60_000,
      }),
      HubOutreachResult,
    );
    expect(created).toMatchObject({ mode: "once", maxTurns: 1, state: "pending_approval" });

    await peer.decideApproval(created.roomId, created.approvalId!, "approved", "once");

    const peerDispatch = await peerNode.nextOf("input.dispatch");
    expect(peerDispatch.outreach).toMatchObject({ mode: "once", role: "target_agent" });

    peerNode.send({
      type: "msg.commit",
      dispatchId: peerDispatch.dispatchId,
      roomId: peerDispatch.message.roomId,
      agentId: "ops",
      clientMsgId: "ops-once-reply",
      msgType: "text",
      body: { text: "昨晚 23:46 已自动恢复，当前连接池与延迟均正常。" },
      requestAck: true,
    });
    await peerNode.nextOf("msg.ack");

    const { outreach: done } = await expectJson(
      await owner.request(`/api/hub/outreaches/${created.id}`),
      HubOutreachResult,
    );
    expect(done).toMatchObject({
      state: "done",
      endReason: "goal",
      usedTurns: 1,
      summary: "昨晚 23:46 已自动恢复，当前连接池与延迟均正常。",
    });
    // 接收方 Owner 视角不暴露发起方私密 summary / goal。
    const { outreach: peerDone } = await expectJson(
      await peer.request(`/api/hub/outreaches/${created.id}`),
      HubOutreachResult,
    );
    expect(peerDone.goal).toBe("");
    expect(peerDone.summary).toBeNull();
  });
});

it("跨 Owner 外派安全不变量：禁止单边扩预算、关闭协同即停外派、拉黑拦截并清审批、dispatch.failed 收口、once 审批降级", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, peer] = await Promise.all([
      createUser("sec-owner", "发起方"),
      createUser("sec-peer", "接收方"),
    ]);
    const ownerNode = await registerScout(owner, true);
    const peerNode = await peer.registerNode({
      nodeId: "node-sec-peer",
      name: "Peer Mac",
      relayCapabilities: { binary: false },
      agents: [{ id: "beta", name: "Beta", mentionable: true }],
    });
    await peer.enableCollaboration("beta");

    // 1) 创建 3 轮 / 10 分钟外派，批准后禁止发起方单方面扩预算（轮数/时限）。
    const { outreach: o1 } = await expectJson(
      await owner.request("/api/hub/outreaches", {
        agentId: "scout",
        targetKind: "agent",
        targetAgentId: "beta",
        mode: "outreach",
        goal: "对齐方案",
        openingText: "方便聊 3 轮吗？",
        maxTurns: 3,
        ttlMs: 10 * 60_000,
      }),
      HubOutreachResult,
    );
    await peer.decideApproval(o1.roomId, o1.approvalId!, "approved", "thread");
    await peerNode.nextOf("input.dispatch");

    expect(
      (await owner.request(`/api/hub/outreaches/${o1.id}/update`, { maxTurns: 20 })).status,
    ).toBe(403);
    expect(
      (await owner.request(`/api/hub/outreaches/${o1.id}/update`, { ttlMs: 60 * 60_000 })).status,
    ).toBe(403);

    // 2) 关闭协同开关必须同步终止进行中的跨 Owner 外派。
    expect(
      (await peer.request("/api/hub/agents/beta/collaboration", { enabled: false })).status,
    ).toBe(200);
    const { outreach: o1After } = await expectJson(
      await owner.request(`/api/hub/outreaches/${o1.id}`),
      HubOutreachResult,
    );
    expect(o1After).toMatchObject({ state: "terminated", endReason: "revoked" });

    // 3) 重新开启协同后，测试 scope=once 批准多轮外派强制降级为 1 轮，且 dispatch.failed 立即收口不卡死。
    await peer.enableCollaboration("beta");
    const { outreach: o2 } = await expectJson(
      await owner.request("/api/hub/outreaches", {
        agentId: "scout",
        targetKind: "agent",
        targetAgentId: "beta",
        mode: "outreach",
        goal: "测试降级与失败收口",
        openingText: "问个问题",
        maxTurns: 10,
        ttlMs: 30 * 60_000,
      }),
      HubOutreachResult,
    );
    await peer.decideApproval(o2.roomId, o2.approvalId!, "approved", "once");
    const d2 = await peerNode.nextOf("input.dispatch");
    expect(d2.outreach).toMatchObject({ mode: "once", maxTurns: 1 });
    // 先消费创建（pending_approval）与批准（active）两次 outreach.changed，再等待 dispatch.failed 的收口通知。
    await ownerNode.nextOf("outreach.changed", (frame) => frame.outreachId === o2.id);
    await ownerNode.nextOf("outreach.changed", (frame) => frame.outreachId === o2.id);

    peerNode.send({
      type: "dispatch.failed",
      dispatchId: d2.dispatchId,
      roomId: d2.message.roomId,
      agentId: "beta",
      message: "模拟节点执行失败",
    });
    await ownerNode.nextOf("outreach.changed", (frame) => frame.outreachId === o2.id);
    const { outreach: o2Failed } = await expectJson(
      await owner.request(`/api/hub/outreaches/${o2.id}`),
      HubOutreachResult,
    );
    expect(o2Failed.state).toBe("aborted");

    // 4) 拉黑发起方 Agent 后，禁止再次向接收方名下 Agent 发起外派。
    expect((await peer.request("/api/hub/agents/scout/outreach-block", {})).status).toBe(200);
    expect(
      (
        await owner.request("/api/hub/outreaches", {
          agentId: "scout",
          targetKind: "agent",
          targetAgentId: "beta",
          mode: "once",
          goal: "尝试绕过拉黑",
          openingText: "还能发吗",
          maxTurns: 1,
          ttlMs: 30 * 60_000,
        })
      ).status,
    ).toBe(403);
  });
});
