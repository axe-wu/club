import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 清理子工作的显示编号，已分配过的号码仍保留，避免旧回执指向其他任务。
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(payload_json, '$.taskNumber')
    WHERE json_type(payload_json, '$.taskNumber') IS NOT NULL
      AND json_extract(payload_json, '$.club.kind') = 'task'
      AND (json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        OR json_extract(payload_json, '$.delegatedFrom') IS NOT NULL)
  `;
});
