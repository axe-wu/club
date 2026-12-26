import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS club_confirm_requests (
      confirm_id TEXT PRIMARY KEY NOT NULL,
      source_thread_id TEXT NOT NULL,
      source_run_id TEXT NOT NULL,
      source_agent_id TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      batch_items_json TEXT,
      source_meta_json TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'executing', 'executed', 'failed', 'declined', 'expired', 'cancelled')),
      answered_from TEXT,
      result_summary TEXT,
      failure TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS club_confirm_requests_source_run_idx
    ON club_confirm_requests(source_thread_id, source_run_id, action_kind, status)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS club_confirm_requests_idempotency_idx
    ON club_confirm_requests(idempotency_key)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS club_confirm_request_cards (
      turn_item_id TEXT PRIMARY KEY NOT NULL,
      confirm_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      is_primary INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS club_confirm_request_cards_confirm_idx
    ON club_confirm_request_cards(confirm_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_waiting_club_confirm_idx
    ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'club_confirm_request' AND status = 'waiting'
  `;
});
