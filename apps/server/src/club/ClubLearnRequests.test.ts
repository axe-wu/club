// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClubMemoryError,
  NodeId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type Project,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import ClubMemoryMigration from "../persistence/ClubMigrations/009_ClubMemories.ts";
import * as Settings from "../serverSettings.ts";
import * as ClubMemories from "./ClubMemories.ts";
import {
  clubMemoryAudienceChanged,
  prepareClubMemoryContext,
  readClubMemorySection,
} from "./ClubMemoryContext.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  ClubLearnRequests,
  layer as clubLearnRequestsLayer,
  mergeLearnedContent,
  resolveLearnTargetPath,
} from "./ClubLearnRequests.ts";

it.effect("resolveLearnTargetPath 只映射规则与技能文件", () =>
  Effect.sync(() => {
    assert.isNull(resolveLearnTargetPath("memory"));
    assert.deepEqual(resolveLearnTargetPath("rules"), { targetPath: "AGENTS.md" });
    assert.deepEqual(resolveLearnTargetPath("skill", "Release Check!"), {
      targetPath: ".agents/skills/release-check/SKILL.md",
      normalizedSkillName: "release-check",
    });
    assert.deepEqual(resolveLearnTargetPath("skill", "../escape"), {
      targetPath: ".agents/skills/escape/SKILL.md",
      normalizedSkillName: "escape",
    });
    assert.equal(resolveLearnTargetPath("skill", "   "), null);
    assert.equal(resolveLearnTargetPath("skill", "///"), null);
  }),
);

it.effect("mergeLearnedContent 支持新建、去重与技能 frontmatter 生成", () =>
  Effect.sync(() => {
    const first = mergeLearnedContent({
      existing: null,
      target: "rules",
      summary: "包管理器偏好",
      content: "所有仓库命令统一使用 pnpm，不使用 npm。",
      dateIso: "2026-11-22T08:00:00.000Z",
    });
    assert.include(first, "# 项目规范");
    assert.include(
      first,
      "**包管理器偏好**（2026-11-22）：所有仓库命令统一使用 pnpm，不使用 npm。",
    );

    const deduped = mergeLearnedContent({
      existing: first,
      target: "rules",
      summary: "包管理器偏好",
      content: "所有仓库命令统一使用 pnpm，不使用 npm。",
      dateIso: "2026-11-22T09:00:00.000Z",
    });
    assert.equal(deduped, first);

    const skill = mergeLearnedContent({
      existing: null,
      target: "skill",
      summary: "本地 Electron 验收步骤",
      content: "1. 启动 Vite\n2. 复用签名应用验证",
      skillName: "electron-verify",
      dateIso: "2026-11-22T08:00:00.000Z",
    });
    assert.include(skill, "name: electron-verify");
    assert.include(skill, 'description: "本地 Electron 验收步骤"');
    assert.include(skill, "1. 启动 Vite");
  }),
);

it("群记忆按小节分页，边界保留 Markdown 和完整 UTF-8 字符", () => {
  const body = "群约定🐈".repeat(601);
  const markdown = `开头\r\n\r\n## 约定\r\n${body}\r\n## 决策\r\n最新决定`;
  const section = readClubMemorySection(markdown, "约定", 0);
  assert.isNotNull(section);
  assert.isAtMost(Buffer.byteLength(section!.text), 4096);
  assert.isDefined(section!.nextOffset);
  const rest = readClubMemorySection(markdown, "约定", section!.nextOffset!);
  assert.equal(section!.text + rest!.text, `## 约定\r\n${body}\r\n`);
  assert.deepEqual(readClubMemorySection(markdown, "(开头)", 0), { text: "开头\r\n\r\n" });
  assert.isNull(readClubMemorySection("## 约定\n一\n## 约定\n二", "约定", 0));
});

