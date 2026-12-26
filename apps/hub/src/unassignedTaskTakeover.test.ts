import { HubRoomMessagesResult, HubRoomResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { expectJson, withHub } from "./server.testFixture.ts";

it("负责 Agent 退群后群任务自动转无主、保留过程记录、中止失效派发，群内任意成员可指派自有 Agent 接管并同步权限", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const [alice, bob, carol, outsider] = await Promise.all([
      createUser("takeover-alice"),
      createUser("takeover-bob"),
      createUser("takeover-carol"),
      createUser("takeover-outsider"),
    ]);
    const aliceSocket = await alice.openSocket();
    const carolSocket = await carol.openSocket();
    const bobNode = await bob.registerNode({
      nodeId: "takeover-bob-node",
      name: "Bob Mac",
      knownAgentIds: ["bob-agent"],
      agents: [{ id: "bob-agent", name: "小B" }],
    });
    const carolNode = await carol.registerNode({
      nodeId: "takeover-carol-node",
      name: "Carol Mac",
      knownAgentIds: ["carol-agent", "carol-outside-agent"],
      agents: [
        { id: "carol-agent", name: "小C" },
        { id: "carol-outside-agent", name: "群外小C" },
      ],
    });

    // 建群：Alice（群主）、Bob、Carol，再由各自 Owner 把 bob-agent、carol-agent 加入群聊。
    const group = await alice.createGroup({
      name: "无主接管测试群",
      members: [
        { actorKind: "user", actorId: bob.user.id },
        { actorKind: "user", actorId: carol.user.id },
      ],
    });
    await bob.addMember(group.id, "agent", "bob-agent");
    await carol.addMember(group.id, "agent", "carol-agent");
    await Promise.all([aliceSocket.sync(), carolSocket.sync()]);

    // Bob 开启协同并创建群任务（或 Bob 自己建任务归属 Alice 发起）。这里由 Bob 建任务、Alice 为发起人通过群消息转任务。
    await bob.enableCollaboration("bob-agent");
    aliceSocket.send({
      type: "msg.send",
      roomId: group.id,
      clientMsgId: "group-src-1",
      msgType: "text",
      body: { text: "请整理季度复盘材料" },
    });
    const srcMsg = (await aliceSocket.next("msg.new", ({ message }) => message.roomId === group.id))
      .message;

    // Alice 建群任务指派 bob-agent（先通过 Bob 审批或直接 Bob 创建群任务后写入过程记录）。
    const task = await bob.createTask({
      parentRoomId: group.id,
      sourceSeq: srcMsg.seq,
      name: "季度复盘材料",
      assigneeAgentId: "bob-agent",
      body: "先拉取近三月数据并整理初稿",
      requestId: "takeover-task-1",
    });
    const firstDispatch = await bobNode.nextOf("input.dispatch");

    // bob-agent 提交一条阶段性过程记录，之后 Bob 再追问一条排队中的派发。
    bobNode.send({
      type: "msg.commit",
      agentId: "bob-agent",
      roomId: task.id,
      dispatchId: firstDispatch.dispatchId,
      clientMsgId: "bob-progress-1",
      msgType: "text",
      body: { text: "已完成数据拉取，初稿整理进度 50%" },
    });
    await aliceSocket.next(
      "msg.new",
      ({ message }) => message.roomId === task.id && message.clientMsgId === "bob-progress-1",
    );

    // 造一条仍在排队中的派发给 bob-agent（模拟断线或未处理）。
    await query(
      `INSERT INTO hub_node_dispatches (id, node_id, agent_id, room_id, trigger_seq, status)
       VALUES ('stale-dispatch-1', 'takeover-bob-node', 'bob-agent', '${task.id}', 1, 'queued')
       ON CONFLICT DO NOTHING`,
    );

    // 1) 将 bob-agent 移出群聊：任务自动转无主、保留过程记录、中止失效派发、撤回父群 👀。
    expect((await alice.del(`/api/hub/rooms/${group.id}/members/agent/bob-agent`)).status).toBe(
      200,
    );

    const unassignedFrame = await carolSocket.next(
      "room.updated",
      ({ room }) => room.id === task.id && room.assigneeAgentId === null,
    );
    expect(unassignedFrame.room.taskStatus).toBe("open");
    expect(unassignedFrame.room.assigneeAgentId).toBeNull();

    // 校验失效派发已中止为 failed。
    expect(
      await query(
        `SELECT COUNT(*) FROM hub_node_dispatches
         WHERE room_id = '${task.id}' AND agent_id = 'bob-agent' AND status IN ('queued', 'sent', 'acked')`,
      ),
    ).toBe("0");

    // 校验父群来源消息上旧 Agent 的 👀 已撤回且没有生成 task_card 回告卡。
    expect(
      await query(
        `SELECT COUNT(*) FROM hub_message_reactions
         WHERE room_id = '${group.id}' AND message_seq = ${srcMsg.seq} AND actor_id = 'bob-agent' AND emoji = '👀'`,
      ),
    ).toBe("0");
    expect(
      await query(
        `SELECT COUNT(*) FROM hub_messages
         WHERE room_id = '${group.id}' AND msg_type = 'task_card'`,
      ),
    ).toBe("0");

    // 校验任务历史过程记录完整保留，且追加了系统转无主提示。
    const history = await expectJson(
      await carol.request(`/api/hub/rooms/${task.id}/messages?before=100&limit=20`),
      HubRoomMessagesResult,
    );
    expect(history.messages.some((m) => m.clientMsgId === "bob-progress-1")).toBe(true);
    expect(
      history.messages.some(
        (m) =>
          m.senderKind === "system" &&
          typeof m.body === "object" &&
          m.body !== null &&
          "systemKind" in m.body &&
          m.body.systemKind === "task_unassigned",
      ),
    ).toBe(true);

    // 无主任务不可直接验收 done（返回 409 conflict）。
    expect(
      (
        await bob.request(`/api/hub/rooms/${task.id}/status`, {
          taskStatus: "done",
          expectedStatus: "open",
        })
      ).status,
    ).toBe(409);

    // 2) 接管权限校验：非群成员 / 未入群 Agent / 非自有 Agent 均被拒绝。
    expect(
      (await outsider.request(`/api/hub/rooms/${task.id}/takeover`, { agentId: "carol-agent" }))
        .status,
    ).toBe(403);
    expect(
      (
        await carol.request(`/api/hub/rooms/${task.id}/takeover`, {
          agentId: "carol-outside-agent",
        })
      ).status,
    ).toBe(403);
    expect(
      (await alice.request(`/api/hub/rooms/${task.id}/takeover`, { agentId: "carol-agent" }))
        .status,
    ).toBe(403);

    // 入群晚于任务创建（退群再入群）的成员看不到该任务，凭 roomId 也不能接管。
    const carolMembership = `room_id = '${group.id}' AND actor_kind = 'user' AND actor_id = '${carol.user.id}'`;
    const savedMembership = await query(
      `SELECT joined_at::text || '|' || visible_from_seq FROM hub_room_members WHERE ${carolMembership}`,
    );
    await query(
      `UPDATE hub_room_members SET joined_at = clock_timestamp(),
         visible_from_seq = (SELECT last_seq + 1 FROM hub_rooms WHERE id = '${group.id}')
       WHERE ${carolMembership}`,
    );
    expect(
      (await carol.request(`/api/hub/rooms/${task.id}/takeover`, { agentId: "carol-agent" }))
        .status,
    ).toBe(404);
    const [savedJoinedAt, savedVisibleFrom] = savedMembership.split("|");
    await query(
      `UPDATE hub_room_members SET joined_at = '${savedJoinedAt}'::timestamptz,
         visible_from_seq = ${savedVisibleFrom} WHERE ${carolMembership}`,
    );

    // 3) Carol 指派自己的群内 Agent 接管该无主任务（同时测试并发竞态第二个返回 409）。
    const [takeover1, takeover2] = await Promise.all([
      carol.request(`/api/hub/rooms/${task.id}/takeover`, {
        agentId: "carol-agent",
        text: "小C 接手后半段汇总",
      }),
      carol.request(`/api/hub/rooms/${task.id}/takeover`, {
        agentId: "carol-agent",
      }),
    ]);
    const statuses = [takeover1.status, takeover2.status].toSorted((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winnerResponse = takeover1.status === 200 ? takeover1 : takeover2;
    const { room: takenRoom } = await expectJson(winnerResponse, HubRoomResult);
    expect(takenRoom.assigneeAgentId).toBe("carol-agent");
    expect(takenRoom.taskStatus).toBe("open");

    // 新负责 Agent 立即收到包含已有过程记录上下文的派发。
    const carolDispatch = await carolNode.nextOf("input.dispatch");
    expect(carolDispatch.agentId).toBe("carol-agent");
    expect(carolDispatch.assigneeAgentId).toBe("carol-agent");
    expect(carolDispatch.contextMessages.some((m) => m.clientMsgId === "bob-progress-1")).toBe(
      true,
    );

    // 父群来源消息重新贴上新负责 Agent 的 👀。
    expect(
      await query(
        `SELECT COUNT(*) FROM hub_message_reactions
         WHERE room_id = '${group.id}' AND message_seq = ${srcMsg.seq} AND actor_id = 'carol-agent' AND emoji = '👀'`,
      ),
    ).toBe("1");

    // Carol 获得负责方 Owner 权限（可发言且可验收完成）；原发起人 Bob 仍可追问且直接派给 carol-agent（免重复审批）。
    await carol.sendMessage(task.id, { clientMsgId: "carol-followup", body: { text: "补充口径" } });
    const doneRes = await carol.request(`/api/hub/rooms/${task.id}/status`, {
      taskStatus: "done",
      expectedStatus: "open",
    });
    expect(doneRes.status).toBe(200);
    expect((await expectJson(doneRes, HubRoomResult)).room.taskStatus).toBe("done");
  });
});

