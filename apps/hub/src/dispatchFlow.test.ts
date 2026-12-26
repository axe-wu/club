import type { HubNodeFrame, HubNodeServerFrame } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { withHub } from "./server.testFixture.ts";

const flowNodeOptions = {
  nodeId: "flow-node",
  name: "flow-node",
  memorySync: true,
  relayCapabilities: { binary: false },
  knownAgentIds: ["flow-agent"],
  agents: [{ id: "flow-agent", name: "流程 Agent" }],
} as const;

const register = {
  type: "node.register",
  ...flowNodeOptions,
  agents: [
    { id: "flow-agent", name: "流程 Agent", description: "", avatarUrl: null, mentionable: false },
  ],
} satisfies HubNodeFrame;

type Dispatch = Extract<HubNodeServerFrame, { type: "input.dispatch" }>;

it("群聊派发的此前消息不含 Agent 自己的回复并带发送者名称，回复后已读推进到不漏别人消息为止", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const alice = await createUser("flow-alice", "爱丽丝");
    const client = await alice.openSocket();
    await client.sync();
    const node = await alice.openNode();
    node.send(register);
    expect(await node.next()).toMatchObject({ type: "node.registered", reactionClear: true });
    const room = await alice.createGroup({
      name: "流程群",
      members: [{ actorKind: "agent", actorId: "flow-agent" }],
    });
    const say = async (clientMsgId: string, mention: boolean) => {
      client.send({
        type: "msg.send",
        roomId: room.id,
        clientMsgId,
        msgType: "text",
        body: { text: clientMsgId },
        mentions: mention ? [{ actorKind: "agent", actorId: "flow-agent" }] : [],
      });
      return (await client.next("msg.ack", (frame) => frame.clientMsgId === clientMsgId)).seq;
    };
    const nextDispatch = async () => {
      const frame = await node.next();
      expect(frame.type).toBe("input.dispatch");
      return frame as Dispatch;
    };
    const reply = async (dispatch: Dispatch) => {
      node.send({
        type: "msg.commit",
        roomId: room.id,
        agentId: "flow-agent",
        dispatchId: dispatch.dispatchId,
        clientMsgId: dispatch.dispatchId,
        msgType: "text",
        body: { text: `回复 ${dispatch.message.seq}` },
      });
      return (
        await client.next("msg.new", ({ message }) => message.clientMsgId === dispatch.dispatchId)
      ).message.seq;
    };
    const lastRead = () =>
      query(
        `SELECT last_read_seq FROM hub_room_members WHERE room_id = '${room.id}' AND actor_kind = 'agent'`,
      );

    const s1 = await say("m1", true);
    const d1 = await nextDispatch();
    expect(d1.contextMessages.map(({ seq }) => seq)).toEqual([s1]);
    expect(d1.contextSenderNames).toEqual({ [alice.user.id]: "爱丽丝" });
    const r1 = await reply(d1);
    // 触发后没有别人发言：已读直接推进到回复本身。
    expect(await lastRead()).toBe(String(r1));

    const s3 = await say("m3", false);
    const s4 = await say("m4", true);
    const d2 = await nextDispatch();
    expect(d2.contextMessages.map(({ seq }) => seq)).toEqual([s3, s4]);
    // 回复期间别人插话：已读停在插话前，下一轮补上插话但不含自己的回复。
    const s5 = await say("m5", false);
    const r2 = await reply(d2);
    expect(r2).toBeGreaterThan(s5);
    expect(await lastRead()).toBe(String(s5 - 1));
    const s7 = await say("m7", true);
    const d3 = await nextDispatch();
    expect(d3.contextMessages.map(({ seq }) => seq)).toEqual([s5, s7]);

    // 同一连接重新注册（续发配对链接）：只回 node.registered，不重放已发派发、不重读 Owner 记忆。
    node.send(register);
    node.send({
      type: "stream.delta",
      roomId: "none",
      agentId: "flow-agent",
      runId: "fence",
      delta: "",
    });
    const refreshed = await node.next();
    expect(refreshed).toMatchObject({ type: "node.registered" });
    expect(refreshed).not.toHaveProperty("ownerMemory");
    expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
    expect(
      await query(`SELECT status FROM hub_node_dispatches WHERE id = '${d3.dispatchId}'`),
    ).toBe("sent");

    // 新连接照常补齐 Owner 记忆并重放未完成的派发。
    const again = await alice.openNode();
    again.send(register);
    expect(await again.next()).toMatchObject({ type: "node.registered", ownerMemory: {} });
    expect(await again.next()).toMatchObject({
      type: "input.dispatch",
      dispatchId: d3.dispatchId,
    });

    // 续跑回复已在本房间会话里，不再带上；Agent 从别的会话（如私聊里用工具）发来的消息照常带上。
    const commitOutside = async (clientMsgId: string) => {
      again.send({
        type: "msg.commit",
        roomId: room.id,
        agentId: "flow-agent",
        clientMsgId,
        msgType: "text",
        body: { text: clientMsgId },
      });
      return (await client.next("msg.new", ({ message }) => message.clientMsgId === clientMsgId))
        .message.seq;
    };
    await commitOutside("cont_run");
    const fromDm = await commitOutside("from-dm");
    again.send({
      type: "msg.commit",
      roomId: room.id,
      agentId: "flow-agent",
      dispatchId: d3.dispatchId,
      clientMsgId: d3.dispatchId,
      msgType: "text",
      body: { text: "回复 d3" },
    });
    await client.next("msg.new", ({ message }) => message.clientMsgId === d3.dispatchId);
    // 回复前有来自别的会话的消息：已读停在它之前。
    expect(await lastRead()).toBe(String(fromDm - 1));
    const s9 = await say("m9", true);
    const d4 = await again.next();
    expect(d4).toMatchObject({ type: "input.dispatch" });
    expect((d4 as Dispatch).contextMessages.map(({ seq }) => seq)).toEqual([fromDm, s9]);
    expect((d4 as Dispatch).contextSenderNames).toEqual({
      [alice.user.id]: "爱丽丝",
      "flow-agent": "流程 Agent",
    });
    // An explicit public message can be submitted twice across a reconnect, then close
    // the dispatch using the same public message if the model has no separate final reply.
    const clientMsgId = `send_${"a".repeat(64)}_${"b".repeat(43)}`;
    const explicit = {
      type: "msg.commit",
      roomId: room.id,
      agentId: "flow-agent",
      clientMsgId,
      msgType: "text",
      replyToSeq: s9,
      body: { text: "建单前公开消息" },
      requestAck: true,
    } satisfies HubNodeFrame;
    again.send(explicit);
    await again.nextOf("msg.ack");
    await client.next("msg.new", ({ message }) => message.clientMsgId === clientMsgId);
    const reconnected = await alice.registerNode(flowNodeOptions);
    await reconnected.nextOf(
      "input.dispatch",
      ({ dispatchId }) => dispatchId === (d4 as Dispatch).dispatchId,
    );
    reconnected.send(explicit);
    await reconnected.nextOf("msg.ack");
    reconnected.send({ ...explicit, dispatchId: (d4 as Dispatch).dispatchId });
    await reconnected.nextOf("msg.ack");
    expect(
      await query(
        `SELECT status FROM hub_node_dispatches WHERE id = '${(d4 as Dispatch).dispatchId}'`,
      ),
    ).toBe("done");
    expect(
      await query(`SELECT count(*) FROM hub_messages WHERE client_msg_id = '${clientMsgId}'`),
    ).toBe("1");
  });
});

