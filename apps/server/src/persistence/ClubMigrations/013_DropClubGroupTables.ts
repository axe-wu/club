import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// 群聊在 2026-11-22 迁到 Hub 后，本机这几张表再无读写；先删引用方，再删被引用的表。
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS club_group_tasks`;
  yield* sql`DROP TABLE IF EXISTS club_group_messages`;
  yield* sql`DROP TABLE IF EXISTS club_group_agents`;
  yield* sql`DROP TABLE IF EXISTS club_group_people`;
  yield* sql`DROP TABLE IF EXISTS club_groups`;
  yield* sql`DROP TABLE IF EXISTS club_agent_owners`;
  yield* sql`DROP TABLE IF EXISTS club_directory_members`;
});
