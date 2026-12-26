import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Club 记忆 Dreaming 的增量游标、拒收冷却与已忽略主题指纹。 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS club_memory_dream_state (
      owner_scope_id TEXT PRIMARY KEY,
      last_dream_at TEXT,
      last_attempt_at TEXT,
      last_scanned_message_at TEXT,
      consecutive_declines INTEGER NOT NULL DEFAULT 0,
      cooldown_until TEXT,
      last_agent_id TEXT,
      last_status TEXT,
      last_error TEXT
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS club_memory_dream_dismissals (
      owner_scope_id TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      topic_fingerprint TEXT NOT NULL,
      summary TEXT NOT NULL,
      dismissed_at TEXT NOT NULL,
      PRIMARY KEY (owner_scope_id, scope_type, scope_id, topic_fingerprint)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS club_memory_dream_dismissals_owner_time_idx
      ON club_memory_dream_dismissals(owner_scope_id, dismissed_at DESC)
  `;
});
