import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS club_finished_publication_idx ON orchestration_v2_projection_turn_items (
      thread_id, json_extract(payload_json, '$.context.clubPublication.finishedSenderRunId')
    )
    WHERE type = 'user_message'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.context.clubPublication.finishedSenderRunId') IS NOT NULL
  `;
});
