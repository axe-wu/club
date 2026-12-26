import { describe, expect, it } from "vite-plus/test";

import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  parseDatabaseMigrationLogLine,
  parseDatabaseMigrationProgress,
} from "./databaseMigrationLog.ts";

describe("databaseMigrationLog", () => {
  it("parses quoted, unquoted, single-quoted, and JSON migration progress annotations", () => {
    expect(
      parseDatabaseMigrationProgress(
        `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=95_Test progress="2 of 7"`,
      ),
    ).toEqual({ currentStep: 2, totalSteps: 7 });
    expect(
      parseDatabaseMigrationProgress(
        `[17:58:31.191] INFO (#1): ${DATABASE_MIGRATION_PROGRESS_MESSAGE} { migration: 'club:1_ClubGroups', progress: '103 of 124' }`,
      ),
    ).toEqual({ currentStep: 103, totalSteps: 124 });
    expect(
      parseDatabaseMigrationProgress(
        `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} progress=3 of 12`,
      ),
    ).toEqual({ currentStep: 3, totalSteps: 12 });
    expect(
      parseDatabaseMigrationProgress(
        `{"message":"${DATABASE_MIGRATION_PROGRESS_MESSAGE}","annotations":{"progress":"5 of 7"}}`,
      ),
    ).toEqual({ currentStep: 5, totalSteps: 7 });
  });

  it("clamps overflow steps and rejects non-positive progress values", () => {
    expect(parseDatabaseMigrationProgress('progress="9 of 7"')).toEqual({
      currentStep: 7,
      totalSteps: 7,
    });
    expect(parseDatabaseMigrationProgress('progress="0 of 7"')).toBeNull();
    expect(parseDatabaseMigrationProgress('progress="1 of 0"')).toBeNull();
    expect(parseDatabaseMigrationProgress("no progress here")).toBeNull();
  });

  it("classifies start, progress, detached multiline annotations, finish, and unrelated lines", () => {
    expect(parseDatabaseMigrationLogLine(`INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`)).toEqual({
      _tag: "Started",
    });
    expect(
      parseDatabaseMigrationLogLine(
        `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=17_Fold progress="4 of 9"`,
      ),
    ).toEqual({
      _tag: "Progress",
      progress: { currentStep: 4, totalSteps: 9 },
    });
    expect(parseDatabaseMigrationLogLine(`INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} {`)).toEqual({
      _tag: "Progress",
      progress: null,
    });
    expect(parseDatabaseMigrationLogLine("  progress: '1 of 6'")).toEqual({
      _tag: "Annotation",
      progress: { currentStep: 1, totalSteps: 6 },
    });
    // Non-indented progress lines outside an Effect annotation block are ignored.
    expect(parseDatabaseMigrationLogLine("progress: '1 of 6'")).toBeNull();
    expect(parseDatabaseMigrationLogLine(`INFO ${DATABASE_MIGRATIONS_FINISHED_MESSAGE} {`)).toEqual(
      {
        _tag: "Finished",
      },
    );
    expect(parseDatabaseMigrationLogLine("INFO Server listening on 127.0.0.1:3773")).toBeNull();
    expect(
      parseDatabaseMigrationLogLine(
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE} ... ${DATABASE_MIGRATIONS_FINISHED_MESSAGE}`,
      ),
    ).toEqual({ _tag: "Finished" });
  });
});