it("节点一帧撤 👀 加 👌；任务房派发带来源消息，节点据此不再切换来源表情", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const alice = await createUser("react-alice");
    const client = await alice.openSocket();
    await client.sync();
    const node = await alice.registerNode(flowNodeOptions);
    const room = await alice.createGroup({
      name: "表情群",
      members: [{ actorKind: "agent", actorId: "flow-agent" }],
    });
    client.send({
      type: "msg.send",
      roomId: room.id,
      clientMsgId: "src",
      msgType: "text",
      body: { text: "@流程 Agent 看下" },
      mentions: [{ actorKind: "agent", actorId: "flow-agent" }],
    });
    const { seq } = await client.next("msg.ack");
    const sourceDispatch = await node.nextOf("input.dispatch");
    const toggle = (emoji: string, active: boolean, clear?: string) =>
      node.send({
        type: "reaction.toggle",
        roomId: room.id,
        agentId: "flow-agent",
        messageSeq: seq,
        emoji,
        active,
        ...(clear ? { clear } : {}),
      });
    toggle("👀", true);
    expect(
      (await client.next("reaction.updated", ({ reaction }) => reaction.emoji === "👀")).reaction,
    ).toMatchObject({ active: true });
    toggle("👌", true, "👀");
    expect(
      (await client.next("reaction.updated", ({ reaction }) => reaction.emoji === "👀")).reaction,
    ).toMatchObject({ active: false });
    expect(
      (await client.next("reaction.updated", ({ reaction }) => reaction.emoji === "👌")).reaction,
    ).toMatchObject({ active: true });
    expect(
      await query(
        `SELECT string_agg(emoji, ',') FROM hub_message_reactions WHERE room_id = '${room.id}'`,
      ),
    ).toBe("👌");

    const task = await alice.createTask({
      parentRoomId: room.id,
      assigneeAgentId: "flow-agent",
      name: "来源任务",
      sourceSeq: seq,
    });
    expect(await node.next()).toMatchObject({
      type: "input.dispatch",
      message: { roomId: task.id },
      taskSource: { roomId: room.id, seq },
    });
    node.send({
      type: "msg.commit",
      roomId: room.id,
      agentId: "flow-agent",
      dispatchId: sourceDispatch.dispatchId,
      absorbedDispatchIds: [],
      clientMsgId: "run_task_created",
      msgType: "text",
      body: { text: "已开始任务" },
      requestAck: true,
    });
    await node.nextOf("msg.ack");
    expect(
      await query(
        `SELECT emoji FROM hub_message_reactions WHERE room_id = '${room.id}' AND message_seq = ${seq}`,
      ),
    ).toBe("👀");
  });
});

