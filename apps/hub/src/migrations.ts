import { clubDirectoryPinyin } from "@t3tools/shared/clubPinyin";
import * as PgMigrator from "@effect/sql-pg/PgMigrator";
import {
  CLUB_LEASE_TASK_KEY,
  deriveClubGroupTaskKeyBase,
  generateClubGroupTaskKeyCandidate,
} from "@t3tools/shared/clubTaskCode";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const initial = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE hub_users (
      id text PRIMARY KEY,
      identity_key text NOT NULL UNIQUE,
      name text NOT NULL,
      account text NOT NULL,
      avatar_url text,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE TABLE hub_nodes (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL REFERENCES hub_users(id),
      name text NOT NULL,
      status text NOT NULL DEFAULT 'offline',
      last_seen_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE TABLE hub_agents (
      id text PRIMARY KEY,
      owner_user_id text NOT NULL REFERENCES hub_users(id),
      node_id text NOT NULL REFERENCES hub_nodes(id),
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      avatar_url text,
      mentionable boolean NOT NULL DEFAULT true,
      status text NOT NULL DEFAULT 'offline',
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE SEQUENCE hub_task_number_seq`;
  yield* sql`
    CREATE TABLE hub_rooms (
      id text PRIMARY KEY,
      kind text NOT NULL,
      visibility text NOT NULL,
      name text,
      description text,
      parent_room_id text REFERENCES hub_rooms(id),
      owner_user_id text NOT NULL REFERENCES hub_users(id),
      dm_pair_key text UNIQUE,
      task_number bigint UNIQUE,
      task_status text,
      last_seq bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE TABLE hub_room_members (
      room_id text NOT NULL REFERENCES hub_rooms(id),
      actor_kind text NOT NULL,
      actor_id text NOT NULL,
      last_read_seq bigint NOT NULL DEFAULT 0,
      joined_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (room_id, actor_kind, actor_id)
    )
  `;
  yield* sql`
    CREATE TABLE hub_messages (
      room_id text NOT NULL REFERENCES hub_rooms(id),
      seq bigint NOT NULL,
      id text NOT NULL UNIQUE,
      client_msg_id text,
      sender_kind text NOT NULL,
      sender_id text NOT NULL,
      msg_type text NOT NULL,
      body jsonb NOT NULL,
      reply_to_seq bigint,
      mentions_json jsonb NOT NULL DEFAULT '[]',
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (room_id, seq),
      UNIQUE (room_id, sender_id, client_msg_id),
      FOREIGN KEY (room_id, reply_to_seq) REFERENCES hub_messages(room_id, seq)
    )
  `;
  yield* sql`
    CREATE TABLE hub_node_dispatches (
      id text PRIMARY KEY,
      node_id text NOT NULL REFERENCES hub_nodes(id),
      agent_id text NOT NULL REFERENCES hub_agents(id),
      room_id text NOT NULL,
      trigger_seq bigint NOT NULL,
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (room_id, agent_id, trigger_seq),
      FOREIGN KEY (room_id, trigger_seq) REFERENCES hub_messages(room_id, seq)
    )
  `;
  yield* sql`
    CREATE TABLE hub_sessions (
      token_hash text PRIMARY KEY,
      user_id text NOT NULL REFERENCES hub_users(id),
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE INDEX hub_room_members_actor ON hub_room_members (actor_kind, actor_id, room_id)
  `;
  yield* sql`
    CREATE INDEX hub_public_rooms_recent ON hub_rooms (updated_at DESC, id)
    WHERE visibility = 'public' AND kind = 'group'
  `;
});

const groupRequests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_rooms
      ADD COLUMN request_id text,
      ADD COLUMN request_payload text,
      ADD UNIQUE (owner_user_id, request_id)
  `;
});

const groupTasks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_rooms ADD COLUMN assignee_agent_id text REFERENCES hub_agents(id)
  `;
  yield* sql`
    CREATE TABLE hub_room_reads (
      room_id text NOT NULL REFERENCES hub_rooms(id),
      user_id text NOT NULL REFERENCES hub_users(id),
      last_read_seq bigint NOT NULL,
      PRIMARY KEY (room_id, user_id)
    )
  `;
  yield* sql`
    CREATE VIEW hub_effective_room_members AS
    SELECT m.room_id, m.actor_kind, m.actor_id, m.joined_at,
      COALESCE(rd.last_read_seq, m.last_read_seq) AS last_read_seq
    FROM hub_room_members m
    LEFT JOIN hub_room_reads rd ON rd.room_id = m.room_id
      AND m.actor_kind = 'user' AND rd.user_id = m.actor_id
    UNION ALL
    SELECT r.id, p.actor_kind, p.actor_id, GREATEST(r.created_at, p.joined_at),
      COALESCE(rd.last_read_seq, 0)
    FROM hub_rooms r
    JOIN hub_room_members p ON p.room_id = r.parent_room_id AND p.actor_kind = 'user'
    LEFT JOIN hub_room_reads rd ON rd.room_id = r.id AND rd.user_id = p.actor_id
    WHERE r.kind = 'task' AND NOT EXISTS (
      SELECT 1 FROM hub_room_members m
      WHERE m.room_id = r.id AND m.actor_kind = p.actor_kind AND m.actor_id = p.actor_id
    )
  `;
});

const metadataCursor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE FUNCTION hub_stamp_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.meta_xid := pg_current_xact_id();
      RETURN NEW;
    END;
    $$
  `;
  for (const [table, columns] of [
    ["hub_users", "name, account, avatar_url"],
    ["hub_agents", "name, description, avatar_url, mentionable, status"],
    ["hub_rooms", "name, description, visibility, task_status, task_number, assignee_agent_id"],
    ["hub_room_members", "joined_at, last_read_seq"],
    ["hub_room_reads", "last_read_seq"],
  ] as const) {
    yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN meta_xid xid8 NOT NULL DEFAULT '0'`);
    yield* sql.unsafe(
      `ALTER TABLE ${table} ALTER COLUMN meta_xid SET DEFAULT pg_current_xact_id()`,
    );
    yield* sql.unsafe(`
      CREATE TRIGGER hub_stamp_metadata BEFORE UPDATE OF ${columns} ON ${table}
      FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW) EXECUTE FUNCTION hub_stamp_metadata()
    `);
    yield* sql.unsafe(`CREATE INDEX ${table}_meta_xid ON ${table} (meta_xid)`);
  }
  yield* sql`
    CREATE OR REPLACE VIEW hub_effective_room_members AS
    SELECT m.room_id, m.actor_kind, m.actor_id, m.joined_at,
      COALESCE(rd.last_read_seq, m.last_read_seq) AS last_read_seq,
      m.meta_xid, rd.meta_xid AS read_xid
    FROM hub_room_members m
    LEFT JOIN hub_room_reads rd ON rd.room_id = m.room_id
      AND m.actor_kind = 'user' AND rd.user_id = m.actor_id
    UNION ALL
    SELECT r.id, p.actor_kind, p.actor_id, GREATEST(r.created_at, p.joined_at),
      COALESCE(rd.last_read_seq, 0), p.meta_xid, rd.meta_xid
    FROM hub_rooms r
    JOIN hub_room_members p ON p.room_id = r.parent_room_id AND p.actor_kind = 'user'
    LEFT JOIN hub_room_reads rd ON rd.room_id = r.id AND rd.user_id = p.actor_id
    WHERE r.kind = 'task' AND NOT EXISTS (
      SELECT 1 FROM hub_room_members m
      WHERE m.room_id = r.id AND m.actor_kind = p.actor_kind AND m.actor_id = p.actor_id
    )
  `;
});

const computerDiscovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_nodes
      ADD COLUMN endpoints_json jsonb NOT NULL DEFAULT '[]',
      ADD COLUMN pairing_url text
  `;
});

const groupTaskFlow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE hub_node_dispatches d SET status = 'failed'
    FROM hub_rooms r, hub_messages m, hub_agents a
    WHERE r.id = d.room_id AND r.kind = 'group'
      AND m.room_id = d.room_id AND m.seq = d.trigger_seq
      AND a.id = d.agent_id AND m.sender_id <> a.owner_user_id
      AND d.status IN ('queued', 'sent', 'acked')
  `;
  yield* sql`
    ALTER TABLE hub_rooms ADD COLUMN source_seq bigint,
      ADD FOREIGN KEY (parent_room_id, source_seq) REFERENCES hub_messages(room_id, seq)
  `;
  yield* sql`
    UPDATE hub_rooms r SET source_seq = source.seq, meta_xid = pg_current_xact_id()
    FROM hub_messages seed JOIN hub_messages source
      ON source.room_id = seed.body #>> '{source,roomId}'
      AND source.seq::text = seed.body #>> '{source,seq}'
    WHERE r.kind = 'task' AND seed.room_id = r.id AND seed.seq = 1
      AND source.room_id = r.parent_room_id
  `;
  yield* sql`
    CREATE TABLE hub_message_reactions (
      room_id text NOT NULL,
      message_seq bigint NOT NULL,
      actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'agent')),
      actor_id text NOT NULL,
      emoji text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (room_id, message_seq, actor_kind, actor_id, emoji),
      FOREIGN KEY (room_id, message_seq) REFERENCES hub_messages(room_id, seq)
    )
  `;
  yield* sql`
    CREATE TABLE hub_agent_approvals (
      id text PRIMARY KEY,
      room_id text NOT NULL,
      request_seq bigint NOT NULL,
      requester_user_id text NOT NULL REFERENCES hub_users(id),
      agent_id text NOT NULL REFERENCES hub_agents(id),
      owner_user_id text NOT NULL REFERENCES hub_users(id),
      meta_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      decision_seq bigint,
      task_room_id text REFERENCES hub_rooms(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (room_id, request_seq, agent_id),
      FOREIGN KEY (room_id, request_seq) REFERENCES hub_messages(room_id, seq),
      FOREIGN KEY (room_id, decision_seq) REFERENCES hub_messages(room_id, seq)
    )
  `;
  yield* sql`CREATE INDEX hub_agent_approvals_meta_xid ON hub_agent_approvals (meta_xid)`;
  yield* sql`
    CREATE TRIGGER hub_stamp_metadata BEFORE UPDATE OF status, decision_seq, task_room_id
    ON hub_agent_approvals FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW)
    EXECUTE FUNCTION hub_stamp_metadata()
  `;
});

const memberIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SEQUENCE hub_member_id_seq MINVALUE 0 MAXVALUE 17039359`;
  // 首位字母、四位十六进制和末位数字，同一序号始终对应唯一的六位成员编号。
  yield* sql`
    CREATE FUNCTION hub_next_member_id() RETURNS text LANGUAGE sql VOLATILE AS $$
      SELECT chr(65 + (n % 26)::integer)
        || upper(lpad(to_hex(n / 260), 4, '0'))
        || (n / 26 % 10)::text
      FROM (SELECT nextval('hub_member_id_seq') AS n) AS sequence_value
    $$
  `;
  yield* sql`
    ALTER TABLE hub_users
      ADD COLUMN member_id text NOT NULL UNIQUE DEFAULT hub_next_member_id()
  `;
});

