// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- 测试走真实 HTTP 和 WebSocket 入口。
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { WebSocket } from "ws";
import {
  ClubMemoryResult,
  HUB_CLIENT_FRAME_MAX_BYTES,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_RELAY_BODY_MAX_BYTES,
  HubAgentListResult,
  HubComputerListResult,
  HubDevSessionResult,
  HubNodeServerBinaryHeader,
  HubPostTaskRecapResult,
  HubPushDeviceRegisterResult,
  HubPushPreferencesResult,
  HubPushStatusResult,
  HubRevokeTaskGrantResult,
  HubRoomDirectoryResult,
  HubRoomListResult,
  HubRoomMemoryRequestResult,
  HubRoomMemoryRequestsResult,
  HubRoomMessagesResult,
  HubRoomResult,
  HubSendMessageResult,
  HubToggleReactionResult,
  HubUser,
  HubUserListResult,
  decodeHubRelayBinaryFrame,
  encodeHubRelayBinaryFrame,
  type HubClientFrame,
  type HubPushDeviceRegisterInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { PushNotice } from "./apns.ts";
import { HUB_REALTIME_CHANNEL, HubBroker } from "./broker.ts";
import { startHubServer } from "./server.ts";
import {
  defaultIosPushDevice,
  expectJson,
  expectStatus,
  hubClient,
  openSocket,
  withHub,
  withTimeout,
  type TestSocket,
} from "./server.testFixture.ts";
import * as HubStore from "./store.ts";

type FrameInput = Extract<HubClientFrame, { type: "msg.send" }>;
type PushDelivery = { readonly deviceId: string; readonly notice: PushNotice };

const peerConfig = { host: "127.0.0.1", token: "fixture-hub-peer-token" };
const pushPreferencesPath = "/api/hub/push/preferences";

const summarizePush = (deliveries: ReadonlyArray<PushDelivery>) =>
  deliveries.map(({ deviceId, notice }) => ({ deviceId, ...notice }));

const sendText = (
  socket: TestSocket,
  roomId: string,
  clientMsgId: string,
  body: FrameInput["body"],
  extra: Partial<Omit<FrameInput, "type" | "roomId" | "clientMsgId" | "msgType" | "body">> = {},
) => socket.send({ type: "msg.send", roomId, clientMsgId, msgType: "text", body, ...extra });

const makeAttachmentForm = (
  meta: Record<string, unknown>,
  bytes: Uint8Array<ArrayBuffer>,
  transportName: string,
  mimeType: string,
) => {
  const form = new FormData();
  form.set("message", JSON.stringify(meta));
  form.append("file", new File([bytes], transportName, { type: mimeType }));
  return form;
};

describe("Auth & Security", () => {
  it("lets a team register and sign in behind one proxy while retaining failed attempts", async () => {
    const inviteCode = NodeCrypto.randomUUID();
    await withHub(
      false,
      async ({ origin }) => {
        const client = hubClient(origin);
        const route = "/api/hub/auth/login";
        const accounts = Array.from({ length: 22 }, (_, i) => ({
          username: "member" + i,
          password: NodeCrypto.randomUUID(),
        }));
        const registered = await Promise.all(
          accounts.map(async (credentials) =>
            expectJson(
              await client.post(route, { ...credentials, inviteCode }),
              HubDevSessionResult,
            ),
          ),
        );
        const phone = await expectJson(
          await client.post(route, accounts[21]!),
          HubDevSessionResult,
        );
        expect(phone.user.id).toBe(registered[21]!.user.id);
        const invalid = {
          username: "newmember",
          password: NodeCrypto.randomUUID(),
          inviteCode: "invalid",
        };
        for (let i = 0; i < 20; i++) await expectStatus(client.post(route, invalid), 403);
        await expectStatus(client.post(route, invalid), 429);
      },
      { inviteCode },
    );
  });

  it("requires an invitation, never overwrites an account, and signs out only this device", async () => {
    const inviteCode = NodeCrypto.randomUUID();
    const login = { username: "river", password: NodeCrypto.randomUUID() };
    await withHub(
      false,
      async ({ origin }) => {
        const guest = hubClient(origin);
        const route = "/api/hub/auth/login";
        await expectStatus(guest.post(route, { ...login, inviteCode: "wrong" }), 403);
        const responses = await Promise.all([
          guest.post(route, { ...login, inviteCode }),
          guest.post(route, { ...login, inviteCode }),
        ]);
        expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
        const first = await expectJson(
          responses.find((r) => r.ok)!,
          HubDevSessionResult,
        );
        await expectStatus(guest.post(route, { ...login, password: NodeCrypto.randomUUID() }), 401);
        const second = await expectJson(await guest.post(route, login), HubDevSessionResult);
        expect(second.user.id).toBe(first.user.id);
        expect(second.token).not.toBe(first.token);
        const device = hubClient(origin, first.token);
        await expectStatus(device.post("/api/hub/logout"), 200);
        await expectStatus(device.get("/api/hub/me"), 401);
        await expectStatus(hubClient(origin, second.token).get("/api/hub/me"), 200);
      },
      { inviteCode },
    );
  });
  it("开发登录由显式开关控制", async () => {
    await withHub(false, async ({ origin }) => {
      const guest = hubClient(origin);
      expect((await guest.get("/healthz")).status).toBe(200);
      expect(
        (
          await guest.post("/api/hub/auth/dev-session", {
            identityKey: "guest",
            account: "guest",
            name: "访客",
          })
        ).status,
      ).toBe(404);
      expect((await guest.get("/api/hub/me")).status).toBe(401);
    });
  });

  it("个人资料仅允许本人修改，保留成员编号和自定义资料，同时托管内置头像并拒绝路径穿越", async () => {
    await withHub(true, async ({ origin, session, createUser }) => {
      const owner = await createUser("profile-owner", "Club 名称");
      const guest = hubClient(origin);
      expect(owner.user.description).toBe("");
      expect((await guest.patch("/api/hub/me", { description: "无凭据" })).status).toBe(401);

      const input = {
        name: "新名称",
        avatarUrl: "/avatars/v1/clay/clay-01.svg",
        description: "喜欢做实验",
      };
      const updated = await expectJson(await owner.patch("/api/hub/me", input), HubUser);
      expect(updated).toEqual({ ...owner.user, ...input });
      expect(await expectJson(await owner.get("/api/hub/me"), HubUser)).toEqual(updated);
      expect((await session("profile-owner", "Club 新名称")).user).toEqual(updated);

      for (const avatarUrl of [
        "/avatars/v1/clay/../clay-01.svg",
        "/avatars/v1/clay/%2e%2e.svg",
        "https://name:pass@example.test/image.png",
        "javascript:alert(1)",
      ]) {
        expect((await owner.patch("/api/hub/me", { avatarUrl, name: "不应入库" })).status).toBe(
          400,
        );
      }
      expect((await owner.patch("/api/hub/me", { description: "a".repeat(201) })).status).toBe(400);
      expect(
        await expectJson(
          await owner.patch("/api/hub/me", { avatarUrl: "https://example.test/image.png" }),
          HubUser,
        ),
      ).toEqual({ ...updated, avatarUrl: "https://example.test/image.png" });
      expect(
        await expectJson(await owner.patch("/api/hub/me", { avatarUrl: null }), HubUser),
      ).toEqual({ ...updated, avatarUrl: null });

      const cases = [
        {
          paths: ["/avatars/v1/clay/clay-37.svg", "/api/hub/avatars/v1/clay/clay-37.svg"],
          contentType: "image/svg+xml",
          csp: "sandbox",
          checkBody: async (res: Response) => {
            expect(await res.text()).toContain("<svg");
            return null;
          },
        },
        {
          paths: ["/avatars/v1/clay/clay-37.png", "/api/hub/avatars/v1/clay/clay-37.png"],
          contentType: "image/png",
          csp: null,
          checkBody: async (res: Response) => {
            const bytes = new Uint8Array(await res.arrayBuffer());
            expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
            return bytes.byteLength;
          },
        },
      ] as const;

      for (const spec of cases) {
        for (const path of spec.paths) {
          const response = await fetch(origin + path);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toContain(spec.contentType);
          if (spec.csp) expect(response.headers.get("content-security-policy")).toBe(spec.csp);
          expect(response.headers.get("x-content-type-options")).toBe("nosniff");
          const exactLength = await spec.checkBody(response);

          const head = await fetch(origin + path, { method: "HEAD" });
          expect(head.status).toBe(200);
          expect(head.headers.get("content-type")).toContain(spec.contentType);
          const length = Number(head.headers.get("content-length"));
          if (exactLength !== null) expect(length).toBe(exactLength);
          else expect(length).toBeGreaterThan(0);
        }
      }

      for (const badPath of [
        "/avatars/v1/clay/nonexistent.svg",
        "/avatars/v1/clay/nonexistent.png",
        "/avatars/v1/clay/%2e%2e/clay-37.svg",
        "/api/hub/avatars/v1/clay/%2e%2e/clay-37.svg",
      ]) {
        expect((await fetch(origin + badPath)).status).toBe(404);
      }
    });
  });
});

describe("Migrations & Operations", () => {
  it("拼音迁移回填旧用户与 Agent，重跑后仍可用", async () => {
    await withHub(true, async ({ databaseUrl, query, createUser, registerNode }) => {
      const user = await createUser("legacy-directory", "张三");
      await registerNode(user, { nodeId: "legacy", agents: [{ id: "old-agent", name: "A酱" }] });
      await query(
        "ALTER TABLE hub_users DROP COLUMN name_pinyin; ALTER TABLE hub_agents DROP COLUMN name_pinyin",
      );
      for (let i = 0; i < 2; i++) {
        await query("DELETE FROM hub_migrations WHERE migration_id>=41");
        const upgraded = await startHubServer({ databaseUrl });
        try {
          expect(
            (await expectJson(await user.get("/api/hub/users?q=zs"), HubUserListResult)).users,
          ).toEqual([user.user]);
          expect(
            (
              await expectJson(await user.get("/api/hub/agents?q=aj"), HubAgentListResult)
            ).agents.map((a) => a.id),
          ).toEqual(["old-agent"]);
        } finally {
          await upgraded.close();
        }
      }
    });
  });

  it("升级后旧群任务锚回发起人原请求，旧同意按整条线程授权保留追问能力", async () => {
    await withHub(true, async ({ databaseUrl, query, session }) => {
      const { user: owner } = await session("legacy-approval-owner");
      const { user: requester } = await session("legacy-approval-requester");
      await query(`
        DROP TRIGGER hub_stamp_metadata ON hub_agent_approvals;
        ALTER TABLE hub_agent_approvals DROP COLUMN scope, DROP COLUMN revoked_at;
        DROP VIEW hub_effective_room_members;
        ALTER TABLE hub_room_members DROP COLUMN visible_from_seq;
        DELETE FROM hub_migrations WHERE migration_id >= 18;
        INSERT INTO hub_nodes (id, owner_user_id, name) VALUES ('node', '${owner.id}', 'Node');
        INSERT INTO hub_agents (id, owner_user_id, node_id, name)
          VALUES ('agent', '${owner.id}', 'node', 'Agent');
        INSERT INTO hub_rooms (id, kind, visibility, owner_user_id, last_seq)
          VALUES ('group', 'group', 'private', '${owner.id}', 2);
        INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body, reply_to_seq)
          VALUES ('group', 1, 'request', 'user', '${requester.id}', 'text', '"请处理"', NULL),
            ('group', 2, 'confirm', 'user', '${owner.id}', 'text', '"已同意"', 1);
        INSERT INTO hub_rooms (id, kind, visibility, owner_user_id, task_status, parent_room_id,
          assignee_agent_id, source_seq)
          VALUES ('task', 'task', 'private', '${requester.id}', 'open', 'group', 'agent', 2);
        INSERT INTO hub_agent_approvals (id, room_id, request_seq, requester_user_id, agent_id,
          owner_user_id, status, decision_seq, task_room_id)
          VALUES ('approved', 'group', 1, '${requester.id}', 'agent', '${owner.id}', 'approved', 2, 'task');
        DROP TABLE hub_push_preferences;
        ALTER TABLE hub_push_devices
          ADD COLUMN notify_on_approval boolean NOT NULL DEFAULT true,
          ADD COLUMN notify_on_completion boolean NOT NULL DEFAULT true,
          ADD COLUMN notify_on_mention boolean NOT NULL DEFAULT true;
        INSERT INTO hub_push_devices (device_id, user_id, platform, push_token, bundle_id,
          aps_environment, notify_on_mention, updated_at)
          VALUES ('old-phone', '${owner.id}', 'ios', '${"a".repeat(64)}', 'dev.club.ios',
            'production', true, now() - interval '1 day'),
            ('new-phone', '${owner.id}', 'ios', '${"b".repeat(64)}', 'dev.club.ios',
            'production', false, now());
      `);
      const upgraded = await startHubServer({ databaseUrl });
      try {
        // 推送范围改为按账号保存时，沿用最近注册的手机上的开关；没有设备的账号保持默认。
        expect(
          await query(`
            SELECT string_agg(user_id || ':' || notify_on_mention || ':' || notify_on_approval, ',')
            FROM hub_push_preferences
          `),
        ).toBe(`${owner.id}:false:true`);
        expect(await query("SELECT source_seq FROM hub_rooms WHERE id = 'task'")).toBe("1");
        expect(await query("SELECT scope FROM hub_agent_approvals WHERE id = 'approved'")).toBe(
          "thread",
        );
      } finally {
        await upgraded.close();
      }
    });
  });

  it("启动时补建热路径索引并修复中断留下的无效索引；关闭时分批断开连接并拒绝新连接", async () => {
    await withHub(true, async ({ databaseUrl, query, session }) => {
      const expectedIndexes =
        "hub_agent_approvals_decision:true,hub_agent_approvals_task_room:true,hub_agents_node:true," +
        "hub_node_dispatches_node_open:true,hub_rooms_task_parent:true";
      const indexes = () =>
        query(`
          SELECT string_agg(c.relname || ':' || i.indisvalid, ',' ORDER BY c.relname)
          FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname IN ('hub_rooms_task_parent', 'hub_node_dispatches_node_open',
            'hub_agents_node', 'hub_agent_approvals_decision', 'hub_agent_approvals_task_room')
        `);
      expect(await indexes()).toBe(expectedIndexes);
      await query(`
        UPDATE pg_index SET indisvalid = false
        WHERE indexrelid = 'hub_rooms_task_parent'::regclass;
        DROP INDEX hub_agents_node;
      `);
      const { token } = await session("drain-user");
      const restarted = await startHubServer({ databaseUrl });
      expect(await indexes()).toBe(expectedIndexes);
      const first = await openSocket(restarted.port, token);
      const second = await openSocket(restarted.port, token);
      const codes = [first, second].map((socket) => socket.closeCode());
      const closing = restarted.close({ drainMs: 60_000 });
      expect(await Promise.race(codes)).toBe(1012);
      // 排空期间新连接返回 503，由客户端退避后连到其他实例。
      await expect(openSocket(restarted.port, token)).rejects.toThrow("503");
      // 剩余连接自行断开后排空立即结束，不等满窗口。
      await second.close();
      await closing;
      expect(await Promise.all(codes)).toEqual([1012, 1005]);
    });
  });

  it("清理数据库中的旧 Cloudflare 隧道，并阻止电脑注册重新写入", async () => {
    await withHub(true, async ({ databaseUrl, query, createUser }) => {
      const owner = await createUser("legacy-tunnel-owner");
      const stale = ["https://trycloudflare.com/", "https://old.trycloudflare.com.:8443/"];
      const preserved = "https://trycloudflare.com.example.test/";
      const nodeId = "legacy-tunnel";
      const cleaned = { endpoints: [preserved], pairingUrl: null };
      await query(`
        DROP TABLE hub_push_devices, hub_account_logout_tokens, hub_account_revocations,
          hub_account_pending, hub_ws_tickets;
        ALTER TABLE hub_sessions DROP COLUMN account_sid, DROP COLUMN account_iat;
        DROP TRIGGER hub_notify_message ON hub_messages;
        DROP FUNCTION hub_notify_message();
        DROP TRIGGER hub_notify_dispatch ON hub_node_dispatches;
        DROP FUNCTION hub_notify_dispatch();
        ALTER TABLE hub_nodes DROP COLUMN connection_id, DROP COLUMN peer_origin;
        ALTER TABLE hub_users DROP COLUMN employee_code;
        DROP TRIGGER hub_stamp_metadata ON hub_agent_approvals;
        ALTER TABLE hub_agent_approvals DROP COLUMN scope, DROP COLUMN revoked_at;
        DROP VIEW hub_effective_room_members;
        ALTER TABLE hub_room_members DROP COLUMN visible_from_seq;
        DELETE FROM hub_migrations WHERE migration_id >= 9;
        INSERT INTO hub_nodes (id, owner_user_id, name, endpoints_json, pairing_url)
        VALUES (
          '${nodeId}', '${owner.user.id}', '旧电脑',
          '${JSON.stringify([...stale, preserved])}'::jsonb,
          'https://old.trycloudflare.com/pair#token=old'
        );
      `);

      expect(
        await expectJson(await owner.get("/api/hub/computers"), HubComputerListResult),
      ).toMatchObject({
        computers: [{ id: nodeId, ...cleaned }],
      });

      const upgraded = await startHubServer({ databaseUrl });
      try {
        const upgradedOrigin = `http://127.0.0.1:${upgraded.port}`;
        const client = hubClient(upgradedOrigin, owner.token);
        const listComputers = async () =>
          (await expectJson(await client.get("/api/hub/computers"), HubComputerListResult))
            .computers;
        const connectionInDatabase = async () =>
          JSON.parse(
            await query(`
              SELECT jsonb_build_object('endpoints', endpoints_json, 'pairingUrl', pairing_url)
              FROM hub_nodes WHERE id = '${nodeId}'
            `),
          );
        expect(await connectionInDatabase()).toEqual(cleaned);
        expect(await listComputers()).toMatchObject([{ id: nodeId, ...cleaned }]);

        expect(
          (
            await client.post("/api/hub/computers/register", {
              nodeId,
              name: "旧电脑",
              endpoints: [...stale, preserved],
              pairingUrl: "https://old.trycloudflare.com/pair#token=old",
            })
          ).status,
        ).toBe(200);
        expect(await connectionInDatabase()).toEqual(cleaned);
        expect(await listComputers()).toMatchObject([{ id: nodeId, ...cleaned }]);

        const relay = `${upgradedOrigin}/api/hub/relay/${nodeId}/`;
        const registration = { endpoints: [relay], pairingUrl: relay + "pair#token=new" };
        expect(
          (
            await client.post("/api/hub/computers/register", {
              nodeId,
              name: "旧电脑",
              ...registration,
            })
          ).status,
        ).toBe(200);
        expect(await connectionInDatabase()).toEqual(registration);
        expect(await listComputers()).toMatchObject([{ id: nodeId, ...registration }]);
      } finally {
        await upgraded.close();
      }
    });
  });

  it("群任务升级只终止尚未交付完成的旧跨人主群派发", async () => {
    await withHub(true, async ({ databaseUrl, query, createUser }) => {
      const owner = await createUser("owner");
      const guest = await createUser("guest");
      const room = await owner.createGroup({ name: "旧群" });
      await query(`
        DROP TABLE hub_outreaches, hub_outreach_blocks, hub_agent_approvals, hub_message_reactions, hub_push_devices,
          hub_account_logout_tokens, hub_account_revocations, hub_account_pending, hub_ws_tickets;
        ALTER TABLE hub_sessions DROP COLUMN account_sid, DROP COLUMN account_iat;
        DROP TRIGGER hub_notify_message ON hub_messages;
        DROP FUNCTION hub_notify_message();
        DROP TRIGGER hub_notify_dispatch ON hub_node_dispatches;
        DROP FUNCTION hub_notify_dispatch();
        ALTER TABLE hub_nodes DROP COLUMN connection_id, DROP COLUMN peer_origin;
        DROP VIEW hub_effective_room_members;
        ALTER TABLE hub_room_members DROP COLUMN visible_from_seq;
        ALTER TABLE hub_rooms DROP COLUMN source_seq;
        ALTER TABLE hub_users DROP COLUMN member_id, DROP COLUMN employee_code;
        DROP FUNCTION hub_next_member_id();
        DROP SEQUENCE hub_member_id_seq;
        DELETE FROM hub_migrations WHERE migration_id >= 6;
        INSERT INTO hub_nodes (id, owner_user_id, name) VALUES ('node', '${owner.user.id}', 'Node');
        INSERT INTO hub_agents (id, owner_user_id, node_id, name)
          VALUES ('agent', '${owner.user.id}', 'node', 'Agent');
        INSERT INTO hub_rooms (id, kind, visibility, owner_user_id, task_status, parent_room_id)
          VALUES ('task', 'task', 'private', '${owner.user.id}', 'open', '${room.id}');
        WITH fixture(room_id, seq, sender_id, status) AS (
          VALUES ('${room.id}', 1, '${guest.user.id}', 'queued'),
            ('${room.id}', 2, '${guest.user.id}', 'sent'),
            ('${room.id}', 3, '${guest.user.id}', 'acked'),
            ('${room.id}', 4, '${guest.user.id}', 'done'),
            ('${room.id}', 5, '${owner.user.id}', 'queued'),
            ('task', 6, '${guest.user.id}', 'queued')
        ), messages AS (
          INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
          SELECT room_id, seq, 'msg-' || seq, 'user', sender_id, 'text', '"历史消息"' FROM fixture
          RETURNING room_id, seq
        )
        INSERT INTO hub_node_dispatches (id, node_id, agent_id, room_id, trigger_seq, status)
        SELECT 'dispatch-' || seq, 'node', 'agent', room_id, seq, status FROM fixture JOIN messages USING (room_id, seq);
      `);
      const upgraded = await startHubServer({ databaseUrl });
      try {
        expect(
          await query(
            "SELECT string_agg(status, ',' ORDER BY trigger_seq) FROM hub_node_dispatches",
          ),
        ).toBe("failed,failed,failed,done,queued,queued");
      } finally {
        await upgraded.close();
      }
    });
  });

  it("两个 Hub 同时清理过期在线记录时只播报一次离线，定期清理按批次并加跨实例锁删掉过期会话与登记记录", async () => {
    await withHub(
      true,
      async ({ databaseUrl, query, session, pruneExpiredRecords, withAdvisoryLock }) => {
        const [offline, online, owner] = await Promise.all([
          session("sweep-offline"),
          session("sweep-online"),
          session("prune-owner"),
        ]);
        // 确认定期清理与级联删除依赖的并发索引有效存在。
        expect(
          await query(`
          SELECT string_agg(c.relname, ',' ORDER BY c.relname)
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indisvalid
            AND c.relname IN ('hub_sessions_expires_at', 'hub_ws_tickets_token_hash')
        `),
        ).toBe("hub_sessions_expires_at,hub_ws_tickets_token_hash");
        await query(`
        INSERT INTO hub_user_presence (user_id, instance_id, seen_at) VALUES
          ('${offline.user.id}', 'expired-a', now() - interval '4 minutes'),
          ('${offline.user.id}', 'expired-b', now() - interval '4 minutes'),
          ('${online.user.id}', 'expired-a', now() - interval '4 minutes'),
          ('${online.user.id}', 'live', now());
        INSERT INTO hub_sessions (token_hash, user_id, expires_at) VALUES
          ('prune-old-1', '${owner.user.id}', now() - interval '2 days'),
          ('prune-old-2', '${owner.user.id}', now() - interval '2 days'),
          ('prune-old-3', '${owner.user.id}', now() - interval '2 days'),
          ('prune-old-4', '${owner.user.id}', now() - interval '2 days'),
          ('prune-old-5', '${owner.user.id}', now() - interval '2 days'),
          ('prune-recent', '${owner.user.id}', now() - interval '1 hour');
        INSERT INTO hub_ws_tickets (ticket_hash, user_id, token_hash, expires_at) VALUES
          ('ticket-old-expired', '${owner.user.id}', 'prune-old-1', now() - interval '1 hour'),
          ('ticket-old-cascade', '${owner.user.id}', 'prune-old-2', now() + interval '1 hour'),
          ('ticket-recent', '${owner.user.id}', 'prune-recent', now() + interval '1 hour');
        INSERT INTO hub_computer_enrollments (code_hash, user_id, expires_at, consumed_at) VALUES
          ('enroll-expired-1', '${owner.user.id}', now() - interval '2 hours', NULL),
          ('enroll-expired-2', '${owner.user.id}', now() - interval '2 hours', NULL),
          ('enroll-consumed-old', '${owner.user.id}', now() + interval '1 hour', now() - interval '2 hours'),
          ('enroll-active', '${owner.user.id}', now() + interval '1 hour', NULL);
      `);
        const done = "presence-sweep-finished";
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- withHub manages the real PostgreSQL instance for this integration test.
        const notices = await Effect.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient;
            const events = yield* sql.listen(HUB_REALTIME_CHANNEL);
            const first = yield* HubStore.make(new HubBroker());
            const second = yield* HubStore.make(new HubBroker());
            yield* Effect.all([first.sweepPresence(), second.sweepPresence()], { concurrency: 2 });
            yield* sql`SELECT pg_notify(${HUB_REALTIME_CHANNEL}, ${done})`;
            const collected = yield* Stream.fromQueue(events).pipe(
              Stream.takeUntil(({ payload }) => payload === done),
              Stream.filter(({ payload }) => payload !== done),
              Stream.runCollect,
            );
            return collected;
          }).pipe(
            Effect.scoped,
            Effect.provide(
              PgClient.layer({
                url: Redacted.make(databaseUrl),
                transformResultNames: (name) =>
                  name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
              }),
            ),
          ),
        );
        expect(notices.map(({ payload }) => JSON.parse(payload!))).toEqual([
          { type: "presence", actorKind: "user", actorId: offline.user.id, status: "offline" },
        ]);
        expect(await query("SELECT instance_id FROM hub_user_presence")).toBe("live");

        // 另一实例持有清理锁时，本次调用直接跳过，不删任何数据。
        await withAdvisoryLock("hub:prune-expired-records", async () => {
          expect(await pruneExpiredRecords({ batchSize: 2 })).toEqual({
            acquired: false,
            sessionsDeleted: 0,
            enrollmentsDeleted: 0,
          });
        });
        expect(
          await query("SELECT count(*) FROM hub_sessions WHERE token_hash LIKE 'prune-%'"),
        ).toBe("6");
        expect(await query("SELECT count(*) FROM hub_computer_enrollments")).toBe("4");

        // 锁释放后按批次删完 5 条旧会话（级联删掉关联票据）和 3 条过期/已消费登记记录。
        expect(await pruneExpiredRecords({ batchSize: 2 })).toEqual({
          acquired: true,
          sessionsDeleted: 5,
          enrollmentsDeleted: 3,
        });
        expect(
          await query(
            "SELECT string_agg(token_hash, ',' ORDER BY token_hash) FROM hub_sessions WHERE token_hash LIKE 'prune-%'",
          ),
        ).toBe("prune-recent");
        expect(
          await query(
            "SELECT string_agg(ticket_hash, ',' ORDER BY ticket_hash) FROM hub_ws_tickets",
          ),
        ).toBe("ticket-recent");
        expect(
          await query(
            "SELECT string_agg(code_hash, ',' ORDER BY code_hash) FROM hub_computer_enrollments",
          ),
        ).toBe("enroll-active");

        // 再次执行无剩余过期记录，确认锁已正确释放且幂等。
        expect(await pruneExpiredRecords({ batchSize: 2 })).toEqual({
          acquired: true,
          sessionsDeleted: 0,
          enrollmentsDeleted: 0,
        });
      },
    );
  });
});

