import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 原线程删除或投影重建都不释放编号。
  yield* sql`
    CREATE TABLE club_task_numbers (
      task_number INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT UNIQUE NOT NULL
    )
  `;
  yield* sql`
    INSERT INTO club_task_numbers (thread_id)
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads thread
    WHERE json_extract(thread.payload_json, '$.club.kind') = 'task'
      AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(thread.payload_json, '$.delegatedFrom') IS NULL
    ORDER BY (
      SELECT event.sequence FROM orchestration_v2_events event
      WHERE event.thread_id = thread.thread_id AND event.event_type = 'thread.created'
      ORDER BY event.sequence LIMIT 1
    ) NULLS LAST, thread.created_at, thread.thread_id
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_threads AS thread
    SET payload_json = json_set(thread.payload_json, '$.taskNumber', number.task_number)
    FROM club_task_numbers AS number
    WHERE number.thread_id = thread.thread_id
  `;
});
