import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import { compactNodePayloadJson, compressTurnItemPayload } from "./projectionPayloadCodec.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /** Deletes events the projections already cover once they are older than the retained history. */
  readonly pruneEventStore: (
    betweenPages?: Effect.Effect<void>,
    options?: { readonly offline?: boolean },
  ) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly reclaimableBytes: number;
      readonly slimmedNodeCount?: number;
      readonly slimmedTurnItemCount?: number;
    },
    ProjectionMaintenanceError
  >;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;
const ONLINE_SLIM_BATCH_SIZE = 200;
const OFFLINE_SLIM_BATCH_SIZE = 2000;
const ONLINE_SLIM_MAX_ROWS_PER_PASS = 4000;
const PROJECTION_NODES_SLIM_ROWID = "projection-nodes-slim-rowid";
const PROJECTION_TURN_ITEMS_SLIM_ROWID = "projection-turn-items-slim-rowid";

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT json_extract(payload_json, '$.promptSequence') AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND json_type(payload_json, '$.promptSequence') = 'integer'
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      const keptHeadReferences = yield* sql<{ readonly prompt_sequence: number }>`
        SELECT json_extract(event.payload_json, '$.promptSequence') AS prompt_sequence
        FROM (
          SELECT MAX(sequence) AS sequence FROM orchestration_events
          GROUP BY aggregate_kind, stream_id
        ) AS heads
        JOIN orchestration_events AS event ON event.sequence = heads.sequence
        WHERE heads.sequence <= ${throughSequence}
          AND event.event_type IN ('subagent.updated', 'turn-item.updated')
          AND json_type(event.payload_json, '$.promptSequence') = 'integer'
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of keptHeadReferences) referenced.add(row.prompt_sequence);
      yield* betweenPages;
      let referencesThrough = head;
      let deleted = 0;
      let cursor = 0;
      while (cursor < throughSequence) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND json_extract(event.payload_json, '$.status') = 'running' THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.sequence = (
                SELECT MAX(newer.sequence) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND json_type(payload_json, '$.promptSequence') = 'integer'
                    THEN json_extract(payload_json, '$.promptSequence')
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              const obsolete = candidates.filter((sequence) => !referenced.has(sequence));
              if (obsolete.length === 0) return 0;
              yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
              return obsolete.length;
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? throughSequence;
      }
      return deleted;
    });

    const readChanges = Effect.fnUntraced(function* () {
      const [row] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
      return row?.count ?? 0;
    });

    // Offline repair holds exclusive access, so set-based deletes in one transaction skip per-page commits and correlated head lookups.
    const pruneEventsOffline = Effect.fnUntraced(function* (throughSequence: number, head: number) {
      if (throughSequence <= 0) return 0;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_stream_heads (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_stream_heads`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_stream_heads (sequence)
              SELECT MAX(sequence) FROM orchestration_events
              GROUP BY aggregate_kind, stream_id
            `;
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_keep_sequences (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_keep_sequences`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT sequence FROM _prune_stream_heads
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT json_extract(event.payload_json, '$.promptSequence')
              FROM _prune_stream_heads AS heads
              JOIN orchestration_events AS event ON event.sequence = heads.sequence
              WHERE heads.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
                AND json_type(event.payload_json, '$.promptSequence') = 'integer'
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT json_extract(payload_json, '$.promptSequence')
              FROM orchestration_events
              WHERE sequence > ${throughSequence}
                AND sequence <= ${head}
                AND event_type IN ('subagent.updated', 'turn-item.updated')
                AND json_type(payload_json, '$.promptSequence') = 'integer'
            `;
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence <= ${throughSequence}
                AND application_event_version <> 1
                AND event_type <> 'thread.created'
                AND NOT (
                  event_type = 'run.updated'
                  AND json_extract(payload_json, '$.status') = 'running'
                )
                AND NOT EXISTS (
                  SELECT 1 FROM _prune_keep_sequences AS keep
                  WHERE keep.sequence = orchestration_events.sequence
                )
            `;
            return yield* readChanges();
          }),
        )
        .pipe(
          Effect.ensuring(
            sql`DROP TABLE IF EXISTS _prune_keep_sequences`.pipe(
              Effect.andThen(sql`DROP TABLE IF EXISTS _prune_stream_heads`),
              Effect.ignore,
            ),
          ),
        );
    });

    const pruneImportedLegacyHistoryOffline = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_events
            WHERE application_event_version = 1
              AND sequence <= ${throughSequence}
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_events.stream_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedEventCount = yield* readChanges();
          yield* sql`
            DELETE FROM orchestration_command_receipts
            WHERE rowid <= ${throughReceiptRowId}
              AND command_type = 'legacy'
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_command_receipts.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedReceiptCount = yield* readChanges();
          return { deletedEventCount, deletedReceiptCount };
        }),
      );
    });

    // Incrementally rewrites legacy nodes (stripping duplicated scalar columns from payload_json)
    // and legacy turn_items (compressing large work bodies into work_body_z) using monotonic rowid
    // cursors stored in projection metadata. New writes are already compact/compressed, so once a
    // cursor reaches MAX(rowid) subsequent passes do zero work.
    const slimLegacyProjections = Effect.fnUntraced(function* (
      nodesCursorStart: number,
      turnItemsCursorStart: number,
      now: DateTime.Utc,
      betweenPages: Effect.Effect<void>,
      offline: boolean,
    ) {
      const batchSize = offline ? OFFLINE_SLIM_BATCH_SIZE : ONLINE_SLIM_BATCH_SIZE;
      const rowBudget = offline ? Number.POSITIVE_INFINITY : ONLINE_SLIM_MAX_ROWS_PER_PASS;

      let slimmedNodeCount = 0;
      let slimmedTurnItemCount = 0;
      let scannedRows = 0;

      const [maxNodeRow] = yield* sql<{ readonly max_rowid: number }>`
        SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM orchestration_v2_projection_nodes
      `.pipe(NodeSqliteClient.readOnly);
      const maxNodeRowId = maxNodeRow?.max_rowid ?? 0;
      let nodeCursor = nodesCursorStart;
      while (nodeCursor < maxNodeRowId && scannedRows < rowBudget) {
        const rows = yield* sql<{ readonly row_id: number; readonly payload_json: string }>`
          SELECT rowid AS row_id, payload_json
          FROM orchestration_v2_projection_nodes
          WHERE rowid > ${nodeCursor} AND rowid <= ${maxNodeRowId}
          ORDER BY rowid ASC
          LIMIT ${batchSize}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) {
          nodeCursor = maxNodeRowId;
          break;
        }
        scannedRows += rows.length;
        const updates: Array<readonly [number, string, string]> = [];
        for (const row of rows) {
          const compacted = compactNodePayloadJson(row.payload_json);
          if (compacted.changed)
            updates.push([row.row_id, row.payload_json, compacted.compactJson]);
        }
        nodeCursor = rows.at(-1)!.row_id;
        if (!offline) yield* Effect.yieldNow;
        const applied = yield* sql.withTransaction(
          Effect.gen(function* () {
            let updatedCount = 0;
            for (const [rowId, originalPayloadJson, compactJson] of updates) {
              // CAS on original payload_json so a concurrent foreground commit is never overwritten.
              const matched = yield* sql<{ readonly matched: number }>`
                UPDATE orchestration_v2_projection_nodes
                SET payload_json = ${compactJson}
                WHERE rowid = ${rowId} AND payload_json = ${originalPayloadJson}
                RETURNING 1 AS matched
              `;
              updatedCount += matched.length;
            }
            yield* writeMetadata(PROJECTION_NODES_SLIM_ROWID, nodeCursor, now);
            return updatedCount;
          }),
        );
        slimmedNodeCount += applied;
        if (!offline) {
          yield* Effect.yieldNow;
          yield* betweenPages;
        }
      }

      const [maxItemRow] = yield* sql<{ readonly max_rowid: number }>`
        SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM orchestration_v2_projection_turn_items
      `.pipe(NodeSqliteClient.readOnly);
      const maxItemRowId = maxItemRow?.max_rowid ?? 0;
      let itemCursor = turnItemsCursorStart;
      while (itemCursor < maxItemRowId && scannedRows < rowBudget) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly type: string;
          readonly payload_json: string;
          readonly work_body_z: Uint8Array | null;
        }>`
          SELECT rowid AS row_id, type, payload_json, work_body_z
          FROM orchestration_v2_projection_turn_items
          WHERE rowid > ${itemCursor} AND rowid <= ${maxItemRowId}
          ORDER BY rowid ASC
          LIMIT ${batchSize}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) {
          itemCursor = maxItemRowId;
          break;
        }
        scannedRows += rows.length;
        const updates: Array<readonly [number, string, string, Uint8Array]> = [];
        for (const row of rows) {
          if (row.work_body_z !== null) continue;
          const compressed = compressTurnItemPayload(row.type, row.payload_json);
          if (compressed.changed && compressed.workBodyZ !== null) {
            updates.push([
              row.row_id,
              row.payload_json,
              compressed.payloadJson,
              compressed.workBodyZ,
            ]);
          }
        }
        itemCursor = rows.at(-1)!.row_id;
        if (!offline) yield* Effect.yieldNow;
        const applied = yield* sql.withTransaction(
          Effect.gen(function* () {
            let updatedCount = 0;
            for (const [rowId, originalPayloadJson, nextPayloadJson, workBodyZ] of updates) {
              // CAS on original payload_json + NULL work_body_z so a newer foreground write wins.
              const matched = yield* sql<{ readonly matched: number }>`
                UPDATE orchestration_v2_projection_turn_items
                SET payload_json = ${nextPayloadJson}, work_body_z = ${workBodyZ}
                WHERE rowid = ${rowId}
                  AND work_body_z IS NULL
                  AND payload_json = ${originalPayloadJson}
                RETURNING 1 AS matched
              `;
              updatedCount += matched.length;
            }
            yield* writeMetadata(PROJECTION_TURN_ITEMS_SLIM_ROWID, itemCursor, now);
            return updatedCount;
          }),
        );
        slimmedTurnItemCount += applied;
        if (!offline) {
          yield* Effect.yieldNow;
          yield* betweenPages;
        }
      }

      return { slimmedNodeCount, slimmedTurnItemCount };
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
          deletedEventCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly imported: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            receipt.command_type = 'legacy' AND receipt.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = receipt.aggregate_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.rowid > ${cursor} AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.command_id);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount };
    });

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (
        betweenPages: Effect.Effect<void> = Effect.void,
        options?: { readonly offline?: boolean },
      ) {
        const offline = options?.offline === true;
        const now = yield* DateTime.now;
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections',
            ${EVENT_LOG_PRUNE_MARK},
            ${EVENT_LOG_PRUNED_THROUGH},
            ${PROJECTION_NODES_SLIM_ROWID},
            ${PROJECTION_TURN_ITEMS_SLIM_ROWID}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        const nodesSlimCursor = read(PROJECTION_NODES_SLIM_ROWID)?.last_sequence ?? 0;
        const turnItemsSlimCursor = read(PROJECTION_TURN_ITEMS_SLIM_ROWID)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += offline
            ? yield* pruneEventsOffline(throughSequence, head)
            : yield* pruneEvents(throughSequence, head, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        const throughReceiptRowId = bounds[0]?.receipt_row_id ?? 0;
        const legacy = offline
          ? yield* pruneImportedLegacyHistoryOffline(head, throughReceiptRowId)
          : yield* pruneImportedLegacyHistory(head, throughReceiptRowId, betweenPages);
        deletedEventCount += legacy.deletedEventCount;

        // Guard against older databases opened before Club migration 021 added work_body_z.
        const hasWorkBodyColumn =
          (yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info('orchestration_v2_projection_turn_items')
            WHERE name = 'work_body_z'
          `.pipe(NodeSqliteClient.readOnly)).length > 0;
        const slimmed = hasWorkBodyColumn
          ? yield* slimLegacyProjections(
              nodesSlimCursor,
              turnItemsSlimCursor,
              now,
              betweenPages,
              offline,
            )
          : { slimmedNodeCount: 0, slimmedTurnItemCount: 0 };

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          reclaimableBytes,
          slimmedNodeCount: slimmed.slimmedNodeCount,
          slimmedTurnItemCount: slimmed.slimmedTurnItemCount,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({ pruneEventStore });
  }),
);
