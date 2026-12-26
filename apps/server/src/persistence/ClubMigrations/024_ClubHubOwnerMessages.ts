import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE club_hub_owner_messages (
      sequence INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL UNIQUE
    )
  `;
  yield* sql`
    CREATE INDEX club_hub_owner_messages_thread_idx
    ON club_hub_owner_messages (thread_id, sequence)
  `;
  // Initial user events only. No backfill, including on a projection rebuild or a later steer promotion.
  yield* sql`
    CREATE TRIGGER club_hub_queue_owner_message AFTER INSERT ON orchestration_events
    WHEN NEW.aggregate_kind = 'thread' AND NEW.application_event_version = 2
      AND NEW.event_type = 'message.updated'
      AND NEW.stream_id GLOB 'club-hub:*'
      AND json_extract(NEW.payload_json, '$.role') = 'user'
      AND json_extract(NEW.payload_json, '$.createdBy') = 'user'
      AND json_extract(NEW.payload_json, '$.creationSource') IN ('web', 'mobile')
      AND json_extract(NEW.payload_json, '$.context.clubMemoryInput.ownerScopeId') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = NEW.stream_id AND archived_at IS NULL AND deleted_at IS NULL
          AND json_extract(payload_json, '$.club.kind') = 'task'
          AND thread_id = 'club-hub:' || json_extract(payload_json, '$.club.hubRoomId')
            || ':' || json_extract(payload_json, '$.club.agentId')
          AND json_extract(payload_json, '$.linkOrigin') IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages
        WHERE message_id = json_extract(NEW.payload_json, '$.id')
      )
    BEGIN
      INSERT OR IGNORE INTO club_hub_owner_messages (sequence, thread_id, message_id)
      VALUES (NEW.sequence, NEW.stream_id, json_extract(NEW.payload_json, '$.id'));
    END
  `;
});
