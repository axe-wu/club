// The server logs these around pending migrations; the desktop parses each output line as it
// arrives so long migrations stay tracked even after earlier log lines roll out of the tail.
export const DATABASE_MIGRATIONS_STARTED_MESSAGE = "Running database migrations";
export const DATABASE_MIGRATION_PROGRESS_MESSAGE = "Upgrading database";
export const DATABASE_MIGRATIONS_FINISHED_MESSAGE = "Migrations ran successfully";

export interface DatabaseMigrationProgress {
  readonly currentStep: number;
  readonly totalSteps: number;
}

export type DatabaseMigrationLogEvent =
  | { readonly _tag: "Started" }
  | { readonly _tag: "Progress"; readonly progress: DatabaseMigrationProgress | null }
  | { readonly _tag: "Annotation"; readonly progress: DatabaseMigrationProgress }
  | { readonly _tag: "Finished" };

const PROGRESS_PATTERN = /\bprogress["']?\s*[:=]\s*["']?(\d+)\s+of\s+(\d+)\b/i;

export function parseDatabaseMigrationProgress(line: string): DatabaseMigrationProgress | null {
  const match = PROGRESS_PATTERN.exec(line.replace(/\u001b\[[0-9;]*m/g, ""));
  if (!match) return null;
  const currentStep = Number.parseInt(match[1] ?? "", 10);
  const totalSteps = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(currentStep) || !Number.isFinite(totalSteps)) return null;
  if (totalSteps <= 0 || currentStep < 1) return null;
  return {
    currentStep: Math.min(currentStep, totalSteps),
    totalSteps,
  };
}

export function parseDatabaseMigrationLogLine(line: string): DatabaseMigrationLogEvent | null {
  const finishedAt = line.lastIndexOf(DATABASE_MIGRATIONS_FINISHED_MESSAGE);
  const progressAt = line.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE);
  const startedAt = line.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const latestAt = Math.max(finishedAt, progressAt, startedAt);
  if (latestAt < 0) {
    // Effect prints long annotation objects across lines. A detached count must never
    // start a migration by itself.
    if (!/^\s+progress:/.test(line)) return null;
    const progress = parseDatabaseMigrationProgress(line);
    return progress ? { _tag: "Annotation", progress } : null;
  }
  if (finishedAt === latestAt) return { _tag: "Finished" };
  if (progressAt === latestAt) {
    return {
      _tag: "Progress",
      progress: parseDatabaseMigrationProgress(line),
    };
  }
  return { _tag: "Started" };
}