it("负责 Agent 被本机删除（knownAgentIds 移除）时进行中群任务转无主，已完成任务保持原归属不变", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const owner = await createUser("remove-owner");
    const ownerSocket = await owner.openSocket();
    const node = await owner.registerNode({
      nodeId: "remove-node",
      name: "Owner Mac",
      knownAgentIds: ["remove-agent", "keep-agent"],
      agents: [
        { id: "remove-agent", name: "待删除助手" },
        { id: "keep-agent", name: "保留助手" },
      ],
    });

    const group = await owner.createGroup({
      name: "删除 Agent 群",
      members: [
        { actorKind: "agent", actorId: "remove-agent" },
        { actorKind: "agent", actorId: "keep-agent" },
      ],
    });
    await ownerSocket.sync();

    const openTask = await owner.createTask({
      parentRoomId: group.id,
      name: "进行中任务",
      assigneeAgentId: "remove-agent",
      body: "继续跑",
      requestId: "remove-open-task",
    });
    const doneTask = await owner.createTask({
      parentRoomId: group.id,
      name: "已完成任务",
      assigneeAgentId: "remove-agent",
      body: "马上完结",
      requestId: "remove-done-task",
    });
    await owner.setTaskStatus(doneTask.id, "done");

    // 节点重新注册，knownAgentIds 不再包含 remove-agent（表示被 Owner 删除）。
    node.send({
      type: "node.register",
      nodeId: "remove-node",
      name: "Owner Mac",
      knownAgentIds: ["keep-agent"],
      agents: [
        {
          id: "keep-agent",
          name: "保留助手",
          description: "",
          avatarUrl: null,
          mentionable: false,
        },
      ],
    });

    const updated = await ownerSocket.next(
      "room.updated",
      ({ room }) => room.id === openTask.id && room.assigneeAgentId === null,
    );
    expect(updated.room.taskStatus).toBe("open");
    expect(updated.room.assigneeAgentId).toBeNull();

    // 已完成任务仍保留原 assignee_agent_id 历史记录。
    expect(await query(`SELECT assignee_agent_id FROM hub_rooms WHERE id = '${doneTask.id}'`)).toBe(
      "remove-agent",
    );
  });
});

