import { HubCustodyResult } from "@t3tools/contracts";
import { ConstraintError, SqlError, UniqueViolation, UnknownError } from "effect/sql/SqlError";
import { describe, expect, it } from "vite-plus/test";

import { buildInternalErrorLog, describeInternalError, transportError } from "./http.ts";
import { expectJson, type UserHandle, withHub } from "./server.testFixture.ts";

const registerBreakerNode = (owner: UserHandle, port?: number) =>
  owner.registerNode({
    nodeId: "breaker-node",
    name: "熔断测试机器",
    relayCapabilities: { binary: false },
    outreachCapability: { runtimes: ["codex"] },
    agents: [{ id: "party", name: "Party" }],
    ...(port === undefined ? {} : { port }),
  });

describe("Hub 500 结构化脱敏诊断日志", () => {
  it("从 SqlError 提取 PG 结构性字段并严禁泄露 detail/message/绑定值", () => {
    const pgCause = Object.assign(
      new Error("new row violates check constraint with secret_body='私密正文' token=tok_secret"),
      {
        code: "23514",
        severity: "ERROR",
        severityUnlocalized: "ERROR",
        schema: "club3",
        table: "hub_outreaches",
        column: "end_reason",
        dataType: "text",
        constraint: "hub_outreaches_end_reason_check",
        routine: "ExecConstraints",
        detail: "Failing row contains (secret_body='私密正文', token=tok_secret).",
        hint: "Check parameter value tok_secret",
      },
    );
    const error = new SqlError({
      reason: new ConstraintError({
        cause: pgCause,
        message: "PgConnection: Query failed",
        operation: "query",
      }),
    });

    const diagnostics = describeInternalError(error);
    expect(diagnostics).toEqual({
      reason: "ConstraintError",
      sqlOperation: "query",
      sqlMessage: "PgConnection: Query failed",
      sqlState: "23514",
      pgSeverity: "ERROR",
      pgSchema: "club3",
      pgTable: "hub_outreaches",
      pgColumn: "end_reason",
      pgDataType: "text",
      pgConstraint: "hub_outreaches_end_reason_check",
      pgRoutine: "ExecConstraints",
    });
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("私密正文");
    expect(serialized).not.toContain("tok_secret");
  });

  it("UniqueViolation 缺少 cause.constraint 时回退到 reason.constraint", () => {
    const error = new SqlError({
      reason: new UniqueViolation({
        cause: new Error("duplicate key value violates unique constraint"),
        constraint: "hub_outreaches_room_open",
        operation: "query",
      }),
    });

    const diagnostics = describeInternalError(error);
    expect(diagnostics.reason).toBe("UniqueViolation");
    expect(diagnostics.pgConstraint).toBe("hub_outreaches_room_open");
  });

  it("普通 Error 仅记录 name 与首帧脱敏栈位，跳过含正文/凭据的第 0 行 message", () => {
    const error = new TypeError("cannot read property of '用户私密消息 token=Bearer_abc'");
    error.stack = [
      "TypeError: cannot read property of '用户私密消息 token=Bearer_abc'",
      "    at commitAgentReply (file:///app/outreach.ts:1209:42?token=secret_query#frag)",
      "    at writeMessage (/app/store.ts:4553:18)",
    ].join("\n");

    const diagnostics = describeInternalError(error);
    expect(diagnostics).toEqual({
      reason: "TypeError",
      stackTop: "commitAgentReply (file:///app/outreach.ts:1209:42)",
    });
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("用户私密消息");
    expect(serialized).not.toContain("Bearer_abc");
    expect(serialized).not.toContain("secret_query");
  });

  it("SqlError 底层为无 SQLSTATE 驱动层报错（如 CodecError/行解码失败）时记录 operation/sqlMessage/causeName/脱敏短信息", () => {
    const codecCause = Object.assign(new Error("Invalid UTF-8 in text value"), {
      name: "CodecError",
    });
    codecCause.stack = [
      "CodecError: Invalid UTF-8 in text value",
      "    at decodeUtf8 (/app/node_modules/@effect/sql-pg/dist/PgTypes.js:210:12)",
    ].join("\n");
    const decodeError = new SqlError({
      reason: new UnknownError({
        cause: codecCause,
        message: "PgConnection: Failed to decode row",
        operation: "query",
      }),
    });

    expect(describeInternalError(decodeError)).toEqual({
      reason: "UnknownError",
      sqlOperation: "query",
      sqlMessage: "PgConnection: Failed to decode row",
      causeName: "CodecError",
      causeMessage: "Invalid UTF-8 in text value",
      stackTop: "decodeUtf8 (/app/node_modules/@effect/sql-pg/dist/PgTypes.js:210:12)",
    });

    // 若驱动错误文案中意外带入引号字面量或凭据，必须自动脱敏。
    const leakyCause = new RangeError("Failed encoding '私密消息正文' token=secret_tok_999");
    leakyCause.stack = [
      "RangeError: Failed encoding '私密消息正文' token=secret_tok_999",
      "    at encodeParameter (/app/pg.ts:88:12)",
    ].join("\n");
    const leakyError = new SqlError({
      reason: new UnknownError({
        cause: leakyCause,
        message: "PgConnection: Failed to encode query",
        operation: "query",
      }),
    });
    const diagnostics = describeInternalError(leakyError);
    expect(diagnostics).toEqual({
      reason: "UnknownError",
      sqlOperation: "query",
      sqlMessage: "PgConnection: Failed to encode query",
      causeName: "RangeError",
      causeMessage: "Failed encoding '[redacted]' token=[redacted]",
      stackTop: "encodeParameter (/app/pg.ts:88:12)",
    });
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("私密消息正文");
    expect(serialized).not.toContain("secret_tok_999");
  });

  it("buildInternalErrorLog 与 transportError 500 透传帧上下文且返回通用内部错误", () => {
    const error = new TypeError("secret_user_text");
    const context = {
      frameType: "msg.commit",
      nodeId: "node-1",
      roomId: "room-1",
      agentId: "agent-1",
      dispatchId: "dispatch-1",
    };
    const logFields = buildInternalErrorLog(error, context);
    expect(logFields).toMatchObject({
      reason: "TypeError",
      frameType: "msg.commit",
      nodeId: "node-1",
      roomId: "room-1",
      agentId: "agent-1",
      dispatchId: "dispatch-1",
    });
    expect(JSON.stringify(logFields)).not.toContain("secret_user_text");

    const result = transportError(error, context);
    expect(result).toEqual({ status: 500, code: "internal", message: "服务处理请求失败" });
  });
});