describe("Sync & WebSocket Protocol", () => {
  it("协议 5 的发送连接收到 ack 后不再回推自己的 msg.new，同账号其他设备和旧协议连接照常收到", async () => {
    await withHub(true, async ({ createUser }) => {
      const alice = await createUser("echo-alice");
      const room = await alice.createGroup({ name: "回推测试" });
      const [sender, otherDevice, legacy] = await Promise.all([
        alice.openSocket(),
        alice.openSocket(),
        alice.openSocket(),
      ]);
      await sender.sync({}, null, undefined, 5);
      await otherDevice.sync({}, null, undefined, 5);
      await legacy.sync();
      for (let index = 1; index <= 2; index += 1) {
        sendText(sender, room.id, `echo-${index}`, `第 ${index} 条`);
        expect(await sender.next("msg.ack")).toMatchObject({ roomId: room.id, seq: index });
        for (const peer of [otherDevice, legacy]) {
          expect(
            (await peer.next("msg.new", ({ message }) => message.seq === index)).message,
          ).toMatchObject({ clientMsgId: `echo-${index}` });
        }
      }
      await sender.ping();
      expect(sender.frames.some((frame) => frame.type === "msg.new")).toBe(false);
    });
  });

  it("协议 4 不再下发他人在任务房的继承成员行，本人和直属成员照常同步", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const owner = await createUser("inherit-owner");
      const peer = await createUser("inherit-peer");
      const group = await owner.createGroup({ name: "群" });
      await query(`
        INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
          VALUES ('${group.id}', 'user', '${peer.user.id}');
        INSERT INTO hub_rooms (id, kind, visibility, name, parent_room_id, owner_user_id, task_number, task_status)
          VALUES ('inherit-task', 'task', 'private', '任务', '${group.id}', '${owner.user.id}',
            nextval('hub_task_number_seq'), 'open');
      `);
      const client = await owner.openSocket();
      const taskMembers = (delta: {
        members: ReadonlyArray<{ roomId: string; actorId: string }>;
      }) =>
        delta.members
          .filter(({ roomId }) => roomId === "inherit-task")
          .map(({ actorId }) => actorId)
          .sort();
      const legacy = await client.sync({}, null, undefined, 3);
      expect(taskMembers(legacy)).toEqual([owner.user.id, peer.user.id].sort());
      const trimmed = await client.sync({}, null, undefined, 4);
      expect(taskMembers(trimmed)).toEqual([owner.user.id]);
      // 父群成员行照常下发，客户端据此补全任务房成员。
      expect(
        trimmed.members.filter(({ roomId }) => roomId === group.id).map(({ actorId }) => actorId),
      ).toContain(peer.user.id);
      // 新成员入群后增量同步只带父群的成员行。
      const newcomer = await createUser("inherit-newcomer");
      await query(`
        INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
          VALUES ('${group.id}', 'user', '${newcomer.user.id}');
      `);
      const delta = await client.sync(
        { [group.id]: 0, "inherit-task": 0 },
        trimmed.metadataCursor,
        undefined,
        4,
      );
      expect(delta.members.map(({ roomId, actorId }) => [roomId, actorId])).toEqual([
        [group.id, newcomer.user.id],
      ]);
    });
  });

  it("已结束任务房默认不订阅且收到新消息时唤醒在线成员，已有订阅时结束后连接的成员仍收后续消息与重开通知", async () => {
    await withHub(true, async ({ query, broker, createUser }) => {
      const [owner, member, outsider] = await Promise.all([
        createUser("dormant-owner"),
        createUser("late-task-member"),
        createUser("late-task-outsider"),
      ]);
      const group = await owner.createGroup({ name: "群" });
      await query(`
        INSERT INTO hub_rooms (id, kind, visibility, name, parent_room_id, owner_user_id, task_number, task_status)
        VALUES ('dormant-task', 'task', 'private', '已结束', '${group.id}', '${owner.user.id}',
          nextval('hub_task_number_seq'), 'done');
      `);
      const client = await owner.openSocket();
      await client.sync({}, null, undefined, 3);
      expect(broker.hasRoomSubscriber(group.id)).toBe(true);
      expect(broker.hasRoomSubscriber("dormant-task")).toBe(false);
      await query(`
        UPDATE hub_rooms SET last_seq = 1 WHERE id = 'dormant-task';
        INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
        VALUES ('dormant-task', 1, 'dormant-1', 'user', '${owner.user.id}', 'text', '"补充"');
      `);
      expect((await client.next("msg.new")).message).toMatchObject({
        roomId: "dormant-task",
        seq: 1,
      });
      await client.close();

      await query(`
        INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
          VALUES ('${group.id}', 'user', '${member.user.id}');
        INSERT INTO hub_rooms (id, kind, visibility, name, parent_room_id, owner_user_id, task_number, task_status)
          VALUES
            ('late-task', 'task', 'private', '任务', '${group.id}', '${owner.user.id}',
              nextval('hub_task_number_seq'), 'open'),
            ('reopen-task', 'task', 'private', '待重开任务', '${group.id}', '${owner.user.id}',
              nextval('hub_task_number_seq'), 'open');
      `);
      const early = await owner.openSocket();
      await early.sync();
      await query(
        "UPDATE hub_rooms SET task_status = 'done' WHERE id IN ('late-task', 'reopen-task')",
      );
      const [late, unrelated] = await Promise.all([member.openSocket(), outsider.openSocket()]);
      await Promise.all([late.sync(), unrelated.sync()]);
      await query(`
        UPDATE hub_rooms SET last_seq = 1 WHERE id = 'late-task';
        INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
          VALUES ('late-task', 1, 'late-msg', 'user', '${owner.user.id}', 'text', '"补充"');
      `);
      const received = await early.next("msg.new");
      const reopened = await owner.setTaskStatus("reopen-task", "open");
      const reopenedFrame = await late.next(
        "room.updated",
        ({ room }) => room.id === "reopen-task",
      );
      await Promise.all([late.ping(), unrelated.ping()]);
      expect(late.frames).toContainEqual(received);
      expect(reopenedFrame).toMatchObject({ type: "room.updated", room: reopened });
      expect(
        unrelated.frames.some((frame) => frame.type === "msg.new" || frame.type === "room.updated"),
      ).toBe(false);
    });
  });

  it("消息按房间排序、幂等、断线补齐，已读单调且热流不落库", async () => {
    await withHub(true, async ({ broker, query, session, createUser, openSocket: openTracked }) => {
      const [alice, bob, carol] = await Promise.all([
        createUser("alice"),
        createUser("bob"),
        createUser("carol"),
      ]);
      const room = await alice.createDm(bob.user.id);
      const roomId = room.id;
      const a = await alice.openSocket();
      let b = await bob.openSocket(true);
      const outsider = await carol.openSocket();
      expect((await a.sync()).members).toHaveLength(2);
      expect((await b.sync()).messages).toEqual([]);
      expect((await outsider.sync({ [roomId]: 0 })).rooms).toEqual([]);
      const input = (clientMsgId: string, body: FrameInput["body"]): FrameInput => ({
        type: "msg.send",
        roomId,
        clientMsgId,
        body,
        msgType: "text",
      });

      outsider.send(input("outsider", "越权"));
      expect(await outsider.next("error")).toMatchObject({
        code: "forbidden",
        requestId: "outsider",
      });

      const first = input("message-1", { text: "你好", rich_text: "保留 JSON 键" });
      const otherAlice = await openTracked((await session("alice")).token);
      await otherAlice.sync();
      a.send(first);
      otherAlice.send(first);
      const [firstAck, firstLive] = await Promise.all([a.next("msg.ack"), b.next("msg.new")]);
      expect(firstLive.message).toMatchObject({ id: firstAck.messageId, seq: 1, body: first.body });
      expect(await otherAlice.next("msg.ack")).toEqual(firstAck);
      await otherAlice.close();
      a.send({ ...first, body: "重复请求" });
      expect(await a.next("msg.ack")).toEqual(firstAck);
      expect((await a.next("msg.new")).message).toEqual(firstLive.message);

      b.send(input("message-2", null));
      expect(await b.next("msg.ack")).toMatchObject({ seq: 2 });
      expect((await b.next("msg.new")).message).toMatchObject({ seq: 2, body: null });
      expect((await a.next("msg.new")).message.seq).toBe(2);
      await b.close();
      expect(await a.next("presence.update", ({ status }) => status === "offline")).toMatchObject({
        actorKind: "user",
        actorId: bob.user.id,
        status: "offline",
      });

      a.send({ ...input("missing-reply", "错误回复"), replyToSeq: 999 });
      expect(await a.next("error")).toMatchObject({
        code: "invalid_request",
        requestId: "missing-reply",
      });
      a.send({
        ...input("message-3", "第三条"),
        replyToSeq: 1,
        mentions: [{ actorKind: "user", actorId: bob.user.id }],
      });
      a.send(input("message-4", "第四条"));
      expect(await a.next("msg.ack")).toMatchObject({ seq: 3 });
      expect(await a.next("msg.ack")).toMatchObject({ seq: 4 });
      expect((await a.next("msg.new")).message.seq).toBe(3);
      expect((await a.next("msg.new")).message.seq).toBe(4);

      b = await bob.openSocket(true);
      const recovered = await b.sync({ [roomId]: 2 });
      expect(recovered.hasMore).toBe(false);
      expect(recovered.messages.map(({ seq }) => seq)).toEqual([3, 4]);
      expect(recovered.messages[0]).toMatchObject({
        replyToSeq: 1,
        mentions: [{ actorKind: "user", actorId: bob.user.id }],
      });

      b.send({ type: "room.read", roomId, lastReadSeq: 4 });
      b.send({ type: "room.read", roomId, lastReadSeq: 2 });
      expect(await b.next("room.read.ack")).toMatchObject({ lastReadSeq: 4 });
      expect(await b.next("room.read.ack")).toMatchObject({ lastReadSeq: 4 });

      const stream = {
        type: "stream.delta",
        roomId,
        runId: "run",
        agentId: "agent",
        delta: "实时输出",
      } as const;
      broker.publish(roomId, stream);
      expect(await a.next("stream.delta")).toEqual(stream);
      expect(await b.next("stream.delta")).toEqual(stream);
      await outsider.ping();
      expect(
        outsider.frames.some(
          (frame) =>
            frame.type === "msg.new" ||
            frame.type === "stream.delta" ||
            frame.type === "presence.update",
        ),
      ).toBe(false);

      expect(await query("SELECT count(*) FROM hub_messages")).toBe("4");
      const snapshot = await b.sync();
      expect(snapshot.rooms[0]?.lastSeq).toBe(4);
      expect(snapshot.messages.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
      expect(snapshot.members.find((member) => member.actorId === bob.user.id)?.lastReadSeq).toBe(
        4,
      );
      expect(b.frames.some((frame) => frame.type === "msg.new")).toBe(false);
    });
  });

  it("流式正文只发给查看该房间的连接，其余只收状态与结束帧，旧客户端照旧全收", async () => {
    await withHub(true, async ({ broker, createUser }) => {
      const [alice, bob] = await Promise.all([createUser("focus-alice"), createUser("focus-bob")]);
      const roomId = (await alice.createDm(bob.user.id)).id;
      const [focused, elsewhere, legacy] = await Promise.all([
        alice.openSocket(),
        bob.openSocket(),
        bob.openSocket(),
      ]);
      const settle = async () => {
        for (const socket of [focused, elsewhere, legacy]) await socket.ping();
      };
      expect((await focused.sync()).hubFeatures).toEqual(["roomFocus"]);
      await Promise.all([elsewhere.sync(), legacy.sync()]);
      const delta = (text: string, extra: { status?: string; done?: boolean } = {}) =>
        ({
          type: "stream.delta",
          roomId,
          runId: "run",
          agentId: "agent",
          delta: text,
          ...extra,
        }) as const;

      // 发 room.focus 之前所有连接都收全文；切入时补发本轮已输出的正文。
      broker.publish(roomId, delta("前文", { status: "运行中…" }));
      for (const socket of [focused, elsewhere, legacy]) {
        expect(await socket.next("stream.delta")).toEqual(delta("前文", { status: "运行中…" }));
      }
      // 兼容旧版桌面端把空字符串放进 room.focus.roomIds：过滤 "" 且不回 error，仍按有效房间生效。
      focused.send({ type: "room.focus", roomIds: ["", roomId] });
      elsewhere.send({ type: "room.focus", roomIds: [""] });
      expect(await focused.next("stream.delta")).toEqual({
        ...delta("前文", { status: "运行中…" }),
        snapshot: true,
      });
      await settle();
      expect(focused.frames.filter((frame) => frame.type === "error")).toEqual([]);
      expect(elsewhere.frames.filter((frame) => frame.type === "error")).toEqual([]);

      broker.publish(roomId, delta("一"));
      broker.publish(roomId, delta("二"));
      broker.publish(roomId, delta("三", { status: "调用工具" }));
      broker.publish(roomId, delta("", { done: true }));
      await settle();
      const streamed = (socket: typeof focused) =>
        socket.frames.filter((frame) => frame.type === "stream.delta");
      expect(streamed(focused)).toEqual([
        delta("一"),
        delta("二"),
        delta("三", { status: "调用工具" }),
        delta("", { done: true }),
      ]);
      expect(streamed(legacy)).toEqual(streamed(focused));
      // 首帧告知运行在进行，之后只有状态变化和结束帧。
      expect(streamed(elsewhere)).toEqual([
        delta(""),
        delta("", { status: "调用工具" }),
        delta("", { done: true }),
      ]);
      // 结束后不再补发。
      expect(broker.activeStreams(roomId)).toEqual([]);
      // 超过 HUB_FOCUSED_ROOMS_MAX 的原始数组不得靠填充空串绕过上限校验。
      elsewhere.send({ type: "room.focus", roomIds: Array.from({ length: 17 }, () => "") });
      expect((await elsewhere.next("error")).code).toBe("invalid_request");
    });
  });

  it("大群成员增量、断线元数据行数和多房间冷启动窗口有界", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [owner, newcomer, outsider] = await Promise.all([
        createUser("owner"),
        createUser("newcomer"),
        createUser("outsider"),
      ]);
      const rooms = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          owner.createGroup({ name: `群 ${index}`, visibility: "public" }),
        ),
      );
      const [large] = rooms;
      await query(`
        INSERT INTO hub_users (id, identity_key, name, account)
        SELECT 'member-' || n, 'member-' || n, '成员 ' || n, 'member-' || n
        FROM generate_series(1, 1000) n;
        INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
        SELECT '${large!.id}', 'user', id FROM hub_users WHERE account LIKE 'member-%';
        INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
        SELECT r.id, n, r.id || '-' || n, 'user', r.owner_user_id, 'text', '"历史"'
        FROM hub_rooms r CROSS JOIN generate_series(1, 300) n;
        UPDATE hub_rooms SET last_seq = 300;
      `);
      const [client, guest] = await Promise.all([owner.openSocket(), outsider.openSocket()]);
      await guest.sync();
      client.send({
        type: "sync.hello",
        roomCursors: {},
        metadataCursor: null,
        protocolVersion: 2,
      });
      await client.ping();
      expect(client.frames.some((frame) => frame.type === "sync.delta")).toBe(false);
      const first = await client.next("sync.delta");
      expect(first.members).toHaveLength(1005);
      expect(first.messages).toHaveLength(200);
      expect(first.hasMore).toBe(true);
      const orderedRoomIds = rooms.map(({ id }) => id).sort();
      expect(first.messages.map(({ roomId, seq }) => [roomId, seq])).toEqual(
        Array.from({ length: 40 }, (_, i) => orderedRoomIds.map((id) => [id, i + 251])).flat(),
      );
      const cursors = Object.fromEntries(
        rooms.map(({ id }) => {
          const messages = first.messages.filter(({ roomId }) => roomId === id);
          expect(messages.map(({ seq }) => seq)).toEqual(
            Array.from({ length: 40 }, (_, i) => i + 251),
          );
          return [id, messages.at(-1)!.seq];
        }),
      );
      const tail = await client.sync(cursors, first.metadataCursor);
      expect(tail.messages).toHaveLength(50);
      expect(tail.hasMore).toBe(false);
      for (const { id } of rooms) {
        expect(tail.messages.filter(({ roomId }) => roomId === id).map(({ seq }) => seq)).toEqual(
          Array.from({ length: 10 }, (_, i) => i + 291),
        );
        cursors[id] = 300;
      }
      expect(tail).toMatchObject({ rooms: [], members: [], actors: { users: [], agents: [] } });

      await newcomer.joinRoom(large!.id);
      expect(await client.next("room.updated")).toMatchObject({
        room: { id: large!.id },
        members: [{ actorId: newcomer.user.id }],
        actors: { users: [{ id: newcomer.user.id, name: newcomer.user.name }], agents: [] },
      });
      await client.ping();
      expect(client.frames.filter(({ type }) => type === "room.updated")).toHaveLength(0);

      const fresh = await newcomer.openSocket();
      await fresh.sync();
      await client.next("presence.update", ({ actorId }) => actorId === newcomer.user.id);
      await guest.ping();
      expect(guest.frames.filter(({ type }) => type === "presence.update")).toHaveLength(0);
      await fresh.close();
      await client.close();

      const reconnected = await owner.openSocket();
      const delta = await reconnected.sync(cursors, tail.metadataCursor);
      expect(delta).toMatchObject({
        rooms: [],
        members: [{ actorId: newcomer.user.id }],
        actors: { users: [{ id: newcomer.user.id }], agents: [] },
        messages: [],
      });
      expect(delta.members).toHaveLength(1);
      expect(delta.actors.users).toHaveLength(1);
      expect(await reconnected.sync(cursors, delta.metadataCursor)).toMatchObject({
        rooms: [],
        members: [],
        actors: { users: [], agents: [] },
      });
    });
  });

  it("协议 3 只上报活跃房间游标：省略的已结束任务房不重发，有新消息或新入群时再补齐", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [owner, other] = await Promise.all([createUser("owner"), createUser("other")]);
      const group = await owner.createGroup({ name: "主群", visibility: "public" });
      const later = await other.createGroup({ name: "后加入的群", visibility: "public" });
      // 每个群下挂 3 个已结束任务房，各有 3 条历史消息。
      await query(`
        INSERT INTO hub_rooms (id, kind, visibility, name, parent_room_id, owner_user_id, task_number, task_status)
        SELECT p.id || '-task-' || n, 'task', 'public', '任务 ' || n, p.id, p.owner_user_id,
          nextval('hub_task_number_seq'), 'done'
        FROM hub_rooms p CROSS JOIN generate_series(1, 3) n WHERE p.kind = 'group';
        INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
        SELECT r.id, n, r.id || '-' || n, 'user', r.owner_user_id, 'text', '"历史"'
        FROM hub_rooms r CROSS JOIN generate_series(1, 3) n WHERE r.kind = 'task';
        UPDATE hub_rooms SET last_seq = 3 WHERE kind = 'task';
      `);
      const taskIds = [1, 2, 3].map((n) => `${group.id}-task-${n}`);
      const client = await owner.openSocket();
      const initial = await client.sync({}, null, undefined, 3);
      expect(initial.rooms.map(({ id }) => id).sort()).toEqual([group.id, ...taskIds].sort());
      const activeOnly = { [group.id]: group.lastSeq };

      // 协议 2 把省略的房间当新房间完整重发；协议 3 视为已知。
      const legacy = await client.sync(activeOnly, initial.metadataCursor, undefined, 2);
      expect(legacy.rooms.map(({ id }) => id).sort()).toEqual(taskIds.sort());
      const sparse = await client.sync(activeOnly, initial.metadataCursor, undefined, 3);
      expect(sparse).toMatchObject({ rooms: [], members: [], messages: [], approvals: [] });

      // 已结束任务房收到新消息：只回房间行，客户端带上游标后再取消息。
      await query(`
        UPDATE hub_rooms SET last_seq = 4 WHERE id = '${taskIds[0]}';
        INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
        VALUES ('${taskIds[0]}', 4, '${taskIds[0]}-4', 'user', '${owner.user.id}', 'text', '"补充"');
      `);
      const woke = await client.sync(activeOnly, sparse.metadataCursor, undefined, 3);
      expect(woke.rooms.map(({ id, lastSeq }) => [id, lastSeq])).toEqual([[taskIds[0], 4]]);
      expect(woke.messages).toEqual([]);
      const caughtUp = await client.sync(
        { ...activeOnly, [taskIds[0]!]: 3 },
        woke.metadataCursor,
        undefined,
        3,
      );
      expect(caughtUp.messages.map(({ roomId, seq }) => [roomId, seq])).toEqual([[taskIds[0], 4]]);
      expect((await client.sync(activeOnly, woke.metadataCursor, "directory", 3)).rooms).toEqual(
        [],
      );

      // 新成员不继承加入前的任务房。
      await owner.joinRoom(later.id);
      const joined = await client.sync(activeOnly, caughtUp.metadataCursor, undefined, 3);
      expect(joined.rooms.map(({ id }) => id)).toEqual([later.id]);
      expect(joined.messages).toEqual([]);
    });
  });

  it("客户端翻页期间新增的消息按游标补齐，随后恢复实时消息", async () => {
    await withHub(true, async ({ createUser }) => {
      const [alice, bob] = await Promise.all([createUser("alice"), createUser("bob")]);
      const room = await alice.createDm(bob.user.id);
      const a = await alice.openSocket();
      const send = (seq: number) => sendText(a, room.id, `message-${seq}`, `消息 ${seq}`);
      for (let seq = 1; seq <= 201; seq++) send(seq);
      for (let seq = 1; seq <= 201; seq++) expect((await a.next("msg.ack")).seq).toBe(seq);

      const b = await bob.openSocket();
      const cold = await b.sync();
      expect(cold.messages.map(({ seq }) => seq)).toEqual(
        Array.from({ length: 50 }, (_, i) => i + 152),
      );
      expect(cold.hasMore).toBe(false);
      const firstPage = await b.sync({ [room.id]: 0 });
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.messages.map(({ seq }) => seq)).toEqual(
        Array.from({ length: 200 }, (_, i) => i + 1),
      );

      send(202);
      expect((await a.next("msg.ack")).seq).toBe(202);
      const secondPage = await b.sync({ [room.id]: 200 });
      expect(secondPage.hasMore).toBe(false);
      expect(secondPage.messages.map(({ seq }) => seq)).toEqual([201, 202]);

      send(203);
      expect((await b.next("msg.new")).message.seq).toBe(203);
      expect(b.frames.some((frame) => frame.type === "msg.new")).toBe(false);
    });
  });

  it("directory 模式首帧仅同步房间目录与成员，不拉历史积压但保留实时推送", async () => {
    await withHub(true, async ({ createUser }) => {
      const [alice, bob] = await Promise.all([
        createUser("dir-sync-alice", "Alice"),
        createUser("dir-sync-bob", "Bob"),
      ]);
      const room = await alice.createDm(bob.user.id);
      const sender = await alice.openSocket();
      await sender.sync();
      const send = async (clientMsgId: string, text: string) => {
        sendText(sender, room.id, clientMsgId, { text });
        await sender.next("msg.ack");
      };
      for (let i = 1; i <= 3; i += 1) await send(`backlog-${i}`, `历史积压-${i}`);
      expect(
        (await alice.post(`/api/hub/rooms/${room.id}/reactions`, { messageSeq: 1, emoji: "👍" }))
          .status,
      ).toBe(200);
      const quietRoom = await bob.createGroup({ name: "目录无变更测试群" });

      const mobile = await bob.openSocket();
      const delta = await mobile.sync({}, null, "directory");
      expect(delta.hasMore).toBe(false);
      expect(delta.messages).toEqual([]);
      expect(delta.reactions).toMatchObject([
        { roomId: room.id, messageSeq: 1, actorId: alice.user.id, emoji: "👍" },
      ]);
      expect(delta.rooms).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: room.id, lastSeq: 3 }),
          expect.objectContaining({ id: quietRoom.id, lastSeq: 0 }),
        ]),
      );
      expect(delta.members.length).toBeGreaterThanOrEqual(2);

      // 重连后的 directory 增量同步仍需返回房间权威 reactions 快照，避免客户端清空已有表情。
      const dirReconnectDelta = await mobile.sync({}, delta.metadataCursor, "directory");
      expect(dirReconnectDelta.messages).toEqual([]);
      expect(dirReconnectDelta.reactions).toMatchObject([
        { roomId: room.id, messageSeq: 1, actorId: alice.user.id, emoji: "👍" },
      ]);

      // 同步完成后新到达的消息仍能实时送达。
      await send("live-after-dir", "目录同步后的实时消息");
      expect((await mobile.next("msg.new")).message).toMatchObject({
        roomId: room.id,
        seq: 4,
        body: { text: "目录同步后的实时消息" },
      });
      await mobile.close();

      // 离线期间仅新增普通消息（不改 meta_xid）：重连目录增量必须返回 last_seq 前进的房间，未变化房间不重传。
      await send("offline-normal-msg", "离线普通消息");
      const mobileReconnected = await bob.openSocket();
      const reconnectDelta = await mobileReconnected.sync(
        { [room.id]: 4, [quietRoom.id]: null },
        delta.metadataCursor,
        "directory",
      );
      expect(reconnectDelta.messages).toEqual([]);
      expect(reconnectDelta.rooms).toEqual([expect.objectContaining({ id: room.id, lastSeq: 5 })]);
    });
  });

  it("Hub WebSocket 协商 perMessageDeflate 压缩并对无响应半开连接触发心跳清理", async () => {
    await withHub(
      true,
      async ({ port, session }) => {
        const user = await session("hb-user");
        const silent = new WebSocket(`ws://127.0.0.1:${port}/ws/node?token=${user.token}`, {
          autoPong: false,
          perMessageDeflate: true,
        });
        let upgradeExtensions: string | undefined;
        silent.once("upgrade", (response) => {
          const header = response.headers["sec-websocket-extensions"];
          upgradeExtensions = Array.isArray(header) ? header.join(", ") : header;
        });
        const gotPing = NodeEvents.EventEmitter.once(silent, "ping");
        const closed = NodeEvents.EventEmitter.once(silent, "close");
        await NodeEvents.EventEmitter.once(silent, "open");
        expect(upgradeExtensions).toContain("permessage-deflate");
        await gotPing;
        await closed;
      },
      { wsHeartbeatIntervalMs: 80 },
    );
  });
});

