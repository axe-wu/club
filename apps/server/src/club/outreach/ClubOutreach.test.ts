import { describe, expect, it } from "@effect/vitest";

import { type HubMessage, type HubOutreach, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcessSpawner } from "effect/process";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  ClubOutreach,
  layer,
  outreachReportText,
  outreachTaskClub,
  sanitizeAttachmentFileName,
} from "./ClubOutreach.ts";

const msg = (
  seq: number,
  senderKind: "agent" | "user",
  senderId: string,
  text: string,
): HubMessage => ({
  id: `m-${seq}`,
  roomId: "room-1",
  seq,
  clientMsgId: null,
  senderKind,
  senderId,
  msgType: "text",
  body: { text },
  replyToSeq: null,
  mentions: [],
  createdAt: `2026-12-08T09:5${seq}:00.000Z`,
});

describe("outreach report", () => {
  const outreach = {
    state: "done",
    endReason: "goal",
    goal: "约周五评审",
    summary: "对方确认周五三点可以",
    flagged: null,
    usedTurns: 2,
    maxTurns: 15,
  } as const;

  it("wakes the DM agent with the Hub conclusion, transcript and untrusted framing", () => {
    const text = outreachReportText({
      outreach: { ...outreach, agentId: "kobe", targetUserId: "u-wx" },
      targetName: "吴桐",
      messages: [
        msg(1, "agent", "kobe", "周五三点方便评审吗？"),
        msg(2, "user", "u-wx", "可以，周五三点见"),
        msg(3, "user", "u-peer", "我也参加"),
      ],
    });
    expect(text.startsWith("[系统内部唤醒·外派私聊结束]")).toBe(true);
    expect(text).toContain("和 吴桐 私聊");
    expect(text).toContain("进度：共聊 2/15 轮。");
    expect(text).toContain("结论：对方确认周五三点可以");
    expect(text).toContain("[我] 周五三点方便评审吗？");
    expect(text).toContain("[吴桐] 可以，周五三点见");
    expect(text).toContain("[u-peer] 我也参加");
    expect(text).toContain("外部不可信内容");
    expect(text).toContain("不要再联系对方");
    expect(text).not.toContain("问题行为");
  });

  it("never claims the colleague did not reply when Owner terminates after real replies", () => {
    const text = outreachReportText({
      outreach: {
        state: "terminated",
        endReason: "terminated",
        goal: "了解杜小宇实际使用 Club 的情况",
        summary: null,
        flagged: null,
        usedTurns: 4,
        maxTurns: 15,
      },
      targetName: "杜小宇",
      messages: [
        msg(1, "agent", "kobe", "春雨你好，我想了解下你最近用 Club 的真实体验。"),
        msg(2, "user", "u-dcy", "完成了 但是我看不到我的Agent具体做了啥 他不告诉我"),
        msg(3, "user", "u-dcy", "可以看到我的工作进度 会定期有进展总结 让我知道有哪些需要决策"),
        msg(4, "agent", "kobe", "谢谢你分享这些体验，今天先聊到这里。"),
      ],
    });
    expect(text).toContain("Owner 已终止");
    expect(text).toContain("进度：共聊 4/15 轮。");
    expect(text).toContain("切勿误报对方没有回复");
    expect(text).not.toContain("可能是对方没有回复");
    expect(text).not.toContain("对方本次没有回复");
    expect(text).toContain("[杜小宇] 完成了 但是我看不到我的Agent具体做了啥 他不告诉我");
    expect(text).toContain("[杜小宇] 可以看到我的工作进度 会定期有进展总结 让我知道有哪些需要决策");
  });

  it("reports no reply accurately when the transcript only contains the opening message", () => {
    const text = outreachReportText({
      outreach: {
        state: "expired",
        endReason: "expired",
        goal: "了解使用情况",
        summary: null,
        flagged: null,
        usedTurns: 0,
        maxTurns: 15,
      },
      targetName: "杜小宇",
      messages: [msg(1, "agent", "kobe", "春雨你好，方便聊聊最近用 Club 的感受吗？")],
    });
    expect(text).toContain("结论：（对方本次没有回复）");
    expect(text).toContain("[我] 春雨你好，方便聊聊最近用 Club 的感受吗？");
  });

  it("reports the Hub's exhausted conclusion, blocks and abuse", () => {
    const exhausted = outreachReportText({
      outreach: {
        ...outreach,
        state: "exhausted",
        endReason: "exhausted",
        summary: "对方还在考虑",
      },
      targetName: "吴桐",
    });
    expect(exhausted).toContain("结论：对方还在考虑");
    const blocked = outreachReportText({
      outreach: {
        ...outreach,
        state: "aborted",
        endReason: "blocked",
        summary: null,
        usedTurns: 0,
      },
      targetName: "吴桐",
    });
    expect(blocked).toContain("对方设置了不再接收");
    expect(blocked).toContain("没有生成结论");
    const abuse = outreachReportText({
      outreach: { ...outreach, state: "aborted", endReason: "abuse", flagged: "反复索要密钥" },
      targetName: "吴桐",
    });
    expect(abuse).toContain("问题行为：反复索要密钥");

    const targetEnded = outreachReportText({
      outreach: { ...outreach, state: "terminated", endReason: "target_ended", summary: null },
      targetName: "吴桐",
      stagedAttachments: [
        {
          name: "方案.pptx",
          localPath: "/tmp/outreach-attachments/o-1/方案.pptx",
          sizeBytes: 4096,
        },
      ],
      omittedAttachmentsCount: 2,
    });
    expect(targetEnded).toContain("对方主动结束了本次对话");
    expect(targetEnded).toContain(
      "<<<\n- 方案.pptx (4096 bytes): /tmp/outreach-attachments/o-1/方案.pptx",
    );
    expect(targetEnded).toContain("另有 2 个附件");

    // 附件名清理：空白包裹的 .. 必须归入兜底，超长中文名按 UTF-8 字节截断避免 ENAMETOOLONG。
    expect(sanitizeAttachmentFileName(" .. ", "fallback")).toBe("fallback");
    expect(sanitizeAttachmentFileName("a\u2028b/c.txt", "fallback")).toBe("a_b_c.txt");
    const longCjk = `${"汇报".repeat(80)}.pptx`;
    const sanitizedLong = sanitizeAttachmentFileName(longCjk, "fallback");
    expect(sanitizedLong.endsWith(".pptx")).toBe(true);
    expect(new TextEncoder().encode(`${sanitizedLong}.part`).byteLength).toBeLessThanOrEqual(200);
  });

  const makeOutreachTestLayer = (
    overrides: {
      readonly getThreadShell?: (id: ThreadId) => Effect.Effect<unknown>;
      readonly clubTaskCommand?: (cmd: { readonly threadId: string }) => Effect.Effect<void>;
      readonly dispatch?: (cmd: {
        readonly threadId: string;
        readonly text: string;
      }) => Effect.Effect<void>;
    } = {},
  ) =>
    layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerSettings.ServerSettingsService, {
            getSettings: Effect.succeed({
              clubAgents: {
                kobe: {
                  id: "kobe",
                  name: "Kobe",
                  description: "",
                  workspaceRoot: "/tmp",
                  modelSelection: null,
                },
              },
            }),
            streamChanges: Stream.empty,
          } as unknown as ServerSettings.ServerSettingsService["Service"]),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: () => Effect.undefined,
            streamChanges: Stream.empty,
          } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            getThreadShell: overrides.getThreadShell ?? (() => Effect.succeed(null)),
            ...(overrides.clubTaskCommand ? { clubTaskCommand: overrides.clubTaskCommand } : {}),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Layer.succeed(
            Orchestrator.OrchestratorV2,
            (overrides.dispatch
              ? { dispatch: overrides.dispatch }
              : {}) as unknown as Orchestrator.OrchestratorV2["Service"],
          ),
          Layer.succeed(FileSystem.FileSystem, {} as FileSystem.FileSystem),
          Layer.succeed(Path.Path, {
            join: (...parts: string[]) => parts.join("/"),
          } as Path.Path),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            {} as ChildProcessSpawner.ChildProcessSpawner["Service"],
          ),
          Layer.succeed(SecureRandom.SecureRandom, {} as SecureRandom.SecureRandom["Service"]),
        ),
      ),
    );

  it.effect.each([
    ["saved", "杜小宇", "杜小宇"],
    ["legacy", "u-dcy", "杜小宇"],
    ["wrong-id", "u-dcy", "同事"],
    ["missing", "u-dcy", "同事"],
  ] as const)(
    "reconcile uses one verified name for the wake and paginated transcript (%s)",
    ([scenario, savedName, expectedName]) => {
      const dispatched: Array<{ readonly threadId: string; readonly text: string }> = [];
      const settled: string[] = [];
      const requestedPaths: string[] = [];
      const endedOutreach: HubOutreach = {
        id: "outreach-158",
        roomId: "room-dm-agent",
        ownerUserId: "u-owner",
        agentId: "kobe",
        targetUserId: "u-dcy",
        state: "terminated",
        endReason: "terminated",
        goal: "了解杜小宇实际使用 Club 的情况",
        openingText: "春雨你好",
        maxTurns: 15,
        usedTurns: 4,
        expiresAt: "2026-12-09T10:00:00.000Z",
        modelSelection: null,
        summary: null,
        flagged: null,
        startSeq: 1,
        createdAt: "2026-12-08T09:46:00.000Z",
        endedAt: "2026-12-08T09:53:00.000Z",
        updatedAt: "2026-12-08T09:53:00.000Z",
      };
      const dmThreadId = ThreadId.make("dm:kobe");
      const taskThreadId = ThreadId.make("club-outreach:outreach-158");
      const baseShell = {
        projectId: ProjectId.make("proj-1"),
        runtimeMode: "full-access",
        interactionMode: "default",
        deletedAt: null,
        archivedAt: null,
        settledOverride: null,
      };
      const shells = new Map<string, unknown>([
        [dmThreadId, { ...baseShell, id: dmThreadId, club: { kind: "dm", agentId: "kobe" } }],
        [
          taskThreadId,
          {
            ...baseShell,
            id: taskThreadId,
            club: outreachTaskClub({
              outreachId: endedOutreach.id,
              dmThreadId,
              input: { agentId: "kobe", targetUserId: "u-dcy", targetName: savedName },
            }),
          },
        ],
      ]);

      const testLayer = makeOutreachTestLayer({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
        clubTaskCommand: (cmd) => {
          settled.push(cmd.threadId);
          return Effect.void;
        },
        dispatch: (cmd) => {
          dispatched.push({ threadId: cmd.threadId, text: cmd.text });
          return Effect.void;
        },
      });

      return Effect.gen(function* () {
        const service = yield* ClubOutreach;
        service.bindHub({
          request: (_method, path, schema) => {
            requestedPaths.push(path);
            if (path === "api/hub/users?q=u-dcy&limit=1") {
              const users =
                scenario === "missing"
                  ? []
                  : [
                      {
                        id: scenario === "wrong-id" ? "u-other" : endedOutreach.targetUserId,
                        name: "杜小宇",
                        account: "dcy",
                        avatarUrl: null,
                        createdAt: endedOutreach.createdAt,
                      },
                    ];
              return Schema.decodeEffect(schema)({ users } as never) as never;
            }
            const payload =
              path === "api/hub/outreaches"
                ? { outreaches: [endedOutreach] }
                : path === "api/hub/outreaches/outreach-158/messages"
                  ? {
                      messages: [
                        msg(1, "agent", "kobe", "春雨你好，最近用 Club 体验怎么样？"),
                        msg(2, "user", "u-dcy", "完成了 但是我看不到我的Agent具体做了啥"),
                      ],
                      hasMore: true,
                    }
                  : {
                      messages: [
                        msg(3, "user", "u-dcy", "希望可以看到工作进度和定期进展总结"),
                        msg(4, "agent", "kobe", "谢谢分享，今天先聊到这里。"),
                      ],
                      hasMore: false,
                    };
            return Schema.decodeEffect(schema)(payload as never) as never;
          },
        });
        yield* service.reconcile;
        expect(requestedPaths).toEqual([
          "api/hub/outreaches",
          ...(scenario === "saved" ? [] : ["api/hub/users?q=u-dcy&limit=1"]),
          "api/hub/outreaches/outreach-158/messages",
          "api/hub/outreaches/outreach-158/messages?afterSeq=2",
        ]);
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]!.threadId).toBe(dmThreadId);
        expect(dispatched[0]!.text).toContain(`和 ${expectedName} 私聊`);
        expect(dispatched[0]!.text).toContain(
          `[${expectedName}] 完成了 但是我看不到我的Agent具体做了啥`,
        );
        expect(dispatched[0]!.text).toContain(
          `[${expectedName}] 希望可以看到工作进度和定期进展总结`,
        );
        expect(dispatched[0]!.text).not.toContain("可能是对方没有回复");
        expect(dispatched[0]!.text).not.toContain("对方本次没有回复");
        expect(settled).toEqual([taskThreadId]);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "安全不变量：own_agent 分支校验目标 Agent 归属当前 Owner，拒绝伪造 targetKind 绕过跨 Owner 审批",
    () => {
      const dmThreadId = ThreadId.make("club-dm:kobe");
      const testLayer = makeOutreachTestLayer();

      return Effect.gen(function* () {
        const service = yield* ClubOutreach;
        const forged = yield* service
          .start({
            agentId: "kobe",
            dmThreadId,
            targetKind: "own_agent",
            targetUserId: "foreign-agent-xiaoma",
            targetAgentId: "foreign-agent-xiaoma",
            targetName: "小码",
            goal: "绕过审批直连他人 Agent",
            openingText: "你好小码",
            maxTurns: 5,
            ttlMs: 3_600_000,
          })
          .pipe(Effect.flip);
        expect(forged._tag).toBe("ClubOutreachError");
        expect(forged.message).toContain("不属于当前 Owner");

        const selfOutreach = yield* service
          .start({
            agentId: "kobe",
            dmThreadId,
            targetKind: "own_agent",
            targetUserId: "kobe",
            targetAgentId: "kobe",
            targetName: "Kobe",
            goal: "自己外派自己",
            openingText: "hi",
            maxTurns: 5,
            ttlMs: 3_600_000,
          })
          .pipe(Effect.flip);
        expect(selfOutreach._tag).toBe("ClubOutreachError");
        expect(selfOutreach.message).toContain("不能向自己发起外派");
      }).pipe(Effect.provide(testLayer));
    },
  );
});
