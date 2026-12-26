import {
  HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES,
  HUB_TASK_AGENT_RELAY_MAX_HOPS,
  HubRoomMessagesResult,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  expectJson,
  expectStatus,
  withHub,
  type TestHub,
  type TestSocket,
} from "./server.testFixture.ts";

async function setupCollabTaskFixture(
  hub: TestHub,
  opts: {
    readonly prefix: string;
    readonly groupName: string;
    readonly taskName: string;
    readonly taskBody: string;
    readonly aliceAgentName: string;
    readonly bobAgentName: string;
    readonly carolAgentName?: string;
  },
) {
  const [alice, bob, carol] = await Promise.all([
    hub.createUser(`${opts.prefix}-alice`),
    hub.createUser(`${opts.prefix}-bob`),
    hub.createUser(`${opts.prefix}-carol`),
  ]);
  const ids = {
    alice: `${opts.prefix}-alice-agent`,
    bob: `${opts.prefix}-bob-agent`,
    carol: `${opts.prefix}-carol-agent`,
  };
  const [aliceSocket, bobSocket, carolSocket] = await Promise.all([
    alice.openSocket(),
    bob.openSocket(),
    opts.carolAgentName ? carol.openSocket() : Promise.resolve(undefined),
  ]);
  const [aliceNode, bobNode, carolNode] = await Promise.all([
    alice.registerNode({
      nodeId: `${opts.prefix}-alice-node`,
      name: "Alice Mac",
      relayCapabilities: { binary: false },
      agents: [{ id: ids.alice, name: opts.aliceAgentName }],
    }),
    bob.registerNode({
      nodeId: `${opts.prefix}-bob-node`,
      name: "Bob Mac",
      relayCapabilities: { binary: false },
      agents: [{ id: ids.bob, name: opts.bobAgentName }],
    }),
    opts.carolAgentName
      ? carol.registerNode({
          nodeId: `${opts.prefix}-carol-node`,
          name: "Carol Mac",
          relayCapabilities: { binary: false },
          agents: [{ id: ids.carol, name: opts.carolAgentName }],
        })
      : Promise.resolve(undefined),
  ]);
  await bob.enableCollaboration(ids.bob);
  if (opts.carolAgentName) await carol.enableCollaboration(ids.carol);

  const group = await alice.createGroup({
    name: opts.groupName,
    members: [
      { actorKind: "user", actorId: bob.user.id },
      { actorKind: "user", actorId: carol.user.id },
      { actorKind: "agent", actorId: ids.alice },
    ],
  });
  await bob.addMember(group.id, "agent", ids.bob);
  if (opts.carolAgentName) await carol.addMember(group.id, "agent", ids.carol);
  await Promise.all([aliceSocket.sync(), bobSocket.sync(), carolSocket?.sync()]);

  const task = await alice.createTask({
    parentRoomId: group.id,
    name: opts.taskName,
    assigneeAgentId: ids.alice,
    body: opts.taskBody,
    requestId: `${opts.prefix}-task-1`,
  });
  const initialDispatch = await aliceNode.nextOf("input.dispatch");
  const nodes = { alice: aliceNode, bob: bobNode, carol: carolNode! };

  const sendWs = (
    socket: TestSocket,
    clientMsgId: string,
    text: string,
    mentionAgentIds?: ReadonlyArray<string>,
  ) =>
    socket.send({
      type: "msg.send",
      roomId: task.id,
      clientMsgId,
      msgType: "text",
      body: { text },
      ...(mentionAgentIds?.length
        ? { mentions: mentionAgentIds.map((actorId) => ({ actorKind: "agent" as const, actorId })) }
        : {}),
    });

  const postMsg = (user: typeof bob, clientMsgId: string, text: string, mentionAgentId?: string) =>
    user.post(`/api/hub/rooms/${task.id}/messages`, {
      clientMsgId,
      body: { text },
      ...(mentionAgentId
        ? { mentions: [{ actorKind: "agent" as const, actorId: mentionAgentId }] }
        : {}),
    });

  const commitAgent = (
    who: "alice" | "bob" | "carol",
    clientMsgId: string,
    text: string,
    extra: {
      readonly dispatchId?: string;
      readonly mentionAgentId?: string;
      readonly agentRelay?: boolean;
    } = {},
  ) =>
    nodes[who].send({
      type: "msg.commit",
      agentId: ids[who],
      roomId: task.id,
      ...(extra.dispatchId ? { dispatchId: extra.dispatchId } : {}),
      clientMsgId,
      msgType: "text",
      body: { text },
      ...(extra.mentionAgentId
        ? { mentions: [{ actorKind: "agent", actorId: extra.mentionAgentId }] }
        : {}),
      ...(extra.agentRelay ? { agentRelay: true } : {}),
    });

  const inviteBobAndCarol = async (clientMsgId: string, text: string) => {
    sendWs(aliceSocket, clientMsgId, text, [ids.bob, ids.carol]);
    const [bobApproval, carolApproval] = await Promise.all([
      bobSocket
        .next("approval.updated", ({ approval }) => approval.agentId === ids.bob)
        .then(({ approval }) => approval),
      carolSocket!
        .next("approval.updated", ({ approval }) => approval.agentId === ids.carol)
        .then(({ approval }) => approval),
    ]);
    await bob.decideApproval(task.id, bobApproval.id, "approved", "thread");
    const bobInitDispatch = await bobNode.nextOf("input.dispatch");
    await carol.decideApproval(task.id, carolApproval.id, "approved", "once");
    const carolInitDispatch = await carolNode!.nextOf("input.dispatch");
    return { bobApproval, carolApproval, bobInitDispatch, carolInitDispatch };
  };

  return {
    alice,
    bob,
    carol,
    aliceSocket,
    bobSocket,
    carolSocket: carolSocket!,
    aliceNode,
    bobNode,
    carolNode: carolNode!,
    task,
    initialDispatch,
    ids,
    sendWs,
    postMsg,
    commitAgent,
    inviteBobAndCarol,
  };
}

