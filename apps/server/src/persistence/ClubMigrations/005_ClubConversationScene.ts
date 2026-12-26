import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE club_conversation_read_positions ADD COLUMN scene_key TEXT`;
  yield* sql`
    CREATE INDEX club_finished_send_idx ON orchestration_v2_projection_turn_items (
      thread_id, json_extract(payload_json, '$.context.clubDeliveryNotice.finishedSenderRunId')
    )
    WHERE type = 'user_message'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.context.clubDeliveryNotice.finishedSenderRunId') IS NOT NULL
  `;
});
