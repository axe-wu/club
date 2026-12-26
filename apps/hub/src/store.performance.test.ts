import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";

import { HubBroker } from "./broker.ts";
import { withHub } from "./server.testFixture.ts";
import * as HubStore from "./store.ts";

describe("Hub PostgreSQL hot-path performance invariants", () => {
  it("installs partial indexes and serves incremental sync + primary task replay across 200 rooms", async () => {
    await withHub(true, async (hub) => {
      const indexNames = (
        await hub.query(`
            SELECT indexname FROM pg_indexes
            WHERE schemaname = current_schema()
              AND indexname IN (
                'hub_node_dispatches_room_open',
                'hub_rooms_open_task_assignee',
                'hub_rooms_activity_xid',
                'hub_room_reads_user_xid'
              )
            ORDER BY indexname
          `)
      )
        .split("\n")
        .filter(Boolean);
      expect(indexNames).toEqual([
        "hub_node_dispatches_room_open",
        "hub_room_reads_user_xid",
        "hub_rooms_activity_xid",
        "hub_rooms_open_task_assignee",
      ]);

      const owner = await hub.session("bench_owner", "Bench Owner");
      const peer = await hub.session("bench_peer", "Bench Peer");

      await hub.query(`
          INSERT INTO hub_nodes (id, owner_user_id, name, status, last_seen_at)
          VALUES ('node-bench', '${owner.user.id}', 'Bench Node', 'online', now());

          INSERT INTO hub_agents (id, node_id, owner_user_id, name, description, avatar_url, status, updated_at, meta_xid)
          VALUES
            ('agent-primary', 'node-bench', '${owner.user.id}', 'Primary', '', NULL, 'online', now(), pg_current_xact_id()),
            ('agent-helper', 'node-bench', '${owner.user.id}', 'Helper', '', NULL, 'online', now(), pg_current_xact_id());

          INSERT INTO hub_rooms (id, kind, name, visibility, owner_user_id, task_key, last_seq, created_at, updated_at, meta_xid, activity_xid)
          VALUES ('grp-main', 'group', 'Bench Group', 'private', '${owner.user.id}', 'BENCH', 0, now(), now(), pg_current_xact_id(), pg_current_xact_id());

          INSERT INTO hub_room_members (room_id, actor_kind, actor_id, joined_at, last_read_seq, meta_xid)
          VALUES
            ('grp-main', 'user', '${owner.user.id}', now(), 0, pg_current_xact_id()),
            ('grp-main', 'user', '${peer.user.id}', now(), 0, pg_current_xact_id()),
            ('grp-main', 'agent', 'agent-primary', now(), 0, pg_current_xact_id()),
            ('grp-main', 'agent', 'agent-helper', now(), 0, pg_current_xact_id());

          INSERT INTO hub_rooms (
            id, kind, name, visibility, owner_user_id, parent_room_id,
            task_key, task_number, group_task_seq, assignee_agent_id, task_status,
            last_seq, created_at, updated_at, meta_xid, activity_xid
          )
          SELECT
            'task-' || g,
            'task',
            'Bench Task ' || g,
            'private',
            '${owner.user.id}',
            'grp-main',
            'BENCH',
            g,
            g,
            'agent-primary',
            CASE WHEN g <= 50 THEN 'open' ELSE 'done' END,
            30,
            now(),
            now(),
            pg_current_xact_id(),
            pg_current_xact_id()
          FROM generate_series(1, 200) g;

          INSERT INTO hub_messages (
            id, room_id, seq, sender_kind, sender_id, msg_type, body, mentions_json, created_at
          )
          SELECT
            'm-' || g || '-' || s,
            'task-' || g,
            s,
            CASE WHEN s % 3 = 0 THEN 'agent' ELSE 'user' END,
            CASE WHEN s % 3 = 0 THEN 'agent-helper' ELSE '${peer.user.id}' END,
            'text',
            jsonb_build_object('text', 'message ' || s),
            CASE WHEN s % 5 = 0 THEN '[{"actorKind":"agent","actorId":"agent-helper"}]'::jsonb ELSE '[]'::jsonb END,
            now()
          FROM generate_series(1, 200) g
          CROSS JOIN generate_series(1, 30) s;

          INSERT INTO hub_node_dispatches (
            id, node_id, room_id, agent_id, trigger_seq, status, created_at
          )
          SELECT
            'disp-' || g || '-' || s,
            'node-bench',
            'task-' || g,
            'agent-primary',
            s,
            'done',
            now()
          FROM generate_series(1, 200) g
          CROSS JOIN generate_series(1, 20) s;

          ANALYZE;
        `);

      const pgLayer = Layer.merge(
        PgClient.layer({
          url: Redacted.make(hub.databaseUrl),
          maxConnections: 5,
          transformResultNames: (name) =>
            name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
          transformJson: false,
        }),
        NodeServices.layer,
      );
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- withHub manages the real PostgreSQL instance for this integration test.
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* HubStore.make(new HubBroker(), undefined);
          const initial = yield* store.sync(
            owner.user.id,
            {
              type: "sync.hello",
              metadataCursor: null,
              roomCursors: {},
              protocolVersion: 4,
              features: ["agentDm"],
            },
            "",
          );
          expect(initial.type).toBe("sync.delta");
          const cursor = initial.metadataCursor;

          const roomCursors: Record<string, number | null> = { "grp-main": 0 };
          for (let g = 1; g <= 50; g++) {
            roomCursors[`task-${g}`] = g === 1 ? 29 : 30;
          }

          const replayWarmup = yield* store.listRecentPrimaryTaskMessages("node-bench");
          expect(replayWarmup.length).toBeGreaterThan(0);

          const res = yield* store.sync(
            owner.user.id,
            {
              type: "sync.hello",
              metadataCursor: cursor,
              roomCursors,
              protocolVersion: 4,
              features: ["agentDm"],
            },
            "",
          );
          expect(res.messages.length).toBe(1);

          const replay = yield* store.listRecentPrimaryTaskMessages("node-bench");
          expect(replay.length).toBe(replayWarmup.length);
        }).pipe(Effect.provide(pgLayer)),
      );
    });
  });
});