describe("Relay & Multi-Hub", () => {
  it("节点中继透传 HTTP 请求和 WebSocket 帧，断连时结算所有等待项", async () => {
    await withHub(true, async ({ origin, query, createUser }) => {
      const owner = await createUser("relay-owner");
      const endpoint = origin + "/api/hub/relay/relay-test";
      const relayWsUrl = endpoint.replace("http:", "ws:") + "/ws?ticket=abc";
      expect((await fetch(endpoint)).status).toBe(503);
      const offline = new WebSocket(relayWsUrl);
      let offlineStatus: number | undefined;
      offline.once("unexpected-response", (request, response) => {
        offlineStatus = response.statusCode;
        request.destroy();
        offline.terminate();
      });
      offline.on("error", () => {});
      await new Promise<void>((resolve) => offline.once("close", () => resolve()));
      expect(offlineStatus).toBe(503);

      const node = await owner.registerNode({
        nodeId: "relay-test",
        name: "Relay",
        endpoints: ["https://old.trycloudflare.com/"],
        pairingUrl: "https://trycloudflare.com/pair#token=old",
      });
      expect(
        await query(
          "SELECT endpoints_json::text, pairing_url IS NULL FROM hub_nodes WHERE id = 'relay-test'",
        ),
      ).toBe("[]|t");

      const svg = fetch(endpoint + "/avatars/v1/clay/clay-01.svg?size=1", {
        headers: { authorization: "Bearer t3-token", "if-none-match": '"cached"' },
      });
      const get = await node.nextOf("relay.http.request");
      expect(get).toMatchObject({
        method: "GET",
        path: "/avatars/v1/clay/clay-01.svg?size=1",
        headers: {
          authorization: "Bearer t3-token",
          "if-none-match": '"cached"',
          "x-club-relay": "1",
        },
        body: "",
      });
      const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"/>';
      node.send({
        type: "relay.http.response",
        id: get.id,
        status: 200,
        headers: {
          "content-type": "image/svg+xml",
          "content-length": "1",
          connection: "x-hop",
          "x-hop": "strip",
        },
        body: Buffer.from(svgBody).toString("base64"),
      });
      const svgResponse = await svg;
      expect(svgResponse.headers.get("content-type")).toBe("image/svg+xml");
      expect(svgResponse.headers.get("x-hop")).toBeNull();
      expect(svgResponse.headers.get("content-security-policy")).toBe("sandbox");
      expect(await svgResponse.text()).toBe(svgBody);

      // html_render 内联页面保留无同源权限的交互沙箱策略；恶意节点声明 allow-same-origin 时叠加沙箱交集策略。
      const htmlCases = [
        {
          path: "/api/assets/signed-token/Club%203.0%20%E6%BC%94%E7%A4%BA.html",
          body: "<!doctype html><html><body><div id='app'></div><script></script></body></html>",
          nodeCsp: "sandbox allow-scripts allow-forms allow-popups allow-downloads",
          expectedCsp: "sandbox allow-scripts allow-forms allow-popups allow-downloads",
        },
        {
          path: "/api/assets/signed-token/evil.html",
          body: "<script></script>",
          nodeCsp: "sandbox allow-same-origin allow-scripts allow-modals",
          expectedCsp:
            "sandbox allow-same-origin allow-scripts allow-modals, sandbox allow-scripts allow-forms allow-popups allow-downloads",
        },
      ] as const;
      for (const spec of htmlCases) {
        const pending = fetch(endpoint + spec.path);
        const frame = await node.nextOf("relay.http.request");
        expect(frame.path).toBe(spec.path);
        node.send({
          type: "relay.http.response",
          id: frame.id,
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": spec.nodeCsp,
          },
          body: Buffer.from(spec.body).toString("base64"),
        });
        const response = await pending;
        expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(response.headers.get("content-security-policy")).toBe(spec.expectedCsp);
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await response.text()).toBe(spec.body);
      }

      const bytes = Buffer.from([0, 255, 17]);
      const uploadBytes = Buffer.alloc(HUB_CLIENT_FRAME_MAX_BYTES + 1, bytes);
      const post = fetch(endpoint + "?upload=1", {
        method: "POST",
        body: uploadBytes,
        headers: { cookie: "t3=test", "content-type": "application/octet-stream" },
      });
      const upload = await node.nextOf("relay.http.request");
      expect(upload).toMatchObject({
        method: "POST",
        path: "/?upload=1",
        headers: { cookie: "t3=test" },
        body: uploadBytes.toString("base64"),
      });
      node.send({
        type: "relay.http.response",
        id: upload.id,
        status: 201,
        headers: { "set-cookie": ["a=1; Path=/", "b=2; Path=/"] },
        body: upload.body,
      });
      const uploaded = await post;
      expect(uploaded.status).toBe(201);
      expect(uploaded.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(Buffer.from(await uploaded.arrayBuffer())).toEqual(uploadBytes);
      expect(
        (
          await fetch(endpoint, {
            method: "POST",
            body: Buffer.alloc(HUB_RELAY_BODY_MAX_BYTES + 1),
          })
        ).status,
      ).toBe(413);

      const socket = new WebSocket(relayWsUrl, ["one", "two"], {
        headers: { authorization: "Bearer t3-ws" },
      });
      const opened = NodeEvents.EventEmitter.once(socket, "open");
      const open = await node.nextOf("relay.ws.open");
      expect(open).toMatchObject({
        path: "/ws?ticket=abc",
        protocols: ["one", "two"],
        headers: { authorization: "Bearer t3-ws" },
      });
      node.send({ type: "relay.ws.opened", streamId: open.streamId, protocol: "two" });
      await opened;
      expect(socket.protocol).toBe("two");
      socket.send("你好");
      expect(await node.next()).toMatchObject({
        type: "relay.ws.data",
        streamId: open.streamId,
        binary: false,
        body: Buffer.from("你好").toString("base64"),
      });
      const message = NodeEvents.EventEmitter.once(socket, "message");
      node.send({
        type: "relay.ws.data",
        streamId: open.streamId,
        binary: true,
        body: bytes.toString("base64"),
      });
      expect(await message).toEqual([bytes, true]);
      const closed = NodeEvents.EventEmitter.once(socket, "close");
      node.send({ type: "relay.ws.close", streamId: open.streamId, code: 4001, reason: "结束" });
      expect(await closed).toEqual([4001, Buffer.from("结束")]);

      const liveSocket = new WebSocket(relayWsUrl);
      const liveOpened = NodeEvents.EventEmitter.once(liveSocket, "open");
      const liveOpen = await node.nextOf("relay.ws.open");
      node.send({ type: "relay.ws.opened", streamId: liveOpen.streamId, protocol: "" });
      await liveOpened;
      const liveClosed = NodeEvents.EventEmitter.once(liveSocket, "close");
      const pending = fetch(endpoint + "/waiting");
      expect(await node.next()).toMatchObject({ type: "relay.http.request", path: "/waiting" });
      await node.close();
      expect((await pending).status).toBe(503);
      expect((await liveClosed)[0]).toBe(1011);
      expect((await fetch(endpoint)).status).toBe(503);
    });
  });

  it("另一 Hub 能把 HTTP 与 WebSocket 原样中继到当前电脑", async () => {
    await withHub(
      true,
      async ({ origin, query, createUser, startPeer }) => {
        const front = await startPeer();
        const owner = await createUser("cross-hub-relay-owner");
        const node = await owner.registerNode({ nodeId: "relay-peer", name: "中继验证电脑" });
        let client: WebSocket | undefined;
        try {
          const path = "/api/hub/relay/relay-peer/api/session?fixture=1";
          const first = fetch(front.origin + path, {
            method: "POST",
            headers: { authorization: "Bearer fixture-client-token" },
            body: "验证 HTTP 正文",
            signal: AbortSignal.timeout(1500),
          });
          const relayed = await Promise.race([
            node.nextOf("relay.http.request"),
            first.then((response) => {
              throw new Error(`另一实例没有中继请求，HTTP ${response.status}`);
            }),
          ]);
          expect(relayed).toMatchObject({
            method: "POST",
            path: "/api/session?fixture=1",
            headers: { authorization: "Bearer fixture-client-token" },
            body: Buffer.from("验证 HTTP 正文").toString("base64"),
          });
          expect(Object.keys(relayed.headers)).not.toContain("x-club-hub-peer-token");
          node.send({
            type: "relay.http.response",
            id: relayed.id,
            status: 200,
            headers: { "content-type": "text/plain" },
            body: Buffer.from("正常响应").toString("base64"),
          });
          const response = await first;
          expect(await response.text()).toBe("正常响应");
          expect(response.headers.get("content-security-policy")).toBe("sandbox");
          expect(
            (
              await fetch(front.origin + path, {
                headers: {
                  "x-club-hub-peer-token": "forged",
                  "x-club-hub-peer-connection": "foreign",
                },
              })
            ).status,
          ).toBe(403);
          expect(
            (
              await fetch(origin + path, {
                headers: {
                  "x-club-hub-peer-token": peerConfig.token,
                  "x-club-hub-peer-connection": "expired",
                },
              })
            ).status,
          ).toBe(503);

          // 跨实例持续 HTTP 流：另一 Hub 实时透传首片，且客户端断开后传播 relay.http.cancel 给节点回收上游。
          const streamAbort = new AbortController();
          const streamFetch = fetch(
            front.origin + "/api/hub/relay/relay-peer/api/device-hub/vendor/serve-sim/stream.mjpeg",
            { signal: streamAbort.signal },
          );
          const streamRequest = await node.nextOf("relay.http.request");
          expect(streamRequest.stream).toBe(true);
          node.send({
            type: "relay.http.head",
            id: streamRequest.id,
            status: 200,
            headers: { "content-type": "multipart/x-mixed-replace; boundary=frame" },
          });
          node.send({
            type: "relay.http.chunk",
            id: streamRequest.id,
            body: Buffer.from("PEER_CHUNK_1").toString("base64"),
          });
          const streamResponse = await streamFetch;
          expect(streamResponse.status).toBe(200);
          expect(streamResponse.headers.get("content-type")).toBe(
            "multipart/x-mixed-replace; boundary=frame",
          );
          const firstChunk = await streamResponse.body!.getReader().read();
          expect(firstChunk.done).toBe(false);
          expect(Buffer.from(firstChunk.value!).toString()).toBe("PEER_CHUNK_1");
          streamAbort.abort();
          expect(await node.next()).toEqual({ type: "relay.http.cancel", id: streamRequest.id });

          client = new WebSocket(`ws://127.0.0.1:${front.port}/api/hub/relay/relay-peer/ws`, [
            "fixture.rpc",
          ]);
          const opened = NodeEvents.EventEmitter.once(client, "open");
          const request = await node.nextOf("relay.ws.open");
          expect(request.protocols).toEqual(["fixture.rpc"]);
          expect(Object.keys(request.headers)).not.toContain("x-club-hub-peer-token");
          node.send({
            type: "relay.ws.opened",
            streamId: request.streamId,
            protocol: "fixture.rpc",
          });
          await opened;
          expect(client.protocol).toBe("fixture.rpc");
          const data = Buffer.from([0, 7, 255]);
          client.send(data);
          expect(await node.next()).toMatchObject({
            type: "relay.ws.data",
            streamId: request.streamId,
            binary: true,
            body: data.toString("base64"),
          });
          const echoed = NodeEvents.EventEmitter.once(client, "message");
          node.send({
            type: "relay.ws.data",
            streamId: request.streamId,
            binary: true,
            body: data.toString("base64"),
          });
          expect(await echoed).toEqual([data, true]);
          const closed = NodeEvents.EventEmitter.once(client, "close");
          const relayClosed = node.next();
          await front.close();
          await closed;
          expect(await relayClosed).toMatchObject({
            type: "relay.ws.close",
            streamId: request.streamId,
          });
          expect(await query("SELECT status FROM hub_nodes WHERE id = 'relay-peer'")).toBe(
            "online",
          );
        } finally {
          client?.terminate();
        }
      },
      { peer: peerConfig },
    );
  });

  it("两个 Hub 把任务交给当前电脑连接，换实例重连复用原派发 ID并实时输出", async () => {
    await withHub(
      true,
      async ({ origin, query, createUser, startPeer, registerNode }) => {
        const peer = await startPeer();
        const owner = await createUser("cross-hub-dispatch-owner");
        const nodeOpts = {
          nodeId: "cross-hub-node",
          name: "双实例测试电脑",
          agents: [{ id: "cross-hub-agent", name: "测试 Agent", mentionable: true }],
        };
        const first = await registerNode(owner, { ...nodeOpts, port: peer.port });
        const read = <T>(value: Promise<T>) =>
          withTimeout(value, 1500, "等待跨实例任务、流式输出或连接交接超时");
        const postRoom = (base: string, payload: unknown) =>
          hubClient(base, owner.token)
            .post("/api/hub/rooms", payload)
            .then((response) => expectJson(response, HubRoomResult));

        const parent = await owner.createGroup({
          name: "跨实例",
          members: [{ actorKind: "agent", actorId: "cross-hub-agent" }],
        });
        const taskInput = {
          kind: "task",
          parentRoomId: parent.id,
          name: "第一项任务",
          assigneeAgentId: "cross-hub-agent",
          body: "开始执行",
          requestId: "task-first",
        };
        const { room: task } = await postRoom(origin, taskInput);
        const delivered = await read(first.nextOf("input.dispatch"));
        expect(delivered.message.roomId).toBe(task.id);
        first.send({ type: "input.ack", dispatchId: delivered.dispatchId });
        await expect.poll(() => query("SELECT status FROM hub_node_dispatches")).toBe("acked");
        expect((await postRoom(origin, taskInput)).room.id).toBe(task.id);

        const client = await owner.openSocket();
        await client.sync({ [task.id]: 0 });
        const delta = {
          type: "stream.delta",
          roomId: task.id,
          agentId: "cross-hub-agent",
          runId: "cross-hub-run",
          delta: "跨实例逐字输出",
        } as const;
        const longDelta = { ...delta, delta: '中文 🚀 字节与引号"\n'.repeat(600) };
        const finished = { ...delta, delta: "", done: true };
        for (const frame of [delta, longDelta, finished]) {
          first.send({ ...frame, dispatchId: delivered.dispatchId });
          expect(await read(client.next("stream.delta"))).toEqual(frame);
        }

        const oldClosed = first.closed();
        const second = await registerNode(owner, { ...nodeOpts, waitFor: "none" });
        expect((await read(oldClosed))[0]).toBe(1000);
        expect(await read(second.nextOf("input.dispatch"))).toMatchObject({
          dispatchId: delivered.dispatchId,
        });
        const next = await postRoom(peer.origin, {
          ...taskInput,
          name: "第二项任务",
          requestId: "task-second",
        });
        expect(await read(second.nextOf("input.dispatch"))).toMatchObject({
          message: { roomId: next.room.id },
        });
        expect(await query("SELECT count(*) FROM hub_node_dispatches")).toBe("2");
        expect(await query("SELECT status FROM hub_nodes WHERE id = 'cross-hub-node'")).toBe(
          "online",
        );
      },
      { peer: peerConfig },
    );
  });

  it("两个 Hub 互通同一对话的消息、入会提醒、表情帧与在线状态，并从共享历史续接", async () => {
    await withHub(
      true,
      async ({ query, createUser, startPeer }) => {
        const peer = await startPeer();
        const [alice, bob, carol] = await Promise.all([
          createUser("cross-hub-alice"),
          createUser("cross-hub-bob"),
          createUser("cross-hub-carol"),
        ]);
        const room = await alice.createDm(bob.user.id);
        const sender = await alice.openSocket();
        let receiver = await peer.openSocket(bob.token);
        const newcomer = await peer.openSocket(carol.token);
        const live = <T>(frame: Promise<T>) => withTimeout(frame, 1500, "另一实例没有收到实时事件");
        const send = (clientMsgId: string, body: string) =>
          sendText(sender, room.id, clientMsgId, body);

        await Promise.all([sender.sync(), receiver.sync(), newcomer.sync()]);
        const body = "跨实例消息".repeat(1024);
        send("first", body);
        send("second", "后续消息");
        const first = await sender.next("msg.ack");
        const second = await sender.next("msg.ack");
        expect((await live(receiver.next("msg.new"))).message).toMatchObject({
          id: first.messageId,
          seq: 1,
          body,
        });
        expect((await live(receiver.next("msg.new"))).message).toMatchObject({
          id: second.messageId,
          seq: 2,
        });
        send("first", "重复请求");
        expect(await sender.next("msg.ack")).toEqual(first);

        const newRoom = await alice.createDm(carol.user.id);
        expect((await live(newcomer.next("room.joined"))).room.id).toBe(newRoom.id);
        expect(receiver.frames.filter((frame) => frame.type === "msg.new")).toEqual([]);
        await receiver.close();
        send("offline", "重连补齐");
        const offline = await sender.next("msg.ack");
        receiver = await bob.openSocket();
        const resumed = await receiver.sync({ [room.id]: second.seq });
        expect(resumed.messages).toMatchObject([{ id: offline.messageId, seq: 3 }]);
        expect(await query("SELECT count(*) FROM hub_messages")).toBe("3");

        // 关闭第一阶段连接并等待 Alice 在线记录归零，验证跨实例表情帧与双实例在线聚合。
        await Promise.all([sender.close(), receiver.close(), newcomer.close()]);
        await expect
          .poll(() =>
            query(`SELECT count(*) FROM hub_user_presence WHERE user_id = '${alice.user.id}'`),
          )
          .toBe("0");

        const observer = await peer.openSocket(bob.token);
        const aliceOnPeer = await peer.openSocket(alice.token);
        const aliceHere = await alice.openSocket();
        await Promise.all([observer.sync(), aliceOnPeer.sync(), aliceHere.sync()]);
        await live(
          observer.next(
            "presence.update",
            ({ actorId, status }) => actorId === alice.user.id && status === "online",
          ),
        );
        sendText(aliceHere, room.id, "presence-1", "你好");
        const { seq: reactSeq } = await aliceHere.next("msg.ack");
        // 本实例写入的表情由另一实例上的连接实时收到。
        await expectJson(
          await alice.post(`/api/hub/rooms/${room.id}/reactions`, {
            messageSeq: reactSeq,
            emoji: "👍",
          }),
          HubToggleReactionResult,
        );
        expect((await live(observer.next("reaction.updated"))).reaction).toMatchObject({
          roomId: room.id,
          emoji: "👍",
          actorId: alice.user.id,
        });
        // 只断开一个实例上的连接，Alice 仍在线；全部断开后另一实例上的成员收到离线。
        await aliceHere.close();
        await observer.ping();
        expect(
          observer.frames.some(
            (frame) => frame.type === "presence.update" && frame.status === "offline",
          ),
        ).toBe(false);
        await aliceOnPeer.close();
        await live(
          observer.next(
            "presence.update",
            ({ actorId, status }) => actorId === alice.user.id && status === "offline",
          ),
        );
      },
      { peer: peerConfig },
    );
  });

  it("多实例下 Agent 发群消息 @他人 Agent 时，跨实例先推 msg.new 再推 approval.updated", async () => {
    await withHub(
      true,
      async ({ query, createUser, startPeer }) => {
        const peer = await startPeer();
        const [alice, bob] = await Promise.all([
          createUser("agent-mention-alice", "Alice"),
          createUser("agent-mention-bob", "Bob"),
        ]);
        await query(`
          INSERT INTO hub_nodes (id, owner_user_id, name) VALUES
            ('node-alice', '${alice.user.id}', 'Alice Mac'),
            ('node-bob', '${bob.user.id}', 'Bob Mac');
          INSERT INTO hub_agents (id, owner_user_id, node_id, name, mentionable) VALUES
            ('agent-alice', '${alice.user.id}', 'node-alice', 'A酱', true),
            ('agent-bob', '${bob.user.id}', 'node-bob', 'Claude-乐迪', true);
        `);
        const room = await alice.createGroup({
          name: "club开发群",
          members: [
            { actorKind: "user", actorId: bob.user.id },
            { actorKind: "agent", actorId: "agent-alice" },
          ],
        });
        await bob.addMember(room.id, "agent", "agent-bob");
        const bobOnPeer = await peer.openSocket(bob.token);
        await bobOnPeer.sync();
        const sent = await alice.sendMessage(room.id, {
          clientMsgId: "agent-forward-1",
          agentId: "agent-alice",
          msgType: "text",
          body: { text: "@Claude-乐迪 请查看" },
          mentions: [{ actorKind: "agent", actorId: "agent-bob" }],
        });
        expect(sent.message).toMatchObject({ senderKind: "agent", senderId: "agent-alice" });
        expect(sent.approvals).toEqual([
          expect.objectContaining({
            roomId: room.id,
            requestSeq: sent.message.seq,
            agentId: "agent-bob",
            ownerUserId: bob.user.id,
            status: "pending",
          }),
        ]);
        const approvalFrame = await bobOnPeer.next(
          "approval.updated",
          ({ approval }) => approval.id === sent.approvals[0]!.id,
        );
        // next() 消费审批帧时，同房间先到的 msg.new 必须已在缓冲队列里，确保不出现先审批后消息乱序。
        const bufferedMsg = bobOnPeer.frames.find(
          (frame) =>
            frame.type === "msg.new" &&
            frame.message.roomId === room.id &&
            frame.message.seq === sent.message.seq,
        );
        expect(bufferedMsg).toBeDefined();
        expect(approvalFrame.approval.requestSeq).toBe(sent.message.seq);
      },
      { peer: peerConfig },
    );
  });

  it("单实例下同房间非流式状态帧（approval.updated）严格排在 room.joined 与 msg.new 之后，不抢跑丢帧", async () => {
    await withHub(true, async ({ createUser, query }) => {
      const [alice, bob] = await Promise.all([
        createUser("single-order-alice", "Alice"),
        createUser("single-order-bob", "Bob"),
      ]);
      await query(`
        INSERT INTO hub_nodes (id, owner_user_id, name) VALUES
          ('single-node-alice', '${alice.user.id}', 'Alice Mac'),
          ('single-node-bob', '${bob.user.id}', 'Bob Mac');
        INSERT INTO hub_agents (id, owner_user_id, node_id, name, mentionable) VALUES
          ('single-agent-alice', '${alice.user.id}', 'single-node-alice', '小A', true),
          ('single-agent-bob', '${bob.user.id}', 'single-node-bob', '小B', true);
      `);
      const group = await alice.createGroup({
        name: "单实例顺序校验群",
        members: [
          { actorKind: "user", actorId: bob.user.id },
          { actorKind: "agent", actorId: "single-agent-alice" },
        ],
      });
      await bob.addMember(group.id, "agent", "single-agent-bob");
      const bobSocket = await bob.openSocket();
      await bobSocket.sync();

      // 1) 群内 @ 他人 Agent：消费 approval.updated 时，同条消息的 msg.new 必须已先入队。
      const groupSent = await alice.sendMessage(group.id, {
        clientMsgId: "single-group-mention",
        body: { text: "@小B 看一下" },
        mentions: [{ actorKind: "agent", actorId: "single-agent-bob" }],
      });
      const groupApproval = await bobSocket.next(
        "approval.updated",
        ({ approval }) => approval.id === groupSent.approvals[0]!.id,
      );
      expect(
        bobSocket.frames.some(
          (frame) =>
            frame.type === "msg.new" &&
            frame.message.roomId === group.id &&
            frame.message.seq === groupSent.message.seq,
        ),
      ).toBe(true);
      expect(groupApproval.approval.requestSeq).toBe(groupSent.message.seq);

      // 2) 新建群任务后立刻在任务内 @ 他人 Agent：approval.updated 必须排在 room.joined 之后，
      //    确保在线成员先完成 room 订阅，不出现先推审批导致未订阅丢帧。
      const task = await alice.createTask({
        parentRoomId: group.id,
        name: "顺序验证任务",
        assigneeAgentId: "single-agent-alice",
        body: "立即拉入协办",
        requestId: "single-order-task-1",
      });
      const taskSent = await alice.sendMessage(task.id, {
        clientMsgId: "single-task-invite",
        body: { text: "@小B 协办一下" },
        mentions: [{ actorKind: "agent", actorId: "single-agent-bob" }],
      });
      const taskApproval = await bobSocket.next(
        "approval.updated",
        ({ approval }) => approval.id === taskSent.approvals[0]!.id,
      );
      expect(
        bobSocket.frames.some((frame) => frame.type === "room.joined" && frame.room.id === task.id),
      ).toBe(true);
      expect(
        bobSocket.frames.some(
          (frame) =>
            frame.type === "msg.new" &&
            frame.message.roomId === task.id &&
            frame.message.seq === taskSent.message.seq,
        ),
      ).toBe(true);
      expect(taskApproval.approval.requestSeq).toBe(taskSent.message.seq);
    });
  });

  it("Hub 原生兼容 /club 前缀并无损透传 %3A 编码路径（含直连、WS、头像与跨实例中继）", async () => {
    const prefixPeer = { host: "127.0.0.1", token: "fixture-club-prefix-peer-token" };
    const rawGetStatus = (port: number, rawPath: string, token: string) =>
      new Promise<number>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            hostname: "127.0.0.1",
            port,
            path: rawPath,
            method: "GET",
            headers: { authorization: `Bearer ${token}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.once("error", reject);
        req.end();
      });

    await withHub(
      true,
      async ({ origin, port, query, createUser, startPeer }) => {
        const front = await startPeer();
        const owner = await createUser("club-prefix-owner");
        let nodeWs: WebSocket | undefined;
        let clientWs: WebSocket | undefined;
        let relayWs: WebSocket | undefined;
        try {
          expect((await fetch(`${origin}/club/api/hub/healthz`)).status).toBe(200);
          expect(await expectJson(await owner.get("/club/api/hub/me"), HubUser)).toEqual(
            owner.user,
          );

          for (const avatarPath of [
            "/club/avatars/v1/clay/clay-37.svg",
            "/club/api/hub/avatars/v1/clay/clay-37.svg",
          ]) {
            const avatarRes = await fetch(origin + avatarPath);
            expect(avatarRes.status).toBe(200);
            expect(avatarRes.headers.get("content-type")).toContain("image/svg+xml");
          }

          // 原始路径安全守卫：带有效凭据时双前缀、双斜杠、点段穿越、伪造前缀均返回 404，绝不误命中接口
          for (const badPath of [
            "/club/club/api/hub/healthz",
            "/club//api/hub/healthz",
            "/club//evil.test/api/hub/healthz",
            "/club/../api/hub/healthz",
            "/club/./api/hub/healthz",
            "/club/%2e%2e/api/hub/healthz",
            "/clubfoo/api/hub/healthz",
            "//evil.test/api/hub/healthz",
            "/club/club/api/hub/me",
            "/club/../api/hub/me",
          ]) {
            expect(await rawGetStatus(port, badPath, owner.token)).toBe(404);
          }

          // /club/ws/client 与 /club/ws/node 均支持原样升级
          clientWs = new WebSocket(`ws://127.0.0.1:${port}/club/ws/client?token=${owner.token}`);
          await NodeEvents.EventEmitter.once(clientWs, "open");
          const pongPromise = NodeEvents.EventEmitter.once(clientWs, "message");
          clientWs.send(JSON.stringify({ type: "ping" }));
          expect(JSON.parse(String((await pongPromise)[0]))).toEqual({ type: "pong" });

          nodeWs = new WebSocket(`ws://127.0.0.1:${port}/club/ws/node?token=${owner.token}`);
          await NodeEvents.EventEmitter.once(nodeWs, "open");
          const nodeMessages = NodeEvents.EventEmitter.on(nodeWs, "message");
          const nextNodeFrame = async () => {
            const { value } = await nodeMessages.next();
            return JSON.parse(String(value?.[0])) as Record<string, unknown>;
          };
          nodeWs.send(
            JSON.stringify({
              type: "node.register",
              nodeId: "club-prefix-node",
              name: "前缀验证电脑",
              agents: [],
            }),
          );
          await expect
            .poll(() => query("SELECT status FROM hub_nodes WHERE id = 'club-prefix-node'"))
            .toBe("online");

          // 1 & 2) 同实例与跨实例 peer forward 带 /club 前缀的 %3A 历史请求均保持原始编码透传
          const encodedHistory =
            "/api/orchestration/threads/thread%3Amcp%3A123%3A0/history?cursor=abc&limit=20";
          for (const [baseOrigin, dpop] of [
            [origin, "test-dpop-proof"],
            [front.origin, "peer-dpop-proof"],
          ] as const) {
            const req = fetch(
              `${baseOrigin}/club/api/hub/relay/club-prefix-node${encodedHistory}`,
              {
                headers: { dpop },
              },
            );
            const frame = await nextNodeFrame();
            expect(frame).toMatchObject({
              type: "relay.http.request",
              method: "GET",
              path: encodedHistory,
              headers: { dpop },
            });
            nodeWs.send(
              JSON.stringify({
                type: "relay.http.response",
                id: frame.id,
                status: 200,
                headers: { "content-type": "application/json" },
                body: Buffer.from('{"ok":true}').toString("base64"),
              }),
            );
            expect((await req).status).toBe(200);
          }

          // 3) 跨实例带 /club 前缀的 WS 中继升级
          relayWs = new WebSocket(
            `ws://127.0.0.1:${front.port}/club/api/hub/relay/club-prefix-node/ws?wsTicket=t%3A1`,
            ["fixture.rpc"],
          );
          const relayOpened = NodeEvents.EventEmitter.once(relayWs, "open");
          const wsFrame = await nextNodeFrame();
          expect(wsFrame).toMatchObject({
            type: "relay.ws.open",
            path: "/ws?wsTicket=t%3A1",
            protocols: ["fixture.rpc"],
          });
          nodeWs.send(
            JSON.stringify({
              type: "relay.ws.opened",
              streamId: wsFrame.streamId,
              protocol: "fixture.rpc",
            }),
          );
          await relayOpened;
          expect(relayWs.protocol).toBe("fixture.rpc");
        } finally {
          relayWs?.terminate();
          clientWs?.terminate();
          nodeWs?.terminate();
        }
      },
      { peer: prefixPeer },
    );
  });

  it("Node 声明二进制中继能力后走零 Base64 二进制帧，旧版 Node 不收 node.registered 仍走 JSON 兼容", async () => {
    await withHub(true, async ({ origin, port, createUser }) => {
      const owner = await createUser("binary-relay-owner");

      // 1. 新版节点：携带 relayCapabilities.binary=true，Hub 下发 node.registered 并切到二进制中继帧。
      const modernWs = new WebSocket(`ws://127.0.0.1:${port}/ws/node?token=${owner.token}`);
      const receivedFrames: Array<{ isBinary: boolean; data: Buffer | string }> = [];
      let notify = Promise.withResolvers<void>();
      modernWs.on("message", (raw, isBinary) => {
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        receivedFrames.push({ isBinary, data: isBinary ? buf : buf.toString("utf8") });
        notify.resolve();
      });
      const nextModernFrame = async () => {
        for (;;) {
          const item = receivedFrames.shift();
          if (item) return item;
          notify = Promise.withResolvers<void>();
          await notify.promise;
        }
      };
      await NodeEvents.EventEmitter.once(modernWs, "open");
      try {
        modernWs.send(
          JSON.stringify({
            type: "node.register",
            nodeId: "modern-bin-node",
            name: "二进制节点",
            agents: [],
            relayCapabilities: { binary: true },
          }),
        );
        const registered = await nextModernFrame();
        expect(registered.isBinary).toBe(false);
        expect(JSON.parse(String(registered.data))).toEqual({
          type: "node.registered",
          relayCapabilities: { binary: true },
          commitAck: true,
          publicToolReplies: true,
          ownerMessageCommit: true,
          absorbedDispatches: true,
          reactionClear: true,
        });

        const reqBody = Buffer.from([1, 2, 3, 250, 251]);
        const pendingHttp = fetch(`${origin}/api/hub/relay/modern-bin-node/api/echo`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: reqBody,
        });
        const relayedReq = await nextModernFrame();
        expect(relayedReq.isBinary).toBe(true);
        const decodedReq = decodeHubRelayBinaryFrame(
          relayedReq.data as Buffer,
          HubNodeServerBinaryHeader,
        );
        expect(decodedReq?.header).toMatchObject({
          type: "relay.http.request",
          method: "POST",
          path: "/api/echo",
        });
        expect(Buffer.from(decodedReq!.payload)).toEqual(reqBody);

        const respBody = Buffer.from("binary-ok-响应");
        modernWs.send(
          encodeHubRelayBinaryFrame(
            {
              type: "relay.http.response",
              id: (decodedReq!.header as { id: string }).id,
              status: 200,
              headers: { "content-type": "text/plain; charset=utf-8" },
            },
            respBody,
          ),
          { binary: true },
        );
        const httpResp = await pendingHttp;
        expect(httpResp.status).toBe(200);
        expect(await httpResp.text()).toBe("binary-ok-响应");
      } finally {
        modernWs.close();
        await NodeEvents.EventEmitter.once(modernWs, "close");
      }

      // 2. 旧版节点：不带 relayCapabilities，不接收 node.registered，仍走旧 JSON+Base64 中继。
      const legacy = await owner.registerNode({ nodeId: "legacy-json-node", name: "旧版节点" });
      const pendingLegacy = fetch(`${origin}/api/hub/relay/legacy-json-node/api/ping`, {
        method: "POST",
        body: "legacy-body",
      });
      const firstFrame = await legacy.next();
      expect(firstFrame.type).toBe("relay.http.request");
      if (firstFrame.type === "relay.http.request") {
        expect(firstFrame.body).toBe(Buffer.from("legacy-body").toString("base64"));
        legacy.send({
          type: "relay.http.response",
          id: firstFrame.id,
          status: 200,
          headers: { "content-type": "text/plain" },
          body: Buffer.from("legacy-ok").toString("base64"),
        });
      }
      expect(await (await pendingLegacy).text()).toBe("legacy-ok");
    });
  });
});