const profiles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_users
      ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS profile_name_set boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS profile_avatar_set boolean NOT NULL DEFAULT false
  `;
  yield* sql`DROP TRIGGER IF EXISTS hub_stamp_metadata ON hub_users`;
  yield* sql`
    CREATE TRIGGER hub_stamp_metadata BEFORE UPDATE OF name, account, avatar_url, description ON hub_users
    FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW) EXECUTE FUNCTION hub_stamp_metadata()
  `;
});

const removeRetiredTunnelUrls = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 历史连接地址由 URL 规范化后入库。匹配主机边界，保留路径、查询或其他域名里的相同文本。
  const retiredTunnel =
    "^https?://([^/?#@]*@)?([^/?#:@]+[.])?trycloudflare[.]com[.]?(:[0-9]+)?([/?#]|$)";
  yield* sql`
    UPDATE hub_nodes
    SET endpoints_json = COALESCE((
      SELECT jsonb_agg(endpoint ORDER BY position)
      FROM jsonb_array_elements_text(endpoints_json) WITH ORDINALITY AS entry(endpoint, position)
      WHERE endpoint !~* ${retiredTunnel}
    ), '[]'::jsonb)
    WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(endpoints_json) AS entry(endpoint)
      WHERE endpoint ~* ${retiredTunnel}
    )
  `;
  yield* sql`
    UPDATE hub_nodes SET pairing_url = NULL WHERE pairing_url ~* ${retiredTunnel}
  `;
});

const pushDevices = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE hub_push_devices (
      device_id text PRIMARY KEY,
      user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      platform text NOT NULL CHECK (platform IN ('ios')),
      push_token text NOT NULL,
      bundle_id text NOT NULL,
      aps_environment text NOT NULL CHECK (aps_environment IN ('development', 'production')),
      notify_on_approval boolean NOT NULL DEFAULT true,
      notify_on_completion boolean NOT NULL DEFAULT true,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX hub_push_devices_user_id ON hub_push_devices (user_id)`;
  yield* sql`CREATE UNIQUE INDEX hub_push_devices_push_token ON hub_push_devices (push_token)`;
});

