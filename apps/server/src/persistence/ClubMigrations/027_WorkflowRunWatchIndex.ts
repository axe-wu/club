import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keeps listActiveShellIndex and WorkflowRunWatchReactor sweeps off full payload scans.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_workflow_runs_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.workflowRuns') > 0
        ELSE 0 END
  `;
});
