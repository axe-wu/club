import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Club Hub 会话里非派发触发（续跑）的 Run：节点重连时据此补发回复。
 * ClubHubBridge.pendingReplies 必须逐字使用同一条件，SQLite 才会用下面的部分索引，
 * 不再扫遍全部 Club 会话的 Run 并逐行解析 payload。
 */
export const CLUB_HUB_CONTINUATION_RUN_CONDITION = `thread_id GLOB 'club-hub:*'
  AND json_valid(payload_json)
  AND json_extract(payload_json, '$.userMessageId') NOT GLOB 'club-hub:*'
  AND json_extract(payload_json, '$.userMessageId') NOT GLOB 'club-hub-msg:*'`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 派发触发的 Run 占绝大多数且永不写回执，只为续跑建索引。
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS club_hub_continuation_runs_idx
    ON orchestration_v2_projection_runs(thread_id, status, run_id)
    WHERE ${CLUB_HUB_CONTINUATION_RUN_CONDITION}
  `);
});
