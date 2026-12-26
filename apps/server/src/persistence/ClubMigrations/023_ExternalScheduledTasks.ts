import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS club_external_scheduled_tasks (
      record_id TEXT PRIMARY KEY NOT NULL,
      provider_driver TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      provider_session_id TEXT,
      external_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      club_agent_id TEXT,
      club_dm_thread_id TEXT,
      title TEXT NOT NULL,
      prompt_summary TEXT,
      schedule_summary TEXT NOT NULL,
      lifetime TEXT NOT NULL,
      status TEXT NOT NULL,
      source_tool_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      dismissed_at TEXT
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_club_external_scheduled_tasks_identity
    ON club_external_scheduled_tasks(provider_driver, provider_instance_id, external_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_club_external_scheduled_tasks_visible
    ON club_external_scheduled_tasks(dismissed_at, status, updated_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_club_external_scheduled_tasks_session
    ON club_external_scheduled_tasks(provider_session_id, lifetime, status)
    WHERE provider_session_id IS NOT NULL
  `;
});