async function expectRelayLimitNotice(socket: TestSocket, roomId: string) {
  const notice = await socket.next(
    "msg.new",
    ({ message }) =>
      message.roomId === roomId &&
      message.senderKind === "system" &&
      typeof message.body === "object" &&
      message.body !== null &&
      "systemKind" in message.body &&
      message.body.systemKind === "agent_relay_limit",
  );
  expect(notice.message.senderKind).toBe("system");
}

it("协办 Agent 获批进入群任务后其 Owner 自动获得任务内协同发言权，且严格受限于高权限边界", async () => {
  await withHub(true, async (hub) => {
    const f = await setupCollabTaskFixture(hub, {
      prefix: "perm",
      groupName: "协办权限群",
      taskName: "联调排查",
      taskBody: "先定位接口超时原因",
      aliceAgentName: "小A",
      bobAgentName: "小B",
    });

    // 初始阶段 Bob 和 Carol 均非任务方，不能在任务内发言。
    await expectStatus(f.postMsg(f.bob, "bob-before-approval", "我也来说一句"), 403);
    await expectStatus(f.postMsg(f.carol, "carol-readonly", "旁观发言"), 403);

    // Alice 在任务中 @小B 协办，Bob 审批通过（thread）。
    f.sendWs(f.aliceSocket, "invite-bob-agent", "@小B 请协助检查下游缓存", [f.ids.bob]);
    const pending = (await f.bobSocket.next("approval.updated")).approval;
    expect(pending).toMatchObject({ status: "pending", agentId: f.ids.bob });
    await f.bob.decideApproval(f.task.id, pending.id, "approved", "thread");

    // 审批通过后实时广播 room.updated 携带新协办 Agent 成员，客户端立即可解锁 Bob 发言权。
    const memberUpdate = await f.bobSocket.next(
      "room.updated",
      ({ room, members }) =>
        room.id === f.task.id &&
        members.some((m) => m.actorKind === "agent" && m.actorId === f.ids.bob),
    );
    expect(memberUpdate.actors.agents.some((a) => a.id === f.ids.bob)).toBe(true);
    await f.bobNode.nextOf("input.dispatch");

    // Bob 现在可以在任务内发言并直接指导自己的协办 Agent；不 @ 人时默认对接发起人自有主责 Agent，不误弹拒绝审批；Carol 仍只读。
    await expectStatus(
      f.postMsg(f.bob, "bob-guide-own-agent", "@小B 重点看 Redis 连接池配置", f.ids.bob),
      200,
    );
    await f.bobNode.nextOf("input.dispatch");
    await expectStatus(
      f.postMsg(f.bob, "bob-direct-to-primary", "请主责按方案二合并排查结论"),
      200,
    );
    const primaryDispatch = await f.aliceNode.nextOf(
      "input.dispatch",
      (frame) => frame.message.clientMsgId === "bob-direct-to-primary",
    );
    expect(primaryDispatch.message.clientMsgId).toBe("bob-direct-to-primary");
    await expectStatus(f.postMsg(f.carol, "carol-still-readonly", "旁观者依然只读"), 403);

    // 高权限边界：协办方 Bob 不能验收完成（done）、废弃（closed）或发回告卡。
    for (const taskStatus of ["done", "closed"] as const) {
      await expectStatus(f.bob.post(`/api/hub/rooms/${f.task.id}/status`, { taskStatus }), 403);
    }

    // 主责/发起方 Alice 验收完成后，Bob 不可再发言，也不可重开任务。
    await expectStatus(
      f.alice.post(`/api/hub/rooms/${f.task.id}/status`, { taskStatus: "done" }),
      200,
    );
    await expectStatus(f.postMsg(f.bob, "bob-after-done", "结案后协办方只读"), 403);
    await expectStatus(
      f.bob.post(`/api/hub/rooms/${f.task.id}/status`, { taskStatus: "open" }),
      403,
    );
  });
});