// 推送范围改为按账号保存。设备表上的旧开关列保留给滚动发布期间的旧实例读取；
// 已有设备的账号沿用最近一次注册时手机上的开关。
const pushPreferences = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_push_preferences (
      user_id text PRIMARY KEY REFERENCES hub_users(id) ON DELETE CASCADE,
      notify_on_approval boolean NOT NULL DEFAULT true,
      notify_on_completion boolean NOT NULL DEFAULT true,
      notify_on_mention boolean NOT NULL DEFAULT true,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    INSERT INTO hub_push_preferences (
      user_id, notify_on_approval, notify_on_completion, notify_on_mention
    )
    SELECT DISTINCT ON (user_id) user_id, notify_on_approval, notify_on_completion,
      notify_on_mention
    FROM hub_push_devices
    ORDER BY user_id, updated_at DESC, device_id
    ON CONFLICT (user_id) DO NOTHING
  `;
});

const accountLogout = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_sessions
      ADD COLUMN account_sid text,
      ADD COLUMN account_iat bigint
  `;
  yield* sql`CREATE INDEX hub_sessions_account_sid ON hub_sessions (account_sid)`;
  yield* sql`CREATE INDEX hub_sessions_account_user ON hub_sessions (user_id) WHERE account_iat IS NOT NULL`;
  yield* sql`
    CREATE TABLE hub_account_logout_tokens (
      jti text PRIMARY KEY,
      fingerprint text NOT NULL,
      expires_at timestamptz NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE hub_account_revocations (
      kind text NOT NULL CHECK (kind IN ('sid', 'sub')),
      target text NOT NULL,
      issued_at bigint NOT NULL,
      expires_at timestamptz NOT NULL,
      PRIMARY KEY (kind, target)
    )
  `;
});

const accountPending = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE hub_account_pending (
      purpose text NOT NULL CHECK (purpose IN ('login', 'exchange')),
      key_hash text NOT NULL,
      value jsonb NOT NULL,
      expires_at timestamptz NOT NULL,
      PRIMARY KEY (purpose, key_hash)
    )
  `;
  yield* sql`CREATE INDEX hub_account_pending_expiry ON hub_account_pending (expires_at)`;
});

const notifyMessages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE FUNCTION hub_notify_message() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_notify('hub_realtime',
        json_build_object('type', 'message', 'roomId', NEW.room_id, 'seq', NEW.seq)::text);
      RETURN NEW;
    END
    $$;
  `;
  yield* sql`
    CREATE TRIGGER hub_notify_message AFTER INSERT ON hub_messages
    FOR EACH ROW EXECUTE FUNCTION hub_notify_message()
  `;
});

const notifyDispatches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE hub_nodes ADD COLUMN connection_id text`;
  yield* sql`
    CREATE FUNCTION hub_notify_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_notify('hub_realtime',
        json_build_object('type', 'dispatch', 'nodeId', NEW.node_id)::text);
      RETURN NEW;
    END
    $$;
  `;
  yield* sql`
    CREATE TRIGGER hub_notify_dispatch AFTER INSERT ON hub_node_dispatches
    FOR EACH ROW WHEN (NEW.status = 'queued') EXECUTE FUNCTION hub_notify_dispatch()
  `;
});

const wsTickets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_ws_tickets (
      ticket_hash text PRIMARY KEY,
      user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      token_hash text NOT NULL REFERENCES hub_sessions(token_hash) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_ws_tickets_expiry ON hub_ws_tickets (expires_at)`;
});

const approvalScopes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_agent_approvals
      ADD COLUMN scope text CHECK (scope IN ('once', 'thread')),
      ADD COLUMN revoked_at timestamptz
  `;
  // 旧版同意后发起人可在任务内直接追问，等价于整条线程授权。
  yield* sql`UPDATE hub_agent_approvals SET scope = 'thread' WHERE status = 'approved'`;
  // 旧版把群任务锚在 Owner「已同意」消息上，改回发起人的原请求。
  yield* sql`
    UPDATE hub_rooms r SET source_seq = a.request_seq
    FROM hub_agent_approvals a
    WHERE a.task_room_id = r.id AND a.room_id = r.parent_room_id AND r.source_seq = a.decision_seq
  `;
  yield* sql`DROP TRIGGER IF EXISTS hub_stamp_metadata ON hub_agent_approvals`;
  yield* sql`
    CREATE TRIGGER hub_stamp_metadata BEFORE UPDATE OF status, decision_seq, task_room_id, scope, revoked_at
    ON hub_agent_approvals FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW)
    EXECUTE FUNCTION hub_stamp_metadata()
  `;
});

const roomActivityCursor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 消息写入只推进 last_seq，不改元数据游标。单独记录推进事务，同步可按快照找出省略游标的房间是否有新消息。
  // 历史行保持 NULL，等同于早于任何客户端游标。
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS activity_xid xid8`;
  yield* sql`
    CREATE OR REPLACE FUNCTION hub_stamp_room_activity() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.activity_xid := pg_current_xact_id();
      RETURN NEW;
    END;
    $$
  `;
  yield* sql`DROP TRIGGER IF EXISTS hub_stamp_room_activity ON hub_rooms`;
  yield* sql`
    CREATE TRIGGER hub_stamp_room_activity BEFORE UPDATE OF last_seq ON hub_rooms
    FOR EACH ROW WHEN (OLD.last_seq IS DISTINCT FROM NEW.last_seq)
    EXECUTE FUNCTION hub_stamp_room_activity()
  `;
});