describe("Memory & Attachments", () => {
  it("记忆跨节点同步，群确认保留并发改动，退群和解散撤回访问", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [alice, bob, carol, stranger] = await Promise.all([
        createUser("memory-admin"),
        createUser("memory-writer"),
        createUser("memory-reader"),
        createUser("memory-outsider"),
      ]);
      const ownerPath = "/api/hub/owner-memory";
      const agentId = "memory-agent";
      const [nodeA, nodeB, otherNode, aliceSocket, bobSocket, carolSocket] = await Promise.all([
        alice.registerNode({
          nodeId: "memory-node-a",
          name: "A",
          memorySync: true,
          waitFor: "none",
          agents: [{ id: agentId, name: "记忆 Agent", mentionable: true }],
        }),
        alice.registerNode({
          nodeId: "memory-node-b",
          name: "B",
          memorySync: true,
          waitFor: "none",
        }),
        stranger.registerNode({
          nodeId: "memory-node-other",
          name: "C",
          memorySync: true,
          waitFor: "none",
        }),
        alice.openSocket(),
        bob.openSocket(),
        carol.openSocket(),
      ]);

      expect(await nodeA.next()).toMatchObject({
        type: "node.registered",
        ownerMemory: { ownerUserId: alice.user.id, memory: { version: 0 } },
      });
      expect(await nodeB.next()).toMatchObject({ type: "node.registered" });
      expect(await otherNode.next()).toMatchObject({
        type: "node.registered",
        ownerMemory: { ownerUserId: stranger.user.id, memory: { version: 0 } },
      });

      const ownerMemory = await expectJson(
        await alice.put(ownerPath, { expectedVersion: 0, content: "个人偏好" }),
        ClubMemoryResult,
      );
      for (const node of [nodeA, nodeB]) {
        expect(await node.next()).toMatchObject({ type: "owner-memory.sync", ...ownerMemory });
      }
      expect(
        (await expectJson(await stranger.get(ownerPath), ClubMemoryResult)).memory.content,
      ).toBe("");
      const ownerConflict = await alice.put(ownerPath, { expectedVersion: 0, content: "覆盖" });
      expect(ownerConflict.status).toBe(409);
      expect(await ownerConflict.json()).toMatchObject({ code: "conflict", ...ownerMemory });
      await expectStatus(
        alice.put(ownerPath, { expectedVersion: 1, content: "中".repeat(2731) }),
        400,
      );
      const ownerEdit = { operationId: "owner-card", oldContent: "个人偏好", newContent: "新偏好" };
      await expectStatus(alice.put(ownerPath, ownerEdit), 200);
      expect(await nodeA.next()).toMatchObject({
        type: "owner-memory.sync",
        memory: { content: "新偏好" },
      });
      expect(
        (await expectJson(await alice.put(ownerPath, ownerEdit), ClubMemoryResult)).memory.version,
      ).toBe(2);

      const room = await alice.createGroup({
        name: "旧群名",
        visibility: "public",
        members: [
          { actorKind: "user", actorId: bob.user.id },
          { actorKind: "user", actorId: carol.user.id },
          { actorKind: "agent", actorId: agentId },
        ],
      });
      const path = `/api/hub/rooms/${room.id}`;
      const memoryPath = path + "/memory";
      const requestsPath = path + "/memory-requests";
      await aliceSocket.sync();
      const [bobInitial, carolInitial] = await Promise.all([bobSocket.sync(), carolSocket.sync()]);
      await expectStatus(bob.patch(path, { name: "越权改名" }), 403);
      await expectStatus(
        alice.patch(path, { name: "新群名", description: "群介绍", visibility: "private" }),
        200,
      );
      expect(
        await aliceSocket.next("room.updated", ({ room }) => room.name === "新群名"),
      ).toMatchObject({ room: { description: "群介绍", visibility: "private" } });
      expect((await stranger.get(memoryPath)).status).toBe(403);

      const roomMemory = await expectJson(
        await bob.put(memoryPath, {
          expectedVersion: 0,
          content: "## 要改\n旧文字\n\n## 保留\n原样",
        }),
        ClubMemoryResult,
      );
      const staleWrite = { expectedVersion: 0, content: "覆盖" };
      const roomConflict = await carol.put(memoryPath, staleWrite);
      expect(roomConflict.status).toBe(409);
      expect(await roomConflict.json()).toMatchObject({ code: "conflict", ...roomMemory });
      const forbiddenWrite = await stranger.put(memoryPath, staleWrite);
      expect(forbiddenWrite.status).toBe(403);
      expect(await forbiddenWrite.json()).not.toHaveProperty("memory");
      await bobSocket.next("memory.updated", ({ scope }) => scope === "room");
      expect(await nodeA.next()).toMatchObject({ type: "room-memory.sync", roomId: room.id });

      sendText(aliceSocket, room.id, "memory-trigger", "请修订群记忆", {
        mentions: [{ actorKind: "agent", actorId: agentId }],
      });
      const { seq } = await aliceSocket.next("msg.ack");
      const dispatch = await nodeA.nextOf("input.dispatch");
      expect(dispatch).toMatchObject({
        ownerTriggered: true,
        roomMemory: { roomId: room.id, memory: { version: 1 } },
      });
      const proposal = {
        dispatchId: dispatch.dispatchId,
        summary: "换掉旧文字",
        oldContent: "旧文字",
        newContent: "新文字",
      };
      const first = await expectJson(
        await alice.post(requestsPath, { ...proposal, requestId: "memory-card-a" }),
        HubRoomMemoryRequestResult,
      );
      const stale = await expectJson(
        await alice.post(requestsPath, {
          ...proposal,
          requestId: "memory-card-b",
          newContent: "另一个写法",
        }),
        HubRoomMemoryRequestResult,
      );
      expect(first.request).toMatchObject({
        sourceSeq: seq,
        status: "pending",
        requesterUserId: alice.user.id,
      });
      await aliceSocket.next(
        "memory.request.updated",
        ({ requestId }) => requestId === first.request.id,
      );
      await expectStatus(
        bob.post(`${requestsPath}/${first.request.id}`, { decision: "confirm" }),
        403,
      );
      await expectStatus(
        bob.put(memoryPath, {
          expectedVersion: 1,
          content: "## 要改\n旧文字\n\n## 保留\n刚更新",
        }),
        200,
      );
      await expectStatus(
        alice.post(`${requestsPath}/${first.request.id}`, { decision: "confirm" }),
        200,
      );
      await expectStatus(
        alice.post(`${requestsPath}/${stale.request.id}`, { decision: "confirm" }),
        409,
      );
      expect(
        (await expectJson(await bob.get(requestsPath), HubRoomMemoryRequestsResult)).requests,
      ).toContainEqual(expect.objectContaining({ id: stale.request.id, status: "pending" }));
      expect(
        (await expectJson(await alice.get(memoryPath), ClubMemoryResult)).memory,
      ).toMatchObject({ content: "## 要改\n新文字\n\n## 保留\n刚更新", version: 3 });

      await alice.enableCollaboration(agentId);
      sendText(bobSocket, room.id, "memory-trigger-from-member", "请更新项目约定", {
        mentions: [{ actorKind: "agent", actorId: agentId }],
      });
      const bobMessage = await bobSocket.next("msg.ack");
      const { approval } = await aliceSocket.next(
        "approval.updated",
        ({ approval }) => approval.requestSeq === bobMessage.seq,
      );
      await alice.decideApproval(room.id, approval.id, "approved", "thread");
      const otherDispatch = await nodeA.nextOf("input.dispatch");
      expect(otherDispatch.ownerTriggered).toBeUndefined();
      const memberCard = await expectJson(
        await alice.post(requestsPath, {
          dispatchId: otherDispatch.dispatchId,
          requestId: "member-card",
          summary: "添加项目约定",
          newContent: "新协作约定",
        }),
        HubRoomMemoryRequestResult,
      );
      expect(memberCard.request.requesterUserId).toBe(bob.user.id);
      const memberAnswerPath = `${requestsPath}/${memberCard.request.id}`;
      expect((await carol.post(memberAnswerPath, { decision: "confirm" })).status).toBe(403);
      expect((await bob.post(memberAnswerPath, { decision: "confirm" })).status).toBe(200);

      expect((await alice.del(`${path}/members/user/${alice.user.id}`)).status).toBe(403);
      expect((await bob.del(`${path}/members/user/${carol.user.id}`)).status).toBe(403);
      expect((await bob.del(`${path}/members/user/${bob.user.id}`)).status).toBe(200);
      expect(await bobSocket.next("room.left")).toMatchObject({ roomId: room.id });
      expect(
        (await bobSocket.sync({}, bobInitial.metadataCursor, "full", 4)).removedRoomIds,
      ).toContain(room.id);
      expect(await carolSocket.next("room.memberRemoved")).toMatchObject({ actorId: bob.user.id });
      expect(
        (await carolSocket.sync({}, carolInitial.metadataCursor, "full", 4)).removedMembers,
      ).toContainEqual({ roomId: room.id, actorKind: "user", actorId: bob.user.id });
      expect((await bob.get(memoryPath)).status).toBe(403);

      const task = await alice.createTask({
        parentRoomId: room.id,
        assigneeAgentId: agentId,
        name: "解散前的群任务",
      });
      const taskPath = `/api/hub/rooms/${task.id}`;
      await carolSocket.next("room.joined", ({ room }) => room.id === task.id);
      const beforeDissolve = await carolSocket.sync();
      expect((await carol.del(path)).status).toBe(403);
      const disbanded = await alice.del(path);
      expect(disbanded.status).toBe(200);
      expect(await disbanded.json()).toEqual({ roomId: room.id });
      expect(await aliceSocket.next("room.left")).toEqual({ type: "room.left", roomId: room.id });
      expect(await carolSocket.next("room.left")).toEqual({ type: "room.left", roomId: room.id });
      expect(await carolSocket.next("room.left")).toEqual({ type: "room.left", roomId: task.id });
      const reconnected = await carol.openSocket();
      const delta = await reconnected.sync({}, beforeDissolve.metadataCursor, "full", 4);
      expect(delta.removedRoomIds).toEqual(expect.arrayContaining([room.id, task.id]));
      expect(await aliceSocket.next("room.left")).toEqual({ type: "room.left", roomId: task.id });
      expect((await alice.get(taskPath)).status).toBe(404);
      expect((await carol.get(taskPath)).status).toBe(404);
      expect(
        await query(
          `SELECT actor_id FROM hub_room_members WHERE room_id = '${task.id}' AND actor_kind = 'agent'`,
        ),
      ).toBe(agentId);
      expect((await carol.get(path)).status).toBe(404);
      expect((await carol.get(memoryPath)).status).toBe(403);
      expect(
        await query(
          `SELECT count(*) FROM hub_messages WHERE room_id = '${room.id}' AND seq = ${seq}`,
        ),
      ).toBe("1");
    });
  });

  it("预览与原图原子提交并共用成员权限，退群后两者均不可读", async () => {
    await withHub(true, async ({ createUser }) => {
      const alice = await createUser("preview-alice");
      const bob = await createUser("preview-bob");
      const room = await alice.createGroup({
        name: "preview",
        members: [{ actorKind: "user", actorId: bob.user.id }],
      });
      const path = `/api/hub/rooms/${room.id}`;
      const original = Uint8Array.of(0, 1, 2, 3);
      // Minimal JPEG frame header, 2 × 1.
      const preview = Uint8Array.of(
        0xff,
        0xd8,
        0xff,
        0xc0,
        0,
        11,
        8,
        0,
        1,
        0,
        2,
        1,
        1,
        17,
        0,
        0xff,
        0xd9,
      );
      const send = (bytes: Uint8Array<ArrayBuffer>) => {
        const form = makeAttachmentForm(
          {
            clientMsgId: "preview",
            text: "",
            files: [{ name: "test.png", mimeType: "image/png", width: 800, height: 600 }],
          },
          original,
          "test.png",
          "image/png",
        );
        form.append("thumbnail-0", new File([bytes], "test.jpg", { type: "image/jpeg" }));
        return alice.postForm(`${path}/attachment-messages`, form);
      };
      expect((await send(original)).status).toBe(400);
      const sent = await expectJson(await send(preview), HubSendMessageResult);
      expect(await expectJson(await send(preview), HubSendMessageResult)).toEqual(sent);
      const file = sent.message.attachments![0]!;
      expect(file).toMatchObject({ width: 800, height: 600, hasThumbnail: true });
      const url = `${path}/attachments/${file.id}`;
      const small = url + "?variant=thumbnail";
      expect(new Uint8Array(await (await bob.get(small)).arrayBuffer())).toEqual(preview);
      expect(new Uint8Array(await (await bob.get(url)).arrayBuffer())).toEqual(original);
      expect((await bob.del(`${path}/members/user/${bob.user.id}`)).status).toBe(200);
      expect((await bob.get(small)).status).toBe(404);
      expect((await bob.get(url)).status).toBe(404);
    });
  });

  it("拼音补全只返回当前沙箱内的用户与可见 Agent，精确标识优先", async () => {
    await withHub(true, async ({ createUser, registerNode, query }) => {
      const me = await createUser("reader");
      const person = await createUser("person", "张三");
      const exact = await createUser("exact", "李四");
      const hidden = await createUser("other", "张三");
      await query(`UPDATE hub_users SET identity_key='review:other' WHERE id='${hidden.user.id}'`);
      await query(`UPDATE hub_users SET employee_code='zs' WHERE id='${exact.user.id}'`);
      const users = async (q: string, limit = 10) =>
        (
          await expectJson(await me.get(`/api/hub/users?q=${q}&limit=${limit}`), HubUserListResult)
        ).users.map((u) => u.id);
      expect(await users("zs", 1)).toEqual([exact.user.id]);
      expect(await users("zs")).toEqual([exact.user.id, person.user.id]);
      for (const q of ["zhangsan", "zhangs", "zhngsan"])
        expect(await users(q)).toEqual([person.user.id]);
      await expectJson(await person.patch("/api/hub/me", { name: "解伟" }), HubUser);
      expect(await users("zhangsan")).toEqual([]);
      expect(await users("xiewei")).toEqual([person.user.id]);
      expect(await users("jw")).toEqual([person.user.id]);
      await createUser("other-name", "李测");
      expect(await users("alice")).toEqual([]);
      await registerNode(me, { nodeId: "mine", agents: [{ id: "a1", name: "A酱" }] });
      await registerNode(person, { nodeId: "theirs", agents: [{ id: "a2", name: "A酱" }] });
      await registerNode(hidden, { nodeId: "hidden", agents: [{ id: "a3", name: "A酱" }] });
      const agents = async (q: string) =>
        (await expectJson(await me.get("/api/hub/agents?q=" + q), HubAgentListResult)).agents.map(
          (a) => a.id,
        );
      expect(await agents("aj")).toEqual(["a1", "a2"]);
      expect(await agents("ajiang&owner=me")).toEqual(["a1"]);
      await query("UPDATE hub_agents SET removed_at=now() WHERE id='a2'");
      expect(await agents("ajing")).toEqual(["a1"]);
    });
  });

  it("私聊、群聊和任务房间附件与消息一并提交（含上限内大附件），重试幂等且只对房间成员和成员 Agent 的主人可读", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [alice, bob, other, agentOwner, bystander] = await Promise.all([
        createUser("attachment-alice"),
        createUser("attachment-bob"),
        createUser("attachment-outsider"),
        createUser("attachment-agent-owner"),
        createUser("attachment-bystander"),
      ]);
      const dm = await alice.createDm(bob.user.id);
      const group = await alice.createGroup({ name: "附件验收", visibility: "public" });
      await bob.joinRoom(group.id);

      for (const room of [dm, group]) {
        const path = `/api/hub/rooms/${room.id}`;
        const bytes = Uint8Array.of(0, 1, 128, 255);
        const send = (user: typeof alice, replyToSeq?: number) =>
          user.postForm(
            `${path}/attachment-messages`,
            makeAttachmentForm(
              {
                clientMsgId: "room-attachment",
                text: "",
                files: [{ name: "验收.bin", mimeType: "application/octet-stream" }],
                ...(replyToSeq ? { replyToSeq } : {}),
              },
              bytes,
              "transport-name.bin",
              "application/octet-stream",
            ),
          );
        expect((await send(other)).status).toBe(403);
        expect((await send(alice, 999)).status).toBe(400);
        const [sent, duplicate] = await Promise.all([
          send(alice).then((response) => expectJson(response, HubSendMessageResult)),
          send(alice).then((response) => expectJson(response, HubSendMessageResult)),
        ]);
        expect(duplicate).toEqual(sent);
        expect(sent.message.attachments).toEqual([
          expect.objectContaining({ name: "验收.bin", sizeBytes: bytes.length }),
        ]);
        const attachment = sent.message.attachments![0]!;
        expect(await expectJson(await send(alice), HubSendMessageResult)).toEqual(sent);
        const received = await expectJson(
          await bob.get(`${path}/messages?before=999`),
          HubRoomMessagesResult,
        );
        expect(received.messages).toEqual([sent.message]);
        const download = `${path}/attachments/${attachment.id}`;
        expect((await other.get(download)).status).toBe(404);
        const response = await bob.get(download);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toBe("attachment");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
        if (room.id === group.id) {
          await alice.addMembers(group.id, [{ actorKind: "user", actorId: other.user.id }]);
          expect((await other.get(download)).status).toBe(404);
          expect((await send(other, sent.message.seq)).status).toBe(400);
          expect((await agentOwner.get(download)).status).toBe(404);
          await query(`
            INSERT INTO hub_nodes (id, owner_user_id, name)
              VALUES ('attachment-node', '${agentOwner.user.id}', 'Node');
            INSERT INTO hub_agents (id, owner_user_id, node_id, name)
              VALUES ('attachment-agent', '${agentOwner.user.id}', 'attachment-node', 'Agent');
            INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
              VALUES ('${room.id}', 'agent', 'attachment-agent');
          `);
          expect((await agentOwner.get(download)).status).toBe(200);
          expect((await other.get(download)).status).toBe(404);
        }
      }

      // 单文件上限内的大附件发送后仍可完整读回。
      const largeBytes = new Uint8Array(HUB_MESSAGE_MAX_ATTACHMENT_BYTES);
      largeBytes[largeBytes.length - 1] = 255;
      const largeSent = await expectJson(
        await alice.postForm(
          `/api/hub/rooms/${dm.id}/attachment-messages`,
          makeAttachmentForm(
            { clientMsgId: "large-file", text: "" },
            largeBytes,
            "large.mp4",
            "video/mp4",
          ),
        ),
        HubSendMessageResult,
      );
      const largeResponse = await bob.get(
        `/api/hub/rooms/${dm.id}/attachments/${largeSent.message.attachments![0]!.id}`,
      );
      expect(largeResponse.status).toBe(200);
      expect(Buffer.from(await largeResponse.arrayBuffer()).equals(largeBytes)).toBe(true);

      // 任务房间：仅任务双方可发附件，重试幂等，派发携带附件元数据，群成员与主责 Agent Owner 可下载。
      const node = await agentOwner.registerNode({
        nodeId: "task-attachment-node",
        name: "任务附件节点",
        agents: [{ id: "task-attachment-agent", name: "任务附件 Agent", mentionable: true }],
      });
      await agentOwner.enableCollaboration("task-attachment-agent");
      const parent = await agentOwner.createGroup({
        name: "任务附件群",
        visibility: "public",
        members: [
          { actorKind: "agent", actorId: "task-attachment-agent" },
          { actorKind: "user", actorId: alice.user.id },
        ],
      });
      await bystander.joinRoom(parent.id);
      const aliceSocket = await alice.openSocket();
      await aliceSocket.sync();
      sendText(
        aliceSocket,
        parent.id,
        "task-attachment-source",
        { text: "@任务附件 Agent 请处理这个附件" },
        {
          mentions: [{ actorKind: "agent", actorId: "task-attachment-agent" }],
        },
      );
      const { seq: sourceSeq } = await aliceSocket.next("msg.ack");
      const { approval } = await aliceSocket.next("approval.updated");
      await agentOwner.decideApproval(parent.id, approval.id, "approved", "thread");
      expect(await node.next()).toMatchObject({ type: "input.dispatch", roomKind: "group" });
      const task = await agentOwner.createTask({
        parentRoomId: parent.id,
        name: "附件任务",
        assigneeAgentId: "task-attachment-agent",
        body: "开始处理",
        sourceSeq,
        requestId: "task-attachment-room",
      });
      expect(await node.next()).toMatchObject({ type: "input.dispatch", roomKind: "task" });

      const taskBytes = Uint8Array.of(9, 8, 7, 6, 5);
      const sendTaskAttachment = (user: typeof alice, clientMsgId = "task-attachment-1") =>
        user.postForm(
          `/api/hub/rooms/${task.id}/attachment-messages`,
          makeAttachmentForm(
            {
              clientMsgId,
              text: "补充截图",
              files: [{ name: "shot.png", mimeType: "image/png" }],
            },
            taskBytes,
            "shot.png",
            "image/png",
          ),
        );

      expect((await sendTaskAttachment(bystander, "bystander-denied")).status).toBe(403);
      const [taskSent, taskDuplicate] = await Promise.all([
        sendTaskAttachment(alice).then((response) => expectJson(response, HubSendMessageResult)),
        sendTaskAttachment(alice).then((response) => expectJson(response, HubSendMessageResult)),
      ]);
      expect(taskDuplicate).toEqual(taskSent);
      expect(taskSent.message.attachments).toEqual([
        expect.objectContaining({
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: taskBytes.length,
        }),
      ]);
      const taskAttachment = taskSent.message.attachments![0]!;
      expect(await node.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "task",
        agentId: "task-attachment-agent",
        message: {
          seq: taskSent.message.seq,
          attachments: [
            expect.objectContaining({
              id: taskAttachment.id,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: taskBytes.length,
            }),
          ],
        },
      });
      const taskDownload = `/api/hub/rooms/${task.id}/attachments/${taskAttachment.id}`;
      expect((await other.get(taskDownload)).status).toBe(404);
      for (const member of [agentOwner, bystander]) {
        const downloaded = await member.get(taskDownload);
        expect(downloaded.status).toBe(200);
        expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(taskBytes);
      }
    });
  });
});