it("成员退群只为其真正继承过的群任务写移除记录，入群前建的任务不下发 removedRoomIds", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const [owner, early, late] = await Promise.all([
      createUser("revoke-owner"),
      createUser("revoke-early"),
      createUser("revoke-late"),
    ]);
    const group = await owner.createGroup({
      name: "移除记录测试群",
      members: [{ actorKind: "user", actorId: early.user.id }],
    });
    await query(
      `INSERT INTO hub_rooms (id, kind, visibility, name, owner_user_id, parent_room_id, task_status)
       VALUES ('revoke-task', 'task', 'private', '入群前的任务', '${owner.user.id}', '${group.id}', 'open')`,
    );
    await owner.addMember(group.id, "user", late.user.id);

    for (const member of [early, late]) {
      expect(
        (await member.del(`/api/hub/rooms/${group.id}/members/user/${member.user.id}`)).status,
      ).toBe(200);
    }
    const removalFor = (userId: string) =>
      query(
        `SELECT COUNT(*) FROM hub_room_member_removals
         WHERE room_id = 'revoke-task' AND actor_kind = 'user' AND actor_id = '${userId}'`,
      );
    expect(await removalFor(early.user.id)).toBe("1");
    expect(await removalFor(late.user.id)).toBe("0");
  });
});
