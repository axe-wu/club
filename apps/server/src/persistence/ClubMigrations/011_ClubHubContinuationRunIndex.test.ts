import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { CLUB_HUB_CONTINUATION_RUN_CONDITION } from "./011_ClubHubContinuationRunIndex.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("Club 续跑回复索引", (it) => {
  it.effect("重连补发只走续跑 Run 的部分索引，派发触发与非 Club 会话的 Run 不进索引", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const runs = [
        ["dispatch", "club-hub:room:agent", "club-hub:dispatch-1"],
        ["synced", "club-hub:room:agent", "club-hub-msg:room:3"],
        ["continuation", "club-hub:room:agent", "wake-1"],
        ["settled", "club-hub:room:agent", "wake-2"],
        ["ordinary", "thread-1", "message-1"],
      ] as const;
      for (const [index, [runId, threadId, userMessageId]] of runs.entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json
          )
          VALUES (${runId}, ${threadId}, ${index}, 'codex', 'completed',
            '2026-12-07T00:00:00.000Z', ${JSON.stringify({ userMessageId })})
        `;
      }
      yield* sql`INSERT INTO club_hub_reply_receipts (run_id) VALUES ('settled')`;
      const pending = sql.unsafe<{ readonly run_id: string }>(`
        SELECT run.run_id FROM orchestration_v2_projection_runs AS run
        WHERE ${CLUB_HUB_CONTINUATION_RUN_CONDITION}
          AND run.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
          AND NOT EXISTS (SELECT 1 FROM club_hub_reply_receipts WHERE run_id = run.run_id)
      `);
      assert.deepEqual(yield* pending, [{ run_id: "continuation" }]);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(`
        EXPLAIN QUERY PLAN SELECT run.run_id FROM orchestration_v2_projection_runs AS run
        WHERE ${CLUB_HUB_CONTINUATION_RUN_CONDITION}
          AND run.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
          AND NOT EXISTS (SELECT 1 FROM club_hub_reply_receipts WHERE run_id = run.run_id)
      `);
      assert.isTrue(plan.some(({ detail }) => detail.includes("club_hub_continuation_runs_idx")));
      const indexed = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM orchestration_v2_projection_runs INDEXED BY club_hub_continuation_runs_idx
        WHERE ${sql.unsafe(CLUB_HUB_CONTINUATION_RUN_CONDITION)}
      `;
      assert.deepEqual(indexed, [{ count: 2 }]);
    }),
  );
});
