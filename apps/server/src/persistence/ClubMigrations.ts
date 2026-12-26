import { DATABASE_MIGRATION_PROGRESS_MESSAGE } from "@t3tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import {
  CLUB_FOLD_RUN_ONLY,
  latestMigrationId,
  readMigrationHistory,
  type MigrationRow,
} from "./migrationHistory.ts";

const clubMigrationEntries = [
  [1, "ClubGroups", () => import("./ClubMigrations/001_ClubGroups.ts")],
  [2, "ClubTaskNumbers", () => import("./ClubMigrations/002_ClubTaskNumbers.ts")],
  [3, "RemoveChildTaskNumbers", () => import("./ClubMigrations/003_RemoveChildTaskNumbers.ts")],
  [4, "ClubConversationInputs", () => import("./ClubMigrations/004_ClubConversationInputs.ts")],
  [5, "ClubConversationScene", () => import("./ClubMigrations/005_ClubConversationScene.ts")],
  [6, "ScheduledTaskClub", () => import("./ClubMigrations/006_ScheduledTaskClub.ts")],
  [7, "ClubTaskTrackings", () => import("./ClubMigrations/007_ClubTaskTrackings.ts")],
  [8, "ClubHubReplyReceipts", () => import("./ClubMigrations/008_ClubHubReplyReceipts.ts")],
  [9, "ClubMemories", () => import("./ClubMigrations/009_ClubMemories.ts")],
  [10, "ClubConfirmRequests", () => import("./ClubMigrations/010_ClubConfirmRequests.ts")],
  [
    11,
    "ClubHubContinuationRunIndex",
    () => import("./ClubMigrations/011_ClubHubContinuationRunIndex.ts"),
  ],
  [
    12,
    "DropCommandReceiptSequenceIndex",
    () => import("./ClubMigrations/012_DropCommandReceiptSequenceIndex.ts"),
  ],
  [13, "DropClubGroupTables", () => import("./ClubMigrations/013_DropClubGroupTables.ts")],
  [
    14,
    "SubagentPendingDeliveryIndex",
    () => import("./ClubMigrations/014_SubagentPendingDeliveryIndex.ts"),
  ],
  [
    15,
    "ClubTaskTrackingCancelReason",
    () => import("./ClubMigrations/015_ClubTaskTrackingCancelReason.ts"),
  ],
  [
    16,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./ClubMigrations/016_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [
    CLUB_FOLD_RUN_ONLY.id,
    "TurnItemFoldPlanningIndexes",
    () => import("./ClubMigrations/017_TurnItemFoldPlanningIndexes.ts"),
  ],
  [18, "ScheduledTaskGateScript", () => import("./ClubMigrations/018_ScheduledTaskGateScript.ts")],
  [19, "EffectOutboxPruneIndex", () => import("./ClubMigrations/019_EffectOutboxPruneIndex.ts")],
  [
    20,
    "PartialNodesSettledLeafIndex",
    () => import("./ClubMigrations/020_PartialNodesSettledLeafIndex.ts"),
  ],
  [
    21,
    "TurnItemWorkBodyCompression",
    () => import("./ClubMigrations/021_TurnItemWorkBodyCompression.ts"),
  ],
  [
    22,
    "ClubFinishedPublicationIndex",
    () => import("./ClubMigrations/022_ClubFinishedPublicationIndex.ts"),
  ],
  [23, "ExternalScheduledTasks", () => import("./ClubMigrations/023_ExternalScheduledTasks.ts")],
  [24, "ClubHubOwnerMessages", () => import("./ClubMigrations/024_ClubHubOwnerMessages.ts")],
  [
    25,
    "ExternalScheduledTaskScheduleFields",
    () => import("./ClubMigrations/025_ExternalScheduledTaskScheduleFields.ts"),
  ],
  [26, "ClubMemoryDreaming", () => import("./ClubMigrations/026_ClubMemoryDreaming.ts")],
  [27, "WorkflowRunWatchIndex", () => import("./ClubMigrations/027_WorkflowRunWatchIndex.ts")],
] as const;

export const clubMigrationManifest = clubMigrationEntries.map(([id, name]) => [id, name] as const);
export const CLUB_BUILD_MIGRATION_HEAD = Math.max(...clubMigrationManifest.map(([id]) => id));

function incompatibleClubMigrations(recorded: ReadonlyArray<MigrationRow>): string[] {
  const latest = latestMigrationId(recorded);
  const names = new Map(recorded.map(({ id, name }) => [id, name]));
  const skipped = clubMigrationManifest.flatMap(([id, name]) => {
    const actual = names.get(id);
    // Older builds force both covering indexes. A distinct name makes them reject a lean
    // database during preflight, even if an upgrade stopped immediately after step 17.
    if (id === CLUB_FOLD_RUN_ONLY.id && actual === CLUB_FOLD_RUN_ONLY.name) return [];
    return id > latest || actual === name
      ? []
      : [`${id}_${name} (recorded: ${actual ?? "nothing"})`];
  });
  return [
    ...skipped,
    ...recorded
      .filter(({ id }) => id < 1 || id > CLUB_BUILD_MIGRATION_HEAD)
      .map(({ id, name }) => `${id}_${name}`),
  ];
}

export function clubMigrationHistoryError(
  recorded: ReadonlyArray<MigrationRow>,
): string | undefined {
  const incompatible = incompatibleClubMigrations(recorded);
  return incompatible.length === 0
    ? undefined
    : `Club 迁移账本与当前版本不兼容：${incompatible.join(", ")}。`;
}

// 旧账本只占用 88–92。此映射与后续上游和 Club 迁移版本无关。
export const CLUB_UPSTREAM_BASELINE = 87;
const legacyManifest = clubMigrationManifest.slice(0, 5);

function legacyClubMigrations(recorded: ReadonlyArray<MigrationRow>): MigrationRow[] {
  const tail = recorded
    .filter(({ id }) => id > CLUB_UPSTREAM_BASELINE)
    .toSorted((a, b) => a.id - b.id);
  return tail.every(
    ({ id, name }, index) =>
      id === CLUB_UPSTREAM_BASELINE + index + 1 && name === legacyManifest[index]?.[1],
  )
    ? tail
    : [];
}

export function reconciledLegacyClubHistory(
  recorded: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  return legacyClubMigrations(recorded).length === 0
    ? recorded
    : recorded.filter(({ id }) => id <= CLUB_UPSTREAM_BASELINE);
}

const ensureClubLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS club_sql_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      name TEXT NOT NULL
    )
  `;
});

export const transferLegacyClubMigrations = Effect.fn("transferLegacyClubMigrations")(function* (
  upstreamHistory: ReadonlyArray<MigrationRow>,
) {
  const legacy = legacyClubMigrations(upstreamHistory);
  if (legacy.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  yield* ensureClubLedger;
  for (const { id, name } of legacy) {
    const clubId = id - CLUB_UPSTREAM_BASELINE;
    const [existing] = yield* sql<{ readonly name: string }>`
      SELECT name FROM club_sql_migrations WHERE migration_id = ${clubId}
    `;
    if (existing === undefined) {
      const inserted = yield* sql`
        INSERT OR ABORT INTO club_sql_migrations (migration_id, created_at, name)
        SELECT ${clubId}, created_at, name
        FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}
        RETURNING migration_id
      `;
      if (inserted.length !== 1) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: `未能迁出 Club 迁移记录 ${id}_${name}。`,
        });
      }
    } else if (existing.name !== name) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: `Club 迁移账本与当前版本不兼容：${clubId}_${name} (recorded: ${existing.name})。`,
      });
    }
    const deleted = yield* sql`
      DELETE FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}
      RETURNING migration_id
    `;
    if (deleted.length !== 1) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: `未能删除旧账本中的 Club 迁移记录 ${id}_${name}。`,
      });
    }
  }
});

export const runClubMigrations = Effect.fn("runClubMigrations")(function* (
  recorded: ReadonlyArray<MigrationRow>,
  throughId = CLUB_BUILD_MIGRATION_HEAD,
  upstreamSteps = 0,
) {
  const latest = latestMigrationId(recorded);
  const sql = yield* SqlClient.SqlClient;
  const executed: string[] = [];
  for (const [id, name, loadMigration] of clubMigrationEntries) {
    if (id <= latest || id > throughId) continue;
    yield* Effect.log(DATABASE_MIGRATION_PROGRESS_MESSAGE).pipe(
      Effect.annotateLogs({
        migration: `club:${id}_${name}`,
        progress: `${upstreamSteps + id - latest} of ${upstreamSteps + throughId - latest}`,
      }),
    );
    const { default: migration } = yield* Effect.promise(loadMigration);
    const ran = yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* readMigrationHistory("club_sql_migrations");
        const reason = clubMigrationHistoryError(current);
        if (reason !== undefined) {
          return yield* new Migrator.MigrationError({ kind: "BadState", message: reason });
        }
        const currentId = latestMigrationId(current);
        if (id <= currentId) return false;
        if (currentId === 0) yield* ensureClubLedger;
        const variant = yield* migration.pipe(
          Effect.mapError(
            (cause) =>
              new Migrator.MigrationError({
                kind: "Failed",
                message: `Club 迁移 ${id}_${name} 失败`,
                cause,
              }),
          ),
        );
        const recordedName = variant ?? name;
        yield* sql`INSERT INTO club_sql_migrations (migration_id, name) VALUES (${id}, ${recordedName})`;
        return recordedName;
      }),
    );
    if (ran) executed.push(`club:${id}_${ran}`);
  }
  return executed;
});
