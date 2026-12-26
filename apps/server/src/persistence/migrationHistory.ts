import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// This name is persisted and accepted alongside the original full-index migration.
export const CLUB_FOLD_RUN_ONLY = { id: 17, name: "TurnItemFoldRunOnly" } as const;

export type MigrationRow = { readonly id: number; readonly name: string };
export type MigrationLedger = "effect_sql_migrations" | "club_sql_migrations";

export const readMigrationHistory = Effect.fn("readMigrationHistory")(function* (
  ledger: MigrationLedger,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${ledger}
  `;
  if (tables.length === 0) return [];
  return yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM ${sql(ledger)} ORDER BY migration_id
  `;
});

export const latestMigrationId = (recorded: ReadonlyArray<MigrationRow>): number =>
  Math.max(0, ...recorded.map(({ id }) => id));
