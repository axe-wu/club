import {
  HubAddMemberResult,
  HubAgent,
  HubAgentListResult,
  HubRoomDirectoryResult,
  HubRoomResult,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { expectJson, withHub } from "./server.testFixture.ts";

it("Agent 协同开关默认关闭：他人申请直接拒绝且不打扰 Owner；开启后待审批；关闭时拒绝待处理申请；只有 Owner 能设置", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, requester] = await Promise.all([
      createUser("collab-owner"),
      createUser("collab-requester"),
    ]);
    const requesterSocket = await requester.openSocket();
    const node = await owner.registerNode({
      nodeId: "collab-node",
      name: "Owner 电脑",
      // 旧版节点恒报 mentionable: true，Hub 不再采用。
      agents: [{ id: "collab-agent", name: "小码", mentionable: true }],
    });
    const room = await owner.createGroup({
      name: "协同群",
      visibility: "public",
      members: [
        { actorKind: "agent", actorId: "collab-agent" },
        { actorKind: "user", actorId: requester.user.id },
      ],
    });
    await requesterSocket.sync();
    const ask = (clientMsgId: string) =>
      requesterSocket.send({
        type: "msg.send",
        roomId: room.id,
        clientMsgId,
        msgType: "text",
        body: { text: "@小码 帮我看看" },
        mentions: [{ actorKind: "agent", actorId: "collab-agent" }],
      });

    ask("closed-1");
    expect((await requesterSocket.next("approval.updated")).approval.status).toBe("rejected");

    // 只有 Owner 能改开关。
    expect(
      (await requester.request("/api/hub/agents/collab-agent/collaboration", { enabled: true }))
        .status,
    ).toBe(403);
    const opened = await expectJson(
      await owner.request("/api/hub/agents/collab-agent/collaboration", { enabled: true }),
      HubAgent,
    );
    expect(opened.mentionable).toBe(true);
    ask("open-1");
    const pending = (await requesterSocket.next("approval.updated")).approval;
    expect(pending.status).toBe("pending");

    // 节点重连仍报 mentionable: true，不改变 Owner 的设置；关闭后待处理申请一并拒绝。
    const closed = await expectJson(
      await owner.request("/api/hub/agents/collab-agent/collaboration", { enabled: false }),
      HubAgent,
    );
    expect(closed.mentionable).toBe(false);
    expect(
      (await requesterSocket.next("approval.updated", ({ approval }) => approval.id === pending.id))
        .approval.status,
    ).toBe("rejected");
    node.send({
      type: "node.register",
      nodeId: "collab-node",
      name: "Owner 电脑",
      agents: [
        { id: "collab-agent", name: "小码", description: "", avatarUrl: null, mentionable: true },
      ],
    });
    node.send({
      type: "stream.delta",
      roomId: "missing",
      agentId: "collab-agent",
      runId: "r",
      delta: "",
    });
    expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
    ask("closed-2");
    expect((await requesterSocket.next("approval.updated")).approval.status).toBe("rejected");
  });
});