it.effect("ClubLearnRequests 经 Owner 确认才更新 SQLite，冲突保留待确认", () =>
  Effect.gen(function* () {
    const tempDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "club-learn-test-")),
    );
    try {
      const threadId = ThreadId.make("thread:learn");
      const runId = RunId.make("run:learn");
      const nodeId = NodeId.make("node:learn");
      const userMessageId = MessageId.make("msg:learn");
      const projectId = ProjectId.make("project:learn");
      const now = DateTime.makeUnsafe("2026-11-22T08:00:00.000Z");
      const items = new Map<
        string,
        Extract<OrchestrationV2TurnItem, { readonly type: "learn_request" }>
      >();
      let dmOwnerScopeId: string | undefined = ClubMemories.LOCAL_CLUB_OWNER;

      const threadShell = {
        ...liveThreadShell(threadId),
        projectId,
        activeRunId: runId,
        club: { kind: "dm" as const, agentId: "agent-1" },
      };

      const dispatch = (command: OrchestrationV2ServerCommand) =>
        Effect.sync(() => {
          if (command.type === "learn_request.record") {
            items.set(command.turnItemId, {
              id: command.turnItemId,
              threadId: command.threadId,
              runId: command.runId,
              nodeId: command.nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: items.size + 1,
              status:
                command.learnStatus === "pending"
                  ? "waiting"
                  : command.learnStatus === "saved"
                    ? "completed"
                    : "cancelled",
              title: command.summary,
              startedAt: now,
              completedAt: command.learnStatus === "pending" ? null : now,
              updatedAt: now,
              type: "learn_request",
              summary: command.summary,
              content: command.content,
              ...(command.scope === undefined ? {} : { scope: command.scope }),
              ...(command.scopeId === undefined ? {} : { scopeId: command.scopeId }),
              ...(command.oldContent === undefined ? {} : { oldContent: command.oldContent }),
              ...(command.newContent === undefined ? {} : { newContent: command.newContent }),
              target: command.target,
              targetPath: command.targetPath,
              ...(command.skillName === undefined ? {} : { skillName: command.skillName }),
              learnStatus: command.learnStatus,
              ...(command.failure === undefined ? {} : { failure: command.failure }),
            });
          }
          return {
            commandId: command.commandId,
            sequence: 1,
            deduplicated: false,
            storedEvents: [],
          };
        });

      const workspacePathsLayer = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
      const workspaceEntriesLayer = WorkspaceEntries.layer.pipe(
        Layer.provide(workspacePathsLayer),
        Layer.provide(NodeServices.layer),
      );
      const fsDeps = WorkspaceFileSystem.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            workspacePathsLayer,
            workspaceEntriesLayer,
            ServerConfig.layerTest(tempDir, tempDir),
            Layer.mock(KnownWorkspaces.KnownWorkspaces)({
              contains: () => Effect.succeed(true),
              assertContains: () => Effect.void,
            }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      const mockProject = {
        id: projectId,
        title: "Demo",
        workspaceRoot: tempDir,
        scripts: [],
        createdAt: "2026-11-22T08:00:00.000Z",
        updatedAt: "2026-11-22T08:00:00.000Z",
        deletedAt: null,
      } as unknown as Project;

      const dmThreadId = ThreadId.make("agent-1");
      const dmShell = {
        ...liveThreadShell(dmThreadId),
        projectId,
        title: "测试 Agent",
        club: { kind: "dm" as const, agentId: "agent-1" },
      };
      const hubGroupThreadId = ThreadId.make("club-hub:group-1:agent-1");
      const hubGroupRunId = RunId.make("run:hub-group");
      const hubGroupNodeId = NodeId.make("node:hub-group");
      const hubGroupUserMessageId = MessageId.make("msg:hub-group");
      const hubGroupShell = {
        ...liveThreadShell(hubGroupThreadId),
        projectId,
        activeRunId: hubGroupRunId,
        title: "产品讨论群",
        club: { kind: "room" as const, agentId: "agent-1", hubRoomId: "group-1" },
      };
      let hubGroupOwnerScopeId: string | undefined = ClubMemories.LOCAL_CLUB_OWNER;

      const shellById = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [threadId, threadShell],
        [dmThreadId, dmShell],
        [hubGroupThreadId, hubGroupShell],
      ]);

      const settingsLayer = Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed({ clubAgents: { "agent-1": {} } } as never),
      });

      const learnLayer = clubLearnRequestsLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            fsDeps,
            NodeCrypto.layer,
            settingsLayer,
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome(mockProject),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shellById.get(id) ?? null),
              getShellSnapshot: () =>
                Effect.succeed({
                  threads: [...shellById.values()],
                  archivedThreads: [],
                } as never),
              getThreadRecords: (id) => {
                const targetShell = shellById.get(id) ?? threadShell;
                const isHubGroup = id === hubGroupThreadId;
                const ownerScopeId = isHubGroup ? hubGroupOwnerScopeId : dmOwnerScopeId;
                const targetRunId = isHubGroup ? hubGroupRunId : runId;
                const targetNodeId = isHubGroup ? hubGroupNodeId : nodeId;
                const targetMsgId = isHubGroup ? hubGroupUserMessageId : userMessageId;
                return Effect.succeed({
                  thread: {
                    id: targetShell.id,
                    projectId,
                    deletedAt: null,
                    club: targetShell.club,
                  },
                  runs:
                    id === dmThreadId
                      ? []
                      : [{ id: targetRunId, rootNodeId: targetNodeId, userMessageId: targetMsgId }],
                  messages:
                    id === dmThreadId
                      ? []
                      : [
                          {
                            id: targetMsgId,
                            context:
                              ownerScopeId === undefined
                                ? undefined
                                : {
                                    version: 1,
                                    records: [],
                                    clubMemoryInput: {
                                      ...(isHubGroup
                                        ? {
                                            hubDispatchId: "dispatch-group-1",
                                            notebookRoomId: "group-1",
                                          }
                                        : {}),
                                      ownerScopeId,
                                    },
                                  },
                          },
                        ],
                  turnItems: [...items.values()].filter((item) => item.threadId === id),
                } as never);
              },
              dispatch: dispatch as never,
            }),
          ),
        ),
      );

      const databaseLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const testLayer = learnLayer.pipe(
        Layer.provideMerge(ClubMemories.layer.pipe(Layer.provide(settingsLayer))),
        Layer.provideMerge(databaseLayer),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      );
      const scope = {
        requestNamespace: "test",
        thread: {
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        access: "full",
      } as unknown as McpInvocationContext.McpInvocationScope;

      yield* Effect.gen(function* () {
        yield* ClubMemoryMigration;
        const service = yield* ClubLearnRequests;
        const memoryStore = yield* ClubMemories.ClubMemories;
        const ownerMemory = () => memoryStore.read("owner", ClubMemories.LOCAL_CLUB_OWNER);

        const unrelatedAgent = yield* memoryStore.putAgent("agent-1", {
          expectedVersion: 0,
          content: "Agent 专用经验",
        });
        assert.equal(unrelatedAgent.version, 1);
        const staleWrite = yield* memoryStore
          .putAgent("agent-1", {
            expectedVersion: 0,
            content: "过期覆盖",
          })
          .pipe(Effect.flip);
        assert.equal(staleWrite.code, "conflict");
        assert.equal((yield* memoryStore.agent("agent-1")).content, "Agent 专用经验");
        const first = yield* service.propose(scope, {
          summary: "回复默认简洁中文",
          content: "向用户汇报结论时优先使用简洁中文要点。",
          clientRequestId: "pref-1",
        });
        assert.equal(first.status, "pending");
        assert.equal(first.targetPath, "owner");
        assert.equal((yield* ownerMemory()).version, 0);
        const notOwner = yield* service
          .answer(
            {
              threadId,
              turnItemId: first.turnItemId,
              decision: "confirm",
            },
            false,
          )
          .pipe(Effect.flip);
        assert.equal(notOwner.code, "forbidden");
        assert.equal((yield* ownerMemory()).content, "");

        // 幂等重试不重复创建
        const retry = yield* service.propose(scope, {
          summary: "回复默认简洁中文",
          content: "向用户汇报结论时优先使用简洁中文要点。",
          clientRequestId: "pref-1",
        });
        assert.equal(retry.turnItemId, first.turnItemId);

        // 用户微调并确认记住
        yield* service.answer(
          {
            threadId,
            turnItemId: first.turnItemId,
            decision: "confirm",
            editedContent: "向用户汇报统一用简洁中文要点，先给结论。",
          },
          true,
        );
        assert.equal(items.get(first.turnItemId)?.learnStatus, "saved");
        const initial = "向用户汇报统一用简洁中文要点，先给结论。";
        assert.equal((yield* ownerMemory()).content, initial);
        const next = yield* service.propose(scope, {
          summary: "加一条",
          newContent: "保留无关条目",
        });
        const update = yield* service.propose(scope, {
          summary: "更新",
          oldContent: initial,
          newContent: "先给结论",
        });
        const stale = yield* service.propose(scope, {
          summary: "过期更新",
          oldContent: initial,
          newContent: "详细展开",
        });
        yield* Effect.all(
          [
            service.answer({ threadId, turnItemId: next.turnItemId, decision: "confirm" }, true),
            service.answer({ threadId, turnItemId: update.turnItemId, decision: "confirm" }, true),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal((yield* ownerMemory()).content, "先给结论\n\n保留无关条目");
        const conflict = yield* service
          .answer({ threadId, turnItemId: stale.turnItemId, decision: "confirm" }, true)
          .pipe(Effect.flip);
        assert.equal(conflict.code, "conflict");
        assert.equal(items.get(stale.turnItemId)?.learnStatus, "pending");
        const deleteCard = yield* service.propose(scope, {
          summary: "去掉旧偏好",
          oldContent: "先给结论\n\n",
          newContent: "",
        });
        yield* service.answer(
          { threadId, turnItemId: deleteCard.turnItemId, decision: "confirm" },
          true,
        );
        assert.equal((yield* ownerMemory()).content, "保留无关条目");

        const roomThread = {
          ...threadShell,
          club: { kind: "room" as const, agentId: "agent-1", hubRoomId: "group-1" },
        };
        yield* memoryStore.syncNotebook("group-1", {
          content: "群约定",
          version: 1,
          updatedAt: DateTime.formatIso(now),
          updatedBy: "member-1",
        });
        const ownerMessage = {
          id: MessageId.make("owner-message"),
          threadId,
          runId,
          nodeId,
          role: "user",
          createdBy: "user",
          creationSource: "server",
          text: "继续",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          context: {
            version: 1,
            records: [],
            clubMemoryInput: {
              notebookRoomId: "group-1",
              ownerScopeId: ClubMemories.LOCAL_CLUB_OWNER,
            },
          },
        } satisfies OrchestrationV2ConversationMessage;
        const prepare = (
          message: OrchestrationV2ConversationMessage,
          nativeThreadId = "native-a",
        ) =>
          prepareClubMemoryContext({
            memories: memoryStore,
            thread: roomThread,
            message,
            providerThreadId: "provider-1",
            nativeThreadId,
            description: "公开说明",
          });
        const initialContext = yield* prepare(ownerMessage);
        assert.deepEqual(
          initialContext?.entries.map(({ key }) => key),
          ["club_memory_profile", "club_memory_agent", "club_memory_owner", "club_memory_room"],
        );
        yield* initialContext!.beforeSend;
        yield* initialContext!.accepted;
        assert.isUndefined(yield* prepare(ownerMessage));

        const otherMessage = {
          ...ownerMessage,
          context: {
            version: 1 as const,
            records: [],
            clubMemoryInput: { notebookRoomId: "group-1" },
          },
        };
        const oldDelivery = yield* memoryStore.readDelivery("provider-1", "native-a");
        assert.isFalse(
          clubMemoryAudienceChanged(memoryStore, roomThread, ownerMessage, oldDelivery),
        );
        assert.isTrue(
          clubMemoryAudienceChanged(memoryStore, roomThread, otherMessage, oldDelivery),
        );
        const otherContext = yield* prepare(otherMessage, "native-b");
        assert.deepEqual(
          otherContext?.entries.map(({ key }) => key),
          ["club_memory_profile", "club_memory_agent", "club_memory_room"],
        );
        yield* otherContext!.accepted;
        memoryStore.revokeNotebook("group-1");
        const otherDelivery = yield* memoryStore.readDelivery("provider-1", "native-b");
        assert.isTrue(
          clubMemoryAudienceChanged(memoryStore, roomThread, otherMessage, otherDelivery),
        );

        // 重复确认被拒
        const duplicate = yield* service
          .answer({ threadId, turnItemId: first.turnItemId, decision: "confirm" }, true)
          .pipe(Effect.flip);
        assert.equal(duplicate.code, "already_answered");

        // 忽略项不改写磁盘
        const second = yield* service.propose(scope, {
          summary: "临时测试说明",
          content: "不需要记住的内容",
          target: "rules",
          clientRequestId: "rule-1",
        });
        yield* service.answer(
          {
            threadId,
            turnItemId: second.turnItemId,
            decision: "decline",
          },
          true,
        );
        assert.equal(items.get(second.turnItemId)?.learnStatus, "declined");
        const agentsExists = yield* Effect.promise(() =>
          NodeFSP.access(NodePath.join(tempDir, "AGENTS.md")).then(
            () => true,
            () => false,
          ),
        );
        assert.equal(agentsExists, false);
        assert.isFalse(
          yield* Effect.promise(() =>
            NodeFSP.access(NodePath.join(tempDir, "MEMORY.md")).then(
              () => true,
              () => false,
            ),
          ),
        );

        // 私聊无 Owner 身份标记时，拒绝提议 Owner 记忆（与 club_memory_read 鉴权一致）。
        dmOwnerScopeId = undefined;
        const unauthorizedDmOwner = yield* service
          .propose(scope, {
            summary: "非本人提议",
            scope: "owner",
            newContent: "不应允许",
          })
          .pipe(Effect.flip);
        assert.equal(unauthorizedDmOwner.code, "capability_denied");
        dmOwnerScopeId = ClubMemories.LOCAL_CLUB_OWNER;

        // 群聊中 Owner 触发个人记忆（agent / owner）投递到 Agent 私聊主线程，不写死卡到影子线程。
        const hubGroupScope = {
          requestNamespace: "test-hub",
          thread: {
            threadId: hubGroupThreadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          access: "full",
        } as unknown as McpInvocationContext.McpInvocationScope;
        const hubAgentProposal = yield* service.propose(hubGroupScope, {
          summary: "群里沉淀排查步骤",
          scope: "agent",
          newContent: "排查线上问题先看网关日志。",
          clientRequestId: "hub-agent-1",
        });
        assert.equal(hubAgentProposal.status, "pending");
        assert.equal(hubAgentProposal.deliveredToThreadId, dmThreadId);
        assert.include(hubAgentProposal.note ?? "", "私聊");
        const dmCard = items.get(hubAgentProposal.turnItemId);
        assert.isDefined(dmCard);
        assert.equal(dmCard?.threadId, dmThreadId);
        assert.isNull(dmCard?.runId);
        assert.isNull(dmCard?.nodeId);
        assert.equal(dmCard?.summary, "来自群聊「产品讨论群」：群里沉淀排查步骤");
        assert.isFalse([...items.values()].some((item) => item.threadId === hubGroupThreadId));

        // 幂等重试返回私聊主线程中的同一张确认卡。
        const hubAgentRetry = yield* service.propose(hubGroupScope, {
          summary: "群里沉淀排查步骤",
          scope: "agent",
          newContent: "排查线上问题先看网关日志。",
          clientRequestId: "hub-agent-1",
        });
        assert.equal(hubAgentRetry.turnItemId, hubAgentProposal.turnItemId);
        assert.equal(hubAgentRetry.deliveredToThreadId, dmThreadId);

        // 在私聊主线程确认后正常落盘并更新确认卡状态。
        yield* service.answer(
          {
            threadId: dmThreadId,
            turnItemId: hubAgentProposal.turnItemId,
            decision: "confirm",
          },
          true,
        );
        assert.equal(items.get(hubAgentProposal.turnItemId)?.learnStatus, "saved");
        assert.include((yield* memoryStore.agent("agent-1")).content, "排查线上问题先看网关日志。");

        hubGroupOwnerScopeId = undefined;
        const deniedFromPeer = yield* service
          .propose(hubGroupScope, {
            summary: "同事不应能改记忆",
            scope: "agent",
            newContent: "越权内容",
          })
          .pipe(Effect.flip);
        assert.equal(deniedFromPeer.code, "capability_denied");

        // 同线程已忽略相同主题禁止重复提议；75% 以上容量纯追加带合并提醒；Dreaming 卡片支持无 runId 投递私聊。
        const toDecline = yield* service.propose(scope, {
          summary: "忽略测试主题",
          scope: "agent",
          newContent: "临时测试条目",
        });
        yield* service.answer(
          { threadId, turnItemId: toDecline.turnItemId, decision: "decline" },
          true,
        );
        const dupDeclined = yield* service
          .propose(scope, {
            summary: " 忽略测试主题 ",
            scope: "agent",
            newContent: "再提一次",
          })
          .pipe(Effect.flip);
        assert.equal(dupDeclined.code, "invalid_request");

        const currentAgentMem = yield* memoryStore.agent("agent-1");
        yield* memoryStore.putAgent("agent-1", {
          content: `${currentAgentMem.content}\n${"长内容".repeat(750)}`,
          expectedVersion: currentAgentMem.version,
        });
        const nearCapProposal = yield* service.propose(scope, {
          summary: "高容量追加",
          scope: "agent",
          newContent: "新增一行",
        });
        assert.include(nearCapProposal.note ?? "", "75%");

        const dreamCard = yield* service.proposeDreamCard({
          agentId: "agent-1",
          scope: "owner",
          scopeId: "local",
          summary: "最近 3 个任务你都强调了第一性原理，是否记入长期偏好？",
          newContent: "始终从第一性原理拆解问题。",
          dreamCardKey: "20261225-0",
          topicFingerprint: "first-principles",
        });
        assert.equal(dreamCard.status, "pending");
        assert.equal(dreamCard.dmThreadId, dmThreadId);
        yield* service.answer(
          { threadId: dmThreadId, turnItemId: dreamCard.turnItemId, decision: "confirm" },
          true,
        );
        assert.include((yield* ownerMemory()).content, "始终从第一性原理拆解问题。");

        // 群场景：落在 DM 的待确认卡计入单轮上限、拒收后群内同主题禁重弹、群记忆超 75% 返回合并提醒。
        hubGroupOwnerScopeId = ClubMemories.LOCAL_CLUB_OWNER;
        const r1 = yield* service.propose(hubGroupScope, {
          summary: "群内私人卡片一",
          scope: "agent",
          newContent: "群内经验一",
        });
        const r2 = yield* service.propose(hubGroupScope, {
          summary: "群内私人卡片二",
          scope: "agent",
          newContent: "群内经验二",
        });
        const r3 = yield* service.propose(hubGroupScope, {
          summary: "群内私人卡片三",
          scope: "agent",
          newContent: "群内经验三",
        });
        assert.equal(r1.deliveredToThreadId, dmThreadId);
        assert.equal(r2.deliveredToThreadId, dmThreadId);
        assert.equal(r3.deliveredToThreadId, dmThreadId);
        const fourthBlocked = yield* service
          .propose(hubGroupScope, {
            summary: "群内私人卡片四",
            scope: "agent",
            newContent: "群内经验四",
          })
          .pipe(Effect.flip);
        assert.equal(fourthBlocked.code, "invalid_request");

        // 拒收 DM 中的群来源卡片后，群内再次提议同主题应被拦截
        yield* service.answer(
          { threadId: dmThreadId, turnItemId: r1.turnItemId, decision: "decline" },
          true,
        );
        const repeatDeclinedInRoom = yield* service
          .propose(hubGroupScope, {
            summary: "群内私人卡片一",
            scope: "agent",
            newContent: "再提一次",
          })
          .pipe(Effect.flip);
        assert.equal(repeatDeclinedInRoom.code, "invalid_request");

        // 群记忆超 75%（> 12KB）纯追加带合并提醒；同 clientRequestId 重试不重复计数；Hub 拒收后同主题禁重弹
        const hubRequests: Array<{
          id: string;
          roomId: string;
          sourceRoomId: string;
          sourceSeq: number;
          requesterUserId: string | null;
          agentId: string;
          summary: string;
          newContent: string;
          status: "pending" | "saved" | "declined";
          createdAt: string;
        }> = [];
        memoryStore.bindHub({
          ownerUserId: "u-owner",
          staticToken: true,
          putOwner: () => Effect.die("unused"),
          getNotebook: () => Effect.die("unused"),
          listNotebookRequests: () => Effect.succeed(hubRequests),
          proposeNotebook: (_roomId, req) =>
            Effect.sync(() => {
              const existingReq = hubRequests.find((item) => item.id === req.requestId);
              if (existingReq) return existingReq as never;
              const created = {
                id: req.requestId,
                roomId: "group-1",
                sourceRoomId: "group-1",
                sourceSeq: 1,
                requesterUserId: "u-owner",
                agentId: "agent-1",
                summary: req.summary,
                newContent: req.newContent,
                status: "pending" as const,
                createdAt: "2026-12-25T10:00:00.000Z",
              };
              hubRequests.push(created);
              return created as never;
            }),
        });
        yield* memoryStore.syncNotebook("group-1", {
          content: "群规范内容".repeat(900),
          version: 10,
          updatedAt: null,
          updatedBy: null,
        });
        const roomNearCap = yield* service.propose(hubGroupScope, {
          summary: "群高容量追加",
          scope: "room",
          newContent: "补充群规范一行",
          clientRequestId: "room-cap-retry",
        });
        assert.include(roomNearCap.note ?? "", "75%");
        assert.isTrue(yield* service.hasThreadRoomProposal(hubGroupThreadId));
        // 同一 clientRequestId 重试 3 次仍只占 1 张卡，不会误触发上限
        const retry2 = yield* service.propose(hubGroupScope, {
          summary: "群高容量追加",
          scope: "room",
          newContent: "补充群规范一行",
          clientRequestId: "room-cap-retry",
        });
        const retry3 = yield* service.propose(hubGroupScope, {
          summary: "群高容量追加",
          scope: "room",
          newContent: "补充群规范一行",
          clientRequestId: "room-cap-retry",
        });
        assert.equal(retry2.roomRequestId, roomNearCap.roomRequestId);
        assert.equal(retry3.roomRequestId, roomNearCap.roomRequestId);
        // 模拟 Hub 端用户拒收该群记忆卡后，群内再次提议同主题应被拦截
        hubRequests[0]!.status = "declined";
        const repeatHubDeclined = yield* service
          .propose(hubGroupScope, {
            summary: "群高容量追加",
            scope: "room",
            newContent: "再次提议群规范",
          })
          .pipe(Effect.flip);
        assert.equal(repeatHubDeclined.code, "invalid_request");

        // Hub 列表查询返回 403/失败时，绝不吞错绕过拒收/上限校验
        memoryStore.bindHub({
          ownerUserId: "u-owner",
          staticToken: true,
          putOwner: () => Effect.die("unused"),
          getNotebook: () => Effect.die("unused"),
          listNotebookRequests: () =>
            Effect.fail(new ClubMemoryError({ code: "forbidden", message: "无权读取群记忆建议" })),
          proposeNotebook: () => Effect.die("should not propose when list fails"),
        });
        const listFailedBlocked = yield* service
          .propose(hubGroupScope, {
            summary: "群高容量追加",
            scope: "room",
            newContent: "不应绕过",
          })
          .pipe(Effect.flip);
        assert.equal(listFailedBlocked.code, "capability_denied");
      }).pipe(Effect.provide(testLayer));
    } finally {
      yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
    }
  }),
);