const crossInstanceRealtime = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 每个实例登记自己承载的在线用户，任一实例仍有连接即为在线；实例异常退出后由其他实例按心跳清理。
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_user_presence (
      user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      instance_id text NOT NULL,
      seen_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, instance_id)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_user_presence_instance ON hub_user_presence (instance_id)`;
  // 通知里带上任务房负责电脑和是否已结束，接收方据此跳过无关回查。通知对所有数据库连接可见，不放消息内容。
  yield* sql`
    CREATE OR REPLACE FUNCTION hub_notify_message() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      room_kind text;
      room_status text;
      task_node text;
    BEGIN
      SELECT r.kind, r.task_status, a.node_id INTO room_kind, room_status, task_node
      FROM hub_rooms r LEFT JOIN hub_agents a ON a.id = r.assignee_agent_id
      WHERE r.id = NEW.room_id;
      PERFORM pg_notify('hub_realtime', json_build_object(
        'type', 'message', 'roomId', NEW.room_id, 'seq', NEW.seq,
        'taskNodeId', CASE WHEN room_kind = 'task' THEN task_node END,
        'dormant', COALESCE(room_kind = 'task' AND room_status IS DISTINCT FROM 'open', false)
      )::text);
      RETURN NEW;
    END
    $$
  `;
});

// 协同开关（hub_agents.mentionable）默认关闭；已参与跨 Owner 协同的 Agent 保持开启，不中断现有协作。
const agentCollaborationDefault = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE hub_agents ALTER COLUMN mentionable SET DEFAULT false`;
  yield* sql`
    UPDATE hub_agents a SET mentionable = EXISTS (
      SELECT 1 FROM hub_agent_approvals ap
      WHERE ap.agent_id = a.id AND ap.requester_user_id <> a.owner_user_id
        AND ap.status IN ('pending', 'approved')
    ) OR EXISTS (
      SELECT 1 FROM hub_rooms r
      WHERE r.kind = 'task' AND r.assignee_agent_id = a.id AND r.owner_user_id <> a.owner_user_id
    )
  `;
});

const roomProfilesAndMemory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS dissolved_at timestamptz`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_room_member_removals (
      room_id text NOT NULL REFERENCES hub_rooms(id),
      actor_kind text NOT NULL,
      actor_id text NOT NULL,
      meta_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
      PRIMARY KEY (room_id, actor_kind, actor_id)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_room_member_removals_meta_xid ON hub_room_member_removals (meta_xid)`;
  yield* sql`
    CREATE OR REPLACE VIEW hub_effective_room_members AS
    SELECT m.room_id, m.actor_kind, m.actor_id, m.joined_at,
      COALESCE(rd.last_read_seq, m.last_read_seq) AS last_read_seq,
      m.meta_xid, rd.meta_xid AS read_xid
    FROM hub_room_members m
    JOIN hub_rooms current ON current.id = m.room_id AND current.dissolved_at IS NULL
    LEFT JOIN hub_room_reads rd ON rd.room_id = m.room_id
      AND m.actor_kind = 'user' AND rd.user_id = m.actor_id
    UNION ALL
    SELECT r.id, p.actor_kind, p.actor_id, GREATEST(r.created_at, p.joined_at),
      COALESCE(rd.last_read_seq, 0), p.meta_xid, rd.meta_xid
    FROM hub_rooms r
    JOIN hub_rooms parent ON parent.id = r.parent_room_id AND parent.dissolved_at IS NULL
    JOIN hub_room_members p ON p.room_id = parent.id AND p.actor_kind = 'user'
    LEFT JOIN hub_room_reads rd ON rd.room_id = r.id AND rd.user_id = p.actor_id
    WHERE r.kind = 'task' AND NOT EXISTS (
      SELECT 1 FROM hub_room_members m
      WHERE m.room_id = r.id AND m.actor_kind = p.actor_kind AND m.actor_id = p.actor_id
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_memories (
      scope_type text NOT NULL CHECK (scope_type IN ('owner', 'room')),
      scope_id text NOT NULL,
      content text NOT NULL,
      version integer NOT NULL CHECK (version > 0),
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by text NOT NULL REFERENCES hub_users(id),
      PRIMARY KEY (scope_type, scope_id),
      CHECK (octet_length(content) <= CASE scope_type WHEN 'owner' THEN 8192 ELSE 16384 END)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_owner_memory_operations (
      owner_user_id text NOT NULL REFERENCES hub_users(id),
      operation_id text NOT NULL,
      PRIMARY KEY (owner_user_id, operation_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_room_memory_requests (
      id text PRIMARY KEY,
      room_id text NOT NULL REFERENCES hub_rooms(id),
      source_room_id text NOT NULL REFERENCES hub_rooms(id),
      source_seq bigint NOT NULL,
      requester_user_id text REFERENCES hub_users(id),
      agent_id text NOT NULL REFERENCES hub_agents(id),
      summary text NOT NULL,
      old_content text,
      new_content text NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved', 'declined')),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_room_memory_requests_source ON hub_room_memory_requests (source_room_id, source_seq)`;
});