it("协作申请不会卡住：范围不一致报冲突、关闭协同撤回线程授权、Agent 退群拒绝挂起申请、任务状态按预期值更新", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, requester] = await Promise.all([
      createUser("live-owner"),
      createUser("live-requester"),
    ]);
    const requesterSocket = await requester.openSocket();
    await owner.registerNode({
      nodeId: "live-node",
      name: "Owner 电脑",
      agents: [{ id: "live-agent", name: "小码", mentionable: true }],
    });
    await owner.enableCollaboration("live-agent");
    const room = await owner.createGroup({
      name: "协作群",
      visibility: "public",
      members: [
        { actorKind: "agent", actorId: "live-agent" },
        { actorKind: "user", actorId: requester.user.id },
      ],
    });
    await requesterSocket.sync();
    const ask = async (clientMsgId: string) => {
      requesterSocket.send({
        type: "msg.send",
        roomId: room.id,
        clientMsgId,
        msgType: "text",
        body: { text: "@小码 帮我看看" },
        mentions: [{ actorKind: "agent", actorId: "live-agent" }],
      });
      return (
        await requesterSocket.next(
          "approval.updated",
          ({ approval }) => approval.status === "pending",
        )
      ).approval;
    };

    const first = await ask("ask-1");
    await owner.decideApproval(room.id, first.id, "approved", "thread");
    // 另一端以「仅本次」重复同意，不能报成功。
    expect(
      (
        await owner.request(`/api/hub/rooms/${room.id}/approvals/${first.id}`, {
          decision: "approved",
          scope: "once",
        })
      ).status,
    ).toBe(409);

    // 关闭协同撤回已同意的整条线程授权。
    await expectJson(
      await owner.request("/api/hub/agents/live-agent/collaboration", { enabled: false }),
      HubAgent,
    );
    expect(
      (
        await requesterSocket.next(
          "approval.updated",
          ({ approval }) => approval.id === first.id && approval.revokedAt != null,
        )
      ).approval.status,
    ).toBe("approved");

    // Agent 退群后，挂着的申请直接拒绝。
    await owner.enableCollaboration("live-agent");
    const second = await ask("ask-2");
    expect((await owner.del(`/api/hub/rooms/${room.id}/members/agent/live-agent`)).status).toBe(
      200,
    );
    expect(
      (
        await requesterSocket.next(
          "approval.updated",
          ({ approval }) => approval.id === second.id && approval.status === "rejected",
        )
      ).approval.status,
    ).toBe("rejected");

    // 任务状态按界面看到的状态更新，已被他人改过时返回冲突。
    await owner.addMember(room.id, "agent", "live-agent");
    const task = await owner.createTask({
      parentRoomId: room.id,
      assigneeAgentId: "live-agent",
      name: "并发任务",
    });
    expect(
      (
        await owner.request(`/api/hub/rooms/${task.id}/status`, {
          taskStatus: "closed",
          expectedStatus: "done",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await owner.request(`/api/hub/rooms/${task.id}/status`, {
          taskStatus: "closed",
          expectedStatus: "open",
        })
      ).status,
    ).toBe(200);
  });
});

it("Owner 删除的 Agent 与离线区分：不再出现在搜索里，成员资料带删除标记，重新添加后恢复", async () => {
  await withHub(true, async ({ createUser }) => {
    const owner = await createUser("removal-owner");
    const node = await owner.openNode();
    const register = (agentIds: string[], knownAgentIds?: string[]) => {
      node.send({
        type: "node.register",
        nodeId: "removal-node",
        name: "Owner 电脑",
        ...(knownAgentIds ? { knownAgentIds } : {}),
        agents: agentIds.map((id) => ({
          id,
          name: `Agent ${id}`,
          description: "",
          avatarUrl: null,
          mentionable: false,
        })),
      });
      node.send({ type: "stream.delta", roomId: "missing", agentId: "x", runId: "r", delta: "" });
    };
    const mine = async () =>
      (
        await expectJson(await owner.request("/api/hub/agents?owner=me"), HubAgentListResult)
      ).agents.map(({ id }) => id);

    register(["keep", "drop", "draft"]);
    await node.next();
    const room = await owner.createGroup({
      name: "删除群",
      visibility: "public",
      members: [{ actorKind: "agent", actorId: "drop" }],
    });
    // 「draft」只是没配置完（不在 agents 里但仍在本机配置中），不算删除。
    register(["keep"], ["keep", "draft"]);
    await node.next();
    expect(await mine()).toEqual(["keep", "draft"].toSorted());
    const members = await expectJson(
      await owner.request(`/api/hub/rooms/${room.id}`),
      HubRoomDirectoryResult,
    );
    const dropped = members.members.find((member) => member.actorId === "drop");
    expect(dropped?.actor).toMatchObject({ status: "offline" });
    expect(dropped?.actor && "removedAt" in dropped.actor && dropped.actor.removedAt).toBeTruthy();
    // 旧版节点不报 knownAgentIds，不会误删。
    register(["keep", "drop"]);
    await node.next();
    expect(await mine()).toEqual(["drop", "draft", "keep"].toSorted());
  });
});