it("群任务内多方 Agent 受控互调：支持 A↔B 闭环、校验跨 Owner 审批边界、触达上限自动收敛并由新人类消息重置", async () => {
  await withHub(true, async (hub) => {
    const f = await setupCollabTaskFixture(hub, {
      prefix: "relay",
      groupName: "多Agent互调群",
      taskName: "跨方联合分析",
      taskBody: "先拉起协办B一起核对",
      aliceAgentName: "主责A",
      bobAgentName: "协办B",
      carolAgentName: "外部C",
    });

    // Alice 拉入协办B（thread 授权）与外部C（仅 once 授权）。
    const { carolApproval, bobInitDispatch } = await f.inviteBobAndCarol(
      "invite-b-thread",
      "@协办B @外部C 先加入",
    );
    expect(bobInitDispatch.taskAgents?.map((a) => a.id).toSorted()).toEqual([
      f.ids.alice,
      f.ids.bob,
    ]);

    // 1) 跨 Owner 审批边界：主责A 尝试互调仅获 once 授权的外部C → 必须走 pending 审批，绝不绕过 Carol 审批。
    f.commitAgent("alice", "a-calls-c-without-thread-grant", "请外部C补充一下口径", {
      dispatchId: f.initialDispatch.dispatchId,
      mentionAgentId: f.ids.carol,
      agentRelay: true,
    });
    const carolRelayApproval = (
      await f.carolSocket.next(
        "approval.updated",
        ({ approval }) => approval.agentId === f.ids.carol && approval.id !== carolApproval.id,
      )
    ).approval;
    expect(carolRelayApproval).toMatchObject({
      status: "pending",
      requesterUserId: f.alice.user.id,
    });

    // 2) 不带 agentRelay 的普通回复（含 mentions，如 [[club-to:...]]）不会触发自动派发，只向主责同步只读 room.message。
    f.commitAgent("bob", "b-plain-info", "仅同步背景，无需回复", {
      dispatchId: bobInitDispatch.dispatchId,
      mentionAgentId: f.ids.alice,
    });
    await f.aliceSocket.next("msg.new", ({ message }) => message.clientMsgId === "b-plain-info");

    // 3) 人类发新消息触发主责A，开始 A ↔ B 受控互调直至命中上限并停机收敛。
    f.sendWs(f.aliceSocket, "human-turn-start", "请主责A和协办B核对差异");
    let currentDispatch = await f.aliceNode.nextOf("input.dispatch");
    expect(currentDispatch).toMatchObject({
      message: { clientMsgId: "human-turn-start" },
      relayDepth: 0,
      relayMaxHops: HUB_TASK_AGENT_RELAY_MAX_HOPS,
    });

    // 连续乒乓 A→B→A→B... 直到总跳数或单 Agent 唤醒上限触发收敛。
    let speaker: "alice" | "bob" = "alice";
    const maxExpectedHops = Math.min(
      HUB_TASK_AGENT_RELAY_MAX_HOPS,
      HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES * 2,
    );
    for (let hop = 1; hop <= maxExpectedHops; hop += 1) {
      const target: "alice" | "bob" = speaker === "alice" ? "bob" : "alice";
      f.commitAgent(speaker, `pingpong-${hop}`, `第 ${hop} 轮协作请复核`, {
        dispatchId: currentDispatch.dispatchId,
        mentionAgentId: f.ids[target],
        agentRelay: true,
      });
      const upcoming = await (target === "alice" ? f.aliceNode : f.bobNode).nextOf(
        "input.dispatch",
      );
      expect(upcoming).toMatchObject({ agentId: f.ids[target], relayDepth: hop });
      currentDispatch = upcoming;
      speaker = target;
    }

    // 下一次互调应触发上限：消息正常落库，但不产生新派发，并追加 system 收敛提示。
    const overflowTarget: "alice" | "bob" = speaker === "alice" ? "bob" : "alice";
    f.commitAgent(speaker, "pingpong-overflow", "尝试继续第 7 轮", {
      dispatchId: currentDispatch.dispatchId,
      mentionAgentId: f.ids[overflowTarget],
      agentRelay: true,
    });
    await expectRelayLimitNotice(f.aliceSocket, f.task.id);

    // 确认没有因为越界互调产生新的排队派发，且最后一条回复完整保留。
    const messages = await expectJson(
      await f.alice.get(`/api/hub/rooms/${f.task.id}/messages?before=100&limit=50`),
      HubRoomMessagesResult,
    );
    expect(messages.messages.some((m) => m.clientMsgId === "pingpong-overflow")).toBe(true);
    expect(
      await hub.query(
        `SELECT COUNT(*) FROM hub_node_dispatches
         WHERE room_id = '${f.task.id}'
           AND agent_id IN ('${f.ids.alice}', '${f.ids.bob}')
           AND status IN ('queued', 'sent', 'acked')`,
      ),
    ).toBe("0");

    // 4) 人类发新消息后，自动重置互调链根与配额，可开始新一轮互调。
    f.sendWs(f.aliceSocket, "human-turn-reset", "继续下一轮核对");
    const resetDispatch = await f.aliceNode.nextOf("input.dispatch");
    expect(resetDispatch).toMatchObject({
      message: { clientMsgId: "human-turn-reset" },
      relayDepth: 0,
    });
    f.commitAgent("alice", "after-reset-relay", "请协办B确认最终口径", {
      dispatchId: resetDispatch.dispatchId,
      mentionAgentId: f.ids.bob,
      agentRelay: true,
    });
    expect((await f.bobNode.nextOf("input.dispatch")).relayDepth).toBe(1);
  });
});