describe("Hub 派发 msg.commit 跨实例 500 熔断止血", () => {
  const installBoomTrigger = async (query: (sql: string) => Promise<string>) => {
    await query(`
      CREATE OR REPLACE FUNCTION hub_test_boom_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.sender_kind = 'agent' AND NEW.client_msg_id LIKE 'boom-%' THEN
          RAISE EXCEPTION 'sensitive_msg_text=SECRET_BODY'
            USING ERRCODE = '23514',
                  TABLE = 'hub_messages',
                  COLUMN = 'body',
                  CONSTRAINT = 'hub_test_boom_chk';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER hub_test_boom_commit
        BEFORE INSERT ON hub_messages
        FOR EACH ROW EXECUTE FUNCTION hub_test_boom_commit();
    `);
  };

  it("双实例下同一 dispatchId 连续 3 次 500 独立持久化计数并熔断为 failed，重连不再重放", () =>
    withHub(
      true,
      async ({ createUser, query, startPeer }) => {
        const peerHub = await startPeer();
        const owner = await createUser("owner-breaker", "吴桐");
        const colleague = await createUser("peer-breaker", "李小雨");
        await installBoomTrigger(query);

        const dmRoom = await owner.createDm(colleague.user.id);
        let node = await registerBreakerNode(owner);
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
          clientMsgId: "peer-1",
          body: { text: "周四能提测吗？" },
        });
        const firstDispatch = await node.nextOf("input.dispatch");
        const dispatchId = firstDispatch.dispatchId;

        // 第 1 次在实例 A 抛 500：消息回滚，失败计数独立提交为 1 且保持可重试，同时不断开 Node WS。
        node.send({
          type: "msg.commit",
          agentId: "party",
          dispatchId,
          roomId: dmRoom.id,
          clientMsgId: "boom-1",
          msgType: "text",
          body: { text: "不应落库" },
        });
        const err1 = await node.nextOf("error");
        expect(err1.code).toBe("internal");
        expect(
          await query(
            `SELECT status || ':' || commit_error_count FROM hub_node_dispatches WHERE id = '${dispatchId}'`,
          ),
        ).toBe("sent:1");
        expect(
          await query(
            `SELECT count(*) FROM hub_messages WHERE room_id = '${dmRoom.id}' AND sender_kind = 'agent'`,
          ),
        ).toBe("0");
        await node.close();

        // 第 2 次重连到实例 B（跨实例）：仍重放同一派发，再次 500 后计数累加为 2。
        node = await registerBreakerNode(owner, peerHub.port);
        const replay2 = await node.nextOf("input.dispatch");
        expect(replay2.dispatchId).toBe(dispatchId);
        node.send({
          type: "msg.commit",
          agentId: "party",
          dispatchId,
          roomId: dmRoom.id,
          clientMsgId: "boom-2",
          msgType: "text",
          body: { text: "不应落库 2" },
        });
        const err2 = await node.nextOf("error");
        expect(err2.code).toBe("internal");
        expect(
          await query(
            `SELECT status || ':' || commit_error_count FROM hub_node_dispatches WHERE id = '${dispatchId}'`,
          ),
        ).toBe("sent:2");
        await node.close();

        // 第 3 次重连回实例 A：再次 500 达到上限（3），独立提交标记为 failed 熔断。
        node = await registerBreakerNode(owner);
        const replay3 = await node.nextOf("input.dispatch");
        expect(replay3.dispatchId).toBe(dispatchId);
        node.send({
          type: "msg.commit",
          agentId: "party",
          dispatchId,
          roomId: dmRoom.id,
          clientMsgId: "boom-3",
          msgType: "text",
          body: { text: "不应落库 3" },
        });
        const err3 = await node.nextOf("error");
        expect(err3.code).toBe("internal");
        expect(
          await query(
            `SELECT status || ':' || commit_error_count FROM hub_node_dispatches WHERE id = '${dispatchId}'`,
          ),
        ).toBe("failed:3");
        await node.close();

        // 再次重连到实例 B：已熔断的派发绝不再重放（发一条非法帧作为栅栏确认队列无 input.dispatch）。
        node = await registerBreakerNode(owner, peerHub.port);
        node.send({
          type: "stream.delta",
          roomId: "fence-room",
          agentId: "party",
          runId: "fence",
          delta: "",
        });
        const fence = await node.next();
        expect(fence).toMatchObject({ type: "error", code: "forbidden" });
        expect(node.frames.some((frame) => frame.type === "input.dispatch")).toBe(false);
      },
      { peer: { host: "127.0.0.1", token: "breaker-peer-token" } },
    ));

  it("瞬时故障（1~2 次 500）后重连仍可正常重放并成功提交", () =>
    withHub(true, async ({ createUser, query }) => {
      const owner = await createUser("owner-transient", "吴桐");
      const colleague = await createUser("peer-transient", "陈晨");
      await installBoomTrigger(query);

      const dmRoom = await owner.createDm(colleague.user.id);
      let node = await registerBreakerNode(owner);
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
        clientMsgId: "peer-transient-1",
        body: { text: "麻烦看下部署状态" },
      });
      const firstDispatch = await node.nextOf("input.dispatch");
      const dispatchId = firstDispatch.dispatchId;

      for (const attempt of [1, 2]) {
        node.send({
          type: "msg.commit",
          agentId: "party",
          dispatchId,
          roomId: dmRoom.id,
          clientMsgId: `boom-${attempt}`,
          msgType: "text",
          body: { text: `瞬时失败 ${attempt}` },
        });
        expect((await node.nextOf("error")).code).toBe("internal");
        await node.close();
        node = await registerBreakerNode(owner);
        const replayed = await node.nextOf("input.dispatch");
        expect(replayed.dispatchId).toBe(dispatchId);
      }

      // 第 3 次恢复正常提交：不再触发 500，成功写入并收到 msg.ack。
      node.send({
        type: "msg.commit",
        agentId: "party",
        dispatchId,
        roomId: dmRoom.id,
        clientMsgId: "ok-recovered",
        msgType: "text",
        body: { text: "吴桐在开会，已记下部署状态询问。" },
        requestAck: true,
      });
      await node.nextOf("msg.ack", (frame) => frame.clientMsgId === "ok-recovered");
      expect(
        await query(
          `SELECT status || ':' || commit_error_count FROM hub_node_dispatches WHERE id = '${dispatchId}'`,
        ),
      ).toBe("done:2");
    }));

  it("单帧业务 500（msg.commit / reaction.toggle）不踢断 Node WS，同机其他正常房间持续可用", () =>
    withHub(true, async ({ createUser, query }) => {
      const owner = await createUser("owner-isolation", "吴桐");
      const colleague = await createUser("peer-isolation", "林溪");
      await installBoomTrigger(query);
      await query(`
        CREATE OR REPLACE FUNCTION hub_test_boom_reaction() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.emoji = '💥' THEN
            RAISE EXCEPTION 'boom_reaction';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER hub_test_boom_reaction
          BEFORE INSERT ON hub_message_reactions
          FOR EACH ROW EXECUTE FUNCTION hub_test_boom_reaction();
      `);

      const node = await registerBreakerNode(owner);
      const roomA = await owner.createDm(colleague.user.id);
      const roomB = await owner.createGroup({
        name: "同机正常群",
        members: [{ actorKind: "agent", actorId: "party" }],
      });
      const seedB = await owner.sendMessage(roomB.id, {
        clientMsgId: "room-b-seed",
        body: { text: "正常房间消息" },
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
      await colleague.sendMessage(roomA.id, {
        clientMsgId: "room-a-trigger",
        body: { text: "房间 A 触发消息" },
      });
      const dispatchA = await node.nextOf("input.dispatch");

      // 1) 房间 A 的 msg.commit 触发 500：收到 error 帧且记录计数，但整条 Node WS 保持存活。
      node.send({
        type: "msg.commit",
        agentId: "party",
        dispatchId: dispatchA.dispatchId,
        roomId: roomA.id,
        clientMsgId: "boom-room-a-1",
        msgType: "text",
        body: { text: "房间 A 失败提交" },
      });
      const commitErr = await node.nextOf("error");
      expect(commitErr).toMatchObject({
        type: "error",
        code: "internal",
        roomId: roomA.id,
        agentId: "party",
      });
      expect(
        await query(
          `SELECT status || ':' || commit_error_count FROM hub_node_dispatches WHERE id = '${dispatchA.dispatchId}'`,
        ),
      ).toBe("sent:1");

      // 不重连，立即在同一 WS 上向房间 B 提交消息并收到 msg.ack。
      node.send({
        type: "msg.commit",
        agentId: "party",
        roomId: roomB.id,
        clientMsgId: "room-b-after-commit-500",
        msgType: "text",
        body: { text: "同机房间 B 不受房间 A 500 影响" },
        requestAck: true,
      });
      await node.nextOf("msg.ack", (frame) => frame.clientMsgId === "room-b-after-commit-500");

      // 2) reaction.toggle 触发 500：同样只回 error，不踢断整条 Node WS。
      node.send({
        type: "reaction.toggle",
        agentId: "party",
        roomId: roomB.id,
        messageSeq: seedB.message.seq,
        emoji: "💥",
        active: true,
      });
      const reactionErr = await node.nextOf("error");
      expect(reactionErr).toMatchObject({
        type: "error",
        code: "internal",
        roomId: roomB.id,
        agentId: "party",
      });

      // 不重连，房间 B 仍可在同一 WS 上继续正常提交。
      node.send({
        type: "msg.commit",
        agentId: "party",
        roomId: roomB.id,
        clientMsgId: "room-b-after-reaction-500",
        msgType: "text",
        body: { text: "reaction 500 后房间 B 依然可用" },
        requestAck: true,
      });
      await node.nextOf("msg.ack", (frame) => frame.clientMsgId === "room-b-after-reaction-500");

      expect(
        await query(
          `SELECT count(*) FROM hub_messages WHERE room_id = '${roomB.id}' AND sender_kind = 'agent'`,
        ),
      ).toBe("2");
    }));

  it("连接级致命 500（node.register 失败）仍主动断开 Node WS", () =>
    withHub(true, async ({ createUser, query }) => {
      const owner = await createUser("owner-fatal-register", "吴桐");
      await query(`
        CREATE OR REPLACE FUNCTION hub_test_boom_register() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.id = 'fatal-register-node' THEN
            RAISE EXCEPTION 'boom_register';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER hub_test_boom_register
          BEFORE INSERT OR UPDATE ON hub_nodes
          FOR EACH ROW EXECUTE FUNCTION hub_test_boom_register();
      `);

      const node = await owner.openNode();
      node.send({
        type: "node.register",
        nodeId: "fatal-register-node",
        name: "熔断测试机器",
        relayCapabilities: { binary: false },
        outreachCapability: { runtimes: ["codex"] },
        agents: [
          { id: "party", name: "Party", description: "", avatarUrl: null, mentionable: false },
        ],
      });
      const err = await node.next();
      expect(err).toMatchObject({ type: "error", code: "internal" });
      await node.closed();
    }));
});
