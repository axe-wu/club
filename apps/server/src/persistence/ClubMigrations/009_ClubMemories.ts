import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE club_memories (
      scope_type TEXT NOT NULL CHECK (scope_type IN ('agent', 'owner', 'room')),
      scope_id TEXT NOT NULL,
      content TEXT NOT NULL,
      version INTEGER NOT NULL,
      updated_at TEXT,
      updated_by TEXT,
      PRIMARY KEY (scope_type, scope_id)
    )
  `;
  yield* sql`
    CREATE TABLE club_memory_operations (
      operation_id TEXT PRIMARY KEY NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE club_owner_memory_binding (
      hub_url TEXT PRIMARY KEY NOT NULL,
      owner_session TEXT NOT NULL,
      owner_user_id TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE club_memory_deliveries (
      provider_thread_id TEXT PRIMARY KEY NOT NULL,
      native_thread_id TEXT NOT NULL,
      sections_json TEXT NOT NULL,
      owner_scope_id TEXT
    )
  `;
});
