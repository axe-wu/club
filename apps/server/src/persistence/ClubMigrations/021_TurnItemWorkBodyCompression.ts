import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Stores raw-deflated large work payloads (command_execution/dynamic_tool output & long input,
  // reasoning text) beside payload_json so SQL json_extract/partial indexes keep working while
  // eliminating overflow-page bloat. Metadata-only ALTER TABLE completes in O(1).
  yield* sql`
    ALTER TABLE orchestration_v2_projection_turn_items
    ADD COLUMN work_body_z BLOB
  `;
});