const agentLeases = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE hub_nodes ADD COLUMN IF NOT EXISTS lease_capability jsonb`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_agent_listings (
      id text PRIMARY KEY,
      agent_id text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
      owner_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      mode text NOT NULL CHECK (mode IN ('private', 'public', 'both')),
      title text,
      description text,
      runtime_kind text NOT NULL,
      duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
      max_turns integer CHECK (max_turns > 0),
      max_tokens bigint CHECK (max_tokens > 0),
      model_ceiling jsonb NOT NULL,
      max_concurrent integer NOT NULL DEFAULT 1 CHECK (max_concurrent > 0),
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_agent_listings_owner ON hub_agent_listings (owner_user_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_agent_leases (
      id text PRIMARY KEY,
      listing_id text NOT NULL REFERENCES hub_agent_listings(id),
      agent_id text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
      owner_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      renter_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      room_id text UNIQUE REFERENCES hub_rooms(id) ON DELETE SET NULL,
      source text NOT NULL CHECK (source IN ('market', 'key')),
      state text NOT NULL CHECK (state IN ('pending_approval', 'active', 'paused_offline',
        'paused_upstream', 'quota_exhausted', 'revoked', 'expired', 'settled')),
      state_reason text,
      duration_ms bigint NOT NULL,
      consumed_ms bigint NOT NULL DEFAULT 0,
      clock_started_at timestamptz,
      max_turns integer,
      max_tokens bigint,
      used_turns integer NOT NULL DEFAULT 0,
      used_tokens bigint NOT NULL DEFAULT 0,
      model_ceiling jsonb NOT NULL,
      activated_at timestamptz,
      ended_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS hub_agent_leases_live ON hub_agent_leases (agent_id)
    WHERE state NOT IN ('revoked', 'expired', 'settled')
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_agent_leases_renter ON hub_agent_leases (renter_user_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_agent_leases_owner ON hub_agent_leases (owner_user_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_lease_keys (
      id text PRIMARY KEY,
      listing_id text NOT NULL REFERENCES hub_agent_listings(id) ON DELETE CASCADE,
      key_hash text NOT NULL UNIQUE,
      created_by text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL,
      redeemed_by text REFERENCES hub_users(id) ON DELETE SET NULL,
      redeemed_at timestamptz,
      lease_id text REFERENCES hub_agent_leases(id) ON DELETE SET NULL,
      revoked_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_lease_keys_listing ON hub_lease_keys (listing_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_lease_events (
      id bigserial PRIMARY KEY,
      lease_id text NOT NULL REFERENCES hub_agent_leases(id) ON DELETE CASCADE,
      kind text NOT NULL,
      actor_user_id text,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_lease_events_lease ON hub_lease_events (lease_id, id)`;
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS lease_id text`;
});

// 区分 Owner 删除的 Agent 与离线：删除后不再出现在 @ 候选、成员列表和搜索里。
const agentRemovals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS removed_at timestamptz`;
});

// 每人每会话的列表偏好：免打扰、移出列表（记下移出时的消息位置，新消息到来时取消）。
const roomPrefs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_room_prefs (
      room_id text NOT NULL REFERENCES hub_rooms(id) ON DELETE CASCADE,
      user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      muted boolean NOT NULL DEFAULT false,
      hidden_seq bigint,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (room_id, user_id)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS hub_room_prefs_user ON hub_room_prefs (user_id)`;
});

const roomTaskKeys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS task_key text`;
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS previous_task_keys jsonb NOT NULL DEFAULT '[]'::jsonb`;
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS next_task_seq bigint NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS group_task_seq bigint`;
  yield* sql`CREATE SEQUENCE IF NOT EXISTS hub_lease_task_seq`;

  // 扩展元数据游标触发器，确保 task_key / group_task_seq / previous_task_keys 更新推送到增量同步端。
  yield* sql`DROP TRIGGER IF EXISTS hub_stamp_metadata ON hub_rooms`;
  yield* sql`
    CREATE TRIGGER hub_stamp_metadata
    BEFORE UPDATE OF name, description, visibility, task_status, task_number, assignee_agent_id,
      task_key, group_task_seq, previous_task_keys
    ON hub_rooms
    FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW)
    EXECUTE FUNCTION hub_stamp_metadata()
  `;

  // 回填存量群短码（全 Hub 唯一）。
  const existingKeys = yield* sql<{ taskKey: string }>`
    SELECT task_key FROM hub_rooms WHERE kind = 'group' AND task_key IS NOT NULL
  `;
  const used = new Set(existingKeys.map((row) => row.taskKey));
  const groups = yield* sql<{ id: string; name: string | null }>`
    SELECT id, name FROM hub_rooms
    WHERE kind = 'group' AND task_key IS NULL
    ORDER BY created_at ASC, id ASC
  `;
  for (const group of groups) {
    const base = deriveClubGroupTaskKeyBase(group.name);
    let attempt = 0;
    let candidate = generateClubGroupTaskKeyCandidate(base, attempt);
    while (used.has(candidate)) {
      attempt += 1;
      candidate = generateClubGroupTaskKeyCandidate(base, attempt);
    }
    used.add(candidate);
    yield* sql`UPDATE hub_rooms SET task_key = ${candidate} WHERE id = ${group.id}`;
  }

  // 回填存量群任务的群内序号与冗余父群短码，并对齐父群 next_task_seq。
  yield* sql`
    WITH ranked AS (
      SELECT t.id,
        p.task_key AS parent_task_key,
        ROW_NUMBER() OVER (
          PARTITION BY t.parent_room_id
          ORDER BY t.created_at ASC, COALESCE(t.task_number, 0) ASC, t.id ASC
        ) AS seq
      FROM hub_rooms t
      JOIN hub_rooms p ON p.id = t.parent_room_id
      WHERE t.kind = 'task' AND t.parent_room_id IS NOT NULL AND t.group_task_seq IS NULL
    )
    UPDATE hub_rooms t
    SET group_task_seq = ranked.seq,
      task_key = ranked.parent_task_key
    FROM ranked
    WHERE t.id = ranked.id
  `;
  yield* sql`
    UPDATE hub_rooms p
    SET next_task_seq = GREATEST(
      p.next_task_seq,
      COALESCE((
        SELECT MAX(t.group_task_seq)
        FROM hub_rooms t
        WHERE t.kind = 'task' AND t.parent_room_id = p.id
      ), 0)
    )
    WHERE p.kind = 'group'
  `;

  // 回填无父群的独立租借任务序号。
  const standaloneTasks = yield* sql<{ id: string }>`
    SELECT id FROM hub_rooms
    WHERE kind = 'task' AND parent_room_id IS NULL AND group_task_seq IS NULL
    ORDER BY created_at ASC, COALESCE(task_number, 0) ASC, id ASC
  `;
  for (const task of standaloneTasks) {
    yield* sql`
      UPDATE hub_rooms
      SET task_key = ${CLUB_LEASE_TASK_KEY},
        group_task_seq = nextval('hub_lease_task_seq')
      WHERE id = ${task.id}
    `;
  }

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS hub_rooms_group_task_key_unique
    ON hub_rooms (task_key) WHERE kind = 'group' AND task_key IS NOT NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS hub_rooms_parent_task_seq_unique
    ON hub_rooms (parent_room_id, group_task_seq)
    WHERE kind = 'task' AND parent_room_id IS NOT NULL AND group_task_seq IS NOT NULL
  `;
});

// Agent 外派私聊：dm_agent 房间（每对 Agent 与同事一个，跨多次外派复用）上的外派记录与拒收名单。
const agentOutreach = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE hub_nodes ADD COLUMN IF NOT EXISTS outreach_capability boolean NOT NULL DEFAULT false
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_outreaches (
      id text PRIMARY KEY,
      room_id text NOT NULL REFERENCES hub_rooms(id),
      owner_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      agent_id text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
      target_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      state text NOT NULL CHECK (state IN ('active', 'closing', 'done', 'aborted', 'exhausted',
        'terminated', 'expired')),
      end_reason text CHECK (end_reason IN ('goal', 'abuse', 'exhausted', 'terminated',
        'expired', 'blocked')),
      goal text NOT NULL,
      opening_text text NOT NULL,
      max_turns integer NOT NULL CHECK (max_turns BETWEEN 1 AND 50),
      used_turns integer NOT NULL DEFAULT 0,
      expires_at timestamptz NOT NULL,
      model_selection jsonb,
      summary text,
      flagged text,
      start_seq bigint NOT NULL,
      closing_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      ended_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS hub_outreaches_room_open ON hub_outreaches (room_id)
    WHERE state IN ('active', 'closing')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS hub_outreaches_owner ON hub_outreaches (owner_user_id, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS hub_outreaches_open ON hub_outreaches (expires_at)
    WHERE state IN ('active', 'closing')
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_outreach_blocks (
      user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
      agent_id text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, agent_id)
    )
  `;
});

