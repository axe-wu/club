import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("Club 任务历史编号", (it) => {
  it.effect("按 T3 事件顺序补号，私聊、想法、子工作和普通线程不占号", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toClubMigrationInclusive: 1 });
      const drafts = [
        { id: "earlier-task", kind: "task", date: "2026-11-02", deleted: "2026-11-03" },
        { id: "dm", kind: "dm", date: "2026-10-01", deleted: null },
        { id: "idea", kind: "idea", date: "2026-10-01", deleted: null },
        { id: "later-task", kind: "task", date: "2026-11-01", deleted: null },
        { id: "ordinary-thread", kind: null, date: "2026-10-01", deleted: null },
        {
          id: "native-child",
          kind: "task",
          date: "2026-10-02",
          deleted: null,
          extra: { lineage: { relationshipToParent: "subagent" } },
        },
        {
          id: "delegated-child",
          kind: "task",
          date: "2026-10-02",
          deleted: null,
          extra: { delegatedFrom: { parentThreadId: "earlier-task" } },
        },
      ];
      for (const { id, kind, date, deleted, extra } of drafts) {
        const payload = JSON.stringify(kind === null ? {} : { club: { kind }, ...extra });
        yield* sql`
          INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
          VALUES (${id}, ${id}, 'thread.created', ${date}, ${payload})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
           interaction_mode, created_at, updated_at, deleted_at, payload_json)
          VALUES (${id}, 'project-1', ${id}, 'codex', 'codex', 'approval-required',
            'default', ${date}, ${date}, ${deleted}, ${payload})
        `;
      }
      yield* runMigrations({ toClubMigrationInclusive: 2 });
      yield* sql`INSERT INTO club_task_numbers (thread_id) VALUES ('native-child')`;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.taskNumber', 3)
        WHERE thread_id = 'native-child'
      `;
      yield* runMigrations();
      const numbered = yield* sql`
        SELECT thread_id, json_extract(payload_json, '$.taskNumber') AS number
        FROM orchestration_v2_projection_threads ORDER BY thread_id
      `;
      assert.deepEqual(numbered, [
        { thread_id: "delegated-child", number: null },
        { thread_id: "dm", number: null },
        { thread_id: "earlier-task", number: 1 },
        { thread_id: "idea", number: null },
        { thread_id: "later-task", number: 2 },
        { thread_id: "native-child", number: null },
        { thread_id: "ordinary-thread", number: null },
      ]);
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'earlier-task'`;
      yield* runMigrations();
      assert.deepEqual(
        yield* sql`SELECT thread_id, task_number FROM club_task_numbers ORDER BY task_number`,
        [
          { thread_id: "earlier-task", task_number: 1 },
          { thread_id: "later-task", task_number: 2 },
          { thread_id: "native-child", task_number: 3 },
        ],
      );
    }),
  );
});