it("新成员仅收到加入后的任务，实时推送与全量同步一致", async () => {
  await withHub(true, async ({ createUser }) => {
    const alice = await createUser("member-alice");
    const bob = await createUser("member-bob");
    await alice.registerNode(flowNodeOptions);
    const room = await alice.createGroup({
      name: "加人群",
      members: [{ actorKind: "agent", actorId: "flow-agent" }],
    });
    const task = (name: string) =>
      alice.createTask({ parentRoomId: room.id, assigneeAgentId: "flow-agent", name });
    const open = await task("进行中");
    const ended = await task("已结束");
    await alice.setTaskStatus(ended.id, "done");
    const bobSocket = await bob.openSocket();
    const initial = await bobSocket.sync();
    expect(initial.rooms).toEqual([]);
    await alice.addMember(room.id, "user", bob.user.id);
    expect((await bobSocket.next("room.joined")).room.id).toBe(room.id);
    const later = await task("入群后");
    expect((await bobSocket.next("room.joined")).room.id).toBe(later.id);
    const full = await bobSocket.sync();
    expect(full.rooms.map(({ id }) => id).toSorted()).toEqual([room.id, later.id].toSorted());
    expect(full.messages.some((m) => m.roomId === open.id || m.roomId === ended.id)).toBe(false);
  });
});

it("主责节点以 Owner 真人身份同步发言，重连重送幂等，并按任务权限只派发被点名的其他 Agent", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const owner = await createUser("owner-sync");
    const peer = await createUser("owner-sync-peer");
    const client = await peer.openSocket();
    await client.sync();
    const profileOptions = {
      ...flowNodeOptions,
      agents: [...flowNodeOptions.agents, { id: "other-agent", name: "流程 Agent" }],
    };
    const node = await owner.registerNode(profileOptions);
    const parent = await owner.createGroup({
      name: "验收群",
      members: [
        { actorKind: "agent", actorId: "flow-agent" },
        { actorKind: "user", actorId: peer.user.id },
      ],
    });
    const room = await owner.createTask({
      name: "验收任务",
      parentRoomId: parent.id,
      assigneeAgentId: "flow-agent",
    });
    await node.nextOf("input.dispatch");
    const commit = {
      type: "owner.msg.commit",
      roomId: room.id,
      agentId: "flow-agent",
      clientMsgId: "owner_start",
      body: { text: "本机启动任务" },
    } satisfies HubNodeFrame;
    node.send(commit);
    await node.nextOf("msg.ack", (frame) => frame.clientMsgId === commit.clientMsgId);
    const broadcast = await client.next(
      "msg.new",
      ({ message }) => message.clientMsgId === commit.clientMsgId,
    );
    expect(broadcast.message).toMatchObject({ senderKind: "user", senderId: owner.user.id });

    const again = await owner.registerNode(profileOptions);
    await again.nextOf("input.dispatch");
    again.send(commit);
    await again.nextOf("msg.ack", (frame) => frame.clientMsgId === commit.clientMsgId);
    again.send({
      ...commit,
      clientMsgId: "owner_steer",
      body: { text: "@协办 请核对" },
      mentions: [
        { actorKind: "agent", actorId: "flow-agent" },
        { actorKind: "agent", actorId: "other-agent" },
      ],
    });
    await again.nextOf("msg.ack", (frame) => frame.clientMsgId === "owner_steer");
    const dispatch = await again.nextOf("input.dispatch");
    expect(dispatch.agentId).toBe("other-agent");
    const followUp = await client.next(
      "msg.new",
      ({ message }) => message.clientMsgId === "owner_steer",
    );
    expect(followUp.message.senderId).toBe(owner.user.id);
    expect(
      await query(`SELECT count(*) FROM hub_messages WHERE client_msg_id = 'owner_start'`),
    ).toBe("1");
    expect(
      await query(
        `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${room.id}' AND agent_id = 'flow-agent'`,
      ),
    ).toBe("1");
    again.send({ ...commit, clientMsgId: "owner_wrong", agentId: "other-agent" });
    expect(await again.nextOf("error")).toMatchObject({
      code: "forbidden",
      requestId: "owner_wrong",
    });
  });
});

