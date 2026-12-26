import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE club_external_scheduled_tasks ADD COLUMN schedule_kind TEXT`;
  yield* sql`ALTER TABLE club_external_scheduled_tasks ADD COLUMN run_at TEXT`;
  yield* sql`ALTER TABLE club_external_scheduled_tasks ADD COLUMN interval_seconds INTEGER`;
  yield* sql`ALTER TABLE club_external_scheduled_tasks ADD COLUMN cron_expression TEXT`;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_club_external_scheduled_tasks_run_at
    ON club_external_scheduled_tasks(run_at)
    WHERE status IN ('active', 'paused') AND run_at IS NOT NULL
  `;
});
