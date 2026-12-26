import { HubRoomResult, HubToggleReactionResult } from "@t3tools/contracts";
import { arb, forAllAsync } from "@t3tools/shared/testing/propertyCheck";
import { describe, expect, it } from "vite-plus/test";

import { expectJson, hubClient, withHub } from "./server.testFixture.ts";

/** End-to-end PostgreSQL Hub stateful property-based tests for isolation, reactions, and room prefs. */
describe("Hub PostgreSQL stateful property-based invariants", () => {
  it("P5.2: random sequences of membership, reactions, prefs, and unauthorized probes preserve isolation and idempotence", async () => {
    await withHub(true, async (hub) => {
      const owner = await hub.session("pbt_owner", "PBT Owner");
      const peer = await hub.session("pbt_peer", "PBT Peer");
      const outsider = await hub.session("pbt_outsider", "PBT Outsider");

      const ownerApi = hubClient(hub.origin, owner.token);
      const peerApi = hubClient(hub.origin, peer.token);
      const outsiderApi = hubClient(hub.origin, outsider.token);

      const created = await expectJson(
        await ownerApi.request("/api/hub/rooms", {
          kind: "group",
          name: "PBT Private Room",
          visibility: "private",
        }),
        HubRoomResult,
      );
      const roomId = created.room.id;
      const addPeerRes = await ownerApi.request(`/api/hub/rooms/${roomId}/members`, {
        actorKind: "user",
        actorId: peer.user.id,
      });
      expect(addPeerRes.status).toBe(200);

      // Seed 3 messages directly so reactions and read cursors have valid seqs 1..3
      await hub.query(`
        INSERT INTO hub_messages (id, room_id, seq, sender_kind, sender_id, msg_type, body, mentions_json, created_at)
        VALUES
          ('pbt-m-1', '${roomId}', 1, 'user', '${owner.user.id}', 'text', '{"text":"m1"}'::jsonb, '[]'::jsonb, now()),
          ('pbt-m-2', '${roomId}', 2, 'user', '${peer.user.id}', 'text', '{"text":"m2"}'::jsonb, '[]'::jsonb, now()),
          ('pbt-m-3', '${roomId}', 3, 'user', '${owner.user.id}', 'text', '{"text":"m3"}'::jsonb, '[]'::jsonb, now());
        UPDATE hub_rooms SET last_seq = 3 WHERE id = '${roomId}';
      `);

      const reactionKey = (actorId: string, seq: number, emoji: string) =>
        `${actorId}:${seq}:${emoji}`;

      const cmdArb = arb.union([
        arb.record({
          kind: arb.constant("toggle_reaction" as const),
          who: arb.oneOf(["owner", "peer"] as const),
          seq: arb.oneOf([1, 2, 3] as const),
          emoji: arb.oneOf(["👍", "🎉", "👀"] as const),
        }),
        arb.record({
          kind: arb.constant("set_prefs" as const),
          muted: arb.bool(),
          hidden: arb.bool(),
        }),
        arb.constant({ kind: "remove_peer" as const }),
        arb.constant({ kind: "readd_peer" as const }),
        arb.constant({ kind: "probe_access" as const }),
      ]);

      await forAllAsync(
        arb.array(cmdArb, 4, 12),
        async (commands) => {
          // 每轮（含 shrink 重跑）先重置房间成员与表情状态，确保内存模型与真实 PG 状态一致。
          await hub.query(`
            DELETE FROM hub_message_reactions WHERE room_id = '${roomId}';
            INSERT INTO hub_room_members (room_id, actor_kind, actor_id, joined_at, last_read_seq, meta_xid)
            VALUES ('${roomId}', 'user', '${peer.user.id}', now(), 0, pg_current_xact_id())
            ON CONFLICT (room_id, actor_kind, actor_id) DO UPDATE SET visible_from_seq=0,last_read_seq=0;
          `);
          let peerIsMember = true;
          let peerCanReadSeed = true;
          const activeReactions = new Set<string>();
          for (const cmd of commands) {
            if (cmd.kind === "toggle_reaction") {
              const api = cmd.who === "owner" ? ownerApi : peerApi;
              const actorId = cmd.who === "owner" ? owner.user.id : peer.user.id;
              const res = await api.request(`/api/hub/rooms/${roomId}/reactions`, {
                messageSeq: cmd.seq,
                emoji: cmd.emoji,
              });
              if (cmd.who === "peer" && !peerCanReadSeed) {
                // Removing and re-adding a member does not restore earlier messages.
                expect([403, 404]).toContain(res.status);
              } else {
                const parsed = await expectJson(res, HubToggleReactionResult);
                const key = reactionKey(actorId, cmd.seq, cmd.emoji);
                const expectedActive = !activeReactions.has(key);
                expect(parsed.active).toBe(expectedActive);
                if (expectedActive) activeReactions.add(key);
                else activeReactions.delete(key);
              }
            } else if (cmd.kind === "set_prefs") {
              const res = await ownerApi.request(`/api/hub/rooms/${roomId}/prefs`, {
                muted: cmd.muted,
                hidden: cmd.hidden,
              });
              expect(res.status).toBe(200);
              const body = (await res.json()) as {
                readonly roomId: string;
                readonly muted: boolean;
                readonly hidden: boolean;
              };
              expect(body.muted).toBe(cmd.muted);
              expect(body.hidden).toBe(cmd.hidden);
            } else if (cmd.kind === "remove_peer") {
              if (peerIsMember) {
                // @effect-diagnostics-next-line globalFetch:off -- tests real Hub HTTP endpoint
                const res = await fetch(
                  `${hub.origin}/api/hub/rooms/${roomId}/members/user/${peer.user.id}`,
                  { method: "DELETE", headers: { authorization: `Bearer ${owner.token}` } },
                );
                expect(res.status).toBe(200);
                peerIsMember = false;
                peerCanReadSeed = false;
              }
            } else if (cmd.kind === "readd_peer") {
              if (!peerIsMember) {
                const res = await ownerApi.request(`/api/hub/rooms/${roomId}/members`, {
                  actorKind: "user",
                  actorId: peer.user.id,
                });
                expect(res.status).toBe(200);
                peerIsMember = true;
              }
            } else if (cmd.kind === "probe_access") {
              // Outsider is ALWAYS rejected from private room messages
              const outRes = await outsiderApi.request(
                `/api/hub/rooms/${roomId}/messages?before=10`,
              );
              expect([403, 404]).toContain(outRes.status);

              // Peer access strictly tracks current membership
              const peerRes = await peerApi.request(`/api/hub/rooms/${roomId}/messages?before=10`);
              if (peerIsMember) {
                expect(peerRes.status).toBe(200);
              } else {
                expect([403, 404]).toContain(peerRes.status);
              }
            }
          }
        },
        { seed: 502, numRuns: 5 },
      );
    });
  });
});