export const migrate = PgMigrator.run({
  table: "hub_migrations",
  loader: PgMigrator.fromRecord({
    "1_initial": initial,
    "2_groupRequests": groupRequests,
    "3_groupTasks": groupTasks,
    "4_metadataCursor": metadataCursor,
    "5_computerDiscovery": computerDiscovery,
    "6_groupTaskFlow": groupTaskFlow,
    "7_memberIds": memberIds,
    "8_profiles": profiles,
    "9_removeRetiredTunnelUrls": removeRetiredTunnelUrls,
    "10_pushDevices": pushDevices,
    "11_accountLogout": accountLogout,
    "12_accountPending": accountPending,
    "13_notifyMessages": notifyMessages,
    "14_notifyDispatches": notifyDispatches,
    "15_nodePeerOrigin": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_nodes ADD COLUMN peer_origin text`;
    }),
    "16_employeeCodes": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_users ADD COLUMN employee_code text`;
    }),
    "17_wsTickets": wsTickets,
    "18_approvalScopes": approvalScopes,
    "19_taskReviewRequests": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_rooms ADD COLUMN IF NOT EXISTS review_requested_at timestamptz`;
    }),
    "20_mentionPush": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_push_devices
          ADD COLUMN IF NOT EXISTS notify_on_mention boolean NOT NULL DEFAULT true
      `;
    }),
    "21_roomAttachments": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_messages ADD COLUMN IF NOT EXISTS attachments_json jsonb`;
      yield* sql`
        CREATE TABLE IF NOT EXISTS hub_room_attachments (
          id text PRIMARY KEY,
          room_id text NOT NULL,
          message_seq bigint NOT NULL,
          bytes bytea NOT NULL,
          FOREIGN KEY (room_id, message_seq) REFERENCES hub_messages(room_id, seq) ON DELETE CASCADE
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS hub_room_attachments_message
        ON hub_room_attachments (room_id, message_seq)
      `;
    }),
    "22_roomActivityCursor": roomActivityCursor,
    "23_crossInstanceRealtime": crossInstanceRealtime,
    "24_pushPreferences": pushPreferences,
    "25_agentCollaborationDefault": agentCollaborationDefault,
    "26_roomProfilesAndMemory": roomProfilesAndMemory,
    "27_agentLeases": agentLeases,
    "28_agentRemovals": agentRemovals,
    "29_roomPrefs": roomPrefs,
    "30_roomTaskKeys": roomTaskKeys,
    "31_agentOutreach": agentOutreach,
    "32_outreachTargetEnded": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_end_reason_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_end_reason_check
        CHECK (end_reason IN ('goal', 'abuse', 'exhausted', 'terminated', 'expired', 'blocked',
          'target_ended'))
      `;
    }),
    // 删掉不再读写的字段：任务评审请求从未上线；推送开关在 24 迁到账号范围，旧实例早已下线。
    // 当前与上一版代码都不引用这些列，滚动发布期间旧实例不受影响。
    "33_dropDeadColumns": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_rooms DROP COLUMN IF EXISTS review_requested_at`;
      yield* sql`
        ALTER TABLE hub_push_devices
          DROP COLUMN IF EXISTS notify_on_approval,
          DROP COLUMN IF EXISTS notify_on_completion,
          DROP COLUMN IF EXISTS notify_on_mention
      `;
    }),
    // 群任务多方 Agent 互调链路追踪：记录触发根消息序号与当前跳数，用于轮次上限与防死循环保护。
    "34_agentRelayDepth": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_node_dispatches
          ADD COLUMN IF NOT EXISTS relay_root_seq bigint,
          ADD COLUMN IF NOT EXISTS relay_depth integer NOT NULL DEFAULT 0
      `;
    }),
    // 跨 Owner 外派/单轮问答找他人 Agent：扩展 hub_outreaches 支持 target_kind=agent、mode=once|outreach 与 pending_approval 审批闭环。
    "35_agentOutreachTarget": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_outreaches
          ADD COLUMN IF NOT EXISTS target_kind text NOT NULL DEFAULT 'user',
          ADD COLUMN IF NOT EXISTS target_agent_id text REFERENCES hub_agents(id),
          ADD COLUMN IF NOT EXISTS approval_id text REFERENCES hub_agent_approvals(id),
          ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'outreach',
          ADD COLUMN IF NOT EXISTS ttl_ms integer
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_target_kind_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_target_kind_check
        CHECK (target_kind IN ('user', 'agent'))
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_mode_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_mode_check
        CHECK (mode IN ('outreach', 'once'))
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_target_consistency_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_target_consistency_check
        CHECK (
          (target_kind = 'user' AND target_agent_id IS NULL)
          OR (target_kind = 'agent' AND target_agent_id IS NOT NULL)
        )
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_state_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_state_check
        CHECK (state IN ('pending_approval', 'active', 'closing', 'done', 'aborted', 'exhausted', 'terminated', 'expired'))
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_end_reason_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_end_reason_check
        CHECK (end_reason IN ('goal', 'abuse', 'exhausted', 'terminated', 'expired', 'blocked', 'target_ended', 'rejected', 'revoked'))
      `;
      yield* sql`DROP INDEX IF EXISTS hub_outreaches_room_open`;
      yield* sql`
        CREATE UNIQUE INDEX hub_outreaches_room_open ON hub_outreaches (room_id)
        WHERE state IN ('pending_approval', 'active', 'closing')
      `;
    }),
    // 托管值守（反向外派 / Inbound Custody）：复用 hub_outreaches 记录每段代班切片（start_seq..end_seq），新增每 Owner 托管配置与宽限期待触发队列。
    "36_custodyMode": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_outreaches
          ADD COLUMN IF NOT EXISTS end_seq bigint
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_mode_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_mode_check
        CHECK (mode IN ('outreach', 'once', 'custody'))
      `;
      yield* sql`
        ALTER TABLE hub_outreaches DROP CONSTRAINT IF EXISTS hub_outreaches_end_reason_check
      `;
      yield* sql`
        ALTER TABLE hub_outreaches ADD CONSTRAINT hub_outreaches_end_reason_check
        CHECK (end_reason IN ('goal', 'abuse', 'exhausted', 'terminated', 'expired', 'blocked', 'target_ended', 'rejected', 'revoked', 'owner_takeover', 'note_only'))
      `;
      yield* sql`DROP INDEX IF EXISTS hub_outreaches_room_open`;
      yield* sql`
        CREATE UNIQUE INDEX hub_outreaches_room_open ON hub_outreaches (room_id, owner_user_id)
        WHERE state IN ('pending_approval', 'active', 'closing')
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS hub_custody_configs (
          owner_user_id text PRIMARY KEY REFERENCES hub_users(id) ON DELETE CASCADE,
          agent_id text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
          greeting text NOT NULL,
          max_turns integer NOT NULL DEFAULT 5,
          grace_seconds integer NOT NULL DEFAULT 30,
          expires_at timestamptz,
          active boolean NOT NULL DEFAULT false,
          started_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS hub_custody_pending (
          room_id text NOT NULL REFERENCES hub_rooms(id) ON DELETE CASCADE,
          owner_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
          agent_id text NOT NULL REFERENCES hub_agents(id) ON DELETE CASCADE,
          target_user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
          trigger_seq bigint NOT NULL,
          fire_at timestamptz NOT NULL,
          PRIMARY KEY (room_id, owner_user_id)
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS hub_custody_pending_fire_at
          ON hub_custody_pending (fire_at)
      `;
    }),
    // 无界面机器一次性接入码与会话权限隔离（user / node）：由已登录客户端实时签发，目标机器消费一次后立即失效并换取专属 node 会话。
    "37_computerEnrollments": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE IF NOT EXISTS hub_computer_enrollments (
          code_hash text PRIMARY KEY,
          user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          consumed_at timestamptz
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS hub_computer_enrollments_expires_at
          ON hub_computer_enrollments (expires_at)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS hub_computer_enrollments_user_id
          ON hub_computer_enrollments (user_id)
      `;
      yield* sql`
        ALTER TABLE hub_sessions
          ADD COLUMN IF NOT EXISTS session_scope text NOT NULL DEFAULT 'user'
      `;
      yield* sql`
        ALTER TABLE hub_sessions
          DROP CONSTRAINT IF EXISTS hub_sessions_session_scope_check
      `;
      yield* sql`
        ALTER TABLE hub_sessions
          ADD CONSTRAINT hub_sessions_session_scope_check
          CHECK (session_scope IN ('user', 'node'))
      `;
    }),
    // 跨实例持久化记录派发 msg.commit 连续 500 次数，达到上限后熔断标记为 failed 防止断连重放死循环。
    "38_dispatchCommitErrorCount": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_node_dispatches
          ADD COLUMN IF NOT EXISTS commit_error_count integer NOT NULL DEFAULT 0
      `;
    }),
    "39_roomAttachmentThumbnail": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_room_attachments ADD COLUMN IF NOT EXISTS thumbnail bytea`;
    }),
    // 审批单类型区分：collaboration（群/任务 @ 协作）、invite（邀请群成员名下 Agent 进群）、direct_dm（跨 Owner 直连私聊 Agent）。
    "40_agentApprovalKind": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        ALTER TABLE hub_agent_approvals
          ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'collaboration'
      `;
      yield* sql`
        ALTER TABLE hub_agent_approvals
          DROP CONSTRAINT IF EXISTS hub_agent_approvals_kind_check
      `;
      yield* sql`
        ALTER TABLE hub_agent_approvals
          ADD CONSTRAINT hub_agent_approvals_kind_check
          CHECK (kind IN ('collaboration', 'invite', 'direct_dm'))
      `;
    }),
    "41_directoryPinyin": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const table of ["hub_users", "hub_agents"]) {
        yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN IF NOT EXISTS name_pinyin text NOT NULL DEFAULT ''`;
        let cursor = "";
        while (true) {
          const rows = yield* sql<{ id: string; name: string }>`
            SELECT id, name FROM ${sql(table)} WHERE id > ${cursor} ORDER BY id LIMIT 500
          `;
          if (!rows.length) break;
          const keys = rows.map((row) => clubDirectoryPinyin(row.name));
          yield* sql`
            UPDATE ${sql(table)} AS target SET name_pinyin = batch.key
            FROM unnest(${rows.map((row) => row.id)}::text[], ${keys}::text[]) AS batch(id,key)
            WHERE target.id = batch.id AND target.name_pinyin <> batch.key
          `;
          cursor = rows[rows.length - 1]!.id;
        }
      }
    }),
    "42_groupHistory": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE hub_room_members ADD COLUMN IF NOT EXISTS visible_from_seq bigint NOT NULL DEFAULT 0`;
      yield* sql`
    CREATE OR REPLACE VIEW hub_effective_room_members AS
    SELECT m.room_id, m.actor_kind, m.actor_id, m.joined_at,
      GREATEST(rd.last_read_seq, m.last_read_seq) AS last_read_seq,
      m.meta_xid, rd.meta_xid AS read_xid, m.visible_from_seq
    FROM hub_room_members m
    JOIN hub_rooms current ON current.id = m.room_id AND current.dissolved_at IS NULL
    LEFT JOIN hub_room_reads rd ON rd.room_id = m.room_id
      AND m.actor_kind = 'user' AND rd.user_id = m.actor_id
    UNION ALL
    SELECT r.id, p.actor_kind, p.actor_id, GREATEST(r.created_at, p.joined_at),
      COALESCE(rd.last_read_seq, 0), p.meta_xid, rd.meta_xid, 0::bigint
    FROM hub_rooms r
    JOIN hub_rooms parent ON parent.id = r.parent_room_id AND parent.dissolved_at IS NULL
    JOIN hub_room_members p ON p.room_id = parent.id AND p.actor_kind = 'user'
    LEFT JOIN hub_room_reads rd ON rd.room_id = r.id AND rd.user_id = p.actor_id
    WHERE r.kind = 'task'
      AND (p.visible_from_seq = 0 OR (r.created_at >= p.joined_at
        AND (r.source_seq IS NULL OR r.source_seq >= p.visible_from_seq)))
      AND NOT EXISTS (
      SELECT 1 FROM hub_room_members m
      WHERE m.room_id = r.id AND m.actor_kind = p.actor_kind AND m.actor_id = p.actor_id
    )
  `;
    }),
    "43_passwordAccounts": Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE IF NOT EXISTS hub_password_accounts (
        username text PRIMARY KEY,
        salt text NOT NULL,
        password_hash text NOT NULL
      )`;
    }),
  }),
});

// 迁移器把所有迁移放进同一事务，CONCURRENTLY 只能在迁移完成后逐条执行。
// 建索引期间旧实例照常读写；会话级咨询锁让多个实例依次执行，后到者只核对结果。
const CONCURRENT_INDEXES = [
  // 「我加入的房间」视图按父群展开任务房，同步、列表和派发都会用到。
  ["hub_rooms_task_parent", "hub_rooms (parent_room_id, source_seq) WHERE kind = 'task'"],
  // 只索引未收口的派发，已完成和失败的历史记录不进入热路径。
  [
    "hub_node_dispatches_node_open",
    "hub_node_dispatches (node_id, status) WHERE status IN ('queued', 'sent', 'acked')",
  ],
  [
    "hub_node_dispatches_room_open",
    "hub_node_dispatches (room_id, agent_id) WHERE status IN ('queued', 'sent', 'acked')",
  ],
  [
    "hub_rooms_open_task_assignee",
    "hub_rooms (assignee_agent_id) WHERE kind = 'task' AND task_status = 'open'",
  ],
  ["hub_rooms_activity_xid", "hub_rooms (activity_xid) WHERE activity_xid IS NOT NULL"],
  ["hub_room_reads_user_xid", "hub_room_reads (user_id, meta_xid)"],
  ["hub_agents_node", "hub_agents (node_id)"],
  [
    "hub_agent_approvals_decision",
    "hub_agent_approvals (room_id, decision_seq) WHERE decision_seq IS NOT NULL",
  ],
  [
    "hub_agent_approvals_task_room",
    "hub_agent_approvals (task_room_id) WHERE task_room_id IS NOT NULL",
  ],
  [
    "hub_node_dispatches_relay_root",
    "hub_node_dispatches (room_id, relay_root_seq) WHERE relay_root_seq IS NOT NULL AND relay_depth > 0",
  ],
  ["hub_outreaches_approval", "hub_outreaches (approval_id) WHERE approval_id IS NOT NULL"],
  // 定期清理过期会话及删除会话时级联清理 WS 票据，避免全表扫描。
  ["hub_sessions_expires_at", "hub_sessions (expires_at)"],
  ["hub_ws_tickets_token_hash", "hub_ws_tickets (token_hash)"],
  // 在线状态续期与过期记录扫描。
  ["hub_user_presence_seen_at", "hub_user_presence (seen_at)"],
  [
    "hub_computer_enrollments_consumed_at",
    "hub_computer_enrollments (consumed_at) WHERE consumed_at IS NOT NULL",
  ],
  ["hub_account_revocations_expires_at", "hub_account_revocations (expires_at)"],
  ["hub_account_logout_tokens_expires_at", "hub_account_logout_tokens (expires_at)"],
  // 外派视图、附件区间与值守到期扫描。
  ["hub_outreaches_room_created", "hub_outreaches (room_id, created_at DESC)"],
  ["hub_outreaches_room_start_seq", "hub_outreaches (room_id, start_seq)"],
  [
    "hub_custody_configs_active_expires",
    "hub_custody_configs (expires_at) WHERE active = true AND expires_at IS NOT NULL",
  ],
  // 增量 sync 的成员/移除/审批热路径。
  ["hub_agent_approvals_owner_meta", "hub_agent_approvals (owner_user_id, meta_xid)"],
  ["hub_room_members_actor_meta", "hub_room_members (actor_kind, actor_id, meta_xid)"],
  [
    "hub_room_member_removals_actor_meta",
    "hub_room_member_removals (actor_kind, actor_id, meta_xid)",
  ],
] as const;

export const ensureConcurrentIndexes = Effect.scoped(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const connection = yield* sql.reserve;
    const run = (statement: string, params: ReadonlyArray<unknown> = []) =>
      connection.executeUnprepared(statement, params, undefined);
    yield* Effect.acquireRelease(
      run("SELECT pg_advisory_lock(hashtextextended('hub:concurrent-indexes', 0))"),
      () =>
        run("SELECT pg_advisory_unlock(hashtextextended('hub:concurrent-indexes', 0))").pipe(
          Effect.ignore,
        ),
    );
    for (const [name, definition] of CONCURRENT_INDEXES) {
      const [existing] = yield* run(
        `SELECT i.indisvalid AS valid FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace`,
        [name],
      );
      if (existing?.valid === true) continue;
      // 中断的并发建索引会留下无效索引，IF NOT EXISTS 会误以为已完成。
      if (existing) yield* run(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
      yield* run(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${definition}`);
    }
  }),
);