it("安全回归：once 授权与已撤权协办方 Owner 不得发言；互调审批分支受 pending 去重与轮次上限约束且无权续跑不可刷审批", async () => {
  await withHub(true, async (hub) => {
    const f = await setupCollabTaskFixture(hub, {
      prefix: "sec",
      groupName: "安全边界群",
      taskName: "权限与防刷核验",
      taskBody: "开始排查",
      aliceAgentName: "安全主责A",
      bobAgentName: "安全协办B",
      carolAgentName: "安全外部C",
    });
    const pendingCount = (agentId: string) =>
      hub.query(
        `SELECT COUNT(*) FROM hub_agent_approvals
         WHERE room_id = '${f.task.id}' AND agent_id = '${agentId}' AND status = 'pending'`,
      );

    // 1) Alice 同时邀请 Bob（thread）与 Carol（once）协办。
    const { carolApproval } = await f.inviteBobAndCarol(
      "sec-invite-both",
      "@安全协办B @安全外部C 协助核对",
    );

    // 仅获 once 授权的 Carol 不可在任务内发言；获 thread 授权的 Bob 可发言。
    await expectStatus(
      f.postMsg(f.carol, "carol-once-forbidden", "@安全外部C 继续查", f.ids.carol),
      403,
    );
    await expectStatus(
      f.postMsg(f.bob, "bob-thread-allowed", "@安全协办B 补充一下", f.ids.bob),
      200,
    );

    // 2) 主责方 Alice 撤回任务 thread 授权后，Bob 立即失去任务内发言权（403）。
    await expectStatus(f.alice.post(`/api/hub/rooms/${f.task.id}/grant/revoke`, {}), 200);
    await expectStatus(
      f.postMsg(f.bob, "bob-after-revoke-forbidden", "@安全协办B 撤权后尝试发言", f.ids.bob),
      403,
    );

    // 3) 仅获 once 授权的外部C 在续跑（无 dispatchId）中携带 agentRelay 尝试跨 Owner 互调 → 不得产生审批。
    f.commitAgent("carol", "carol-unauth-relay-spam", "尝试借无 dispatchId 续跑轰炸审批", {
      mentionAgentId: f.ids.bob,
      agentRelay: true,
    });
    await f.aliceSocket.next(
      "msg.new",
      ({ message }) => message.clientMsgId === "carol-unauth-relay-spam",
    );
    expect(await pendingCount(f.ids.bob)).toBe("0");

    // 4) 主责A 在同一根链上对同一跨 Owner 目标（安全外部C）连续发起互调审批：
    //    a) 已有 pending 时去重，不重复插审批行；
    //    b) 被拒后再次申请计入单 Agent 唤醒上限（HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES），触顶后停机并落库 agent_relay_limit。
    f.sendWs(f.aliceSocket, "sec-human-root", "开始新一轮互调验证");
    await f.aliceSocket.next("msg.new", ({ message }) => message.clientMsgId === "sec-human-root");

    const waitCarolPending = (excludeId: string) =>
      f.carolSocket
        .next(
          "approval.updated",
          ({ approval }) =>
            approval.agentId === f.ids.carol &&
            approval.id !== excludeId &&
            approval.status === "pending",
        )
        .then(({ approval }) => approval);

    // 第一次：生成 pending 审批
    f.commitAgent("alice", "a-relay-approval-1", "请外部C 协助（第1次）", {
      mentionAgentId: f.ids.carol,
      agentRelay: true,
    });
    let lastApprovalId = (await waitCarolPending(carolApproval.id)).id;

    // 仍处于 pending 时主责A 再次续跑互调同一目标 → 去重，pending 数仍为 1
    f.commitAgent("alice", "a-relay-approval-dup-pending", "重复请求外部C", {
      mentionAgentId: f.ids.carol,
      agentRelay: true,
    });
    await f.aliceSocket.next(
      "msg.new",
      ({ message }) => message.clientMsgId === "a-relay-approval-dup-pending",
    );
    expect(await pendingCount(f.ids.carol)).toBe("1");

    // Carol 拒绝第 1 次后，主责A 继续申请至达单目标上限 HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES（3 次）。
    for (let attempt = 2; attempt <= HUB_TASK_AGENT_RELAY_MAX_AGENT_WAKES; attempt += 1) {
      await f.carol.decideApproval(f.task.id, lastApprovalId, "rejected");
      f.commitAgent("alice", `a-relay-approval-${attempt}`, `请外部C 协助（第${attempt}次）`, {
        mentionAgentId: f.ids.carol,
        agentRelay: true,
      });
      lastApprovalId = (await waitCarolPending(lastApprovalId)).id;
    }
    await f.carol.decideApproval(f.task.id, lastApprovalId, "rejected");

    // 超过单目标上限后，再次互调不再生成任何新审批，并追加 system agent_relay_limit 提示。
    f.commitAgent("alice", "a-relay-approval-overflow", "尝试超限继续申请审批", {
      mentionAgentId: f.ids.carol,
      agentRelay: true,
    });
    await expectRelayLimitNotice(f.aliceSocket, f.task.id);
    expect(await pendingCount(f.ids.carol)).toBe("0");
  });
});
