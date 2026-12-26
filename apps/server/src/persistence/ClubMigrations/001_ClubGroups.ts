import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE club_directory_members (
      id TEXT PRIMARY KEY NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      name TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      avatar_url TEXT,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      UNIQUE (issuer, subject)
    )
  `;
  yield* sql`
    CREATE TABLE club_agent_owners (
      agent_id TEXT PRIMARY KEY NOT NULL,
      member_id TEXT NOT NULL REFERENCES club_directory_members(id)
    )
  `;
  yield* sql`CREATE INDEX club_agent_owners_member ON club_agent_owners (member_id, agent_id)`;
  yield* sql`
    CREATE TABLE club_groups (
      id TEXT PRIMARY KEY NOT NULL,
      owner_id TEXT NOT NULL REFERENCES club_directory_members(id),
      request_id TEXT NOT NULL,
      request_payload TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('personal', 'private', 'public')),
      created_at TEXT NOT NULL,
      UNIQUE (owner_id, request_id)
    )
  `;
  yield* sql`CREATE INDEX club_groups_order ON club_groups (created_at DESC, id)`;
  yield* sql`
    CREATE TABLE club_group_people (
      group_id TEXT NOT NULL REFERENCES club_groups(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES club_directory_members(id),
      PRIMARY KEY (group_id, member_id)
    )
  `;
  yield* sql`CREATE INDEX club_group_people_member ON club_group_people (member_id, group_id)`;
  yield* sql`
    CREATE TABLE club_group_agents (
      group_id TEXT NOT NULL REFERENCES club_groups(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES club_agent_owners(agent_id),
      PRIMARY KEY (group_id, agent_id)
    )
  `;
  yield* sql`
    CREATE TABLE club_group_messages (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      group_id TEXT NOT NULL REFERENCES club_groups(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES club_directory_members(id),
      request_id TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (group_id, sender_id, request_id)
    )
  `;
  yield* sql`CREATE INDEX club_group_messages_history ON club_group_messages (group_id, sequence DESC)`;
  yield* sql`
    CREATE TABLE club_group_tasks (
      thread_id TEXT PRIMARY KEY NOT NULL,
      group_id TEXT NOT NULL REFERENCES club_groups(id) ON DELETE CASCADE,
      creator_id TEXT NOT NULL REFERENCES club_directory_members(id),
      request_id TEXT NOT NULL,
      request_payload TEXT NOT NULL,
      agent_id TEXT NOT NULL REFERENCES club_agent_owners(agent_id),
      source_message_id TEXT REFERENCES club_group_messages(id),
      created_at TEXT NOT NULL,
      UNIQUE (group_id, creator_id, request_id)
    )
  `;
  yield* sql`CREATE INDEX club_group_tasks_history ON club_group_tasks (group_id, created_at DESC, thread_id)`;
});
