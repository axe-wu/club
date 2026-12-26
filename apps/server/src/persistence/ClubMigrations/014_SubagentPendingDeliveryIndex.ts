import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * 已终态但尚未投递唤醒（completion_delivery_state = 'pending'）的应用托管子任务。
 * ProjectionStore.getRecoveryThreadIds("delegated-completions") 逐字复用同一谓词，
 * 让启动恢复直接命中此部分索引而不扫全表。
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_pending_delivery_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id)
    WHERE origin = 'app_owned'
      AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND completion_delivery_state = 'pending'
  `;
});