it.effect(
  "ClubMemories 在静态 token 模式兼容任意本机桌面 ownerSession，委托模式强校验会话一致",
  () =>
    Effect.gen(function* () {
      yield* ClubMemoryMigration;
      const memories = yield* ClubMemories.ClubMemories;
      const hubStub = {
        putOwner: () => Effect.die("unused"),
        getNotebook: () => Effect.die("unused"),
        proposeNotebook: () => Effect.die("unused"),
      };

      memories.bindHub({ ownerUserId: "user-static", staticToken: true, ...hubStub });
      assert.equal(
        yield* memories.ownerScopeForSession("desktop-session-a"),
        "hub:https://hub.example:user-static",
      );

      memories.bindHub({ ownerUserId: "user-delegated", ownerSession: "session-1", ...hubStub });
      assert.equal(
        yield* memories.ownerScopeForSession("session-1"),
        "hub:https://hub.example:user-delegated",
      );
      assert.isUndefined(yield* memories.ownerScopeForSession("session-2"));
    }).pipe(
      Effect.provide(
        ClubMemories.layer.pipe(
          Layer.provide(
            Layer.mock(Settings.ServerSettingsService)({
              getSettings: Effect.succeed({ clubAgents: {} } as never),
            }),
          ),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { CLUB_HUB_URL: "https://hub.example" } }),
            ),
          ),
        ),
      ),
    ),
);
