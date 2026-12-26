import { describe, expect, it } from "@effect/vitest";
import {
  THREAD_DISK_CACHE_MAX_ENTRIES,
  THREAD_DISK_CACHE_TTL_MS,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

  async function sqliteDatabase() {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        await run(database);
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect("skips exclusive DDL transaction on subsequent cold starts once schema exists", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const first = yield* MobileDatabase.make;
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');

      const exclusiveTx = vi.fn(async (run: (transaction: unknown) => Promise<void>) => {
        await run(secondHandle);
      });
      const secondHandle = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).get(...args),
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync: exclusiveTx,
        closeAsync: async () => {
          sqlite.close();
        },
      };
      openDatabaseAsync.mockResolvedValueOnce(secondHandle);
      const reopened = yield* MobileDatabase.make;

      expect(exclusiveTx).not.toHaveBeenCalled();
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
    }),
  );

  it.effect(
    "enforces thread cache 64-entry LRU, 48 MiB byte cap, 14d TTL, and 60s touch throttle",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const database = yield* MobileDatabase.make;

        for (let index = 0; index < THREAD_DISK_CACHE_MAX_ENTRIES; index += 1) {
          yield* TestClock.adjust("1000 millis");
          yield* database.saveCache(environmentId, "thread", `thread-${index}`, 1, `p-${index}`);
        }
        // Advance past 60s touch interval and access thread-0 so it moves to the front of LRU.
        yield* TestClock.adjust("65000 millis");
        expect(yield* database.loadCache(environmentId, "thread", "thread-0")).toEqual(
          Option.some("p-0"),
        );
        const touchedRow = sqlite
          .prepare(
            "SELECT updated_at FROM client_cache WHERE environment_id = ? AND kind = 'thread' AND cache_key = ?",
          )
          .get(environmentId, "thread-0") as { updated_at: number };

        // Second read within 60s stays throttled and does not rewrite updated_at.
        yield* TestClock.adjust("10000 millis");
        expect(yield* database.loadCache(environmentId, "thread", "thread-0")).toEqual(
          Option.some("p-0"),
        );
        const throttledRow = sqlite
          .prepare(
            "SELECT updated_at FROM client_cache WHERE environment_id = ? AND kind = 'thread' AND cache_key = ?",
          )
          .get(environmentId, "thread-0") as { updated_at: number };
        expect(throttledRow.updated_at).toBe(touchedRow.updated_at);

        // Saving a 65th thread evicts oldest untouched thread-1 while retaining thread-0.
        yield* database.saveCache(environmentId, "thread", "thread-new", 1, "p-new");
        expect(yield* database.loadCache(environmentId, "thread", "thread-1")).toEqual(
          Option.none(),
        );
        expect(yield* database.loadCache(environmentId, "thread", "thread-0")).toEqual(
          Option.some("p-0"),
        );
        expect(yield* database.loadCache(environmentId, "thread", "thread-new")).toEqual(
          Option.some("p-new"),
        );

        // 48 MiB byte cap evicts older entries beyond the global thread budget.
        const largePayload = "x".repeat(10 * 1024 * 1024);
        for (let index = 0; index < 6; index += 1) {
          yield* TestClock.adjust("1000 millis");
          yield* database.saveCache(otherEnvironment, "thread", `large-${index}`, 1, largePayload);
        }
        expect(yield* database.loadCache(otherEnvironment, "thread", "large-0")).toEqual(
          Option.none(),
        );
        expect(yield* database.loadCache(otherEnvironment, "thread", "large-1")).toEqual(
          Option.none(),
        );
        expect(
          Option.isSome(yield* database.loadCache(otherEnvironment, "thread", "large-5")),
        ).toBe(true);

        // 14-day TTL expires unread thread entries on load.
        yield* TestClock.adjust(THREAD_DISK_CACHE_TTL_MS + 1_000);
        expect(yield* database.loadCache(otherEnvironment, "thread", "large-5")).toEqual(
          Option.none(),
        );
        const expiredCount = sqlite
          .prepare("SELECT COUNT(*) AS count FROM client_cache WHERE cache_key = ?")
          .get("large-5") as { count: number };
        expect(expiredCount.count).toBe(0);
      }),
  );

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const database = yield* MobileDatabase.make;
        const now = 1_700_000_000_000;
        yield* TestClock.setTime(now);

        const insert = sqlite.prepare(
          `INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        );
        // 30-day expired entry and other environment / kind entries that must be untouched.
        insert.run(
          environmentId,
          "pull-request",
          "expired",
          "old",
          now - 30 * 24 * 60 * 60_000 - 1,
        );
        insert.run(
          otherEnvironment,
          "pull-request",
          "other-env",
          "x".repeat(1024),
          now - 40 * 24 * 60 * 60_000,
        );
        insert.run(environmentId, "other-kind", "other-kind", "keep", now - 40 * 24 * 60 * 60_000);

        // Fill 8 entries of 4 MiB each using 4-byte UTF-8 emojis (1,048,576 code points = 4 MiB)
        // plus tied timestamps to exercise deterministic `ORDER BY updated_at DESC, cache_key` eviction.
        const fourMibUtf8 = "😀".repeat(1024 * 1024);
        for (let index = 0; index < 8; index += 1) {
          insert.run(environmentId, "pull-request", `patch-${index}`, fourMibUtf8, now - 1_000);
        }

        // Adding a newest entry pushes total over 32 MiB, evicting the expired entry and `patch-7` (highest key on tie).
        yield* database.saveCache(environmentId, "pull-request", "newest", 1, "ok");

        const remaining = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'pull-request' ORDER BY cache_key",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);

        expect(remaining).toEqual([
          "newest",
          "patch-0",
          "patch-1",
          "patch-2",
          "patch-3",
          "patch-4",
          "patch-5",
          "patch-6",
        ]);

        // Verify other environment and other kind rows survived intact.
        const untouched = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? OR kind = ?",
          )
          .get(otherEnvironment, "other-kind") as { readonly count: number };
        expect(untouched.count).toBe(2);

        // Verify 256-row cap with small entries.
        sqlite.exec(
          `DELETE FROM client_cache WHERE environment_id = '${environmentId}' AND kind = 'pull-request'`,
        );
        for (let index = 0; index < 257; index += 1) {
          insert.run(
            environmentId,
            "pull-request",
            `row-${String(index).padStart(3, "0")}`,
            "x",
            now - 1_000,
          );
        }
        yield* database.saveCache(environmentId, "pull-request", "row-top", 1, "x");
        const countRow = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'",
          )
          .get(environmentId) as { readonly count: number };
        expect(countRow.count).toBe(256);
      }),
  );
});