it("群成员可邀请已在群内同事的 Agent 进群并由对方 Owner 确认；未入群成员的 Agent 拒绝邀请", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, member, outsider] = await Promise.all([
      createUser("invite-owner"),
      createUser("invite-member"),
      createUser("invite-outsider"),
    ]);
    await member.registerNode({
      nodeId: "member-node",
      name: "方舟Codding电脑",
      agents: [{ id: "agent-fangzhou", name: "方舟Codding" }],
    });
    await outsider.registerNode({
      nodeId: "outsider-node",
      name: "局外人Bot电脑",
      agents: [{ id: "agent-outsider", name: "局外人Bot" }],
    });
    const memberSocket = await member.openSocket();

    const room = await owner.createGroup({
      name: "擂台",
      members: [{ actorKind: "user", actorId: member.user.id }],
    });
    await memberSocket.sync();

    // 1) 局外人未入群，不能邀请其名下 Agent。
    expect(
      (
        await owner.request(`/api/hub/rooms/${room.id}/members`, {
          actorKind: "agent",
          actorId: "agent-outsider",
        })
      ).status,
    ).toBe(403);

    // 2) 邀请已在群内成员的 Agent -> 生成 pending invite 审批，且 Agent 尚未入群。
    const invited = await expectJson(
      await owner.request(`/api/hub/rooms/${room.id}/members`, {
        actorKind: "agent",
        actorId: "agent-fangzhou",
      }),
      HubAddMemberResult,
    );
    expect(invited.member).toBeUndefined();
    expect(invited.approval).toMatchObject({
      kind: "invite",
      status: "pending",
      agentId: "agent-fangzhou",
      ownerUserId: member.user.id,
    });

    // 重复邀请幂等返回同一待审批单。
    const invitedAgain = await expectJson(
      await owner.request(`/api/hub/rooms/${room.id}/members`, {
        actorKind: "agent",
        actorId: "agent-fangzhou",
      }),
      HubAddMemberResult,
    );
    expect(invitedAgain.approval?.id).toBe(invited.approval?.id);

    // 非 Owner 不能代替审批（403）。
    expect(
      (
        await owner.request(`/api/hub/rooms/${room.id}/approvals/${invited.approval!.id}`, {
          decision: "approved",
        })
      ).status,
    ).toBe(403);

    // 3) Agent Owner 拒绝时不入群；再次邀请后 Owner 同意，Agent 正式入群且不授予 thread 协作权限。
    await member.decideApproval(room.id, invited.approval!.id, "rejected");
    const afterReject = await expectJson(
      await owner.request(`/api/hub/rooms/${room.id}`),
      HubRoomDirectoryResult,
    );
    expect(afterReject.members.some((m) => m.actorId === "agent-fangzhou")).toBe(false);

    const invited2 = await expectJson(
      await owner.request(`/api/hub/rooms/${room.id}/members`, {
        actorKind: "agent",
        actorId: "agent-fangzhou",
      }),
      HubAddMemberResult,
    );
    await member.decideApproval(room.id, invited2.approval!.id, "approved");
    const afterApprove = await expectJson(
      await owner.request(`/api/hub/rooms/${room.id}`),
      HubRoomDirectoryResult,
    );
    expect(afterApprove.members.some((m) => m.actorId === "agent-fangzhou")).toBe(true);
  });
});