describe("Rooms, Tasks & Collaboration", () => {
  it("并发私聊唯一，房间查询、加入和邀请遵守成员权限", async () => {
    await withHub(true, async ({ query, session, createUser }) => {
      const [alice, bob, carol] = await Promise.all([
        createUser("alice", "Alice Chen"),
        createUser("bob", "Bob Zhang"),
        createUser("carol", "Carol"),
      ]);
      const hashes = await query("SELECT token_hash FROM hub_sessions");
      expect(hashes.split("\n")).toContain(
        NodeCrypto.createHash("sha256").update(alice.token).digest("hex"),
      );
      expect(await expectJson(await alice.get("/api/hub/me"), HubUser)).toEqual(alice.user);
      const aliceAgain = await session("alice", "Alice");
      expect(aliceAgain.user.id).toBe(alice.user.id);
      expect(alice.user.memberId).toMatch(/^[A-Z][A-Z0-9]{4}[0-9]$/);
      expect(aliceAgain.user.memberId).toBe(alice.user.memberId);
      expect(new Set([alice.user.memberId, bob.user.memberId, carol.user.memberId]).size).toBe(3);
      for (const q of [
        "alic",
        alice.user.id,
        encodeURIComponent(alice.user.memberId!.toLowerCase()),
      ]) {
        expect(
          await expectJson(await bob.get(`/api/hub/users?q=${q}&limit=1`), HubUserListResult),
        ).toEqual({ users: [aliceAgain.user] });
      }
      expect((await bob.get("/api/hub/users?limit=0")).status).toBe(400);

      const [dmA, dmB] = await Promise.all([
        alice.createDm(bob.user.id),
        bob.createDm(alice.user.id),
      ]);
      expect(dmA.id).toBe(dmB.id);
      expect(dmA.visibility).toBe("private");
      expect(await query("SELECT count(*) FROM hub_rooms WHERE kind = 'dm_human'")).toBe("1");

      const privateRoom = await alice.createGroup({ name: "私密群" });
      const publicRoom = await alice.createGroup({ name: "公开群", visibility: "public" });
      await expectStatus(bob.post(`/api/hub/rooms/${privateRoom.id}/join`, {}), 403);
      await expectStatus(
        bob.post(`/api/hub/rooms/${privateRoom.id}/members`, {
          actorKind: "user",
          actorId: carol.user.id,
        }),
        403,
      );
      await expectStatus(
        carol.post("/api/hub/rooms", {
          kind: "task",
          name: "越权任务",
          parentRoomId: privateRoom.id,
          assigneeAgentId: "alice-agent",
        }),
        403,
      );

      const carolSocket = await carol.openSocket();
      expect((await carolSocket.sync()).rooms).toEqual([]);
      expect(
        (await expectJson(await carol.get("/api/hub/rooms?view=public&q=公开"), HubRoomListResult))
          .rooms,
      ).toEqual([publicRoom]);
      await bob.joinRoom(publicRoom.id);

      const member = await alice.addMember(privateRoom.id, "user", carol.user.id);
      expect((await carolSocket.next("room.joined")).members).toContainEqual(member);
      expect((await carolSocket.sync()).rooms).toEqual([privateRoom]);

      await query(`
        INSERT INTO hub_nodes (id, owner_user_id, name)
        SELECT 'alice-node', id, 'Alice 的电脑' FROM hub_users WHERE account = 'alice';
        INSERT INTO hub_agents (id, owner_user_id, node_id, name)
        SELECT 'alice-agent', owner_user_id, id, 'Alice 的 Agent' FROM hub_nodes WHERE id = 'alice-node';
      `);
      await alice.addMember(privateRoom.id, "agent", "alice-agent");
      expect((await carolSocket.sync()).actors.agents).toMatchObject([{ id: "alice-agent" }]);

      expect((await alice.get("/api/hub/agents/alice-agent")).status).toBe(200);
      expect((await bob.get("/api/hub/agents/alice-agent")).status).toBe(403);
      expect((await bob.get(`/api/hub/rooms/${privateRoom.id}`)).status).toBe(404);
      const directory = await expectJson(
        await carol.get(`/api/hub/rooms/${privateRoom.id}`),
        HubRoomDirectoryResult,
      );
      expect(directory.members.map(({ actorId }) => actorId).sort()).toEqual(
        [alice.user.id, carol.user.id, "alice-agent"].sort(),
      );

      const request = {
        kind: "group",
        visibility: "private",
        name: "幂等群",
        requestId: "request-1",
        members: [{ actorKind: "user", actorId: bob.user.id }],
      };
      const [created, replayed] = await Promise.all([
        alice.post("/api/hub/rooms", request).then((res) => expectJson(res, HubRoomResult)),
        alice.post("/api/hub/rooms", request).then((res) => expectJson(res, HubRoomResult)),
      ]);
      expect(created.room.id).toBe(replayed.room.id);
      await expectStatus(alice.post("/api/hub/rooms", { ...request, name: "不同的群" }), 409);
      await expectStatus(
        alice.post("/api/hub/rooms", {
          ...request,
          requestId: "request-2",
          members: [{ actorKind: "agent", actorId: "unknown" }],
        }),
        403,
      );
      expect(await query("SELECT count(*) FROM hub_rooms WHERE name = '幂等群'")).toBe("1");

      const transfer = {
        ...request,
        name: "本机群",
        requestId: "group-original",
        localGroup: true,
      };
      const first = await expectJson(await alice.post("/api/hub/rooms", transfer), HubRoomResult);
      const retried = await expectJson(
        await alice.post("/api/hub/rooms", {
          ...transfer,
          members: [...transfer.members, { actorKind: "user", actorId: carol.user.id }],
        }),
        HubRoomResult,
      );
      expect(retried.room.id).toBe(first.room.id);
      const roomPath = "/api/hub/rooms/" + first.room.id;
      const recovered = await expectJson(await alice.get(roomPath), HubRoomDirectoryResult);
      expect(recovered.localGroupRequestId).toBe(transfer.requestId);
      expect(recovered.members.map((m) => m.actorId)).toContain(carol.user.id);
      expect(
        (await expectJson(await carol.get(roomPath), HubRoomDirectoryResult)).localGroupRequestId,
      ).toBeUndefined();
      await expectStatus(alice.post("/api/hub/rooms", { ...transfer, visibility: "public" }), 409);
      const membersPath = `/api/hub/rooms/${created.room.id}/members/batch`;
      const invite = { actorKind: "user", actorId: carol.user.id } as const;
      await expectStatus(
        alice.post(membersPath, { members: [invite, { actorKind: "agent", actorId: "unknown" }] }),
        403,
      );
      await expectStatus(carol.get(`/api/hub/rooms/${created.room.id}`), 404);
      const batch = await alice.addMembers(created.room.id, [
        invite,
        { actorKind: "agent", actorId: "alice-agent" },
      ]);
      expect(batch.map(({ actorId }) => actorId)).toEqual([carol.user.id, "alice-agent"]);

      // 非群主但已是群成员可拉同事进群、邀请已在群成员的 Agent（由其 Owner 审批），仍禁止邀请未入群成员的 Agent；非群成员拉同事仍 403。
      const dave = await createUser("dave");
      await createUser("eve");
      await query(`
        INSERT INTO hub_nodes (id, owner_user_id, name)
        SELECT 'eve-node', id, 'Eve 的电脑' FROM hub_users WHERE account = 'eve';
        INSERT INTO hub_agents (id, owner_user_id, node_id, name)
        SELECT 'eve-agent', owner_user_id, id, 'Eve 的 Agent' FROM hub_nodes WHERE id = 'eve-node';
      `);
      await expectStatus(
        dave.post(membersPath, { members: [{ actorKind: "user", actorId: dave.user.id }] }),
        403,
      );
      const memberInvited = await bob.addMembers(created.room.id, [
        { actorKind: "user", actorId: dave.user.id },
      ]);
      expect(memberInvited.map(({ actorId }) => actorId)).toEqual([dave.user.id]);
      await expectStatus(
        bob.post(`/api/hub/rooms/${created.room.id}/members`, {
          actorKind: "agent",
          actorId: "alice-agent",
        }),
        200,
      );
      await expectStatus(
        bob.post(`/api/hub/rooms/${created.room.id}/members`, {
          actorKind: "agent",
          actorId: "eve-agent",
        }),
        403,
      );
      await expectStatus(
        bob.post(`/api/hub/rooms/${dmA.id}/members`, {
          actorKind: "user",
          actorId: carol.user.id,
        }),
        403,
      );
    });
  });

  it("群任务继承成员权限，创建及续办派发给负责 Agent，状态实时更新", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [owner, author, newcomer] = await Promise.all([
        createUser("owner"),
        createUser("author"),
        createUser("newcomer"),
      ]);
      const [ownerSocket, authorSocket, newcomerSocket, node] = await Promise.all([
        owner.openSocket(),
        author.openSocket(),
        newcomer.openSocket(),
        owner.registerNode({
          nodeId: "task-node",
          name: "负责节点",
          agents: [{ id: "assignee", name: "执行 Agent" }],
          waitFor: "none",
        }),
      ]);
      node.send({
        type: "stream.delta",
        roomId: "missing",
        agentId: "assignee",
        runId: "ready",
        delta: "",
      });
      expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
      const parent = await owner.createGroup({
        name: "任务群",
        visibility: "public",
        members: [
          { actorKind: "agent", actorId: "assignee" },
          { actorKind: "user", actorId: author.user.id },
        ],
      });
      sendText(authorSocket, parent.id, "source", { text: "这是来源" });
      const { seq: sourceSeq } = await authorSocket.next("msg.ack");
      const input = {
        kind: "task",
        parentRoomId: parent.id,
        name: "执行任务",
        assigneeAgentId: "assignee",
        body: "执行正文",
        sourceSeq,
        requestId: "task-request",
      };
      await expectStatus(author.post("/api/hub/rooms", input), 403);
      await expectStatus(owner.post("/api/hub/rooms", { ...input, sourceSeq: 99 }), 400);
      await query("UPDATE hub_agents SET mentionable = true WHERE id = 'assignee'");
      await expectStatus(author.post("/api/hub/rooms", input), 403);
      const task = await owner.createTask(input);
      expect(task).toMatchObject({
        assigneeAgentId: "assignee",
        parentRoomId: parent.id,
        sourceSeq,
        taskNumber: 1,
        taskStatus: "open",
        lastSeq: 1,
      });
      expect(await owner.createTask(input)).toEqual(task);
      await expectStatus(owner.post("/api/hub/rooms", { ...input, name: "请求号冲突" }), 409);
      expect(await node.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "task",
        agentId: "assignee",
        message: {
          seq: 1,
          body: {
            text: `执行正文\n引用群消息 #1（发起人 ${author.user.id}）：这是来源`,
            source: { roomId: parent.id, seq: 1 },
          },
        },
      });
      expect(
        (await authorSocket.next("room.joined", ({ room }) => room.id === task.id)).room,
      ).toEqual(task);
      expect(await query("SELECT count(*) FROM hub_node_dispatches")).toBe("1");

      const path = `/api/hub/rooms/${task.id}`;
      expect((await newcomer.get(path)).status).toBe(404);
      expect((await newcomer.get(`${path}/messages?before=2`)).status).toBe(404);
      await newcomer.joinRoom(parent.id);
      const joined = await newcomerSocket.next("room.joined", ({ room }) => room.id === parent.id);
      expect(joined.messages).toEqual([]);
      expect(joined.members.find((m) => m.actorId === newcomer.user.id)).toMatchObject({
        visibleFromSeq: joined.room.lastSeq + 1,
        lastReadSeq: joined.room.lastSeq,
      });
      const delta = await newcomerSocket.sync({ [parent.id]: 0 });
      expect(delta.rooms.map(({ id }) => id)).not.toContain(task.id);
      expect(delta.messages).toEqual([]);
      expect((await newcomer.get(path)).status).toBe(404);
      expect((await newcomer.get(path + "/messages?before=2")).status).toBe(404);
      const earlier = await expectJson(
        await newcomer.get(`/api/hub/rooms/${parent.id}/messages?before=999`),
        HubRoomMessagesResult,
      );
      expect(earlier.messages).toEqual([]);
      await ownerSocket.sync({ [parent.id]: joined.room.lastSeq });
      await expectJson(
        await owner.post(`/api/hub/rooms/${parent.id}/reactions`, { messageSeq: 1, emoji: "👍" }),
        HubToggleReactionResult,
      );
      await ownerSocket.next("reaction.updated", ({ reaction }) => reaction.emoji === "👍");
      await newcomerSocket.ping();
      expect(
        newcomerSocket.frames.filter(
          (f) => f.type === "reaction.updated" && f.reaction.emoji === "👍",
        ),
      ).toEqual([]);
      await query("UPDATE hub_agents SET mentionable = false WHERE id = 'assignee'");
      const follow = {
        type: "msg.send",
        roomId: task.id,
        clientMsgId: "follow",
        msgType: "text",
        body: { text: "继续" },
      } as const;
      authorSocket.send(follow);
      expect(await authorSocket.next("error")).toMatchObject({ code: "forbidden" });
      ownerSocket.send(follow);
      await ownerSocket.next("msg.ack");
      expect(await node.next()).toMatchObject({
        type: "input.dispatch",
        agentId: "assignee",
        message: { seq: 2, senderId: owner.user.id },
      });
      const history = await expectJson(
        await author.get(`${path}/messages?before=3&limit=1`),
        HubRoomMessagesResult,
      );
      expect(history).toMatchObject({ hasMore: true, messages: [{ seq: 2 }] });
      const full = await expectJson(
        await author.get(`${path}/messages?before=3&limit=100`),
        HubRoomMessagesResult,
      );
      expect(full.messages.map(({ seq }) => seq)).toEqual([1, 2]);
      expect(full.hasMore).toBe(false);
      expect((await author.get(`${path}/messages?before=3&limit=101`)).status).toBe(400);

      expect((await author.post(`${path}/status`, { taskStatus: "done" })).status).toBe(403);
      for (const taskStatus of ["done", "closed", "open"] as const) {
        await owner.setTaskStatus(task.id, taskStatus);
        const updated = await authorSocket.next("room.updated", ({ room }) => room.id === task.id);
        expect(updated.room.taskStatus).toBe(taskStatus);
      }

      // 正文已含来源原文时种子只写来源引用，原文不重复。
      await owner.createTask({
        ...input,
        body: "请处理：这是来源",
        requestId: "task-request-quoted",
      });
      expect(await node.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "task",
        message: {
          seq: 1,
          body: { text: `请处理：这是来源\n引用群消息 #1（发起人 ${author.user.id}）` },
        },
      });
    });
  });

  it("群实时输出与切回快照按触发消息的入群时间过滤", async () => {
    await withHub(true, async ({ createUser }) => {
      const owner = await createUser("stream-owner");
      const peer = await createUser("stream-peer");
      const agent = { actorKind: "agent", actorId: "helper" } as const;
      const node = await owner.registerNode({
        nodeId: "stream-node",
        agents: [{ id: agent.actorId, name: "助手" }],
      });
      const room = await owner.createGroup({
        name: "实时消息",
        visibility: "public",
        members: [agent],
      });
      const a = await owner.openSocket();
      await a.sync();
      const dispatch = async (id: string) => {
        sendText(a, room.id, id, { text: "@助手 " + id }, { mentions: [agent] });
        const { dispatchId } = await node.nextOf("input.dispatch");
        return {
          type: "stream.delta",
          roomId: room.id,
          agentId: agent.actorId,
          dispatchId,
          runId: id,
          delta: id,
        } as const;
      };
      const old = await dispatch("old");
      node.send(old);
      await a.next("stream.delta");
      await peer.joinRoom(room.id);
      const b = await peer.openSocket();
      await b.sync();
      b.send({ type: "room.focus", roomIds: [room.id] });
      node.send(old);
      await a.next("stream.delta");
      const fresh = await dispatch("fresh");
      node.send(fresh);
      expect((await b.next("stream.delta")).delta).toBe("fresh");
      b.send({ type: "room.focus", roomIds: [] });
      b.send({ type: "room.focus", roomIds: [room.id] });
      expect(await b.next("stream.delta")).toMatchObject({ snapshot: true, delta: "fresh" });
      // 续跑与根线程状态帧不带派发，晚入群成员也要看到入群后的实时状态。
      node.send({
        type: "stream.delta",
        roomId: room.id,
        agentId: agent.actorId,
        runId: "root",
        delta: "",
        status: "运行中…",
      });
      expect(await b.next("stream.delta", ({ runId }) => runId === "root")).toMatchObject({
        status: "运行中…",
      });
    });
  });

  it("按当前用户筛选 Agent 后再分页，并保留全站查询", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [alice, bob] = await Promise.all([createUser("alice"), createUser("bob")]);
      await query(`
        INSERT INTO hub_nodes (id, owner_user_id, name)
        SELECT account || '-node', id, name FROM hub_users;
        INSERT INTO hub_agents (id, owner_user_id, node_id, name, description)
        SELECT 'bob-agent-' || n, owner_user_id, id, 'A Agent ' || n, '审计'
          FROM hub_nodes CROSS JOIN generate_series(1, 52) AS n WHERE id = 'bob-node'
        UNION ALL
        SELECT agent_id, owner_user_id, id, agent_name, description
          FROM hub_nodes CROSS JOIN (VALUES
            ('alice-agent-1', 'Z 审计 Agent', ''),
            ('alice-agent-2', 'Z Agent', '审计'),
            ('alice-agent-3', 'Z 其他 Agent', '')
          ) AS agents(agent_id, agent_name, description) WHERE id = 'alice-node';
      `);

      const path = "/api/hub/agents?q=审计&limit=51";
      const all = await expectJson(await alice.get(path), HubAgentListResult);
      expect(all.agents).toHaveLength(51);
      expect(new Set(all.agents.map(({ ownerUserId }) => ownerUserId))).toEqual(
        new Set([bob.user.id]),
      );

      const owned = await expectJson(await alice.get(`${path}&owner=me`), HubAgentListResult);
      expect(owned.agents.map(({ id, ownerUserId }) => ({ id, ownerUserId }))).toEqual([
        { id: "alice-agent-2", ownerUserId: alice.user.id },
        { id: "alice-agent-1", ownerUserId: alice.user.id },
      ]);
      expect((await alice.get(`${path}&owner=bob`)).status).toBe(400);
    });
  });

  it("成员添加自己的 Agent，Node 换线补发并且只写一条最终消息", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [alice, bob, charlie] = await Promise.all([
        createUser("alice"),
        createUser("bob"),
        createUser("charlie"),
      ]);
      const room = await alice.createGroup({ name: "测试群", visibility: "public" });
      await Promise.all([bob.joinRoom(room.id), charlie.joinRoom(room.id)]);
      const [client, legacy] = await Promise.all([alice.openSocket(), alice.openSocket()]);
      await client.sync();
      legacy.send({ type: "sync.hello", roomCursors: {}, metadataCursor: null });
      const legacyDelta = await legacy.next("sync.delta");
      expect(legacyDelta).not.toHaveProperty("reactions");
      expect(legacyDelta).not.toHaveProperty("approvals");
      const presence = (status: "online" | "offline") =>
        client.next(
          "presence.update",
          (frame) => frame.actorId === "bob-agent" && frame.status === status,
        );
      const register = {
        type: "node.register",
        nodeId: "bob-node",
        name: "Bob Node",
        agents: [
          {
            id: "bob-agent",
            name: "Bob Agent",
            description: "审计报告",
            avatarUrl: null,
            mentionable: true,
          },
        ],
      } as const;
      const original = await bob.openNode();
      original.send(register);
      original.send({
        type: "stream.delta",
        roomId: room.id,
        agentId: "bob-agent",
        runId: "ready",
        delta: "",
      });
      expect(await original.next()).toMatchObject({ type: "error", code: "forbidden" });
      await bob.enableCollaboration("bob-agent");
      expect(
        (await expectJson(await alice.get("/api/hub/agents?q=审计&limit=1"), HubAgentListResult))
          .agents,
      ).toMatchObject([{ id: "bob-agent", ownerUserId: bob.user.id, status: "online" }]);
      await bob.addMember(room.id, "agent", "bob-agent");

      const impostor = await alice.openNode();
      impostor.send(register);
      expect(await impostor.next()).toMatchObject({ type: "error", code: "forbidden" });
      await impostor.close();
      await original.close();
      await presence("offline");

      const input = {
        type: "msg.send",
        roomId: room.id,
        clientMsgId: "hub-test-mention",
        msgType: "text",
        body: { text: "@Bob Agent 请审计" },
        mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
      } as const;
      client.send(input);
      client.send(input);
      expect(await client.next("msg.ack")).toMatchObject({ seq: 1 });
      expect(await client.next("msg.ack")).toMatchObject({ seq: 1 });
      const { approval } = await client.next("approval.updated");
      expect(approval).toMatchObject({
        requestSeq: 1,
        requesterUserId: alice.user.id,
        status: "pending",
      });
      expect(await query("SELECT count(*) FROM hub_agent_approvals")).toBe("1");
      expect(await query("SELECT count(*) FROM hub_node_dispatches")).toBe("0");
      const approvalUrl = `/api/hub/rooms/${room.id}/approvals/${approval.id}`;
      expect((await alice.post(approvalUrl, { decision: "approved" })).status).toBe(403);
      const approved = await bob.decideApproval(room.id, approval.id, "approved");
      // 审批行本身显示「已同意」，Hub 不再另发确认消息。
      expect(approved).toMatchObject({
        approval: { status: "approved", scope: "thread", decisionSeq: null, taskRoomId: null },
        taskRoom: null,
      });
      expect(await query(`SELECT last_seq FROM hub_rooms WHERE id = '${room.id}'`)).toBe("1");

      const groupNode = await bob.openNode();
      groupNode.send(register);
      const groupDispatch = await groupNode.nextOf("input.dispatch");
      expect(groupDispatch).toMatchObject({
        roomKind: "group",
        message: { roomId: room.id, seq: 1, senderId: alice.user.id },
      });
      groupNode.send({ type: "input.ack", dispatchId: groupDispatch.dispatchId });
      const taskInput = {
        kind: "task",
        parentRoomId: room.id,
        assigneeAgentId: "bob-agent",
        name: "审计",
        sourceSeq: 1,
        onBehalfOfSource: true,
        requestId: "agent-task",
      } as const;
      expect((await charlie.post("/api/hub/rooms", taskInput)).status).toBe(403);
      const task = await bob.createTask(taskInput);
      expect(task).toMatchObject({
        kind: "task",
        sourceSeq: 1,
        ownerUserId: alice.user.id,
        parentRoomId: room.id,
      });
      expect((await bob.createTask(taskInput)).id).toBe(task.id);
      expect(
        (await client.next("approval.updated", ({ approval }) => approval.taskRoomId !== null))
          .approval,
      ).toMatchObject({ id: approval.id, taskRoomId: task.id });
      groupNode.send({
        type: "msg.commit",
        roomId: room.id,
        agentId: "bob-agent",
        dispatchId: groupDispatch.dispatchId,
        clientMsgId: groupDispatch.dispatchId,
        msgType: "text",
        body: { text: "已建任务" },
        replyToSeq: 1,
      });
      expect(
        (await client.next("msg.new", ({ message }) => message.senderKind === "agent")).message,
      ).toMatchObject({ roomId: room.id, seq: 2, replyToSeq: 1 });
      await groupNode.close();
      await presence("offline");
      expect((await client.next("room.joined", (frame) => frame.room.id === task.id)).room).toEqual(
        task,
      );
      const legacyJoined = await legacy.next("room.joined", (frame) => frame.room.id === task.id);
      expect(legacyJoined.messages).toHaveLength(1);
      expect(legacyJoined).not.toHaveProperty("reactions");
      expect(legacyJoined).not.toHaveProperty("approvals");
      expect(legacy.frames.some((frame) => frame.type === "approval.updated")).toBe(false);

      const bystander = await charlie.openSocket();
      bystander.send({ ...input, roomId: task.id, clientMsgId: "read-only-bystander" });
      expect(await bystander.next("error")).toMatchObject({
        code: "forbidden",
        message: "仅任务发起方、负责方及协办 Agent 的 Owner 可在任务内发送消息",
      });
      await bystander.close();

      expect(await bob.decideApproval(room.id, approval.id, "approved")).toMatchObject({
        approval: { taskRoomId: task.id },
        taskRoom: { id: task.id },
      });
      expect((await bob.post(approvalUrl, { decision: "rejected" })).status).toBe(409);
      const taskDispatchStatus = `SELECT status FROM hub_node_dispatches WHERE room_id = '${task.id}'`;
      expect(await query(taskDispatchStatus)).toBe("sent");

      const first = await bob.openNode();
      first.send(register);
      const dispatch = await first.nextOf("input.dispatch");
      expect(dispatch).toMatchObject({
        roomKind: "task",
        message: {
          roomId: task.id,
          body: {
            text: expect.stringContaining("@Bob Agent 请审计"),
            source: { roomId: room.id, seq: 1 },
          },
        },
        contextMessages: [dispatch.message],
      });

      first.send({ type: "input.ack", dispatchId: dispatch.dispatchId });
      const delta = {
        type: "stream.delta",
        roomId: task.id,
        agentId: "bob-agent",
        runId: "run",
        delta: "审计",
      } as const;
      first.send(delta);
      expect(await client.next("stream.delta")).toEqual(delta);
      expect(await query(taskDispatchStatus)).toBe("acked");
      expect(await query(`SELECT count(*) FROM hub_messages WHERE room_id = '${task.id}'`)).toBe(
        "1",
      );

      const replaced = first.closed();
      const second = await bob.openNode();
      second.send(register);
      expect(await second.next()).toEqual(dispatch);
      await replaced;
      const commit = {
        type: "msg.commit",
        roomId: task.id,
        agentId: "bob-agent",
        runId: "run",
        dispatchId: dispatch.dispatchId,
        clientMsgId: dispatch.dispatchId,
        msgType: "text",
        body: { text: "审计完成\n\n遗留：\n- 补充验收" },
      } as const;
      second.send(commit);
      second.send(commit);
      second.send(delta);
      expect(
        (await client.next("msg.new", ({ message }) => message.senderKind === "agent")).message,
      ).toMatchObject({ senderId: "bob-agent", seq: 2, body: commit.body });
      await client.next("stream.delta");
      expect(await query(taskDispatchStatus)).toBe("done");
      expect(await query(`SELECT count(*) FROM hub_messages WHERE room_id = '${task.id}'`)).toBe(
        "2",
      );
      expect(
        await query(
          `SELECT last_read_seq FROM hub_room_members WHERE actor_kind = 'agent' AND room_id = '${task.id}'`,
        ),
      ).toBe("2");
      expect(await query("SELECT status FROM hub_nodes")).toBe("online");

      client.send({ ...input, clientMsgId: "next-mention" });
      await client.next("msg.ack");
      const secondApproval = (
        await client.next("approval.updated", ({ approval }) => approval.status === "pending")
      ).approval;
      expect(await bob.decideApproval(room.id, secondApproval.id, "rejected")).toMatchObject({
        approval: { status: "rejected" },
        taskRoom: null,
      });
      expect(await query("SELECT count(*) FROM hub_node_dispatches")).toBe("2");

      await alice.setTaskStatus(task.id, "done");
      expect(
        (await client.next("reaction.updated", ({ reaction }) => reaction.emoji === "👌")).reaction,
      ).toMatchObject({
        roomId: room.id,
        messageSeq: 1,
        actorKind: "agent",
        actorId: task.assigneeAgentId,
        emoji: "👌",
        active: true,
      });
      await legacy.ping();
      expect(legacy.frames.some((frame) => frame.type === "reaction.updated")).toBe(false);
      await legacy.close();

      await bob.setTaskStatus(task.id, "open");
      const owner = await bob.openSocket();
      for (const taskStatus of ["done", "closed"] as const) {
        await bob.setTaskStatus(task.id, "open");
        owner.send({
          ...input,
          roomId: task.id,
          clientMsgId: `pending-${taskStatus}`,
          mentions: [],
        });
        const { seq } = await owner.next("msg.ack");
        const pending = await second.nextOf("input.dispatch");
        expect(pending).toMatchObject({ message: { roomId: task.id, seq } });
        second.send({ type: "input.ack", dispatchId: pending.dispatchId });
        second.send({ ...delta, dispatchId: pending.dispatchId });
        await client.next("stream.delta");
        await alice.setTaskStatus(task.id, taskStatus);
        expect(
          await query(`SELECT status FROM hub_node_dispatches WHERE id = '${pending.dispatchId}'`),
        ).toBe("failed");
        owner.send({ ...input, roomId: task.id, clientMsgId: `note-${taskStatus}`, mentions: [] });
        await owner.next("msg.ack");
        expect(
          await query(
            `SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${task.id}' AND status != 'failed'`,
          ),
        ).toBe("1");
        const { dispatchId: _dispatchId, ...continuation } = commit;
        for (const frame of [
          delta,
          { ...delta, dispatchId: pending.dispatchId },
          commit,
          { ...continuation, clientMsgId: "continuation" },
        ]) {
          second.send(frame);
          expect(await second.next()).toMatchObject({
            type: "error",
            code: "forbidden",
            message: "任务已结束",
          });
        }
      }
      await owner.close();
      second.send(register);
      second.send({ ...delta, roomId: "registration-barrier" });
      expect(await second.next()).toMatchObject({ type: "error", roomId: "registration-barrier" });

      const reactionUrl = `/api/hub/rooms/${room.id}/reactions`;
      const cursors = { [room.id]: 4, [task.id]: 6 };
      const before = await client.sync(cursors);
      expect(before.approvals).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "approved" }),
          expect.objectContaining({ status: "rejected" }),
        ]),
      );
      const reaction = { messageSeq: 1, emoji: "👌" };
      // 任务验收的 👌 记在负责 Agent 名下；用户自己的表情与任务状态无关
      expect(
        await expectJson(await alice.post(reactionUrl, reaction), HubToggleReactionResult),
      ).toMatchObject({ active: true, actorKind: "user" });
      expect(
        await expectJson(
          await alice.post(reactionUrl, { ...reaction, active: false }),
          HubToggleReactionResult,
        ),
      ).toMatchObject({ active: false });
      // 任务来源消息上负责 Agent 的 👀/👌 由 Hub 维护，节点切换不生效；其他消息照常
      for (const messageSeq of [1, 2]) {
        second.send({
          type: "reaction.toggle",
          roomId: room.id,
          agentId: "bob-agent",
          ...reaction,
          messageSeq,
          active: true,
        });
      }
      expect(
        (
          await client.next(
            "reaction.updated",
            ({ reaction }) => reaction.actorKind === "agent" && reaction.messageSeq === 2,
          )
        ).reaction,
      ).toMatchObject({ active: true, actorId: "bob-agent", emoji: "👌" });
      expect(
        await query(
          `SELECT count(*) FROM hub_message_reactions WHERE room_id = '${room.id}' AND message_seq = 1 AND actor_kind = 'agent'`,
        ),
      ).toBe("0");
      const changes = await client.sync(cursors, before.metadataCursor);
      expect(changes.rooms.map(({ id }) => id)).toContain(room.id);
      expect(changes.reactions).toMatchObject([{ actorKind: "agent", actorId: "bob-agent" }]);

      const recapUrl = `/api/hub/rooms/${task.id}/recap`;
      const recap = {
        title: "审计",
        result: "审计完成",
        verification: [],
        delivery: [],
        remaining: ["补充验收"],
      };
      const recapInput = { clientMsgId: "structured-completion", recap };
      const outsider = await createUser("recap-outsider");
      expect((await outsider.post(recapUrl, recapInput)).status).toBe(403);
      expect((await bob.post(recapUrl, recapInput)).status).toBe(409);
      expect(
        await query(
          `SELECT count(*) FROM hub_message_reactions WHERE room_id = '${room.id}' AND actor_kind = 'user'`,
        ),
      ).toBe("0");
      const completions = await Promise.all([1, 2].map(() => alice.setTaskStatus(task.id, "done")));
      expect(completions[0]?.taskStatus).toBe("done");
      expect(completions[0]?.updatedAt).toBe(completions[1]?.updatedAt);
      expect(
        await query(
          `SELECT emoji FROM hub_message_reactions WHERE room_id = '${room.id}' AND message_seq = 1`,
        ),
      ).toBe("👌");
      const completedAt = completions[0]!.updatedAt;
      // 回告卡由 Hub 在完成时按负责 Agent 的最终回复生成；旧版客户端补发只拿回同一张卡。
      const card = await expectJson(
        await bob.post(recapUrl, { ...recapInput, completedAt }),
        HubPostTaskRecapResult,
      );
      expect(card.message).toMatchObject({
        roomId: room.id,
        senderKind: "agent",
        senderId: "bob-agent",
        msgType: "task_card",
        replyToSeq: 1,
        mentions: [{ actorKind: "user", actorId: alice.user.id }],
        body: { text: "审计完成", taskRoomId: task.id, recap },
      });
      expect(
        await query(
          `SELECT count(*) FROM hub_messages WHERE room_id = '${room.id}' AND client_msg_id = 'structured-completion'`,
        ),
      ).toBe("0");
      expect(
        await expectJson(await bob.post(recapUrl, recapInput), HubPostTaskRecapResult),
      ).toEqual(card);
      await bob.setTaskStatus(task.id, "open");
      expect((await bob.post(recapUrl, recapInput)).status).toBe(409);

      const ownerSocket = await bob.openSocket();
      ownerSocket.send({ ...input, clientMsgId: "owner-trigger", replyToSeq: 1 });
      const { seq: triggerSeq } = await ownerSocket.next("msg.ack");
      // @自有 Agent 不再无条件建任务，派发到群会话由 Agent 判断直接回复还是建任务。
      expect(await second.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "group",
        message: { roomId: room.id, seq: triggerSeq, replyToSeq: 1 },
      });
      expect(
        await query(
          `SELECT count(*) FROM hub_rooms WHERE kind = 'task' AND source_seq = ${triggerSeq}`,
        ),
      ).toBe("0");
      await ownerSocket.close();

      await alice.setTaskStatus(task.id, "done");
      expect(
        (await bob.post(recapUrl, { ...recapInput, clientMsgId: "expired-recap", completedAt }))
          .status,
      ).toBe(409);

      client.send({ ...input, clientMsgId: "forged-card", msgType: "task_card", body: recap });
      expect(await client.next("error")).toMatchObject({ code: "forbidden" });

      const followUp = {
        ...input,
        clientMsgId: "follow-up",
        replyToSeq: card.message.seq,
        body: { text: "补充验收", followUp: { cardSeq: card.message.seq, index: 0 } },
      };
      for (const invalid of [
        {
          ...followUp,
          replyToSeq: 1,
          body: { ...followUp.body, followUp: { cardSeq: 1, index: 0 } },
        },
        { ...followUp, replyToSeq: 1 },
        {
          ...followUp,
          body: { ...followUp.body, followUp: { cardSeq: card.message.seq, index: 1 } },
        },
      ]) {
        client.send(invalid);
        expect(await client.next("error")).toMatchObject({ code: "invalid_request" });
      }
      await query(`
        INSERT INTO hub_nodes (id, owner_user_id, name)
          VALUES ('alice-node', '${alice.user.id}', 'Alice Node');
        INSERT INTO hub_agents (id, owner_user_id, node_id, name)
          VALUES ('alice-agent', '${alice.user.id}', 'alice-node', 'Alice Agent');
        INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
          VALUES ('${room.id}', 'agent', 'alice-agent');
      `);
      const followUpOwner = await bob.openSocket();
      followUpOwner.send(followUp);
      const { seq: followUpSeq } = await followUpOwner.next("msg.ack");
      // 待处理项「转为任务」是明确的建任务请求：Hub 直接建任务挂到这条请求下，不在群会话跑一轮。
      expect(await second.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "task",
        agentId: "bob-agent",
        message: {
          seq: 1,
          body: {
            text: `补充验收\n引用群消息 #${card.message.seq}`,
            source: { roomId: room.id, seq: followUpSeq, originSeq: card.message.seq },
          },
        },
      });
      expect(
        await query(
          `SELECT owner_user_id FROM hub_rooms WHERE kind = 'task' AND source_seq = ${followUpSeq}`,
        ),
      ).toBe(bob.user.id);
      const taskCount = () =>
        query(
          `SELECT count(*) FROM hub_rooms WHERE kind = 'task' AND parent_room_id = '${room.id}'`,
        );
      const beforeDuplicate = await taskCount();
      client.send({ ...followUp, mentions: [{ actorKind: "agent", actorId: "alice-agent" }] });
      expect(await client.next("error")).toMatchObject({ code: "conflict" });
      expect(await taskCount()).toBe(beforeDuplicate);
      expect(
        await query(`SELECT count(*) FROM hub_rooms WHERE kind = 'task'
        AND parent_room_id = '${room.id}' AND source_seq = ${followUpSeq}`),
      ).toBe("1");

      // 选中消息「转为任务」：请求回复选中消息并 @ 自有 Agent，Hub 直接建任务挂到选中消息下，种子只带一份原文。
      const taskRequest = {
        ...input,
        clientMsgId: "task-request",
        replyToSeq: 1,
        body: { text: "@Bob Agent 请基于这条消息创建任务", taskRequest: { sourceSeq: 1 } },
      };
      for (const invalid of [
        { ...taskRequest, body: { ...taskRequest.body, taskRequest: { sourceSeq: 2 } } },
        { ...taskRequest, mentions: [] },
      ]) {
        followUpOwner.send(invalid);
        expect(await followUpOwner.next("error")).toMatchObject({ code: "invalid_request" });
      }
      const tasksBeforeRequest = Number(await taskCount());
      const taskRequestPayload = {
        clientMsgId: "task-request",
        msgType: "text",
        body: taskRequest.body,
        replyToSeq: 1,
        mentions: taskRequest.mentions,
      };
      const sentRequest = await bob.sendMessage(room.id, taskRequestPayload);
      await followUpOwner.close();
      const taskRequestSeq = sentRequest.message.seq;
      expect(sentRequest.tasks).toMatchObject([
        { kind: "task", sourceSeq: 1, ownerUserId: bob.user.id, assigneeAgentId: "bob-agent" },
      ]);
      expect(await second.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "task",
        agentId: "bob-agent",
        message: {
          seq: 1,
          body: {
            text: `@Bob Agent 请审计\n引用群消息 #1（发起人 ${alice.user.id}）`,
            source: { roomId: room.id, seq: taskRequestSeq, originSeq: 1 },
          },
        },
      });
      expect(Number(await taskCount())).toBe(tasksBeforeRequest + 1);
      // 重发同一请求只找回已建任务，不重复建。
      const replayedRequest = await bob.sendMessage(room.id, taskRequestPayload);
      expect(replayedRequest.tasks.map(({ id }) => id)).toEqual(
        sentRequest.tasks.map(({ id }) => id),
      );
      expect(Number(await taskCount())).toBe(tasksBeforeRequest + 1);
      expect(
        await query(`SELECT count(*) FROM hub_node_dispatches
          WHERE room_id = '${room.id}' AND trigger_seq = ${taskRequestSeq}`),
      ).toBe("0");

      // 他人 Agent：先待 Owner 审批，同意后由 Hub 直接建任务，任务归发起人。
      const crossRequest = await alice.sendMessage(room.id, {
        clientMsgId: "cross-task-request",
        msgType: "text",
        body: { text: "@Bob Agent 请基于这条消息创建任务", taskRequest: { sourceSeq: 1 } },
        replyToSeq: 1,
        mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
      });
      expect(crossRequest.tasks).toEqual([]);
      const [crossApproval] = crossRequest.approvals;
      expect(crossApproval).toMatchObject({ status: "pending", agentId: "bob-agent" });
      expect(Number(await taskCount())).toBe(tasksBeforeRequest + 1);
      const crossDecided = await bob.decideApproval(room.id, crossApproval!.id, "approved", "once");
      expect(crossDecided.taskRoom).toMatchObject({
        kind: "task",
        sourceSeq: 1,
        ownerUserId: alice.user.id,
        assigneeAgentId: "bob-agent",
      });
      expect(crossDecided.approval.taskRoomId).toBe(crossDecided.taskRoom!.id);
      expect(await second.next()).toMatchObject({
        type: "input.dispatch",
        roomKind: "task",
        agentId: "bob-agent",
        message: { roomId: crossDecided.taskRoom!.id, seq: 1 },
      });
      expect(
        await query(`SELECT count(*) FROM hub_node_dispatches
          WHERE room_id = '${room.id}' AND trigger_seq = ${crossRequest.message.seq}`),
      ).toBe("0");

      // 触发 COMMIT 阶段的延迟约束冲突：事务回滚、不广播未提交的表情，且单帧业务 500 不踢断 Node WS。
      await query(`ALTER TABLE hub_message_reactions ADD UNIQUE
        (room_id, message_seq, actor_kind, actor_id) DEFERRABLE INITIALLY DEFERRED`);
      second.send({
        type: "reaction.toggle",
        roomId: room.id,
        agentId: "bob-agent",
        ...reaction,
        emoji: "👍",
        active: true,
      });
      expect(await second.nextOf("error")).toMatchObject({
        type: "error",
        code: "internal",
        roomId: room.id,
        agentId: "bob-agent",
      });
      await client.ping();
      expect(
        client.frames.some(
          (frame) => frame.type === "reaction.updated" && frame.reaction.emoji === "👍",
        ),
      ).toBe(false);
      expect(await query("SELECT count(*) FROM hub_message_reactions WHERE emoji = '👍'")).toBe(
        "0",
      );

      await query(`DELETE FROM hub_room_members WHERE room_id = '${room.id}'
        AND actor_kind = 'agent' AND actor_id = 'bob-agent'`);
      // 重开后再次完成，Hub 为新周期另发一张卡；补发返回的是当前周期这张。
      const latestCard = await expectJson(
        await bob.post(recapUrl, recapInput),
        HubPostTaskRecapResult,
      );
      expect(latestCard.message).toMatchObject({
        msgType: "task_card",
        senderId: "bob-agent",
        body: { taskRoomId: task.id },
      });
      expect(latestCard.message.seq).toBeGreaterThan(card.message.seq);
      await query(`DELETE FROM hub_room_members WHERE room_id = '${room.id}'
        AND actor_kind = 'user' AND actor_id = '${bob.user.id}'`);
      expect((await bob.post(recapUrl, recapInput)).status).toBe(403);
    });
  });

  it("Agent 群聊发言支持 @他人 Agent 触发审批且归属与回告等效于 Owner 本人，支持自有名下其他 Agent 建任务与越权/自循环防护", async () => {
    const deliveries: PushDelivery[] = [];
    let approvalRoomId: string | undefined;
    let crossTaskRoomId: string | undefined;
    let ownTaskRoomId: string | undefined;
    await withHub(
      true,
      async ({ query, createUser }) => {
        const [alice, bob, bystander, outsider] = await Promise.all([
          createUser("agent-send-alice", "Alice"),
          createUser("agent-send-bob", "Bob"),
          createUser("agent-send-bystander", "Bystander"),
          createUser("agent-send-outsider", "Outsider"),
        ]);
        await alice.registerPushDevice({ deviceId: "alice-iphone", pushToken: "a".repeat(64) });
        await bob.registerPushDevice({ deviceId: "bob-iphone", pushToken: "b".repeat(64) });

        const room = await alice.createGroup({ name: "开发群", visibility: "public" });
        approvalRoomId = room.id;
        await Promise.all([bob.joinRoom(room.id), bystander.joinRoom(room.id)]);

        const [aliceNode, bobNode, aliceSocket, bobSocket] = await Promise.all([
          alice.registerNode({
            nodeId: "alice-node",
            name: "Alice Node",
            relayCapabilities: { binary: false },
            agents: [
              { id: "alice-agent", name: "A酱", description: "主责 Agent", mentionable: true },
              { id: "alice-helper", name: "Kobe", description: "协作 Agent", mentionable: true },
              {
                id: "alice-outside-agent",
                name: "群外 Agent",
                description: "未入群",
                mentionable: true,
              },
            ],
          }),
          bob.registerNode({
            nodeId: "bob-node",
            name: "Bob Node",
            relayCapabilities: { binary: false },
            agents: [
              { id: "bob-agent", name: "Claude-乐迪", description: "研发助手", mentionable: true },
            ],
          }),
          alice.openSocket(),
          bob.openSocket(),
        ]);
        await alice.enableCollaboration(["alice-agent", "alice-helper", "alice-outside-agent"]);
        await bob.enableCollaboration("bob-agent");
        await expectJson(
          await alice.get("/api/hub/agents?q=Claude-乐迪&limit=5"),
          HubAgentListResult,
        );
        await alice.addMembers(room.id, [
          { actorKind: "agent", actorId: "alice-agent" },
          { actorKind: "agent", actorId: "alice-helper" },
        ]);
        await bob.addMember(room.id, "agent", "bob-agent");
        await Promise.all([aliceSocket.sync(), bobSocket.sync()]);

        // 越权与边界检查
        for (const [user, clientMsgId, text, agentId] of [
          [alice, "forged-other-agent", "冒用他人 Agent", "bob-agent"],
          [alice, "agent-not-in-group", "未入群 Agent", "alice-outside-agent"],
          [outsider, "outsider-send", "非群成员", "alice-agent"],
        ] as const) {
          await expectStatus(
            user.post(`/api/hub/rooms/${room.id}/messages`, {
              clientMsgId,
              body: { text },
              agentId,
            }),
            403,
          );
        }

        // 1) A酱 在群里发消息并 @Bob 的 Claude-乐迪，触发跨人审批，requesterUserId 归属 Alice
        const crossMentionPayload = {
          clientMsgId: "a-chan-cross-mention-1",
          body: { text: "@Claude-乐迪 请实现需求段 1" },
          mentions: [{ actorKind: "agent" as const, actorId: "bob-agent" }],
          agentId: "alice-agent",
        };
        const sent = await alice.sendMessage(room.id, crossMentionPayload);
        expect(sent.message).toMatchObject({
          roomId: room.id,
          seq: 1,
          senderKind: "agent",
          senderId: "alice-agent",
          mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
        });
        expect(sent.tasks).toEqual([]);
        expect(sent.approvals).toHaveLength(1);
        expect(sent.approvals[0]).toMatchObject({
          roomId: room.id,
          requestSeq: 1,
          requesterUserId: alice.user.id,
          agentId: "bob-agent",
          ownerUserId: bob.user.id,
          status: "pending",
        });
        expect(
          (await bobSocket.next("approval.updated", ({ approval }) => approval.requestSeq === 1))
            .approval,
        ).toMatchObject({
          requesterUserId: alice.user.id,
          agentId: "bob-agent",
          status: "pending",
        });

        // 幂等重发：返回同一消息和审批单，不重复写库也不重复推送
        expect(await alice.sendMessage(room.id, crossMentionPayload)).toEqual(sent);
        expect(await query("SELECT count(*) FROM hub_agent_approvals")).toBe("1");

        // Bob 同意本次 -> 派发 Alice 的原请求到群会话，不直接建任务
        const approved = await bob.decideApproval(
          room.id,
          sent.approvals[0]!.id,
          "approved",
          "once",
        );
        expect(approved).toMatchObject({
          approval: { status: "approved", scope: "once", decisionSeq: null, taskRoomId: null },
          taskRoom: null,
        });
        expect(await bobNode.next()).toMatchObject({
          type: "input.dispatch",
          agentId: "bob-agent",
          roomKind: "group",
          message: { roomId: room.id, seq: 1, senderId: "alice-agent" },
          triggerFromAgentOwner: false,
          ownerApproved: true,
        });

        // 首轮获批后仍在执行中（尚未提交回复），Alice 在群聊中再次 @bob-agent 追问 -> 必须重新走审批且不产生新派发
        const groupFollowUpWhileRunning = await alice.sendMessage(room.id, {
          clientMsgId: "alice-group-followup-while-running",
          body: { text: "@BobAgent 顺便把测试也改一下" },
          mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
        });
        expect(groupFollowUpWhileRunning.approvals).toMatchObject([
          {
            roomId: room.id,
            requestSeq: 2,
            requesterUserId: alice.user.id,
            agentId: "bob-agent",
            status: "pending",
          },
        ]);
        expect(
          await query(`SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${room.id}'`),
        ).toBe("1");
        await bob.decideApproval(room.id, groupFollowUpWhileRunning.approvals[0]!.id, "rejected");

        // Agent 判断需要独立工作 -> 代发起人建任务，任务挂在原请求上并归属 Alice
        const crossTask = await bob.createTask({
          parentRoomId: room.id,
          assigneeAgentId: "bob-agent",
          name: "实现需求段 1",
          sourceSeq: 1,
          onBehalfOfSource: true,
        });
        crossTaskRoomId = crossTask.id;
        expect(crossTask).toMatchObject({
          kind: "task",
          parentRoomId: room.id,
          sourceSeq: 1,
          ownerUserId: alice.user.id,
          assigneeAgentId: "bob-agent",
        });
        expect(
          (await aliceSocket.next("room.joined", (frame) => frame.room.id === crossTask.id)).room,
        ).toEqual(crossTask);
        const aliceRooms = await expectJson(
          await alice.get("/api/hub/rooms?view=joined"),
          HubRoomListResult,
        );
        expect(aliceRooms.rooms.some((item) => item.id === crossTask.id)).toBe(true);
        const sourceReactions = () =>
          query(
            `SELECT string_agg(emoji, ',' ORDER BY emoji) FROM hub_message_reactions
            WHERE room_id = '${room.id}' AND message_seq = 1 AND actor_id = 'bob-agent'`,
          );
        // 任务来源消息的表情由 Hub 按任务状态维护：进行中 👀
        expect(await sourceReactions()).toBe("👀");
        expect(await bobNode.next()).toMatchObject({
          type: "input.dispatch",
          agentId: "bob-agent",
          roomKind: "task",
          triggerFromAgentOwner: false,
          ownerApproved: true,
          message: {
            roomId: crossTask.id,
            senderId: alice.user.id,
            body: {
              text: expect.stringContaining(`发起人 ${alice.user.id}`),
              source: { roomId: room.id, seq: 1 },
            },
          },
        });
        expect(await sourceReactions()).toBe("👀");

        // 仅同意本次：Alice 在任务内追问需再次审批，Bob 升级为整条线程后放行
        sendText(aliceSocket, crossTask.id, "alice-followup-cross-task", {
          text: "补充下验收细节",
        });
        expect(await aliceSocket.next("msg.ack")).toMatchObject({ roomId: crossTask.id, seq: 2 });
        const followUpApproval = (
          await bobSocket.next(
            "approval.updated",
            ({ approval }) => approval.roomId === crossTask.id && approval.status === "pending",
          )
        ).approval;
        expect(followUpApproval).toMatchObject({
          requestSeq: 2,
          requesterUserId: alice.user.id,
          taskRoomId: crossTask.id,
        });
        expect(
          await query(`SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${crossTask.id}'`),
        ).toBe("1");
        await expectStatus(
          alice.post(`/api/hub/rooms/${crossTask.id}/approvals/${followUpApproval.id}`, {
            decision: "approved",
          }),
          403,
        );
        await bob.decideApproval(crossTask.id, followUpApproval.id, "approved", "thread");
        expect(await bobNode.next()).toMatchObject({
          type: "input.dispatch",
          agentId: "bob-agent",
          triggerFromAgentOwner: false,
          ownerApproved: true,
          message: { roomId: crossTask.id, seq: 2, senderId: alice.user.id },
        });

        // 整条线程授权后，发起人的 AI 与发起人同权，可在任务内直接驱动执行，但未逐条审阅的追问不继承单轮 ownerApproved
        const aliceAgentFollowUp = await alice.sendMessage(crossTask.id, {
          clientMsgId: "alice-agent-followup",
          body: { text: "我替 Alice 补充：需要中文文案" },
          agentId: "alice-agent",
        });
        expect(aliceAgentFollowUp).toMatchObject({
          message: { seq: 3, senderKind: "agent", senderId: "alice-agent" },
          approvals: [],
        });
        const threadGrantedFollowUp = await bobNode.next();
        expect(threadGrantedFollowUp).toMatchObject({
          type: "input.dispatch",
          triggerFromAgentOwner: false,
          message: { roomId: crossTask.id, seq: 3, senderId: "alice-agent" },
        });
        expect(
          threadGrantedFollowUp.type === "input.dispatch"
            ? threadGrantedFollowUp.ownerApproved
            : undefined,
        ).toBeUndefined();
        await expectStatus(
          bystander.post(`/api/hub/rooms/${crossTask.id}/messages`, {
            clientMsgId: "bystander-agent-followup",
            body: { text: "冒用" },
            agentId: "alice-agent",
          }),
          403,
        );

        // Owner 撤回授权后，发起人再次追问重新走审批
        await expectStatus(alice.post(`/api/hub/rooms/${crossTask.id}/grant/revoke`, {}), 403);
        const revoked = await expectJson(
          await bob.post(`/api/hub/rooms/${crossTask.id}/grant/revoke`, {}),
          HubRevokeTaskGrantResult,
        );
        expect(revoked.approvals).toMatchObject([
          { id: followUpApproval.id, scope: "thread", revokedAt: expect.any(String) },
        ]);
        expect(
          (
            await expectJson(
              await bob.post(`/api/hub/rooms/${crossTask.id}/grant/revoke`, {}),
              HubRevokeTaskGrantResult,
            )
          ).approvals,
        ).toEqual([]);
        const afterRevoke = await alice.sendMessage(crossTask.id, {
          clientMsgId: "alice-after-revoke",
          body: { text: "再补充一点" },
        });
        expect(afterRevoke.approvals).toMatchObject([{ requestSeq: 4, status: "pending" }]);
        await bob.decideApproval(crossTask.id, afterRevoke.approvals[0]!.id, "rejected");
        expect(
          await query(`SELECT count(*) FROM hub_node_dispatches WHERE room_id = '${crossTask.id}'`),
        ).toBe("3");
        expect(await sourceReactions()).toBe("👀");

        // 第三方 @ 自己的 Agent 也不能进任务线程
        await query(`
          INSERT INTO hub_nodes (id, owner_user_id, name) VALUES ('bystander-node', '${bystander.user.id}', 'Y');
          INSERT INTO hub_agents (id, owner_user_id, node_id, name) VALUES ('bystander-agent', '${bystander.user.id}', 'bystander-node', 'Y酱');
        `);
        await bystander.addMember(room.id, "agent", "bystander-agent");
        await expectStatus(
          bystander.post(`/api/hub/rooms/${crossTask.id}/messages`, {
            clientMsgId: "bystander-own-agent",
            body: { text: "@Y酱 来看看" },
            mentions: [{ actorKind: "agent", actorId: "bystander-agent" }],
          }),
          403,
        );
        expect(
          await query(
            `SELECT count(*) FROM hub_room_members WHERE room_id = '${crossTask.id}' AND actor_id = 'bystander-agent'`,
          ),
        ).toBe("0");
        await expectStatus(
          bystander.post(`/api/hub/rooms/${crossTask.id}/status`, { taskStatus: "done" }),
          403,
        );

        // 发起人在线程里 @ 自己的 AI：拉进任务线程并派发，与发起人同权协作
        const summon = await alice.sendMessage(crossTask.id, {
          clientMsgId: "alice-summon-own-agent",
          body: { text: "@Kobe 帮我盯一下验收" },
          mentions: [{ actorKind: "agent", actorId: "alice-helper" }],
        });
        expect(await aliceNode.next()).toMatchObject({
          type: "input.dispatch",
          agentId: "alice-helper",
          roomKind: "task",
          message: { roomId: crossTask.id, seq: summon.message.seq },
          triggerFromAgentOwner: true,
        });
        expect(
          await query(
            `SELECT count(*) FROM hub_room_members WHERE room_id = '${crossTask.id}' AND actor_id = 'alice-helper'`,
          ),
        ).toBe("1");
        // 执行方 Owner @ 发起人的 AI 需发起人审批，不会直接拉进来
        await bob.sendMessage(crossTask.id, {
          clientMsgId: "bob-mention-alice-agent",
          body: { text: "@A酱 看下" },
          mentions: [{ actorKind: "agent", actorId: "alice-agent" }],
        });
        expect(
          await query(
            `SELECT count(*) FROM hub_room_members WHERE room_id = '${crossTask.id}' AND actor_id = 'alice-agent'`,
          ),
        ).toBe("0");

        // 发起方与负责 Agent 的 Owner 方同权：都能废弃、重开与验收完成
        for (const [actor, taskStatus, expectedEmoji] of [
          [alice, "closed", ""],
          [bob, "open", "👀"],
          [bob, "done", "👌"],
          [alice, "open", "👀"],
          [alice, "done", "👌"],
        ] as const) {
          expect((await actor.setTaskStatus(crossTask.id, taskStatus)).taskStatus).toBe(taskStatus);
          expect(await sourceReactions()).toBe(expectedEmoji);
        }
        const recapCard = await expectJson(
          await bob.post(`/api/hub/rooms/${crossTask.id}/recap`, {
            clientMsgId: "cross-recap-1",
            recap: {
              title: "需求段 1",
              result: "已完成开发与验证",
              verification: ["单测通过"],
              delivery: ["PR 已提交"],
              remaining: [],
            },
          }),
          HubPostTaskRecapResult,
        );
        expect(recapCard.message).toMatchObject({
          roomId: room.id,
          replyToSeq: 1,
          mentions: [{ actorKind: "user", actorId: alice.user.id }],
        });

        // 2) A酱 在群里 @ 自己 Owner 名下的另一个群内 Agent（Kobe）-> 直接建任务且归属 Alice
        const ownAgentMention = await alice.sendMessage(room.id, {
          clientMsgId: "a-chan-own-peer-1",
          body: { text: "@Kobe 请独立审计" },
          // 原请求本身是回复别人的消息：回告仍应落在原请求上
          replyToSeq: 1,
          mentions: [
            { actorKind: "agent", actorId: "alice-helper" },
            { actorKind: "agent", actorId: "alice-agent" },
          ],
          agentId: "alice-agent",
        });
        expect(ownAgentMention.approvals).toEqual([]);
        expect(ownAgentMention.tasks).toEqual([]);
        expect(await aliceNode.next()).toMatchObject({
          type: "input.dispatch",
          agentId: "alice-helper",
          roomKind: "group",
          message: { roomId: room.id, seq: ownAgentMention.message.seq },
        });
        const ownTask = await alice.createTask({
          parentRoomId: room.id,
          assigneeAgentId: "alice-helper",
          name: "@Kobe 请独立审计",
          sourceSeq: ownAgentMention.message.seq,
          onBehalfOfSource: true,
        });
        ownTaskRoomId = ownTask.id;
        expect(ownTask).toMatchObject({
          kind: "task",
          parentRoomId: room.id,
          ownerUserId: alice.user.id,
          assigneeAgentId: "alice-helper",
          sourceSeq: ownAgentMention.message.seq,
        });
        // 自己 @ 自己不触发自循环任务
        expect(
          await query(
            `SELECT count(*) FROM hub_rooms WHERE kind = 'task' AND assignee_agent_id = 'alice-agent'`,
          ),
        ).toBe("0");
        // Alice 作为该任务 Owner 可直接在任务内发言与修改状态
        sendText(aliceSocket, ownTask.id, "alice-followup-own-task", { text: "顺便检查边界" });
        expect(await aliceSocket.next("msg.ack")).toMatchObject({ roomId: ownTask.id, seq: 2 });
        expect((await alice.setTaskStatus(ownTask.id, "done")).taskStatus).toBe("done");
        expect(
          await query(
            `SELECT count(*) FROM hub_message_reactions WHERE room_id = '${room.id}' AND emoji = '👌' AND message_seq = ${ownAgentMention.message.seq}`,
          ),
        ).toBe("1");

        // 3) A酱 @ 普通群成员 -> 正常落库并提醒该成员，不生成审批单和任务
        const mentionHuman = await alice.sendMessage(room.id, {
          clientMsgId: "a-chan-mention-human",
          body: { text: "@Bob 请关注进展" },
          mentions: [{ actorKind: "user", actorId: bob.user.id }],
          agentId: "alice-agent",
        });
        expect(mentionHuman.message).toMatchObject({
          senderKind: "agent",
          senderId: "alice-agent",
          mentions: [{ actorKind: "user", actorId: bob.user.id }],
        });
        expect(mentionHuman.tasks).toEqual([]);
        expect(mentionHuman.approvals).toEqual([]);

        // 4) 已拒绝（seq=2）与待审批的跨 Owner 请求不得泄漏进后续获批轮次的 contextMessages；普通背景消息保留
        const backgroundMsg = await alice.sendMessage(room.id, {
          clientMsgId: "alice-group-background",
          body: { text: "先同步下背景：这是普通群聊消息" },
        });
        const pendingReq = await alice.sendMessage(room.id, {
          clientMsgId: "alice-group-pending-unapproved",
          body: { text: "@BobAgent 这条待审批不该进下文上下文" },
          mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
        });
        const approvedLaterReq = await alice.sendMessage(room.id, {
          clientMsgId: "alice-group-approved-later",
          body: { text: "@BobAgent 请只看允许的内容" },
          mentions: [{ actorKind: "agent", actorId: "bob-agent" }],
        });
        await bob.decideApproval(room.id, approvedLaterReq.approvals[0]!.id, "approved", "once");
        let approvedLaterDispatch = await bobNode.next();
        while (
          approvedLaterDispatch.type !== "input.dispatch" ||
          approvedLaterDispatch.message.roomId !== room.id ||
          approvedLaterDispatch.message.seq !== approvedLaterReq.message.seq
        ) {
          approvedLaterDispatch = await bobNode.next();
        }
        expect(approvedLaterDispatch).toMatchObject({
          type: "input.dispatch",
          agentId: "bob-agent",
          triggerFromAgentOwner: false,
          ownerApproved: true,
          message: { roomId: room.id, seq: approvedLaterReq.message.seq },
        });
        const contextSeqs = approvedLaterDispatch.contextMessages.map(({ seq }) => seq);
        expect(contextSeqs).toContain(backgroundMsg.message.seq);
        expect(contextSeqs).toContain(approvedLaterReq.message.seq);
        expect(contextSeqs).not.toContain(groupFollowUpWhileRunning.message.seq);
        expect(contextSeqs).not.toContain(pendingReq.message.seq);
      },
      {
        apnsSender: async ({ deviceId }, notice) => {
          deliveries.push({ deviceId, notice });
        },
      },
    );
    // 审批推送只发给 Bob 一次（幂等重试不重复发），任务验收后推送给群内另一方
    expect(summarizePush(deliveries)).toEqual(
      [
        {
          deviceId: "bob-iphone",
          kind: "approval",
          roomId: approvalRoomId,
          subtitle: "待审批 · @Claude-乐迪",
          body: expect.stringContaining("Alice："),
        },
        {
          deviceId: "bob-iphone",
          kind: "approval",
          roomId: approvalRoomId,
          subtitle: "待审批 · @Claude-乐迪",
          body: "Alice：@BobAgent 顺便把测试也改一下",
        },
        ...["Alice：补充下验收细节", "Alice：再补充一点"].map((body) => ({
          deviceId: "bob-iphone",
          kind: "approval",
          roomId: crossTaskRoomId,
          title: "实现需求段 1",
          body,
        })),
        // 执行方 @ 发起人的 Agent 要由发起人审批
        {
          deviceId: "alice-iphone",
          kind: "approval",
          roomId: crossTaskRoomId,
          body: "Bob：@A酱 看下",
        },
        // 负责 Agent 的 Owner 与发起人同权验收，完成推送给另一方
        {
          deviceId: "alice-iphone",
          kind: "completed",
          roomId: crossTaskRoomId,
          body: "实现需求段 1",
        },
        {
          deviceId: "bob-iphone",
          kind: "completed",
          roomId: crossTaskRoomId,
          body: "实现需求段 1",
        },
        {
          deviceId: "bob-iphone",
          kind: "completed",
          roomId: ownTaskRoomId,
          body: "@Kobe 请独立审计",
        },
        // Agent 代 Owner 发言 @ 群成员，同样提醒被 @ 的人
        {
          deviceId: "bob-iphone",
          kind: "mention",
          roomId: approvalRoomId,
          body: "A酱：@Bob 请关注进展",
        },
        {
          deviceId: "bob-iphone",
          kind: "approval",
          roomId: approvalRoomId,
          body: "Alice：@BobAgent 这条待审批不该进下文上下文",
        },
        {
          deviceId: "bob-iphone",
          kind: "approval",
          roomId: approvalRoomId,
          body: "Alice：@BobAgent 请只看允许的内容",
        },
      ].map((expected) => expect.objectContaining(expected)),
    );
  });

  it("Agent 可代 Owner 在其所在的人人私聊发言，冒用他人 Agent 或进入他人私聊被拒", async () => {
    await withHub(true, async ({ query, createUser }) => {
      const [alice, bob, carol] = await Promise.all([
        createUser("agent-dm-alice", "Alice"),
        createUser("agent-dm-bob", "Bob"),
        createUser("agent-dm-carol", "Carol"),
      ]);
      const dm = await alice.createDm(bob.user.id);
      const otherDm = await carol.createDm(bob.user.id);
      const [bobWs] = await Promise.all([
        bob.openSocket(),
        alice.registerNode({
          nodeId: "agent-dm-alice-node",
          name: "Alice Node",
          agents: [
            {
              id: "alice-dm-agent",
              name: "Claude-乐迪",
              avatarUrl: "https://example.com/ledi.png",
              mentionable: true,
            },
          ],
        }),
        carol.registerNode({
          nodeId: "agent-dm-carol-node",
          name: "Carol Node",
          agents: [{ id: "carol-dm-agent", name: "carol-dm-agent", mentionable: true }],
        }),
      ]);
      await bobWs.sync();

      const sent = await alice.sendMessage(dm.id, {
        clientMsgId: "agent-dm-1",
        body: { text: "我是 Alice 的 Agent，替她转达" },
        agentId: "alice-dm-agent",
      });
      expect(sent.message).toMatchObject({
        roomId: dm.id,
        senderKind: "agent",
        senderId: "alice-dm-agent",
      });
      const expectedAgent = expect.objectContaining({
        id: "alice-dm-agent",
        name: "Claude-乐迪",
        avatarUrl: "https://example.com/ledi.png",
      });
      // Bob 与 Alice 的 Agent 未共群，实时 msg.new、增量 sync.delta 与历史分页均须带上该 Agent 档案。
      const liveFrame = await bobWs.next(
        "msg.new",
        (frame) => frame.message.roomId === dm.id && frame.message.senderId === "alice-dm-agent",
      );
      expect(liveFrame.actors?.agents).toEqual([expectedAgent]);

      const freshBobWs = await bob.openSocket();
      expect((await freshBobWs.sync()).actors.agents).toEqual(
        expect.arrayContaining([expectedAgent]),
      );
      await freshBobWs.close();

      const historyPage = await expectJson(
        await bob.get(`/api/hub/rooms/${dm.id}/messages?before=${sent.message.seq + 1}&limit=10`),
        HubRoomMessagesResult,
      );
      expect(historyPage.actors?.agents).toEqual([expectedAgent]);

      for (const [roomId, agentId] of [
        [dm.id, "carol-dm-agent"],
        [otherDm.id, "alice-dm-agent"],
      ] as const) {
        await expectStatus(
          alice.post(`/api/hub/rooms/${roomId}/messages`, {
            clientMsgId: `forged-${roomId}-${agentId}`,
            body: { text: "越权" },
            agentId,
          }),
          403,
        );
      }
      expect(await query(`SELECT count(*) FROM hub_messages WHERE room_id = '${otherDm.id}'`)).toBe(
        "0",
      );
    });
  });

  it("任务房间支持 @自有及他人协作者、sync 下发 activeAgentIds、把协作者回复通过 room.message 同步给主责 Node，Agent 自行收尾与回告卡去重", async () => {
    const ownerCompletion = Promise.withResolvers<PushNotice>();
    await withHub(
      true,
      async ({ query, createUser }) => {
        const [alice, bob] = await Promise.all([
          createUser("task-collab-alice", "Alice"),
          createUser("task-collab-bob", "Bob"),
        ]);
        await alice.registerPushDevice({ deviceId: "alice-iphone" });
        const group = await alice.createGroup({
          name: "跨人协同群",
          members: [{ actorKind: "user", actorId: bob.user.id }],
        });

        const [aliceNode, bobNode, aliceSocket, bobSocket] = await Promise.all([
          alice.registerNode({
            nodeId: "alice-task-node",
            name: "Alice Node",
            relayCapabilities: { binary: false },
            taskStatusSync: true,
            agents: [
              { id: "alice-main", name: "A主", description: "主责", mentionable: true },
              { id: "alice-peer", name: "A协", description: "协作者", mentionable: true },
            ],
          }),
          bob.registerNode({
            nodeId: "bob-task-node",
            name: "Bob Node",
            relayCapabilities: { binary: false },
            agents: [{ id: "bob-peer", name: "B协", description: "外部协作者", mentionable: true }],
          }),
          alice.openSocket(),
          bob.openSocket(),
        ]);
        await alice.enableCollaboration(["alice-main", "alice-peer"]);
        await bob.enableCollaboration("bob-peer");
        await alice.addMembers(group.id, [
          { actorKind: "agent", actorId: "alice-main" },
          { actorKind: "agent", actorId: "alice-peer" },
        ]);
        await bob.addMember(group.id, "agent", "bob-peer");
        await Promise.all([aliceSocket.sync(), bobSocket.sync()]);

        const task = await alice.createTask({
          parentRoomId: group.id,
          assigneeAgentId: "alice-main",
          name: "主责协同任务",
          body: "开始检查",
        });
        expect(task.activeAgentIds).toEqual(["alice-main"]);
        const primaryDispatch = await aliceNode.nextOf("input.dispatch");
        expect(primaryDispatch).toMatchObject({
          agentId: "alice-main",
          assigneeAgentId: "alice-main",
          roomKind: "task",
          senderName: "Alice",
        });
        expect(
          (await bobSocket.sync()).rooms.find(({ id }) => id === task.id)?.activeAgentIds,
        ).toEqual(["alice-main"]);

        aliceNode.send({
          type: "msg.commit",
          agentId: "alice-main",
          dispatchId: primaryDispatch.dispatchId,
          roomId: task.id,
          clientMsgId: "alice-main-done-1",
          msgType: "text",
          body: { text: "主责初稿完成" },
          replyToSeq: 1,
        });
        await aliceSocket.next("msg.new", ({ message }) => message.roomId === task.id);
        expect(
          (await aliceSocket.sync()).rooms.find(({ id }) => id === task.id)?.activeAgentIds,
        ).toEqual([]);

        // 1) 发起人在任务内 @ 自己另一位 Agent：直接派发且带上主责 ID，回复后发 room.message 给主责 Node
        sendText(
          aliceSocket,
          task.id,
          "mention-alice-peer",
          { text: "@A协 请补充" },
          {
            mentions: [{ actorKind: "agent", actorId: "alice-peer" }],
          },
        );
        await aliceSocket.next("msg.ack");
        const peerDispatch = await aliceNode.nextOf("input.dispatch");
        expect(peerDispatch).toMatchObject({
          agentId: "alice-peer",
          assigneeAgentId: "alice-main",
        });
        aliceNode.send({
          type: "msg.commit",
          agentId: "alice-peer",
          dispatchId: peerDispatch.dispatchId,
          roomId: task.id,
          clientMsgId: "alice-peer-done",
          msgType: "text",
          body: { text: "A协 补充完毕" },
          replyToSeq: 3,
        });
        expect(await aliceNode.nextOf("room.message")).toMatchObject({
          roomId: task.id,
          assigneeAgentId: "alice-main",
          senderName: "A协",
          message: { senderKind: "agent", senderId: "alice-peer" },
        });

        // 2) 发起人在任务内 @ 他人 Agent：触发审批 -> 审批同意后加入房间并派发 -> 回复同步为主责 room.message
        const askExternal = await alice.sendMessage(task.id, {
          clientMsgId: "mention-bob-peer",
          body: { text: "@B协 请联调" },
          mentions: [{ actorKind: "agent", actorId: "bob-peer" }],
        });
        expect(askExternal.approvals).toHaveLength(1);
        await bob.decideApproval(task.id, askExternal.approvals[0]!.id, "approved", "thread");
        const bobDispatch = await bobNode.nextOf("input.dispatch");
        expect(bobDispatch).toMatchObject({
          agentId: "bob-peer",
          assigneeAgentId: "alice-main",
          message: { seq: askExternal.message.seq },
        });
        bobNode.send({
          type: "msg.commit",
          agentId: "bob-peer",
          dispatchId: bobDispatch.dispatchId,
          roomId: task.id,
          clientMsgId: "bob-peer-reply-1",
          msgType: "text",
          body: { text: "B协 外部联调结论" },
          replyToSeq: askExternal.message.seq,
        });
        expect(await aliceNode.nextOf("room.message")).toMatchObject({
          roomId: task.id,
          assigneeAgentId: "alice-main",
          senderName: "B协",
          message: { senderKind: "agent", senderId: "bob-peer" },
        });

        // 较早一轮回复带了 PR 快照，最后一轮收尾回复省略未变化的 pullRequests，回告卡仍应保留该 PR 交付链接。
        const prUrl = "https://github.com/axe-wu/club/pull/9999";
        aliceNode.send({
          type: "msg.commit",
          agentId: "alice-main",
          roomId: task.id,
          clientMsgId: "alice-pr-turn",
          msgType: "text",
          body: {
            text: "已提交 PR",
            pullRequests: [
              {
                host: "github.com",
                repository: "axe-wu/club",
                number: 9999,
                url: prUrl,
                snapshot: null,
                linkedInReply: true,
              },
            ],
          },
          requestAck: true,
        });
        expect(await aliceNode.nextOf("msg.ack")).toEqual({
          type: "msg.ack",
          roomId: task.id,
          agentId: "alice-main",
          clientMsgId: "alice-pr-turn",
        });

        const finalReply = {
          type: "msg.commit",
          agentId: "alice-main",
          roomId: task.id,
          clientMsgId: "alice-finish",
          msgType: "text",
          body: { text: "最终结论已送达" },
          finishTask: "done",
          requestAck: true,
        } as const;
        aliceNode.send(finalReply);
        const { message } = await aliceSocket.next(
          "msg.new",
          ({ message }) => message.clientMsgId === finalReply.clientMsgId,
        );
        expect(message.body).toEqual(finalReply.body);
        const finished = await aliceSocket.next(
          "room.updated",
          ({ room }) => room.id === task.id && room.taskStatus === "done",
        );
        expect(finished.room.lastSeq).toBe(message.seq);
        // 负责 Agent 自己收尾时，其 Owner（这里也是发起人）同样收到完成推送。
        expect(await ownerCompletion.promise).toMatchObject({
          kind: "completed",
          roomId: task.id,
          body: "最终结论已送达",
        });
        const receipt = {
          type: "msg.ack",
          roomId: task.id,
          agentId: finalReply.agentId,
          clientMsgId: finalReply.clientMsgId,
        };
        expect(await aliceNode.nextOf("msg.ack")).toEqual(receipt);
        aliceNode.send(finalReply);
        expect(await aliceNode.nextOf("msg.ack")).toEqual(receipt);
        aliceNode.send({ ...finalReply, clientMsgId: "new-after-finish" });
        expect(await aliceNode.nextOf("error")).toMatchObject({
          code: "forbidden",
          requestId: "new-after-finish",
        });
        const history = await expectJson(
          await alice.get(`/api/hub/rooms/${task.id}/messages?before=${Number.MAX_SAFE_INTEGER}`),
          HubRoomMessagesResult,
        );
        expect(
          history.messages.filter(({ clientMsgId }) => clientMsgId === finalReply.clientMsgId),
        ).toHaveLength(1);
        // Agent 自己收尾：Hub 下发 task.status 让负责节点同步本机线程，并在群里发唯一一张回告卡。
        expect(await aliceNode.nextOf("task.status")).toEqual({
          type: "task.status",
          roomId: task.id,
          agentId: "alice-main",
          taskStatus: "done",
        });
        const groupHistory = await expectJson(
          await alice.get(`/api/hub/rooms/${group.id}/messages?before=${Number.MAX_SAFE_INTEGER}`),
          HubRoomMessagesResult,
        );
        const cards = groupHistory.messages.filter(({ msgType }) => msgType === "task_card");
        expect(cards).toHaveLength(1);
        expect(cards[0]).toMatchObject({
          senderKind: "agent",
          senderId: "alice-main",
          body: {
            taskRoomId: task.id,
            recap: {
              title: "主责协同任务",
              result: "最终结论已送达",
              delivery: [prUrl],
            },
          },
        });
        // Owner 再在界面上点验收（已是完成态）不会再出卡。
        await alice.setTaskStatus(task.id, "done");
        expect(
          await query(
            `SELECT count(*) FROM hub_messages WHERE room_id = '${group.id}' AND msg_type = 'task_card'`,
          ),
        ).toBe("1");
      },
      {
        apnsSender: async ({ deviceId }, notice) => {
          if (deviceId === "alice-iphone" && notice.kind === "completed") {
            ownerCompletion.resolve(notice);
          }
        },
      },
    );
  });
});

