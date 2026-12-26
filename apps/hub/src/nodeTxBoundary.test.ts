import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { HubCustodyResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";

import type { PushNotice } from "./apns.ts";
import { HubBroker } from "./broker.ts";
import { expectJson, withHub, withTimeout } from "./server.testFixture.ts";
import * as HubStore from "./store.ts";

describe("Hub Node 写路径事务边界与提交后旁路隔离", () => {
  it("WS msg.commit 路径下 mentionPushes 发生 SQL 失败不毒化/回滚已提交消息，且不断开 WS", () =>
    withHub(true, async ({ createUser, query }) => {
      const owner = await createUser("owner-mention-err", "吴桐");
      const colleague = await createUser("peer-mention-err", "林溪");
      const dmRoom = await owner.createDm(colleague.user.id);
      const node = await owner.registerNode({
        nodeId: "mention-err-node",
        name: "推送异常隔离机",
        relayCapabilities: { binary: false },
        outreachCapability: { runtimes: ["codex"] },
        agents: [{ id: "party", name: "Party", mentionable: false }],
      });
      await expectJson(
        await owner.request("/api/hub/custody", {
          agentId: "party",
          greeting: "开会中",
          durationMinutes: 60,
          graceSeconds: 0,
        }),
        HubCustodyResult,
      );
      await colleague.sendMessage(dmRoom.id, {
        clientMsgId: "peer-msg-1",
        body: { text: "周四下午有空评审吗？" },
      });
      const dispatch = await node.nextOf("input.dispatch");

      // 托管值守 commit 的写库事务不查 hub_effective_room_members，仅事务提交后的 mentionPushes 会查询该视图。
      // 若 mentionPushes 仍在 withNodeConnection 外层事务内执行，这里触发的 22012 被 Effect.catch 吞掉后会毒化 PG 事务导致 COMMIT 报 500 并回滚消息。
      const originalViewSql = await query(
        `SELECT pg_get_viewdef('hub_effective_room_members'::regclass, true)`,
      );
      await query(`
        CREATE OR REPLACE VIEW hub_effective_room_members AS
        SELECT (1 / 0)::text AS room_id, ''::text AS actor_kind, ''::text AS actor_id,
          now() AS joined_at, 0::bigint AS last_read_seq,
          pg_current_xact_id() AS meta_xid, pg_current_xact_id() AS read_xid, 0::bigint AS visible_from_seq
      `);
      try {
        node.send({
          type: "msg.commit",
          agentId: "party",
          dispatchId: dispatch.dispatchId,
          roomId: dmRoom.id,
          clientMsgId: "custody-reply-survived",
          msgType: "text",
          body: { text: "已记录，开完会立刻同步。" },
          requestAck: true,
        });
        const ack = await node.nextOf("msg.ack");
        expect(ack).toEqual({
          type: "msg.ack",
          roomId: dmRoom.id,
          agentId: "party",
          clientMsgId: "custody-reply-survived",
        });

        expect(
          await query(
            `SELECT count(*) FROM hub_messages WHERE room_id = '${dmRoom.id}' AND client_msg_id = 'custody-reply-survived'`,
          ),
        ).toBe("1");
        expect(
          await query(`SELECT status FROM hub_node_dispatches WHERE id = '${dispatch.dispatchId}'`),
        ).toBe("done");
      } finally {
        await query(`CREATE OR REPLACE VIEW hub_effective_room_members AS ${originalViewSql}`);
      }
    }));

  it("WS 路径下提交后广播失败（reaction.updated / approval.updated）不回滚已提交消息与表情", () =>
    withHub(true, async ({ databaseUrl, createUser, query }) => {
      const owner = await createUser("owner-broadcast-err", "吴桐");
      const peer = await createUser("peer-broadcast-err", "陈晨");
      const node = await owner.registerNode({
        nodeId: "broadcast-err-node",
        name: "广播异常隔离机",
        relayCapabilities: { binary: false },
        agents: [{ id: "main", name: "Main", mentionable: true }],
      });
      const peerNode = await peer.registerNode({
        nodeId: "peer-broadcast-node",
        name: "协作机",
        relayCapabilities: { binary: false },
        agents: [{ id: "helper", name: "Helper", mentionable: true }],
      });
      await peer.enableCollaboration("helper");

      const group = await owner.createGroup({
        name: "广播故障隔离群",
        members: [
          { actorKind: "user", actorId: peer.user.id },
          { actorKind: "agent", actorId: "main" },
        ],
      });
      await peer.addMember(group.id, "agent", "helper");
      const task = await owner.createTask({
        parentRoomId: group.id,
        name: "广播故障测试任务",
        assigneeAgentId: "main",
        body: "检查广播失败隔离",
      });
      const connectionId = await query(
        `SELECT connection_id FROM hub_nodes WHERE id = 'broadcast-err-node'`,
      );
      expect(connectionId).not.toBe("");

      // 使用共用真实 PG 的独立 store + 触发真实 pg_notify SqlError 的 streamFanout，精确模拟提交后 publishRoom 失败。
      const pgLayer = Layer.merge(
        PgClient.layer({
          url: Redacted.make(databaseUrl),
          maxConnections: 4,
          transformResultNames: (name) =>
            name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
          transformJson: false,
        }),
        NodeServices.layer,
      );
      try {
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- withHub manages the real PostgreSQL instance for this integration test.
        await Effect.runPromise(
          Effect.gen(function* () {
            // 返回超长 payload 触发真实 PostgreSQL pg_notify SqlError（payload string too long），
            // 验证提交后广播在 PG 层报错时不会毒化或回滚已提交的 reaction / msg.commit / finishTask。
            const failingStore = yield* HubStore.make(new HubBroker(), {
              encode: () => [{ type: "fanout", index: 0, last: true, payload: "x".repeat(9000) }],
            });

            // 1) toggleReaction 提交后广播失败：不抛出，表情仍已落库。
            const reaction = yield* failingStore.toggleReaction(
              { roomId: task.id, messageSeq: 1, emoji: "👍", active: true },
              { actorKind: "agent", actorId: "main" },
              "broadcast-err-node",
              undefined,
              connectionId,
            );
            expect(reaction.active).toBe(true);

            // 2) commitNodeMessage（含跨 Owner agentRelay 产生 approval.updated 广播 + finishTask 产生 room.updated 广播）：
            // 广播失败只记日志，不回滚已提交消息、审批记录与任务状态。
            yield* failingStore.commitNodeMessage({
              nodeId: "broadcast-err-node",
              connectionId,
              ownerUserId: owner.user.id,
              commit: {
                type: "msg.commit",
                agentId: "main",
                roomId: task.id,
                clientMsgId: "commit-broadcast-fail",
                msgType: "text",
                body: { text: "请 @Helper 协助并收尾" },
                mentions: [{ actorKind: "agent", actorId: "helper" }],
                agentRelay: true,
              },
              finishTask: "done",
            });
          }).pipe(Effect.provide(pgLayer)),
        );
        expect(
          await query(
            `SELECT count(*) FROM hub_message_reactions WHERE room_id = '${task.id}' AND message_seq = 1 AND actor_id = 'main' AND emoji = '👍'`,
          ),
        ).toBe("1");
        expect(
          await query(
            `SELECT count(*) FROM hub_messages WHERE room_id = '${task.id}' AND client_msg_id = 'commit-broadcast-fail'`,
          ),
        ).toBe("1");
        expect(await query(`SELECT task_status FROM hub_rooms WHERE id = '${task.id}'`)).toBe(
          "done",
        );
      } finally {
        await node.close();
        await peerNode.close();
      }
    }));

  it("push.notify 严格仅在事务 COMMIT 之后发出：finishTask 回滚时零幽灵推送，提交后推送当下外部连接已可见落库行", async () => {
    const receivedPushes: Array<{
      readonly deviceId: string;
      readonly notice: PushNotice;
      readonly visibleMessageCount: string;
      readonly visibleTaskStatus: string;
    }> = [];
    let queryDb: ((sql: string) => Promise<string>) | undefined;
    let watchedTaskRoomId = "";
    const committedPushReady = Promise.withResolvers<void>();

    await withHub(
      true,
      async ({ createUser, query }) => {
        queryDb = query;
        const alice = await createUser("alice-push-tx", "Alice");
        const bob = await createUser("bob-push-tx", "Bob");
        await alice.registerPushDevice({ deviceId: "alice-ios", pushToken: "a".repeat(64) });
        await bob.registerPushDevice({ deviceId: "bob-ios", pushToken: "b".repeat(64) });

        const node = await alice.registerNode({
          nodeId: "push-tx-node",
          name: "推送时序测试机",
          relayCapabilities: { binary: false },
          agents: [{ id: "alice-main", name: "Alice Main", mentionable: false }],
        });
        const group = await alice.createGroup({
          name: "推送时序群",
          members: [
            { actorKind: "user", actorId: bob.user.id },
            { actorKind: "agent", actorId: "alice-main" },
          ],
        });
        const task = await alice.createTask({
          parentRoomId: group.id,
          name: "原子推送校验任务",
          assigneeAgentId: "alice-main",
          body: "请完成任务",
        });
        watchedTaskRoomId = task.id;
        await node.nextOf("input.dispatch");

        // 触发器让 finishTask 更新 hub_rooms.task_status = 'done' 时回滚整个事务。
        // 旧实现中 writeMessage 成功后会先 push.notify(@Bob)，随后 setTaskStatus 报错回滚，导致 Bob 收到幽灵推送。
        await query(`
          CREATE OR REPLACE FUNCTION hub_test_boom_finish_task() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.id = '${task.id}' AND NEW.task_status = 'done' THEN
              RAISE EXCEPTION 'boom_finish_task';
            END IF;
            RETURN NEW;
          END;
          $$;
          CREATE TRIGGER hub_test_boom_finish_task
            BEFORE UPDATE ON hub_rooms
            FOR EACH ROW EXECUTE FUNCTION hub_test_boom_finish_task();
        `);

        node.send({
          type: "msg.commit",
          agentId: "alice-main",
          roomId: task.id,
          clientMsgId: "rolled-back-finish",
          msgType: "text",
          body: { text: "@Bob 这条回复将因 finishTask 失败而回滚" },
          mentions: [{ actorKind: "user", actorId: bob.user.id }],
          finishTask: "done",
          requestAck: true,
        });
        const err = await node.nextOf("error");
        expect(err).toMatchObject({
          type: "error",
          code: "internal",
          roomId: task.id,
          requestId: "rolled-back-finish",
        });

        expect(
          await query(
            `SELECT count(*) FROM hub_messages WHERE room_id = '${task.id}' AND client_msg_id = 'rolled-back-finish'`,
          ),
        ).toBe("0");
        expect(await query(`SELECT task_status FROM hub_rooms WHERE id = '${task.id}'`)).toBe(
          "open",
        );
        expect(receivedPushes).toHaveLength(0);

        // 移除故障触发器后在同一 WS 上重试：提交成功，且 apnsSender 被触发时外部连接已能读到已提交消息与 done 状态。
        await query(`DROP TRIGGER hub_test_boom_finish_task ON hub_rooms`);
        node.send({
          type: "msg.commit",
          agentId: "alice-main",
          roomId: task.id,
          clientMsgId: "committed-finish",
          msgType: "text",
          body: { text: "@Bob 已完成任务" },
          mentions: [{ actorKind: "user", actorId: bob.user.id }],
          finishTask: "done",
          requestAck: true,
        });
        await node.nextOf("msg.ack");
        await withTimeout(committedPushReady.promise, 3000, "等待提交后推送超时");

        expect(receivedPushes.length).toBeGreaterThanOrEqual(2);
        for (const push of receivedPushes) {
          expect(push.visibleMessageCount).toBe("1");
          expect(push.visibleTaskStatus).toBe("done");
          expect(push.notice.body).not.toContain("回滚");
        }
        expect(
          receivedPushes.some((p) => p.deviceId === "bob-ios" && p.notice.kind === "mention"),
        ).toBe(true);
        expect(
          receivedPushes.some((p) => p.deviceId === "alice-ios" && p.notice.kind === "completed"),
        ).toBe(true);
      },
      {
        apnsSender: async ({ deviceId }, notice) => {
          const visibleMessageCount = queryDb
            ? await queryDb(
                `SELECT count(*) FROM hub_messages WHERE room_id = '${watchedTaskRoomId}' AND client_msg_id = 'committed-finish'`,
              )
            : "0";
          const visibleTaskStatus = queryDb
            ? await queryDb(`SELECT task_status FROM hub_rooms WHERE id = '${watchedTaskRoomId}'`)
            : "";
          receivedPushes.push({ deviceId, notice, visibleMessageCount, visibleTaskStatus });
          if (
            receivedPushes.some((p) => p.deviceId === "bob-ios" && p.notice.kind === "mention") &&
            receivedPushes.some((p) => p.deviceId === "alice-ios" && p.notice.kind === "completed")
          ) {
            committedPushReady.resolve();
          }
        },
      },
    );
  });

  it("被替换的旧连接原子拒绝 msg.commit + finishTask、reaction.toggle、dispatch.failed 与 push.notify，不落库不发推送", async () => {
    const pushes: Array<{ readonly deviceId: string; readonly notice: PushNotice }> = [];
    await withHub(
      true,
      async ({ createUser, query }) => {
        const alice = await createUser("alice-superseded", "Alice");
        const bob = await createUser("bob-superseded", "Bob");
        await alice.registerPushDevice({
          deviceId: "alice-superseded-ios",
          pushToken: "c".repeat(64),
        });
        await bob.registerPushDevice({
          deviceId: "bob-superseded-ios",
          pushToken: "d".repeat(64),
        });

        const oldNode = await alice.registerNode({
          nodeId: "superseded-node",
          name: "旧连接机器",
          relayCapabilities: { binary: false },
          agents: [{ id: "alice-main", name: "Alice Main", mentionable: false }],
        });
        const group = await alice.createGroup({
          name: "旧连接隔离群",
          members: [
            { actorKind: "user", actorId: bob.user.id },
            { actorKind: "agent", actorId: "alice-main" },
          ],
        });
        const task = await alice.createTask({
          parentRoomId: group.id,
          name: "旧连接不可写任务",
          assigneeAgentId: "alice-main",
          body: "验证旧连接原子拒绝",
        });
        const dispatch = await oldNode.nextOf("input.dispatch");

        // 模拟多实例场景下另一台 Hub 实例已接管该 Node（hub_nodes.connection_id 已切换），
        // 旧实例尚未断开旧 WS 的竞态窗口。
        await query(
          `UPDATE hub_nodes SET connection_id = 'replaced-by-peer-instance' WHERE id = 'superseded-node'`,
        );

        // 1) msg.commit + finishTask 必须整体拒绝。
        oldNode.send({
          type: "msg.commit",
          agentId: "alice-main",
          dispatchId: dispatch.dispatchId,
          roomId: task.id,
          clientMsgId: "stale-commit-finish",
          msgType: "text",
          body: { text: "@Bob 旧连接不应写入" },
          mentions: [{ actorKind: "user", actorId: bob.user.id }],
          finishTask: "done",
          requestAck: true,
        });
        expect(await oldNode.nextOf("error")).toMatchObject({
          type: "error",
          code: "forbidden",
          roomId: task.id,
          requestId: "stale-commit-finish",
        });

        // 2) reaction.toggle 必须拒绝。
        oldNode.send({
          type: "reaction.toggle",
          agentId: "alice-main",
          roomId: task.id,
          messageSeq: 1,
          emoji: "👍",
          active: true,
        });
        expect(await oldNode.nextOf("error")).toMatchObject({
          type: "error",
          code: "forbidden",
          roomId: task.id,
        });

        // 3) dispatch.failed 必须拒绝。
        oldNode.send({
          type: "dispatch.failed",
          dispatchId: dispatch.dispatchId,
          agentId: "alice-main",
          roomId: task.id,
          message: "旧连接不应改写派发状态",
        });
        expect(await oldNode.nextOf("error")).toMatchObject({
          type: "error",
          code: "forbidden",
          roomId: task.id,
        });

        // 4) push.notify 必须拒绝且不触发推送。
        oldNode.send({
          type: "push.notify",
          eventId: "stale-push-evt",
          kind: "completed",
          threadKind: "room",
          environmentId: "superseded-node",
          threadId: "thread-stale",
          roomId: task.id,
          title: "旧连接推送",
          body: "不应送达",
        });
        expect(await oldNode.nextOf("error")).toMatchObject({
          type: "error",
          code: "forbidden",
          roomId: task.id,
        });

        expect(
          await query(
            `SELECT count(*) FROM hub_messages WHERE room_id = '${task.id}' AND client_msg_id = 'stale-commit-finish'`,
          ),
        ).toBe("0");
        expect(await query(`SELECT task_status FROM hub_rooms WHERE id = '${task.id}'`)).toBe(
          "open",
        );
        expect(
          await query(
            `SELECT count(*) FROM hub_message_reactions WHERE room_id = '${task.id}' AND emoji = '👍'`,
          ),
        ).toBe("0");
        expect(
          await query(`SELECT status FROM hub_node_dispatches WHERE id = '${dispatch.dispatchId}'`),
        ).toBe("sent");
      },
      {
        apnsSender: async ({ deviceId }, notice) => {
          pushes.push({ deviceId, notice });
        },
      },
    );
    // withHub 关闭时会 await nodes.awaitIdle() 与 pendingPushes，此时可确定性地验证零推送。
    expect(pushes).toHaveLength(0);
  });
});
