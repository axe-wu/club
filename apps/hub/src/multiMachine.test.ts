import { HubComputerListResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { expectJson, withHub } from "./server.testFixture.ts";

it("同一用户的多台机器各自接收自己 Agent 的派发，离线补发，重复 Agent 不连累整台机器", async () => {
  await withHub(true, async ({ createUser, query }) => {
    const alice = await createUser("alice");
    const client = await alice.openSocket();
    await client.sync();
    const presence = (actorId: string, status: "online" | "offline") =>
      client.next(
        "presence.update",
        (frame) => frame.actorId === actorId && frame.status === status,
      );
    const connect = (
      nodeId: string,
      agentIds: ReadonlyArray<string>,
      waitFor: "online" | "none" = "online",
    ) =>
      alice.registerNode({
        nodeId,
        knownAgentIds: [...agentIds],
        agents: agentIds.map((id) => ({ id, name: id })),
        waitFor,
      });

    const mac = await connect("mac-node", ["mac-agent"]);
    const vm = await connect("vm-node", ["vm-agent"]);
    const room = await alice.createGroup({
      name: "多机器群",
      members: [
        { actorKind: "agent", actorId: "mac-agent" },
        { actorKind: "agent", actorId: "vm-agent" },
      ],
    });
    const mention = async (clientMsgId: string, agentId: string) => {
      client.send({
        type: "msg.send",
        roomId: room.id,
        clientMsgId,
        msgType: "text",
        body: { text: `@${agentId}` },
        mentions: [{ actorKind: "agent", actorId: agentId }],
      });
      await client.next("msg.ack", (frame) => frame.clientMsgId === clientMsgId);
    };

    await mention("to-vm", "vm-agent");
    expect(await vm.next()).toMatchObject({ type: "input.dispatch", agentId: "vm-agent" });
    await mention("to-mac", "mac-agent");
    expect(await mac.next()).toMatchObject({ type: "input.dispatch", agentId: "mac-agent" });

    await vm.close();
    await presence("vm-agent", "offline");
    await mention("while-offline", "vm-agent");
    expect(
      await query(
        "SELECT d.node_id || ':' || d.status FROM hub_node_dispatches d JOIN hub_messages m ON m.room_id = d.room_id AND m.seq = d.trigger_seq WHERE m.client_msg_id = 'while-offline'",
      ),
    ).toBe("vm-node:queued");
    const vmAgain = await connect("vm-node", ["vm-agent"], "none");
    expect(await vmAgain.next()).toMatchObject({ type: "input.dispatch", agentId: "vm-agent" });

    // 复制了 vm-node 配置的新机器：重复的 Agent 被拒，机器本身和它自己的 Agent 照常上线。
    const copy = await connect("copy-node", ["vm-agent", "copy-agent"], "none");
    expect(await copy.next()).toMatchObject({ type: "error", code: "forbidden" });
    expect(
      await query(
        "SELECT string_agg(id || ':' || node_id || ':' || status, ',' ORDER BY id) FROM hub_agents",
      ),
    ).toBe("copy-agent:copy-node:online,mac-agent:mac-node:online,vm-agent:vm-node:online");
    copy.send({
      type: "stream.delta",
      roomId: room.id,
      agentId: "vm-agent",
      runId: "impersonate",
      delta: "x",
    });
    expect(await copy.next()).toMatchObject({ type: "error", code: "forbidden" });

    const { computers } = await expectJson(
      await alice.request("/api/hub/computers"),
      HubComputerListResult,
    );
    expect(computers.map(({ id, status }) => `${id}:${status}`).toSorted()).toEqual([
      "copy-node:online",
      "mac-node:online",
      "vm-node:online",
    ]);
  });
});