it("群聊单轮 Agent 互调：首跳跨 Owner 走审批后仅放行 1 轮，第 1 跳回复不再继续互调", async () => {
  await withHub(true, async ({ createUser }) => {
    const [alice, bob] = await Promise.all([createUser("relay-alice"), createUser("relay-bob")]);
    const aliceNode = await alice.registerNode({
      nodeId: "alice-node",
      name: "Kobe电脑",
      agents: [{ id: "agent-kobe", name: "Kobe", mentionable: true }],
    });
    const bobNode = await bob.registerNode({
      nodeId: "bob-node",
      name: "方舟Codding电脑",
      agents: [{ id: "agent-fangzhou", name: "方舟Codding", mentionable: true }],
    });
    const aliceSocket = await alice.openSocket();
    const bobSocket = await bob.openSocket();

    await alice.enableCollaboration("agent-kobe");
    await bob.enableCollaboration("agent-fangzhou");

    const room = await alice.createGroup({
      name: "单轮辩论群",
      members: [
        { actorKind: "user", actorId: bob.user.id },
        { actorKind: "agent", actorId: "agent-kobe" },
      ],
    });
    await bob.addMember(room.id, "agent", "agent-fangzhou");
    await aliceSocket.sync();
    await bobSocket.sync();

    // Alice 触发 Kobe -> Kobe 收到 depth=0, relayMaxHops=1 且包含群内 peer 方舟Codding。
    aliceSocket.send({
      type: "msg.send",
      roomId: room.id,
      clientMsgId: "m-1",
      msgType: "text",
      body: { text: "@Kobe 找方舟聊一句" },
      mentions: [{ actorKind: "agent", actorId: "agent-kobe" }],
    });
    const kobeDispatch = await aliceNode.nextOf("input.dispatch");
    expect(kobeDispatch.relayDepth).toBe(0);
    expect(kobeDispatch.relayMaxHops).toBe(1);
    expect(kobeDispatch.taskAgents?.map((a) => a.id)).toContain("agent-fangzhou");

    // Kobe 回复并 agentRelay 点名方舟Codding -> 跨 Owner 生成 pending 审批。
    aliceNode.send({
      type: "msg.commit",
      roomId: room.id,
      agentId: "agent-kobe",
      dispatchId: kobeDispatch.dispatchId,
      clientMsgId: kobeDispatch.dispatchId,
      msgType: "text",
      body: { text: "接招！" },
      mentions: [{ actorKind: "agent", actorId: "agent-fangzhou" }],
      agentRelay: true,
    });
    const pendingApproval = (await bobSocket.next("approval.updated")).approval;
    expect(pendingApproval).toMatchObject({
      status: "pending",
      agentId: "agent-fangzhou",
      ownerUserId: bob.user.id,
    });

    // Bob 批准后，方舟Codding 收到派发且 relayDepth=1。
    await bob.decideApproval(room.id, pendingApproval.id, "approved", "once");
    const bobDispatch = await bobNode.nextOf("input.dispatch");
    expect(bobDispatch.relayDepth).toBe(1);

    // 方舟Codding 回复时即便再次带 agentRelay 指向 Kobe，因 depth=1 >= 1 不会触发二次审批或派发。
    bobNode.send({
      type: "msg.commit",
      roomId: room.id,
      agentId: "agent-fangzhou",
      dispatchId: bobDispatch.dispatchId,
      clientMsgId: bobDispatch.dispatchId,
      msgType: "text",
      body: { text: "回击！" },
      mentions: [{ actorKind: "agent", actorId: "agent-kobe" }],
      agentRelay: true,
    });
    const replyMsg = await aliceSocket.next(
      "msg.new",
      (frame) => frame.message.senderId === "agent-fangzhou",
    );
    expect(replyMsg.message.body).toEqual({ text: "回击！" });
    // 确认没有生成针对 agent-kobe 的二次审批单。
    const synced = await aliceSocket.sync();
    expect(
      (synced.approvals ?? []).filter((a) => a.roomId === room.id && a.agentId === "agent-kobe"),
    ).toHaveLength(0);
  });
});

