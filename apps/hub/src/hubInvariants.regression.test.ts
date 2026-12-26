import { HubRoomResult, type HubNodeFrame } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { expectJson, hubClient, openNode, withHub } from "./server.testFixture.ts";

/** PostgreSQL regressions for Hub implicit invariants. */
describe("Hub implicit invariants: PostgreSQL regressions", () => {
  it("Regression BUG-1.2 & BUG-1.1: dissolving a group cascades to child tasks and removed agents lose dispatch/attachment access", async () => {
    await withHub(true, async ({ origin, port, session, query }) => {
      const owner = await session("inv_owner", "Inv Owner");
      const peer = await session("inv_peer", "Inv Peer");
      const ownerApi = hubClient(origin, owner.token);
      const node = await openNode(port, owner.token);
      try {
        node.send({
          type: "node.register",
          nodeId: "inv-node-1",
          name: "Inv Node",
          agents: [
            {
              id: "inv-agent-1",
              name: "Inv Agent",
              description: "",
              avatarUrl: null,
              mentionable: true,
            },
          ],
        } satisfies HubNodeFrame);

        const group = await expectJson(
          await ownerApi.request("/api/hub/rooms", {
            kind: "group",
            name: "Dissolve Group",
            visibility: "private",
          }),
          HubRoomResult,
        );
        expect(
          (
            await ownerApi.request(`/api/hub/rooms/${group.room.id}/members`, {
              actorKind: "user",
              actorId: peer.user.id,
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await ownerApi.request(`/api/hub/rooms/${group.room.id}/members`, {
              actorKind: "agent",
              actorId: "inv-agent-1",
            })
          ).status,
        ).toBe(200);

        const childTask = await expectJson(
          await ownerApi.request("/api/hub/rooms", {
            kind: "task",
            parentRoomId: group.room.id,
            assigneeAgentId: "inv-agent-1",
            name: "Child Task",
          }),
          HubRoomResult,
        );

        // Seed an attachment on the child task's initial message (seq 1).
        expect(
          await query(
            `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${childTask.room.id}' AND status IN ('queued', 'sent', 'acked')`,
          ),
        ).toBe("1");
        await query(`
          INSERT INTO hub_room_attachments (id, room_id, message_seq, bytes)
          VALUES ('inv-att-1', '${childTask.room.id}', 1, decode('736563726574', 'hex'));
        `);

        // Dissolve parent group
        // @effect-diagnostics-next-line globalFetch:off -- tests real Hub HTTP DELETE endpoint
        const dissolveRes = await fetch(`${origin}/api/hub/rooms/${group.room.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${owner.token}` },
        });
        expect(dissolveRes.status).toBe(200);

        // Child task must now be dissolved, its pending dispatch failed, status mutation rejected, and attachment unreadable.
        expect(
          await query(
            `SELECT dissolved_at IS NOT NULL FROM hub_rooms WHERE id = '${childTask.room.id}'`,
          ),
        ).toBe("t");
        expect(
          await query(
            `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${childTask.room.id}' AND status IN ('queued', 'sent', 'acked')`,
          ),
        ).toBe("0");
        expect(
          (
            await ownerApi.request(`/api/hub/rooms/${childTask.room.id}/status`, {
              taskStatus: "done",
            })
          ).status,
        ).toBe(403);
        expect(
          (await ownerApi.request(`/api/hub/rooms/${childTask.room.id}/attachments/inv-att-1`))
            .status,
        ).toBe(404);

        // BUG-1.1: soft-removed agent cannot be used via requireAgentOwner or readRoomAttachment
        const group2 = await expectJson(
          await ownerApi.request("/api/hub/rooms", {
            kind: "group",
            name: "Active Group",
            visibility: "private",
          }),
          HubRoomResult,
        );
        expect(
          (
            await ownerApi.request(`/api/hub/rooms/${group2.room.id}/members`, {
              actorKind: "agent",
              actorId: "inv-agent-1",
            })
          ).status,
        ).toBe(200);
        await query(`
          UPDATE hub_agents SET removed_at = now() WHERE id = 'inv-agent-1';
        `);
        expect(
          (
            await ownerApi.request("/api/hub/rooms", {
              kind: "task",
              parentRoomId: group2.room.id,
              assigneeAgentId: "inv-agent-1",
              name: "Should Reject Removed Agent",
            })
          ).status,
        ).toBe(403);
      } finally {
        await node.close();
      }
    });
  });

  it("legacy lease rooms in existing DBs stay hidden from room lists and reject writes", async () => {
    await withHub(true, async ({ origin, query, session }) => {
      const user = await session("legacy_lease_user", "LegacyUser");
      const api = hubClient(origin, user.token);
      await query(`
        INSERT INTO hub_rooms (id, kind, visibility, name, owner_user_id, task_status, lease_id, last_seq)
        VALUES ('room-legacy-lease', 'task', 'private', 'Legacy Lease Task', '${user.user.id}', 'open', 'lease-legacy-1', 0);
        INSERT INTO hub_room_members (room_id, actor_kind, actor_id, last_read_seq)
        VALUES ('room-legacy-lease', 'user', '${user.user.id}', 0);
      `);
      const roomsRes = await api.request("/api/hub/rooms");
      expect(roomsRes.status).toBe(200);
      const body = (await roomsRes.json()) as { rooms: ReadonlyArray<{ id: string }> };
      expect(body.rooms.some((room) => room.id === "room-legacy-lease")).toBe(false);

      const sendRes = await api.request("/api/hub/rooms/room-legacy-lease/messages", {
        clientMsgId: "legacy-msg-1",
        msgType: "text",
        body: { text: "hello" },
      });
      expect(sendRes.status).toBe(403);
    });
  });
});