it("合并回复在同一事务结清三个派发和表情，非法归属回滚且重放只留一条回复", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const owner = await createUser("steer-owner");
    const client = await owner.openSocket();
    await client.sync();
    const node = await owner.registerNode(flowNodeOptions);
    const room = await owner.createGroup({
      name: "验收群",
      members: [{ actorKind: "agent", actorId: "flow-agent" }],
    });
    const dispatches = [];
    for (let i = 0; i < 3; i++) {
      client.send({
        type: "msg.send",
        roomId: room.id,
        clientMsgId: `steer-${i}`,
        msgType: "text",
        body: { text: `追问 ${i}` },
        mentions: [{ actorKind: "agent", actorId: "flow-agent" }],
      });
      const dispatch = await node.nextOf("input.dispatch");
      dispatches.push(dispatch);
      node.send({
        type: "reaction.toggle",
        roomId: room.id,
        agentId: "flow-agent",
        messageSeq: dispatch.message.seq,
        emoji: "👀",
        active: true,
      });
      await client.next(
        "reaction.updated",
        ({ reaction }) => reaction.messageSeq === dispatch.message.seq,
      );
    }
    const [first, ...absorbed] = dispatches;
    const commit = {
      type: "msg.commit",
      roomId: room.id,
      agentId: "flow-agent",
      dispatchId: first!.dispatchId,
      clientMsgId: first!.dispatchId,
      absorbedDispatchIds: absorbed.map(({ dispatchId }) => dispatchId),
      body: { text: "合并回复" },
      replyToSeq: first!.message.seq,
      msgType: "text",
      requestAck: true,
    } satisfies HubNodeFrame;
    node.send({
      ...commit,
      absorbedDispatchIds: [...commit.absorbedDispatchIds, "other-room-dispatch"],
    });
    expect(await node.nextOf("error")).toMatchObject({ code: "forbidden" });
    expect(await query(`SELECT count(*) FROM hub_node_dispatches WHERE status = 'done'`)).toBe("0");
    const reconnected = await owner.registerNode(flowNodeOptions);
    for (const { dispatchId } of dispatches) {
      await reconnected.nextOf("input.dispatch", (frame) => frame.dispatchId === dispatchId);
    }
    for (let retry = 0; retry < 2; retry++) {
      reconnected.send(commit);
      await reconnected.nextOf("msg.ack", (frame) => frame.clientMsgId === commit.clientMsgId);
    }
    expect(await query(`SELECT count(*) FROM hub_node_dispatches WHERE status = 'done'`)).toBe("3");
    expect(await query(`SELECT count(*) FROM hub_message_reactions WHERE emoji = '👀'`)).toBe("0");
    expect(
      await query(
        `SELECT count(*) FROM hub_messages WHERE client_msg_id = '${commit.clientMsgId}'`,
      ),
    ).toBe("1");
  });
});

it("合并回复的主派发不是流式阶段公开消息挂的那条时，收尾仍结清主派发", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const owner = await createUser("primary-owner");
    const client = await owner.openSocket();
    await client.sync();
    const node = await owner.registerNode(flowNodeOptions);
    const room = await owner.createGroup({
      name: "主派发群",
      members: [{ actorKind: "agent", actorId: "flow-agent" }],
    });
    const dispatches: Dispatch[] = [];
    for (let i = 0; i < 2; i++) {
      client.send({
        type: "msg.send",
        roomId: room.id,
        clientMsgId: `primary-${i}`,
        msgType: "text",
        body: { text: `请求 ${i}` },
        mentions: [{ actorKind: "agent", actorId: "flow-agent" }],
      });
      dispatches.push(await node.nextOf("input.dispatch"));
    }
    const [first, second] = dispatches as [Dispatch, Dispatch];
    // 流式阶段公开消息挂在第一条派发下；第一条并入失败后，第二条成为主派发。
    const clientMsgId = `send_${"c".repeat(64)}_${"d".repeat(43)}`;
    const explicit = {
      type: "msg.commit",
      roomId: room.id,
      agentId: "flow-agent",
      clientMsgId,
      msgType: "text",
      replyToSeq: first.message.seq,
      body: { text: "流式阶段公开消息" },
      requestAck: true,
    } satisfies HubNodeFrame;
    node.send(explicit);
    await node.nextOf("msg.ack");
    node.send({
      type: "dispatch.failed",
      agentId: "flow-agent",
      roomId: room.id,
      dispatchId: first.dispatchId,
      message: "Agent 未收到这条补充",
    });
    node.send({
      ...explicit,
      dispatchId: second.dispatchId,
      absorbedDispatchIds: [],
      replyToSeq: second.message.seq,
    });
    await node.nextOf("msg.ack");
    expect(
      await query(`SELECT status FROM hub_node_dispatches WHERE id = '${second.dispatchId}'`),
    ).toBe("done");
  });
});