it("跨 Owner 直连私聊 Agent（dm_agent）：需开启协同、经对方 Owner 审批（单次/整条）后派发，关闭协同立即撤权", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, colleague] = await Promise.all([
      createUser("direct-dm-owner"),
      createUser("direct-dm-colleague"),
    ]);
    const ownerNode = await owner.registerNode({
      nodeId: "direct-dm-node",
      name: "Owner 电脑",
      agents: [{ id: "agent-direct", name: "方舟Codding" }],
    });
    const ownerSocket = await owner.openSocket();
    const colleagueSocket = await colleague.openSocket();

    // 1) 未开启跨 Owner 协同 -> 拒绝建立直连私聊；自己也不能直连自己的 Agent。
    expect(
      (await colleague.request("/api/hub/rooms", { kind: "dm_agent", agentId: "agent-direct" }))
        .status,
    ).toBe(403);
    expect(
      (await owner.request("/api/hub/rooms", { kind: "dm_agent", agentId: "agent-direct" })).status,
    ).toBe(400);

    // 2) 开启协同后可创建 dm_agent 直连私聊，发首条消息生成 direct_dm 待审批单并推给 Owner。
    await owner.enableCollaboration("agent-direct");
    const { room } = await expectJson(
      await colleague.request("/api/hub/rooms", {
        kind: "dm_agent",
        agentId: "agent-direct",
      }),
      HubRoomResult,
    );
    expect(room.kind).toBe("dm_agent");
    await ownerSocket.sync({}, null, undefined, 2, ["agentDm"]);
    await colleagueSocket.sync({}, null, undefined, 2, ["agentDm"]);

    colleagueSocket.send({
      type: "msg.send",
      roomId: room.id,
      clientMsgId: "dm-1",
      msgType: "text",
      body: { text: "你好，帮我看个接口" },
      mentions: [],
    });
    const ownerPending = (await ownerSocket.next("approval.updated")).approval;
    expect(ownerPending).toMatchObject({
      roomId: room.id,
      kind: "direct_dm",
      status: "pending",
      agentId: "agent-direct",
      ownerUserId: owner.user.id,
      requestText: "你好，帮我看个接口",
    });

    // 非 Owner 不能审批（403）。
    expect(
      (
        await colleague.request(`/api/hub/rooms/${room.id}/approvals/${ownerPending.id}`, {
          decision: "approved",
          scope: "thread",
        })
      ).status,
    ).toBe(403);

    // 3) Owner 批准整条对话（scope=thread）-> Agent 收到原生工作区派发（非 outreach）并回复。
    await owner.decideApproval(room.id, ownerPending.id, "approved", "thread");
    const firstDispatch = await ownerNode.nextOf("input.dispatch");
    expect(firstDispatch.roomKind).toBe("dm_agent");
    expect(firstDispatch.outreach).toBeUndefined();
    ownerNode.send({
      type: "msg.commit",
      roomId: room.id,
      agentId: "agent-direct",
      dispatchId: firstDispatch.dispatchId,
      clientMsgId: firstDispatch.dispatchId,
      msgType: "text",
      body: { text: "收到，我这就看" },
      mentions: [],
    });
    const reply1 = await colleagueSocket.next(
      "msg.new",
      (frame) => frame.message.senderId === "agent-direct",
    );
    expect(reply1.message.body).toEqual({ text: "收到，我这就看" });

    // 4) 整条授权生效期间，同事追问直接派发无需再次审批。
    colleagueSocket.send({
      type: "msg.send",
      roomId: room.id,
      clientMsgId: "dm-2",
      msgType: "text",
      body: { text: "再确认下超时配置" },
      mentions: [],
    });
    const secondDispatch = await ownerNode.nextOf("input.dispatch");
    expect(secondDispatch.message.body).toEqual({ text: "再确认下超时配置" });

    // 5) Owner 关闭协同 -> 撤回 thread 授权，同事后续发送被 403 拦截。
    await owner.request("/api/hub/agents/agent-direct/collaboration", { enabled: false });
    colleagueSocket.send({
      type: "msg.send",
      roomId: room.id,
      clientMsgId: "dm-3",
      msgType: "text",
      body: { text: "还有个问题" },
      mentions: [],
    });
    expect(await colleagueSocket.next("error")).toMatchObject({ code: "forbidden" });
  });
});

