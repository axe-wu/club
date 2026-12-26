import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE club_hub_reply_receipts (
      run_id TEXT PRIMARY KEY NOT NULL
    )
  `;
});
