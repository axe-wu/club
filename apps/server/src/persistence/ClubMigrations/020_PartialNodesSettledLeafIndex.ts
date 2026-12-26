import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { createSettledLeafIndex } from "../Migrations/083_CommandReadIndexes.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only older builds of 083 created the full index. Never rebuild the partial one.
  const [index] = yield* sql<{ readonly partial: number }>`
    SELECT partial FROM pragma_index_list('orchestration_v2_projection_nodes')
    WHERE name = 'orchestration_v2_projection_nodes_settled_leaf_idx'
  `;
  if (index?.partial === 1) return;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_nodes_settled_leaf_idx`;
  yield* createSettledLeafIndex;
});
