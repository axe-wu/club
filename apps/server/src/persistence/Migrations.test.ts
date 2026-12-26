import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { clubMigrationManifest } from "./ClubMigrations.ts";
import ClubGroups from "./ClubMigrations/001_ClubGroups.ts";
import ClubTaskNumbers from "./ClubMigrations/002_ClubTaskNumbers.ts";
import RemoveChildTaskNumbers from "./ClubMigrations/003_RemoveChildTaskNumbers.ts";
import ClubConversationInputs from "./ClubMigrations/004_ClubConversationInputs.ts";
import ClubConversationScene from "./ClubMigrations/005_ClubConversationScene.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import { readMigrationHistory } from "./migrationHistory.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const clubHistory = readMigrationHistory("club_sql_migrations").pipe(
  Effect.map((rows) => rows.map(({ id, name }) => [id, name] as const)),
);

const totalChanges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly count: number }>`SELECT total_changes() AS count`;
  return row?.count;
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // 禁止写事务，验证当前版本的 CLI 启动无需写锁。
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("全新数据库分别记录上游和 Club 迁移，完成后可只读启动", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.deepStrictEqual(
        (yield* history).map(([id]) => id),
        Array.from({ length: 102 }, (_, i) => i + 1),
      );
      assert.deepStrictEqual(yield* clubHistory, clubMigrationManifest);
      assert.isFalse(yield* hasPendingMigrations());

      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([90, 92])("从旧账本迁出 Club 迁移至 %s 并保留数据", (legacyHead) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 87 });
      assert.isEmpty(yield* clubHistory);
      assert.isTrue(yield* hasPendingMigrations());

      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('old-item', 'task', 1, 'user_message', 'completed', '2026-11-12', '{"text":"原始消息"}')
      `;
      const entries = [
        [88, "ClubGroups", ClubGroups],
        [89, "ClubTaskNumbers", ClubTaskNumbers],
        [90, "RemoveChildTaskNumbers", RemoveChildTaskNumbers],
        [91, "ClubConversationInputs", ClubConversationInputs],
        [92, "ClubConversationScene", ClubConversationScene],
      ] as const;
      const legacyTimestamp = "2026-11-12 01:02:03";
      for (const [id, name, migration] of entries) {
        if (id > legacyHead) break;
        yield* migration;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name, created_at)
          VALUES (${id}, ${name}, ${legacyTimestamp})
        `;
      }

      if (legacyHead === 90) {
        yield* sql`
          CREATE TABLE club_sql_migrations (
            migration_id INTEGER PRIMARY KEY NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            name TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO club_sql_migrations (migration_id, created_at, name)
          VALUES (1, ${legacyTimestamp}, 'ClubGroups')
        `;
      }

      yield* sql`
        INSERT INTO club_directory_members (id, issuer, subject, name)
        VALUES ('member', 'issuer', 'subject', '成员')
      `;
      yield* sql`
        INSERT INTO club_groups (id, owner_id, request_id, request_payload, name, description, visibility, created_at)
        VALUES ('group', 'member', 'request', '{}', '讨论组', '', 'private', ${legacyTimestamp})
      `;
      yield* sql`INSERT INTO club_task_numbers (task_number, thread_id) VALUES (42, 'task')`;
      const conversationInput = sql`
        INSERT INTO club_private_inputs (message_id, thread_id, body)
        VALUES ('input', 'thread', '已有消息')
      `;
      const readPosition = sql`
        INSERT INTO club_conversation_read_positions (thread_id, native_thread_id, root_thread_id, sequence, scene_key)
        VALUES ('thread', 'native', 'root', 42, 'scene')
      `;
      if (legacyHead === 92) {
        yield* conversationInput;
        yield* readPosition;
      }

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(
        yield* runMigrations(legacyHead === 92 ? { toMigrationInclusive: 102 } : {}),
        migrationManifest.filter(([id]) => id > 87),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      if (legacyHead === 92) {
        assert.deepStrictEqual(yield* clubHistory, clubMigrationManifest.slice(0, 5));
        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
      }
      assert.deepStrictEqual(
        yield* clubHistory,
        clubMigrationManifest.map(([id, name]) => [id, id === 17 ? "TurnItemFoldRunOnly" : name]),
      );
      assert.deepStrictEqual(
        yield* sql`
        SELECT payload_json, work_body_z FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'old-item'
      `,
        [{ payload_json: '{"text":"原始消息"}', work_body_z: null }],
      );
      assert.isEmpty(
        yield* sql`
        SELECT name FROM sqlite_schema WHERE name IN (
          'orchestration_v2_projection_turn_items_window_ordinal_idx',
          'orchestration_v2_projection_nodes_root_idx'
        )
      `,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, created_at FROM club_sql_migrations WHERE migration_id <= ${legacyHead - 87} ORDER BY migration_id`,
        entries
          .filter(([id]) => id <= legacyHead)
          .map(([id]) => ({
            migration_id: id - 87,
            created_at: legacyTimestamp,
          })),
      );
      assert.isFalse(yield* hasPendingMigrations());
      // 群聊旧表在 Club 13 删除，其余数据原样保留。
      assert.isEmpty(
        yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'club_group%'`,
      );
      assert.deepStrictEqual(yield* sql`SELECT task_number, thread_id FROM club_task_numbers`, [
        { task_number: 42, thread_id: "task" },
      ]);
      if (legacyHead === 90) {
        yield* conversationInput;
        yield* readPosition;
      }
      assert.deepStrictEqual(yield* sql`SELECT message_id, body FROM club_private_inputs`, [
        { message_id: "input", body: "已有消息" },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT sequence, scene_key FROM club_conversation_read_positions`,
        [{ sequence: 42, scene_key: "scene" }],
      );

      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    {
      id: 1,
      name: "UnexpectedClubMigration",
      reason: "1_ClubGroups (recorded: UnexpectedClubMigration)",
    },
    { id: 2, name: "ClubTaskNumbers", reason: "1_ClubGroups (recorded: nothing)" },
  ])("旧 Club 记录在独立账本存在冲突或跳号时保留（$id）", ({ id, name, reason }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 87, toClubMigrationInclusive: 1 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (88, 'ClubGroups')
      `;
      yield* sql`UPDATE club_sql_migrations SET migration_id = ${id}, name = ${name}`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), reason);
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* clubHistory, [[id, name]]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("迁出写入失败时回滚已迁记录并保留旧账本", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 87 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (88, 'ClubGroups'), (89, 'ClubTaskNumbers'), (90, 'RemoveChildTaskNumbers')
      `;
      yield* sql`
        CREATE TABLE club_sql_migrations (
          migration_id INTEGER PRIMARY KEY,
          created_at TEXT NOT NULL,
          name TEXT NOT NULL CHECK (migration_id <> 3)
        )
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations({ toClubMigrationInclusive: 3 }));

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "CHECK constraint failed");
      assert.deepStrictEqual(yield* history, before);
      assert.isEmpty(yield* clubHistory);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("旧账本删除被触发器跳过时回滚整次迁出", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 87 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (88, 'ClubGroups'), (89, 'ClubTaskNumbers')
      `;
      yield* sql`
        CREATE TRIGGER ignore_legacy_migration_delete
        BEFORE DELETE ON effect_sql_migrations WHEN OLD.migration_id = 89
        BEGIN
          SELECT RAISE(IGNORE);
        END
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations({ toClubMigrationInclusive: 2 }));

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "89_ClubTaskNumbers");
      assert.deepStrictEqual(yield* history, before);
      assert.isEmpty(yield* clubHistory);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    { case: "半分裂", reason: "90_AuthConnectDevices (recorded: RemoveChildTaskNumbers)" },
    { case: "缺少 086", reason: "86_QueuedTurnInputIndex (recorded: nothing)" },
    { case: "未知上游 088", reason: "88_TurnItemTypeStatusIndex (recorded: FromNightly)" },
    {
      case: "显式运行 Club 迁移时遇到未知上游 088",
      reason: "88_TurnItemTypeStatusIndex (recorded: FromNightly)",
    },
  ])("启动拒绝 $case 且保持零写入", ({ case: scenario, reason }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 87, toClubMigrationInclusive: 2 });
      if (scenario === "半分裂") {
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (90, 'RemoveChildTaskNumbers'), (91, 'ClubConversationInputs'),
                 (92, 'ClubConversationScene')
        `;
      } else if (scenario === "缺少 086") {
        yield* sql`DROP TABLE club_sql_migrations`;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 86`;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (88, 'ClubGroups'), (89, 'ClubTaskNumbers'), (90, 'RemoveChildTaskNumbers')
        `;
      } else {
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name) VALUES (88, 'FromNightly')
        `;
      }
      const upstreamBefore = yield* history;
      const clubBefore = yield* clubHistory;
      const changesBefore = yield* totalChanges;
      const schemaBefore = yield* sql`SELECT name FROM sqlite_schema ORDER BY name`;

      const options =
        scenario === "显式运行 Club 迁移时遇到未知上游 088"
          ? { toMigrationInclusive: 87, toClubMigrationInclusive: 5 }
          : undefined;
      const exit = yield* Effect.exit(runMigrations(options));

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), reason);
      assert.deepStrictEqual(yield* history, upstreamBefore);
      assert.deepStrictEqual(yield* clubHistory, clubBefore);
      assert.strictEqual(yield* totalChanges, changesBefore);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_schema ORDER BY name`,
        schemaBefore,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([54, 86])("上游迁移止于 %s 时拒绝运行 Club 迁移且保持空库", (head) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const exit = yield* Effect.exit(
        runMigrations({ toMigrationInclusive: head, toClubMigrationInclusive: 2 }),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "87");
      assert.isEmpty(yield* sql`SELECT name FROM sqlite_schema`);
      assert.strictEqual(yield* totalChanges, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 70),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused command receipt sequence index in Club migration 12", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toClubMigrationInclusive: 11 });
      const before = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'idx_orch_command_receipts_sequence'
      `;
      assert.lengthOf(before, 1);

      yield* runMigrations();

      const after = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'idx_orch_command_receipts_sequence'
      `;
      assert.isEmpty(after);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the Club group tables left from before groups moved to the Hub", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const clubTables = sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND (name LIKE 'club_group%' OR name IN ('club_agent_owners', 'club_directory_members'))
        ORDER BY name
      `;
      yield* runMigrations({ toClubMigrationInclusive: 12 });
      assert.lengthOf(yield* clubTables, 7);
      yield* runMigrations();
      assert.isEmpty(yield* clubTables);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds gate_script to scheduled_tasks in Club migration 18", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toClubMigrationInclusive: 17 });
      const before = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
      assert.isFalse(before.some((column) => column.name === "gate_script"));

      yield* runMigrations();

      const after = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
      assert.isTrue(after.some((column) => column.name === "gate_script"));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("覆盖全新建库、未跑 017 升级与已跑旧 017 存量库升级三条迁移路径", () =>
    Effect.gen(function* () {
      const readIndexSql = (name: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly sql: string }>`
            SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ${name}
          `;
          return rows[0]?.sql ?? "";
        });

      const hasWorkBodyZColumn = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly name: string }>`
          PRAGMA table_info('orchestration_v2_projection_turn_items')
        `;
        return rows.some((row) => row.name === "work_body_z");
      });

      // 1. 全新建库：017 不含 payload_json 表达式，019/020 索引与 021 work_body_z 列就位
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const foldSql = yield* readIndexSql("orchestration_v2_projection_turn_items_fold_run_idx");
        assert.isFalse(foldSql.includes("payload_json"));
        const outboxSql = yield* readIndexSql("orchestration_v2_effect_outbox_prune_settled_idx");
        assert.include(outboxSql, "WHERE status IN ('succeeded', 'cancelled')");
        const settledLeafSql = yield* readIndexSql(
          "orchestration_v2_projection_nodes_settled_leaf_idx",
        );
        assert.include(settledLeafSql, "WHERE (kind IN");
        assert.isTrue(yield* hasWorkBodyZColumn);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

      // 2. 未跑 017 的老库升级（Club 16 -> Head）：创建精简版 fold_run_idx，不扫 payload_json
      yield* Effect.gen(function* () {
        yield* runMigrations({ toClubMigrationInclusive: 16 });
        assert.strictEqual(
          yield* readIndexSql("orchestration_v2_projection_turn_items_fold_run_idx"),
          "",
        );
        assert.isFalse(yield* hasWorkBodyZColumn);
        const sql = yield* SqlClient.SqlClient;
        // Older 083 built a full index. Simulate an interrupted upgrade after 021.
        yield* sql`DROP INDEX orchestration_v2_projection_nodes_settled_leaf_idx`;
        yield* sql`CREATE INDEX orchestration_v2_projection_nodes_settled_leaf_idx
          ON orchestration_v2_projection_nodes(thread_id)`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('item', 'task', 1, 'user_message', 'completed', '2026-11-12', '{}')`;
        yield* sql`CREATE TRIGGER stop_upgrade BEFORE INSERT ON club_sql_migrations
          WHEN new.migration_id = 22 BEGIN SELECT RAISE(ABORT, 'interrupted'); END`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepStrictEqual((yield* clubHistory).at(-1), [21, "TurnItemWorkBodyCompression"]);
        assert.isEmpty(yield* readIndexSql("club_finished_publication_idx"));
        yield* sql`DROP TRIGGER stop_upgrade`;
        yield* runMigrations();
        assert.isNotEmpty(yield* readIndexSql("club_finished_publication_idx"));
        assert.isFalse(yield* hasPendingMigrations());
        const foldSql = yield* readIndexSql("orchestration_v2_projection_turn_items_fold_run_idx");
        assert.isNotEmpty(foldSql);
        assert.isFalse(foldSql.includes("payload_json"));
        assert.isNotEmpty(yield* readIndexSql("orchestration_v2_effect_outbox_prune_settled_idx"));
        assert.include(
          yield* readIndexSql("orchestration_v2_projection_nodes_settled_leaf_idx"),
          "WHERE (kind IN",
        );
        assert.isTrue(yield* hasWorkBodyZColumn);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

      // 3. 已跑旧版 017 的存量库升级（Club 18 含旧宽索引 -> Head）：平滑升至最新且不重建 017
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toClubMigrationInclusive: 18 });
        // 模拟存量库上由旧版 017 建出的带两个 JSON 表达式的 fold_run_idx
        yield* sql`DROP INDEX orchestration_v2_projection_turn_items_fold_run_idx`;
        yield* sql`
          CREATE INDEX orchestration_v2_projection_turn_items_fold_run_idx
          ON orchestration_v2_projection_turn_items(
            run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
            inline_work_output,
            CASE WHEN type = 'dynamic_tool' AND json_valid(payload_json) THEN json_extract(payload_json, '$.toolName') END,
            CASE WHEN type = 'command_execution' AND json_valid(payload_json) THEN json_extract(payload_json, '$.input') = 'Preparing workspace' END
          )
          WHERE inline_work_output >= 0
        `;
        yield* runMigrations();
        assert.deepStrictEqual(yield* clubHistory, clubMigrationManifest);
        const foldSql = yield* readIndexSql("orchestration_v2_projection_turn_items_fold_run_idx");
        assert.include(foldSql, "$.toolName");
        assert.isNotEmpty(yield* readIndexSql("orchestration_v2_effect_outbox_prune_settled_idx"));
        assert.include(
          yield* readIndexSql("orchestration_v2_projection_nodes_settled_leaf_idx"),
          "WHERE (kind IN",
        );
        assert.isTrue(yield* hasWorkBodyZColumn);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    }),
  );

  it.effect("refuses to start after a newer build recorded a later V2 migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const exit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
