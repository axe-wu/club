import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE club_private_inputs (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      body TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE club_conversation_read_positions (
      thread_id TEXT NOT NULL,
      native_thread_id TEXT NOT NULL,
      root_thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (thread_id, native_thread_id, root_thread_id)
    )
  `;
});
