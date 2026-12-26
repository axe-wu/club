import {
  HubCustodyResult,
  HubOutreachListResult,
  HubOutreachMessagesResult,
  HubOutreachPublicResult,
  HubOutreachResult,
  type HubNodeServerFrame,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { expectJson, type TestNode, type UserHandle, withHub } from "./server.testFixture.ts";

type Dispatch = Extract<HubNodeServerFrame, { type: "input.dispatch" }>;

const registerParty = (owner: UserHandle) =>
  owner.registerNode({
    nodeId: "owner-node",
    name: "Owner 机器",
    relayCapabilities: { binary: false },
    outreachCapability: { runtimes: ["codex"] },
    agents: [{ id: "party", name: "Party" }],
  });

const commitParty = (
  node: TestNode,
  dispatch: Dispatch,
  clientMsgId: string,
  text: string,
  outreachEnd?: { reason: "goal" | "abuse" | "exhausted"; summary: string; flagged?: string },
) =>
  node.send({
    type: "msg.commit",
    agentId: "party",
    dispatchId: dispatch.dispatchId,
    roomId: dispatch.message.roomId,
    clientMsgId,
    msgType: "text",
    body: { text },
    requestAck: true,
    ...(outreachEnd ? { outreachEnd } : {}),
  });

it("托管值守：原 dm_human 接话、侧边栏只截取中间代班片段、主人发言立即静默接管", () =>
  withHub(true, async ({ createUser, query }) => {
    const owner = await createUser("owner", "吴桐");
    const peer = await createUser("peer", "李小雨");
    const node = await registerParty(owner);
    const ownerSocket = await owner.openSocket();
    await ownerSocket.sync({}, null, undefined, 4, ["agentDm"]);

    // 1. 先在原 dm_human 里留一条托管前的历史消息。
    const dmRoom = await owner.createDm(peer.user.id);
    await peer.sendMessage(dmRoom.id, { clientMsgId: "h1", body: { text: "托管前历史消息" } });
    await owner.sendMessage(dmRoom.id, { clientMsgId: "h2", body: { text: "收到历史消息" } });

    // 2. Owner 开启托管（graceSeconds=0 便于确定性立即触发，随后单独测宽限期）。
    const started = await expectJson(
      await owner.request("/api/hub/custody", {
        agentId: "party",
        greeting: "正在开会，急事留重点",
        durationMinutes: 120,
        graceSeconds: 0,
      }),
      HubCustodyResult,
    );
    expect(started.custody?.active).toBe(true);
    expect(started.custody?.agentId).toBe("party");

    // 3. 同事在原 dm_human 发消息 -> 触发 mode=custody 接待，且不新建 dm_agent 房间。
    await peer.sendMessage(dmRoom.id, {
      clientMsgId: "c1",
      body: { text: "Q4 支付改版周四能提测吗？" },
    });
    const dispatch = await node.nextOf("input.dispatch");
    expect(dispatch.roomKind).toBe("dm_human");
    expect(dispatch.outreach?.mode).toBe("custody");
    expect(dispatch.outreach?.goal).toBe("正在开会，急事留重点");

    // 4. Party 直接在原 dm_human 回复。
    commitParty(node, dispatch, "custody-r1", "吴桐在开会，我先记下你的提测确认诉求。");
    await node.nextOf("msg.ack", (frame) => frame.clientMsgId === "custody-r1");

    // 没有新建任何 dm_agent 房间。
    expect(await query("SELECT count(*) FROM hub_rooms WHERE kind = 'dm_agent'")).toBe("0");

    const outreachId = dispatch.outreach!.id;
    const beforeTakeover = await expectJson(
      await owner.request(`/api/hub/outreaches/${outreachId}/messages`),
      HubOutreachMessagesResult,
    );
    expect(beforeTakeover.messages.map((m) => (m.body as { text: string }).text)).toEqual([
      "Q4 支付改版周四能提测吗？",
      "吴桐在开会，我先记下你的提测确认诉求。",
    ]);

    // 5. Owner 亲自在原 dm_human 回复 -> 立即触发静默接管，锁死 endSeq。
    await owner.sendMessage(dmRoom.id, {
      clientMsgId: "o1",
      body: { text: "我散会了，周四可以按期提测" },
    });
    const afterTakeover = await expectJson(
      await owner.request(`/api/hub/outreaches/${outreachId}`),
      HubOutreachResult,
    );
    expect(afterTakeover.outreach.state).toBe("done");
    expect(afterTakeover.outreach.endReason).toBe("owner_takeover");

    // 侧边栏切片只含中间代班片段（不含托管前历史，也不含主人接管后的发言）。
    const slice = await expectJson(
      await owner.request(`/api/hub/outreaches/${outreachId}/messages`),
      HubOutreachMessagesResult,
    );
    expect(slice.messages.map((m) => (m.body as { text: string }).text)).toEqual([
      "Q4 支付改版周四能提测吗？",
      "吴桐在开会，我先记下你的提测确认诉求。",
    ]);

    // 6. 停止托管。
    const stopped = await expectJson(
      await owner.request("/api/hub/custody/stop", {}),
      HubCustodyResult,
    );
    expect(stopped.custody).toBeNull();
  }));

it("托管值守：宽限期主人回复取消触发、同事点击仅留言后仍可正常在原 dm_human 发言", () =>
  withHub(true, async ({ createUser, query, sweepCustody }) => {
    const owner = await createUser("owner2", "吴桐");
    const peer = await createUser("peer2", "吴晓宁");
    const node = await registerParty(owner);

    const dmRoom = await owner.createDm(peer.user.id);
    await expectJson(
      await owner.request("/api/hub/custody", {
        agentId: "party",
        greeting: "开会中",
        durationMinutes: 60,
        graceSeconds: 30,
      }),
      HubCustodyResult,
    );

    // 宽限期内主人亲自回复 -> 取消待触发队列，sweep 后不会新建接待会话。
    await peer.sendMessage(dmRoom.id, { clientMsgId: "p1", body: { text: "在吗？" } });
    await owner.sendMessage(dmRoom.id, { clientMsgId: "o2", body: { text: "在的" } });
    await query("UPDATE hub_custody_pending SET fire_at = now() - interval '1 second'");
    await sweepCustody();
    const listAfterOwnerReply = await expectJson(
      await owner.request("/api/hub/outreaches"),
      HubOutreachListResult,
    );
    expect(listAfterOwnerReply.outreaches).toHaveLength(0);

    // 新消息超时未回 -> sweepCustody 提升为接待会话。
    await peer.sendMessage(dmRoom.id, {
      clientMsgId: "p2",
      body: { text: "灰度告警要不要回退？" },
    });
    await query("UPDATE hub_custody_pending SET fire_at = now() - interval '1 second'");
    await sweepCustody();
    const dispatch = await node.nextOf("input.dispatch");
    expect(dispatch.outreach?.mode).toBe("custody");
    commitParty(node, dispatch, "custody-r2", "吴桐正在开会，我先帮你记下告警链接。");
    await node.nextOf("msg.ack", (frame) => frame.clientMsgId === "custody-r2");

    // 同事点「仅留言」-> 结束本段代班，但原 dm_human 依然允许同事继续留言。
    const noteOnly = await expectJson(
      await peer.request(`/api/hub/outreaches/${dispatch.outreach!.id}/note-only`, {}),
      HubOutreachPublicResult,
    );
    expect(noteOnly.outreach.open).toBe(false);

    const postNote = await peer.sendMessage(dmRoom.id, {
      clientMsgId: "p3",
      body: { text: "好的，我直接留言：链接发在这里。" },
    });
    expect(postNote.message.seq).toBeGreaterThan(0);

    const detail = await expectJson(
      await owner.request(`/api/hub/outreaches/${dispatch.outreach!.id}`),
      HubOutreachResult,
    );
    expect(detail.outreach.endReason).toBe("note_only");
  }));

it("托管值守审计回归：纯 7 字段双实例提交、群聊托管收口不误杀同群其他 Agent 派发、同时间戳优先锁活跃记录、到期直接锁死 end_seq", () =>
  withHub(
    true,
    async ({ createUser, query, sweepOutreaches }) => {
      const owner = await createUser("owner-audit", "吴桐");
      const peer = await createUser("peer-audit", "赵敏");
      const node = await registerParty(owner);
      const otherNode = await peer.registerNode({
        nodeId: "peer-node",
        name: "Peer 机器",
        relayCapabilities: { binary: false },
        agents: [{ id: "peer-agent", name: "PeerAgent", mentionable: true }],
      });

      // 1. 双实例 streamFanout 开启时，纯 7 字段 msg.commit（无 outreachEnd/requestAck）在 dm_human 正常落库。
      const dmRoom = await owner.createDm(peer.user.id);
      await expectJson(
        await owner.request("/api/hub/custody", {
          agentId: "party",
          greeting: "开会中",
          durationMinutes: 60,
          graceSeconds: 0,
        }),
        HubCustodyResult,
      );
      await peer.sendMessage(dmRoom.id, {
        clientMsgId: "audit-dm-1",
        body: { text: "帮忙确认下排期" },
      });
      const dmDispatch = await node.nextOf("input.dispatch");
      const dmOutreachId = dmDispatch.outreach!.id;
      // 复现生产根因：把 hub_rooms.meta_xid / activity_xid 设为高字节非 UTF-8 的 xid8（100000 = 0x0186A0），
      // 旧实现 SELECT * 会把 xid8 按 binary->UTF-8 解码并抛 UnknownError(Failed to decode row)，改为 roomColumns 后可稳定提交。
      await query(
        `UPDATE hub_rooms SET meta_xid = '100000'::xid8, activity_xid = '100000'::xid8 WHERE id = '${dmRoom.id}'`,
      );
      // 制造一条与当前活跃托管同 room_id、同 created_at 的已结束历史记录，验证 lockRoomOutreach 优先锁定活跃行。
      await query(`
        INSERT INTO hub_outreaches (
          id, room_id, owner_user_id, agent_id, target_kind, target_user_id,
          mode, state, end_reason, goal, opening_text, max_turns, used_turns,
          expires_at, start_seq, end_seq, created_at, ended_at, updated_at
        )
        SELECT
          'zzz-ended-tie', room_id, owner_user_id, agent_id, target_kind, target_user_id,
          'custody', 'done', 'owner_takeover', goal, opening_text, max_turns, 1,
          expires_at, start_seq, start_seq, created_at, now(), now()
        FROM hub_outreaches WHERE id = '${dmOutreachId}'
      `);
      node.send({
        type: "msg.commit",
        agentId: "party",
        dispatchId: dmDispatch.dispatchId,
        roomId: dmRoom.id,
        clientMsgId: "audit-dm-reply-7fields",
        msgType: "text",
        body: { text: "已收到，开完会回复你。" },
      });
      await expect
        .poll(() =>
          query(`SELECT status FROM hub_node_dispatches WHERE id = '${dmDispatch.dispatchId}'`),
        )
        .toBe("done");
      expect(
        await query(`SELECT used_turns FROM hub_outreaches WHERE id = '${dmOutreachId}'`),
      ).toBe("1");

      // 2. 到期扫描对 mode=custody 直接结束并锁定 end_seq，不进入 closing 也不排告别派发。
      await query(
        `UPDATE hub_outreaches SET expires_at = now() - interval '1 second' WHERE id = '${dmOutreachId}'`,
      );
      await sweepOutreaches();
      expect(
        await query(
          `SELECT state || ':' || end_reason || ':' || (end_seq IS NOT NULL)::text FROM hub_outreaches WHERE id = '${dmOutreachId}'`,
        ),
      ).toBe("expired:expired:true");
      expect(
        await query(
          `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${dmRoom.id}' AND status IN ('queued', 'sent', 'acked')`,
        ),
      ).toBe("0");

      // 3. 群聊中同时 @ 托管中的 Owner 与 peer 自己的 Agent：Owner 托管单轮收口不得误杀 peer-agent 的在途派发。
      const group = await peer.createGroup({
        name: "托管审计群",
        members: [
          { actorKind: "user", actorId: owner.user.id },
          { actorKind: "agent", actorId: "peer-agent" },
        ],
      });
      await peer.sendMessage(group.id, {
        clientMsgId: "audit-group-1",
        body: { text: "@吴桐 @PeerAgent 同步下进度" },
        mentions: [
          { actorKind: "user", actorId: owner.user.id },
          { actorKind: "agent", actorId: "peer-agent" },
        ],
      });
      const custodyGroupDispatch = await node.nextOf("input.dispatch");
      const peerAgentDispatch = await otherNode.nextOf("input.dispatch");
      expect(custodyGroupDispatch.outreach?.mode).toBe("custody");
      expect(peerAgentDispatch.agentId).toBe("peer-agent");

      // 群聊托管 maxTurns=1，提交后即收口（exhausted）；验证 peer-agent 的派发状态仍为 sent 未被误杀。
      commitParty(
        node,
        custodyGroupDispatch,
        "audit-group-custody-reply",
        "吴桐在开会，已记下进度同步。",
      );
      await node.nextOf("msg.ack", (frame) => frame.clientMsgId === "audit-group-custody-reply");
      expect(
        await query(
          `SELECT status FROM hub_node_dispatches WHERE id = '${peerAgentDispatch.dispatchId}'`,
        ),
      ).toBe("sent");
    },
    { peer: { host: "127.0.0.1", token: "custody-audit-peer-token" } },
  ));