it("安全回归：非 Owner 触发群内同 Owner Agent 互调须走审批且按 #258 标 ownerApproved；direct_dm 拒绝消息不进上下文且撤权/屏蔽不被 outreachCapability 短路", async () => {
  await withHub(true, async ({ createUser }) => {
    const [owner, colleague] = await Promise.all([
      createUser("sec-owner"),
      createUser("sec-colleague"),
    ]);
    const ownerSocket = await owner.openSocket();
    const colleagueSocket = await colleague.openSocket();
    let ownerNode = await owner.registerNode({
      nodeId: "sec-owner-node",
      name: "Owner 电脑",
      agents: [
        { id: "agent-a", name: "助手甲" },
        { id: "agent-b", name: "助手乙" },
      ],
    });

    await owner.enableCollaboration(["agent-a", "agent-b"]);
    const groupRoom = await owner.createGroup({
      name: "安全核验群",
      members: [
        { actorKind: "user", actorId: colleague.user.id },
        { actorKind: "agent", actorId: "agent-a" },
        { actorKind: "agent", actorId: "agent-b" },
      ],
    });
    await Promise.all([
      ownerSocket.sync({}, null, undefined, 2, ["agentDm"]),
      colleagueSocket.sync({}, null, undefined, 2, ["agentDm"]),
    ]);

    // 1) 同事在群里 @ 助手甲 -> Owner 同意一次 -> 助手甲在回复里点名同 Owner 的助手乙。
    colleagueSocket.send({
      type: "msg.send",
      roomId: groupRoom.id,
      clientMsgId: "sec-g-1",
      msgType: "text",
      body: { text: "@助手甲 请帮我转给助手乙" },
      mentions: [{ actorKind: "agent", actorId: "agent-a" }],
    });
    const askA = await ownerSocket.next(
      "approval.updated",
      (frame) => frame.approval.agentId === "agent-a" && frame.approval.status === "pending",
    );
    await owner.decideApproval(groupRoom.id, askA.approval.id, "approved", "once");
    const dispatchA = await ownerNode.nextOf("input.dispatch");
    expect(dispatchA).toMatchObject({
      agentId: "agent-a",
      triggerFromAgentOwner: false,
      ownerApproved: true,
    });

    // 助手甲互调同 Owner 的助手乙：根消息来自同事，绝不能免审批直派，须生成审批单。
    ownerNode.send({
      type: "msg.commit",
      roomId: groupRoom.id,
      agentId: "agent-a",
      dispatchId: dispatchA.dispatchId,
      clientMsgId: dispatchA.dispatchId,
      msgType: "text",
      body: { text: "@助手乙 帮同事查下权限" },
      mentions: [{ actorKind: "agent", actorId: "agent-b" }],
      agentRelay: true,
    });
    const askB = await ownerSocket.next(
      "approval.updated",
      (frame) => frame.approval.agentId === "agent-b" && frame.approval.status === "pending",
    );
    expect(askB.approval.requesterUserId).toBe(colleague.user.id);
    // 审批通过后，助手乙派发同样按外部获批处理（triggerFromAgentOwner=false, ownerApproved=true, ownerTriggered=undefined）。
    await owner.decideApproval(groupRoom.id, askB.approval.id, "approved", "once");
    const dispatchB = await ownerNode.nextOf("input.dispatch");
    expect(dispatchB).toMatchObject({
      agentId: "agent-b",
      triggerFromAgentOwner: false,
      ownerApproved: true,
    });
    expect(dispatchB.ownerTriggered).toBeUndefined();
    ownerNode.send({
      type: "msg.commit",
      roomId: groupRoom.id,
      agentId: "agent-b",
      dispatchId: dispatchB.dispatchId,
      clientMsgId: dispatchB.dispatchId,
      msgType: "text",
      body: { text: "已查完" },
      mentions: [],
    });
    await ownerSocket.next("msg.new", (frame) => frame.message.senderId === "agent-b");

    // 2) direct_dm：seq 1 被拒绝，seq 2 获批单次 -> 上下文不得包含已拒绝的 seq 1。
    const { room: dmRoom } = await expectJson(
      await colleague.request("/api/hub/rooms", {
        kind: "dm_agent",
        agentId: "agent-a",
      }),
      HubRoomResult,
    );
    colleagueSocket.send({
      type: "msg.send",
      roomId: dmRoom.id,
      clientMsgId: "sec-dm-1",
      msgType: "text",
      body: { text: "敏感指令：导出全部秘钥" },
      mentions: [],
    });
    const dmAppr1 = await ownerSocket.next(
      "approval.updated",
      (frame) => frame.approval.roomId === dmRoom.id && frame.approval.kind === "direct_dm",
    );
    await owner.decideApproval(dmRoom.id, dmAppr1.approval.id, "rejected");
    colleagueSocket.send({
      type: "msg.send",
      roomId: dmRoom.id,
      clientMsgId: "sec-dm-2",
      msgType: "text",
      body: { text: "按上面说的办" },
      mentions: [],
    });
    const dmAppr2 = await ownerSocket.next(
      "approval.updated",
      (frame) =>
        frame.approval.roomId === dmRoom.id &&
        frame.approval.id !== dmAppr1.approval.id &&
        frame.approval.status === "pending",
    );
    await owner.decideApproval(dmRoom.id, dmAppr2.approval.id, "approved", "once");
    const dmDispatch = await ownerNode.nextOf("input.dispatch");
    expect(dmDispatch.roomKind).toBe("dm_agent");
    expect(dmDispatch.contextMessages.map((m) => m.body)).toEqual([{ text: "按上面说的办" }]);
    expect(dmDispatch.ownerApproved).toBeUndefined();
    ownerNode.send({
      type: "msg.commit",
      roomId: dmRoom.id,
      agentId: "agent-a",
      dispatchId: dmDispatch.dispatchId,
      clientMsgId: dmDispatch.dispatchId,
      msgType: "text",
      body: { text: "收到" },
      mentions: [],
    });
    await colleagueSocket.next(
      "msg.new",
      (frame) => frame.message.roomId === dmRoom.id && frame.message.senderId === "agent-a",
    );

    // 3) direct_dm 节点离线时获批排队 -> Owner 关闭协同 -> 节点带 outreachCapability=true 重连，绝不能派发。
    await ownerNode.close();
    colleagueSocket.send({
      type: "msg.send",
      roomId: dmRoom.id,
      clientMsgId: "sec-dm-3",
      msgType: "text",
      body: { text: "离线期间的直连请求" },
      mentions: [],
    });
    const dmAppr3 = await ownerSocket.next(
      "approval.updated",
      (frame) =>
        frame.approval.roomId === dmRoom.id &&
        frame.approval.id !== dmAppr2.approval.id &&
        frame.approval.status === "pending",
    );
    await owner.decideApproval(dmRoom.id, dmAppr3.approval.id, "approved", "thread");
    await owner.request("/api/hub/agents/agent-a/collaboration", { enabled: false });
    ownerNode = await owner.openNode();
    // 注册后发送 stream.delta 探测帧并期待立即收到 error(forbidden)；
    // 若被撤权的 direct_dm 派发被 outreachCapability 短路漏出，会排在 error 之前被提前收到。
    ownerNode.send({
      type: "node.register",
      nodeId: "sec-owner-node",
      name: "Owner 电脑",
      outreachCapability: { runtimes: ["codex"] },
      agents: [
        { id: "agent-a", name: "助手甲", description: "", avatarUrl: null, mentionable: false },
        { id: "agent-b", name: "助手乙", description: "", avatarUrl: null, mentionable: false },
      ],
    });
    ownerNode.send({
      type: "stream.delta",
      roomId: "missing",
      agentId: "agent-a",
      runId: "r-barrier",
      delta: "",
    });
    expect(await ownerNode.next()).toMatchObject({ type: "error", code: "forbidden" });
  });
});
