// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { reconciledLegacyClubHistory } from "./ClubMigrations.ts";
import { latestMigrationId, type MigrationLedger, type MigrationRow } from "./migrationHistory.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";

function readLedger(
  db: NodeSqlite.DatabaseSync,
  ledger: MigrationLedger,
): ReadonlyArray<MigrationRow> | undefined {
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(ledger);
  if (hasTable === undefined) return undefined;
  return db
    .prepare(`SELECT migration_id, name FROM ${ledger} ORDER BY migration_id`)
    .all()
    .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
}

interface DatabaseMigrationHistory {
  readonly upstream: ReadonlyArray<MigrationRow>;
  readonly club?: ReadonlyArray<MigrationRow>;
}

/** A missing database has no history. An unreadable database has unknown history. */
export function readDatabaseMigrationHistory(
  databasePath: string,
): DatabaseMigrationHistory | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    return NodeFS.existsSync(databasePath) ? null : { upstream: [] };
  }
  try {
    // 迁出事务提交时，两个账本必须取自同一 SQLite 快照。
    db.exec("BEGIN");
    const upstream = readLedger(db, "effect_sql_migrations") ?? [];
    const club = readLedger(db, "club_sql_migrations");
    return club === undefined ? { upstream } : { upstream, club };
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

export function databaseMigrationHeads(databasePath: string) {
  const history = readDatabaseMigrationHistory(databasePath);
  if (history === null) return undefined;
  return {
    upstream: Math.max(
      BUILD_MIGRATION_HEAD,
      latestMigrationId(reconciledLegacyClubHistory(history.upstream)),
    ),
    club: history.club === undefined ? undefined : latestMigrationId(history.club),
  };
}

/** Upstream head after this build's startup migrations, or undefined when unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  return databaseMigrationHeads(databasePath)?.upstream;
}