describe("Push Notifications", () => {
  it("推送设备只显示给当前账号，并发换绑同一个 token 时只保留一条记录", async () => {
    await withHub(true, async ({ origin, createUser }) => {
      const [alice, bob] = await Promise.all([createUser("push-alice"), createUser("push-bob")]);
      const statusPath = "/api/hub/push/status";
      const devicesPath = "/api/hub/push/devices";
      const status = (user: typeof alice) =>
        user.get(statusPath).then((response) => expectJson(response, HubPushStatusResult));
      const register = (user: typeof alice, input: HubPushDeviceRegisterInput) =>
        user.post(devicesPath, input);

      expect((await hubClient(origin).get(statusPath)).status).toBe(401);
      expect(
        (await register(alice, { ...defaultIosPushDevice, pushToken: "invalid" })).status,
      ).toBe(400);
      const registered = await register(alice, defaultIosPushDevice);
      const json: unknown = await registered.clone().json();
      expect(json).toMatchObject({ apnsConfigured: false });
      expect(json).not.toHaveProperty("device.pushToken");
      const { device } = await expectJson(registered, HubPushDeviceRegisterResult);
      expect(device).toMatchObject({ userId: alice.user.id });
      expect(await status(alice)).toEqual({ apnsConfigured: false, devices: [device] });
      expect(await status(bob)).toEqual({ apnsConfigured: false, devices: [] });
      expect((await bob.del(`${devicesPath}/${device.deviceId}`)).status).toBe(200);
      expect((await status(alice)).devices).toHaveLength(1);

      const raced = await Promise.all([
        register(alice, { ...defaultIosPushDevice, deviceId: "alice-iphone" }),
        register(bob, {
          ...defaultIosPushDevice,
          deviceId: "bob-iphone",
          pushToken: defaultIosPushDevice.pushToken.toUpperCase(),
        }),
      ]);
      expect(raced.map(({ status: code }) => code)).toEqual([200, 200]);
      expect([...(await status(alice)).devices, ...(await status(bob)).devices]).toHaveLength(1);

      const moved = await bob.registerPushDevice({
        notifyOnApproval: false,
        notifyOnCompletion: false,
        notifyOnMention: false,
      });
      expect(moved.device).toMatchObject({
        deviceId: defaultIosPushDevice.deviceId,
        userId: bob.user.id,
      });
      expect((await status(alice)).devices).toEqual([]);
      expect(await (await bob.del(`${devicesPath}/${moved.device.deviceId}`)).json()).toEqual({
        ok: true,
      });
      expect((await status(bob)).devices).toEqual([]);
    });
  });

  it("推送范围按账号保存：只能读写自己的，旧版 App 注册带的开关只在首次作为初始值", async () => {
    const deliveries: PushDelivery[] = [];
    await withHub(
      true,
      async ({ origin, createUser }) => {
        const [alice, bob] = await Promise.all([
          createUser("prefs-alice"),
          createUser("prefs-bob"),
        ]);
        const read = (user: typeof alice) =>
          user.get(pushPreferencesPath).then((res) => expectJson(res, HubPushPreferencesResult));
        const allOn = { notifyOnApproval: true, notifyOnCompletion: true, notifyOnMention: true };
        const guest = hubClient(origin);

        expect((await guest.get(pushPreferencesPath)).status).toBe(401);
        expect((await guest.patch(pushPreferencesPath, { notifyOnMention: false })).status).toBe(
          401,
        );
        expect((await alice.patch(pushPreferencesPath, { notifyOnMention: "no" })).status).toBe(
          400,
        );
        expect(await read(alice)).toEqual({ preferences: allOn, deviceCount: 0 });

        const patched = await expectJson(
          await alice.patch(pushPreferencesPath, { notifyOnMention: false }),
          HubPushPreferencesResult,
        );
        expect(patched.preferences).toEqual({ ...allOn, notifyOnMention: false });
        expect(await read(bob)).toEqual({ preferences: allOn, deviceCount: 0 });

        // 旧版 App 带着过期的本机开关重新注册，不能覆盖桌面或手机上刚改的范围。
        await alice.registerPushDevice({
          notifyOnApproval: false,
          notifyOnCompletion: false,
          notifyOnMention: true,
        });
        expect(await read(alice)).toEqual({
          preferences: { ...allOn, notifyOnMention: false },
          deviceCount: 1,
        });

        // 还没有账号范围时，旧版 App 的本机开关作为初始值。
        await bob.registerPushDevice({
          deviceId: "bob-iphone",
          pushToken: "b".repeat(64),
          notifyOnCompletion: false,
        });
        expect(await read(bob)).toEqual({
          preferences: { ...allOn, notifyOnCompletion: false },
          deviceCount: 1,
        });
        await expectJson(
          await bob.patch(pushPreferencesPath, { notifyOnCompletion: true }),
          HubPushPreferencesResult,
        );
        expect((await read(bob)).preferences).toEqual(allOn);
        expect((await read(alice)).preferences).toEqual({ ...allOn, notifyOnMention: false });

        // 投递按账号范围筛设备：alice 关了「私聊与 @我」，bob 发来的私聊不推；打开后照常推。
        const dm = await bob.createDm(alice.user.id);
        await bob.sendMessage(dm.id, { clientMsgId: "muted-dm", body: "muted-dm" });
        await expectJson(
          await alice.patch(pushPreferencesPath, { notifyOnMention: true }),
          HubPushPreferencesResult,
        );
        await bob.sendMessage(dm.id, { clientMsgId: "audible-dm", body: "audible-dm" });
      },
      {
        apnsSender: async ({ deviceId }, notice) => {
          deliveries.push({ deviceId, notice });
        },
      },
    );
    expect(deliveries.map(({ deviceId, notice }) => [deviceId, notice.kind, notice.body])).toEqual([
      [defaultIosPushDevice.deviceId, "message", "audible-dm"],
    ]);
  });

  it("群审批通知 Owner，完成通知任务其他成员，@ 成员通知被 @ 的人，私聊通知对方，普通群聊消息不发推送", async () => {
    const deliveries: PushDelivery[] = [];
    let approvalRoomId: string | undefined;
    let dmRoomId: string | undefined;
    let taskRoomId: string | undefined;
    await withHub(
      true,
      async ({ createUser }) => {
        const [alice, bob, outsider] = await Promise.all([
          createUser("requester"),
          createUser("agent-owner"),
          createUser("outsider"),
        ]);
        expect(
          (
            await alice.registerPushDevice({
              deviceId: "requester-iphone",
              pushToken: "a".repeat(64),
            })
          ).apnsConfigured,
        ).toBe(true);
        await bob.registerPushDevice({ deviceId: "owner-iphone", pushToken: "c".repeat(64) });
        // 旧版 App 注册带的本机开关不影响已有的账号推送范围。
        await bob.registerPushDevice({
          deviceId: "owner-ipad",
          pushToken: "d".repeat(64),
          notifyOnApproval: false,
        });
        await outsider.registerPushDevice({
          deviceId: "outsider-iphone",
          pushToken: "f".repeat(64),
        });

        const room = await alice.createGroup({ name: "测试群", visibility: "public" });
        approvalRoomId = room.id;
        const dm = await alice.createDm(bob.user.id);
        dmRoomId = dm.id;
        await bob.joinRoom(room.id);
        const client = await alice.openSocket();
        await client.sync();
        const node = await bob.registerNode({
          nodeId: "owner-node",
          name: "测试电脑",
          agents: [{ id: "owner-agent", name: "测试 Agent", mentionable: true }],
        });
        node.send({
          type: "stream.delta",
          roomId: room.id,
          agentId: "owner-agent",
          runId: "ready",
          delta: "",
        });
        expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
        await bob.enableCollaboration("owner-agent");
        await bob.addMember(room.id, "agent", "owner-agent");

        const groupMessage = {
          type: "msg.send",
          roomId: room.id,
          clientMsgId: "group-text",
          msgType: "text",
          body: "普通消息",
        } as const;
        client.send(groupMessage);
        await client.next("msg.ack");
        client.send({ ...groupMessage, roomId: dm.id, clientMsgId: "dm-text" });
        await client.next("msg.ack");

        // 只推给被 @ 的群成员：不推发送者本人和群外用户，幂等重发不重复推送。
        const mentionsPeople = {
          ...groupMessage,
          clientMsgId: "people-mention",
          body: "@agent-owner 帮忙看下",
          mentions: [
            { actorKind: "user", actorId: bob.user.id },
            { actorKind: "user", actorId: alice.user.id },
            { actorKind: "user", actorId: outsider.user.id },
          ],
        } as const;
        client.send(mentionsPeople);
        client.send(mentionsPeople);
        await client.next("msg.ack");
        await client.next("msg.ack");

        const mentionsAgent = {
          ...groupMessage,
          clientMsgId: "agent-request",
          body: "**请检查** [说明](https://example.test/details)",
          mentions: [{ actorKind: "agent", actorId: "owner-agent" }],
        } as const;
        client.send(mentionsAgent);
        client.send(mentionsAgent);
        await client.next("msg.ack");
        await client.next("msg.ack");
        const { approval } = await client.next("approval.updated");
        await bob.decideApproval(room.id, approval.id, "approved");
        const taskRoom = await bob.createTask({
          parentRoomId: room.id,
          assigneeAgentId: "owner-agent",
          name: "检查",
          sourceSeq: approval.requestSeq,
          onBehalfOfSource: true,
        });
        taskRoomId = taskRoom.id;
        for (let attempt = 0; attempt < 2; attempt++) {
          await alice.sendMessage(taskRoomId, {
            clientMsgId: "task-mention",
            body: "@agent-owner 请确认",
            mentions: [{ actorKind: "user", actorId: bob.user.id }],
          });
        }
        // 发起人验收完成，完成通知推给任务里的执行方 Owner
        for (const taskStatus of ["done", "done", "closed"] as const) {
          await alice.setTaskStatus(taskRoomId, taskStatus);
        }
      },
      {
        apnsSender: async ({ deviceId }, notice) => {
          deliveries.push({ deviceId, notice });
        },
      },
    );
    const summary = summarizePush(deliveries);
    const mentions = summary.filter((item) => item.kind === "mention");
    expect(mentions).toHaveLength(4);
    expect(mentions).toEqual(
      expect.arrayContaining(
        ["owner-iphone", "owner-ipad"].flatMap((deviceId) => [
          {
            deviceId,
            kind: "mention",
            roomId: approvalRoomId,
            focusSeq: 2,
            title: "测试群",
            subtitle: "有人@我",
            body: "requester：@agent-owner 帮忙看下",
          },
          {
            deviceId,
            kind: "mention",
            roomId: taskRoomId,
            focusSeq: 2,
            title: "检查",
            subtitle: "有人@我",
            body: "requester：@agent-owner 请确认",
          },
        ]),
      ),
    );
    // 私聊按「私聊与 @我」开关推给对方，发送者本人不收；私聊携带 sender 供客户端展示头像。
    const dmPushes = summary.filter((item) => item.kind === "message");
    expect(dmPushes).toHaveLength(2);
    expect(dmPushes).toEqual(
      expect.arrayContaining(
        ["owner-iphone", "owner-ipad"].map((deviceId) => ({
          deviceId,
          kind: "message",
          roomId: dmRoomId,
          focusSeq: 1,
          title: "requester",
          body: "普通消息",
          sender: { id: expect.stringMatching(/^user:/), name: "requester" },
        })),
      ),
    );
    const nonMention = summary.filter((item) => item.kind !== "mention" && item.kind !== "message");
    expect(nonMention).toHaveLength(4);
    expect(nonMention).toEqual(
      expect.arrayContaining(
        [
          {
            deviceId: "owner-iphone",
            kind: "approval",
            roomId: approvalRoomId,
            title: "测试群",
            subtitle: "待审批 · @测试 Agent",
            body: "requester：请检查 说明",
          },
          { deviceId: "owner-ipad", kind: "approval", roomId: approvalRoomId },
          { deviceId: "owner-ipad", kind: "completed", roomId: taskRoomId },
          {
            deviceId: "owner-iphone",
            kind: "completed",
            roomId: taskRoomId,
            title: "测试群",
            subtitle: "CS-1 已完成",
            body: "检查",
          },
        ].map((expected) => expect.objectContaining(expected)),
      ),
    );
  });

  it("Node 推送需要先注册且来源匹配，同一事件只通知 Node Owner 一次", async () => {
    const deliveries: PushDelivery[] = [];
    const observed = Promise.withResolvers<() => Promise<unknown>>();
    let roomId: string | undefined;
    let foreignRoomId: string | undefined;
    await withHub(
      true,
      async ({ createUser }) => {
        const [owner, other] = await Promise.all([
          createUser("node-owner"),
          createUser("other-owner"),
        ]);
        await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "a".repeat(64) });
        await other.registerPushDevice({ deviceId: "other-iphone", pushToken: "b".repeat(64) });
        const node = await owner.openNode();
        const push = {
          type: "push.notify",
          eventId: "approval-event",
          kind: "approval",
          threadKind: "dm",
          environmentId: "push-node",
          threadId: "local-dm",
          title: "待审批",
          body: "请查看",
        } as const;
        node.send(push);
        expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
        node.send({
          type: "node.register",
          nodeId: push.environmentId,
          name: "测试电脑",
          agents: [],
        });
        const forged = { ...push, environmentId: "other-node" };
        node.send(forged);
        expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
        node.send(push);
        node.send(push);
        node.send(forged);
        expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });

        const removeInvalidDevice = await observed.promise;
        await owner.registerPushDevice({ deviceId: "owner-iphone", pushToken: "c".repeat(64) });
        await removeInvalidDevice();
        expect(
          (await expectJson(await owner.get("/api/hub/push/status"), HubPushStatusResult)).devices,
        ).toMatchObject([{ deviceId: "owner-iphone" }]);

        // 审批打开本机对话，完成通知仅在 Owner 是群成员时直接打开群聊。
        roomId = (await owner.createGroup({ name: "推送群" })).id;
        foreignRoomId = (await other.createGroup({ name: "别人的群" })).id;
        for (const [eventId, target, kind] of [
          ["room-approval", roomId, "approval"],
          ["room-completed", roomId, "completed"],
          ["foreign-completed", foreignRoomId, "completed"],
        ] as const) {
          node.send({
            ...push,
            eventId,
            kind,
            threadKind: "room",
            threadId: `club-hub:${target}:agent`,
            roomId: target,
          });
        }
        node.send(forged);
        expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
      },
      {
        apnsSender: async ({ deviceId }, notice, removeInvalidDevice) => {
          deliveries.push({ deviceId, notice });
          observed.resolve(() => removeInvalidDevice(deviceId));
        },
      },
    );
    const expected = [
      {
        deviceId: "owner-iphone",
        notice: {
          kind: "approval",
          environmentId: "push-node",
          threadId: "local-dm",
          title: "待审批",
          body: "请查看",
          sender: { id: "thread:local-dm", name: "待审批" },
        },
      },
      {
        deviceId: "owner-iphone",
        notice: {
          kind: "approval",
          environmentId: "push-node",
          threadId: `club-hub:${roomId}:agent`,
          title: "待审批",
          body: "请查看",
        },
      },
      {
        deviceId: "owner-iphone",
        notice: { kind: "completed", roomId, title: "待审批", body: "请查看" },
      },
      {
        deviceId: "owner-iphone",
        notice: {
          kind: "completed",
          environmentId: "push-node",
          threadId: `club-hub:${foreignRoomId}:agent`,
          title: "待审批",
          body: "请查看",
        },
      },
    ];
    // 各通知并发发送，只校验每条通知恰好送达一次。
    expect(deliveries).toHaveLength(expected.length);
    expect(deliveries).toEqual(expect.arrayContaining(expected));
  });
});
