import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS club_task_trackings (
      tracking_id TEXT PRIMARY KEY NOT NULL,
      dm_thread_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      task_thread_ids_json TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL,
      wake_generation INTEGER NOT NULL DEFAULT 0,
      wake_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      woken_at TEXT,
      cancelled_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_club_task_trackings_dm_status
    ON club_task_trackings (dm_thread_id, status, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_club_task_trackings_status
    ON club_task_trackings (status)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS club_watch_wakes (
      watch_thread_id TEXT PRIMARY KEY NOT NULL,
      dm_thread_id TEXT NOT NULL,
      scheduled_task_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      status TEXT NOT NULL,
      wake_generation INTEGER NOT NULL DEFAULT 0,
      wake_message_id TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_club_watch_wakes_status
    ON club_watch_wakes (status)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS club_task_tracking_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    )
  `;
});
