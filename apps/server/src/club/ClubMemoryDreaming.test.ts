import {
  type ClubAgent,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
  TurnItemId,
  applyClubMemoryEdit,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ClubLearnRequests from "./ClubLearnRequests.ts";
import * as ClubMemories from "./ClubMemories.ts";
import {
  type ClubAgentActivitySample,
  selectClubMemoryDreamAgent,
} from "./ClubMemoryDreamingSelection.ts";
import {
  ClubMemoryDreamingService,
  layer as ClubMemoryDreamingServiceLayer,
  sanitizeOwnerUtterance,
} from "./ClubMemoryDreamingService.ts";
import {
  ClubMemoryDreamStore,
  DREAM_COOLDOWN_DAYS,
  computeDreamCooldownUntil,
  layer as ClubMemoryDreamStoreLayer,
} from "./ClubMemoryDreamStore.ts";

const makeProvider = (
  instanceId: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    provider: "codex",
    driver: "codex",
    instanceId: ProviderInstanceId.make(instanceId),
    label: instanceId,
    enabled: true,
    status: "ready",
    available: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [{ slug: "gpt-5", name: "GPT-5" }],
    checkedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  }) as unknown as ServerProvider;

const makeAgent = (
  name: string,
  instanceId: string | null,
  setupStep?: ClubAgent["setupStep"],
): ClubAgent => ({
  name,
  description: `${name} 职责`,
  defaultProjectId: null,
  modelSelection: instanceId
    ? {
        instanceId: ProviderInstanceId.make(instanceId),
        model: "gpt-5",
      }
    : null,
  ...(setupStep !== undefined ? { setupStep } : {}),
});

describe("ClubMemoryDreaming core invariants", () => {
  it("selectClubMemoryDreamAgent enforces single-duty selection, provider readiness, explicit disable permanence, auto failover, and strict manual pinning", () => {
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const providers = [
      makeProvider("inst-a"),
      makeProvider("inst-b"),
      makeProvider("inst-down", { enabled: false }),
      makeProvider("inst-broken", {
        installed: false,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    ];
    const agents: Record<string, ClubAgent> = {
      "agent-old": makeAgent("旧助理", "inst-a", "done"),
      "agent-main": makeAgent("主力助理", "inst-b", "done"),
      "agent-down": makeAgent("停用助理", "inst-down", "done"),
      "agent-broken": makeAgent("故障助理", "inst-broken", "done"),
    };

    // 1. 单 Agent 默认开启并选中它
    const single = selectClubMemoryDreamAgent({
      settings: { enabled: null, selectionMode: "auto", agentId: null },
      clubAgents: { "agent-old": agents["agent-old"]! },
      providers,
      activity: [],
      nowMs,
    });
    assert.equal(single.effectiveEnabled, true);
    assert.equal(single.resolution, "ready");
    assert.equal(single.resolvedAgentId, "agent-old");

    // 2. 用户手动关闭（enabled=false）后，无论新增多少活跃 Agent 绝不自动重开
    const disabled = selectClubMemoryDreamAgent({
      settings: { enabled: false, selectionMode: "auto", agentId: null },
      clubAgents: agents,
      providers,
      activity: [
        { agentId: "agent-main", ownerMessageCount: 50, latestActivityAt: "2026-12-25T11:00:00Z" },
      ],
      nowMs,
    });
    assert.equal(disabled.effectiveEnabled, false);
    assert.equal(disabled.resolution, "disabled");
    assert.isNull(disabled.resolvedAgentId);

    // 3. auto 模式下旧 Agent 不用，自动无缝切给近 14 天更活跃的主力 Agent；未安装/error/未登录的绝不被选中
    const activity: ClubAgentActivitySample[] = [
      { agentId: "agent-old", ownerMessageCount: 1, latestActivityAt: "2026-12-12T10:00:00Z" },
      { agentId: "agent-main", ownerMessageCount: 28, latestActivityAt: "2026-12-25T11:30:00Z" },
      { agentId: "agent-broken", ownerMessageCount: 99, latestActivityAt: "2026-12-25T11:50:00Z" },
    ];
    const autoPick = selectClubMemoryDreamAgent({
      settings: { enabled: null, selectionMode: "auto", agentId: null },
      clubAgents: agents,
      providers,
      activity,
      nowMs,
    });
    assert.equal(autoPick.resolution, "ready");
    assert.equal(autoPick.resolvedAgentId, "agent-main");

    // 4. manual 模式指定了停用/故障/被删除的 Agent：严格暂停，绝不擅自换人
    for (const badId of ["agent-down", "agent-broken", "agent-gone"]) {
      const manualBad = selectClubMemoryDreamAgent({
        settings: { enabled: true, selectionMode: "manual", agentId: badId },
        clubAgents: agents,
        providers,
        activity,
        nowMs,
      });
      assert.equal(manualBad.resolution, "manual_unavailable");
      assert.isNull(manualBad.resolvedAgentId);
      assert.isNotNull(manualBad.unavailableReason);
    }
  });

  it("sanitizeOwnerUtterance strips code dumps, stack traces, and raw logs while keeping real principles", () => {
    assert.isNull(sanitizeOwnerUtterance("/compact"));
    assert.isNull(sanitizeOwnerUtterance("好的"));
    assert.isNull(sanitizeOwnerUtterance("[T3 Code: system message]"));
    assert.isNull(sanitizeOwnerUtterance("```ts\nconst x = 1;\n```"));
    assert.isNull(
      sanitizeOwnerUtterance(
        "[2026-12-25 10:00:00] ERROR failed\n    at foo (/abs/a.ts:12:3)\n    at bar (/abs/b.ts:45:6)",
      ),
    );
    assert.equal(
      sanitizeOwnerUtterance("按第一性原理和童子军法则审计一下 ```ts\nconst a = 1;\n```"),
      "按第一性原理和童子军法则审计一下",
    );
  });

  it("applyClubMemoryEdit deduplicates single lines in Markdown lists without swallowing cross-section multi-line additions", () => {
    const existing = "## UAT\n- 需要冒烟测试\n## 生产\n- 需要验收";
    // 单行等价条目应去重
    assert.equal(
      applyClubMemoryEdit(existing, {
        newContent: "  -  需要冒烟测试  ",
      }),
      existing,
    );
    // 跨节组合的多行新内容绝不误吞
    const crossSection = "## 生产\n- 需要冒烟测试";
    const updated = applyClubMemoryEdit(existing, { newContent: crossSection });
    assert.isNotNull(updated);
    assert.notEqual(updated, existing);
    assert.include(updated!, crossSection);
  });

  it.effect(
    "026_ClubMemoryDreaming migration + ClubMemoryDreamStore enforce scoped dismissals, full-table lookup beyond 30, and exponential cooldown reset",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ClubMemoryDreamStore;
        const owner = "local";
        const t1 = Date.parse("2026-12-25T10:00:00.000Z");

        // 连续两次忽略：进入 1 天 → 3 天指数冷却，并按 scopeId 隔离记录
        yield* store.recordFeedback({
          ownerScopeId: owner,
          scopeType: "owner",
          scopeId: owner,
          decision: "decline",
          topicFingerprint: "first-principles",
          summary: "是否记住第一性原理偏好",
          nowIso: "2026-12-25T10:00:00.000Z",
          nowMs: t1,
        });
        const after1 = yield* store.readState(owner);
        assert.equal(after1.consecutiveDeclines, 1);
        assert.equal(after1.cooldownUntil, computeDreamCooldownUntil(1, t1));

        yield* store.recordFeedback({
          ownerScopeId: owner,
          scopeType: "agent",
          scopeId: "agent-other",
          decision: "decline",
          topicFingerprint: "other-agent-secret-dismissal",
          summary: "其他 Agent 的拒收记录",
          nowIso: "2026-12-26T10:00:00.000Z",
          nowMs: t1 + 86_400_000,
        });
        const after2 = yield* store.readState(owner);
        assert.equal(after2.consecutiveDeclines, 2);
        assert.equal(after2.cooldownUntil, computeDreamCooldownUntil(2, t1 + 86_400_000));
        assert.equal(DREAM_COOLDOWN_DAYS[1], 3);

        // 按 scope 过滤：值班 agent-duty 绝不可见 agent-other 的拒收记录
        const dutyVisible = yield* store.listDismissals(owner, {
          scopes: [
            { scopeType: "owner", scopeId: owner },
            { scopeType: "agent", scopeId: "agent-duty" },
          ],
          limit: 30,
        });
        assert.isTrue(dutyVisible.some((d) => d.topicFingerprint === "first-principles"));
        assert.isFalse(
          dutyVisible.some((d) => d.topicFingerprint === "other-agent-secret-dismissal"),
        );

        // 写入 35 条更新的拒收后，isDismissed 仍能命中最早的第 1 条（突破 30 条窗口）
        for (let i = 0; i < 35; i += 1) {
          yield* store.recordFeedback({
            ownerScopeId: owner,
            scopeType: "owner",
            scopeId: owner,
            decision: "decline",
            topicFingerprint: `extra-topic-${i}`,
            summary: `额外主题 ${i}`,
            nowIso: DateTime.formatIso(DateTime.makeUnsafe(t1 + (i + 3) * 60_000)),
            nowMs: t1 + (i + 3) * 60_000,
          });
        }
        assert.isTrue(
          yield* store.isDismissed({
            ownerScopeId: owner,
            scopeType: "owner",
            scopeId: owner,
            topicFingerprint: "first-principles",
          }),
        );

        // 任一次确认立即清零冷却
        yield* store.recordFeedback({
          ownerScopeId: owner,
          scopeType: "owner",
          scopeId: owner,
          decision: "confirm",
          topicFingerprint: "accepted-topic",
          summary: "确认的新偏好",
          nowIso: "2026-12-27T10:00:00.000Z",
          nowMs: t1 + 2 * 86_400_000,
        });
        const afterConfirm = yield* store.readState(owner);
        assert.equal(afterConfirm.consecutiveDeclines, 0);
        assert.isNull(afterConfirm.cooldownUntil);

        const sql = yield* SqlClient.SqlClient;
        const [mig] = yield* sql<{ readonly id: number; readonly name: string }>`
          SELECT migration_id AS id, name FROM club_sql_migrations WHERE migration_id = 26
        `;
        assert.equal(mig?.name, "ClubMemoryDreaming");
      }).pipe(
        Effect.provide(
          ClubMemoryDreamStoreLayer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect(
    "ClubMemoryDreamingService enforces Hub clubHubInput privacy, multi-owner isolation, long-task tail capture, card-failure non-advancement, running=false return, and strict room-vs-agent digest isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const capturedDreamPrompts: string[] = [];
          const capturedDigestPrompts: string[] = [];
          const roomNotebookProposals: Array<{
            readonly roomId: string;
            readonly requestId: string;
          }> = [];
          const proposedCards: Array<{
            readonly agentId: string;
            readonly scope: "agent" | "owner";
            readonly summary: string;
            readonly topicFingerprint: string;
          }> = [];
          let lightGeneratorEnabled = false;
          let failCardMode: "none" | "all" | "second" = "none";
          let cardCallCount = 0;
          let digestMode: "agent" | "room" = "agent";
          const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
          const agentDigestDone = yield* Deferred.make<void>();
          const roomDigestDone = yield* Deferred.make<void>();

          const dutyAgent = makeAgent("主力助理", "inst-a", "done");
          const otherAgent = makeAgent("前端助理", "inst-b", "done");
          const currentSettings = (): ServerSettingsValue => ({
            ...DEFAULT_SERVER_SETTINGS,
            textGenerationModelSelection: {
              instanceId: ProviderInstanceId.make("tg-light"),
              model: "flash-lite",
            },
            textGenerators: lightGeneratorEnabled
              ? {
                  [ProviderInstanceId.make("tg-light")]: {
                    kind: "openaiCompatible",
                    label: "Light",
                    enabled: true,
                    baseUrl: "https://example.invalid/v1",
                    apiKey: "test",
                  },
                }
              : {},
            clubAgents: {
              "agent-duty": dutyAgent,
              "agent-other": otherAgent,
            },
            clubMemoryDreaming: {
              enabled: null,
              selectionMode: "auto",
              agentId: null,
            },
          });

          const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
          const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.sync(currentSettings),
          });
          const providersLayer = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([
              { snapshot: { getSnapshot: Effect.succeed(makeProvider("inst-a")) } } as never,
              { snapshot: { getSnapshot: Effect.succeed(makeProvider("inst-b")) } } as never,
            ]),
          });
          const memoriesLayer = Layer.mock(ClubMemories.ClubMemories)({
            ownerScope: () => "local",
            read: (scope) =>
              Effect.succeed({
                content:
                  scope === "agent"
                    ? "PRIVATE_AGENT_MEMORY_MUST_NOT_ENTER_ROOM_DIGEST"
                    : scope === "room"
                      ? "## 群规范\n现有群规范"
                      : "",
                version: 1,
                updatedAt: null,
                updatedBy: null,
              }),
            hasNotebook: (roomId) => roomId === "room-1",
            listNotebookRequests: () => Effect.succeed([]),
            proposeNotebook: (roomId, input) =>
              Effect.sync(() => {
                roomNotebookProposals.push({ roomId, requestId: input.requestId });
                Deferred.doneUnsafe(roomDigestDone, Effect.void);
                return { id: "nb-req-1", status: "pending" } as never;
              }),
            bindHub: () => undefined,
            suspendHub: () => undefined,
            clearHub: () => undefined,
            revokeNotebook: () => undefined,
          });
          const learnLayer = Layer.mock(ClubLearnRequests.ClubLearnRequests)({
            hasThreadRoomProposal: () => Effect.succeed(false),
            proposeDreamCard: (input) => {
              cardCallCount += 1;
              if (failCardMode === "all" || (failCardMode === "second" && cardCallCount === 2)) {
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "DM 投递模拟失败",
                  }),
                );
              }
              return Effect.sync(() => {
                proposedCards.push({
                  agentId: input.agentId,
                  scope: input.scope,
                  summary: input.summary,
                  topicFingerprint: input.topicFingerprint ?? "",
                });
                if (input.agentId === "agent-other") {
                  Deferred.doneUnsafe(agentDigestDone, Effect.void);
                }
                return {
                  status: "pending" as const,
                  turnItemId: TurnItemId.make(`learn:dream:${input.dreamCardKey}`),
                  dmThreadId: ThreadId.make(`dm-${input.agentId}`),
                };
              });
            },
          });
          const textGenLayer = Layer.mock(TextGeneration.TextGeneration)({
            generateTranscriptionPostProcessing: (input) =>
              Effect.sync(() => {
                capturedDreamPrompts.push(input.prompt);
                const proposals =
                  failCardMode === "second"
                    ? [
                        {
                          scope: "owner",
                          kind: "habit",
                          topicFingerprint: "first-principles",
                          summary: "最近多次强调第一性原理，是否记入长期偏好？",
                          newContent: "始终从第一性原理拆解问题。",
                        },
                        {
                          scope: "agent",
                          kind: "cleanup",
                          topicFingerprint: "agent-cleanup",
                          summary: "整理值班 Agent 记忆",
                          newContent: "保留核心经验。",
                        },
                      ]
                    : [
                        {
                          scope: "owner",
                          kind: "habit",
                          topicFingerprint: "first-principles",
                          summary: "最近多次强调第一性原理，是否记入长期偏好？",
                          newContent: "始终从第一性原理拆解问题。",
                        },
                      ];
                return {
                  transcription: JSON.stringify({ proposals }),
                };
              }),
          });
          const textGeneratorsLayer = Layer.mock(TextGenerators.TextGenerators)({
            runner: () =>
              Effect.sync(() =>
                lightGeneratorEnabled
                  ? (req: { readonly prompt: string }) => {
                      capturedDigestPrompts.push(req.prompt);
                      return Effect.succeed({
                        proposal:
                          digestMode === "room"
                            ? {
                                scope: "room" as const,
                                topicFingerprint: "release-gate",
                                summary: "群拍板：UAT 验证后直接晋升生产镜像",
                                newContent: "UAT 验收后直接晋升生产镜像，不再二次构建。",
                              }
                            : {
                                scope: "agent" as const,
                                topicFingerprint: "frontend-layout-check",
                                summary: "移动端验证须检查底部安全区",
                                newContent: "移动端布局验收必须核对 safe-area-inset-bottom。",
                              },
                      } as never);
                    }
                  : undefined,
              ),
          });
          const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromPubSub(domainEvents),
          });

          const dreamStoreLayer = ClubMemoryDreamStoreLayer.pipe(Layer.provide(sqlLayer));
          const testLayer = ClubMemoryDreamingServiceLayer.pipe(
            Layer.provideMerge(dreamStoreLayer),
            Layer.provideMerge(sqlLayer),
            Layer.provide(settingsLayer),
            Layer.provide(providersLayer),
            Layer.provide(memoriesLayer),
            Layer.provide(learnLayer),
            Layer.provide(textGenLayer),
            Layer.provide(textGeneratorsLayer),
            Layer.provide(orchestratorLayer),
          );

          yield* Effect.gen(function* () {
            yield* runMigrations();
            const sql = yield* SqlClient.SqlClient;
            const service = yield* ClubMemoryDreamingService;
            const store = yield* ClubMemoryDreamStore;

            const insertThread = (
              id: string,
              title: string,
              club: Record<string, unknown>,
              settledAt: string | null = null,
              updatedAt = "2026-12-25T10:00:00.000Z",
            ) =>
              sql`
                INSERT INTO orchestration_v2_projection_threads (
                  thread_id, project_id, title, default_provider, provider_instance_id,
                  runtime_mode, interaction_mode, active_provider_thread_id,
                  created_at, updated_at, archived_at, deleted_at, payload_json
                ) VALUES (
                  ${id}, 'proj-1', ${title}, 'inst-a', 'inst-a',
                  'full-access', 'default', NULL,
                  ${updatedAt}, ${updatedAt}, NULL, NULL,
                  ${JSON.stringify({
                    id,
                    title,
                    club,
                    lineage: { relationshipToParent: "root", sideChat: false },
                    settledAt,
                    archivedAt: null,
                  })}
                )
              `;

            const insertMessage = (
              id: string,
              threadId: string,
              role: "user" | "assistant",
              text: string,
              createdAt: string,
              extra: Record<string, unknown> = {},
            ) =>
              sql`
                INSERT INTO orchestration_v2_projection_messages (
                  message_id, thread_id, run_id, node_id, role, streaming,
                  created_at, updated_at, payload_json, search_text
                ) VALUES (
                  ${id}, ${threadId}, NULL, NULL, ${role}, 0,
                  ${createdAt}, ${createdAt},
                  ${JSON.stringify({ text, createdBy: "user", ...extra })},
                  ${text}
                )
              `;

            // 预埋一条其他 Agent 的拒收记录，验证绝不泄露给值班 Agent
            yield* store.recordFeedback({
              ownerScopeId: "local",
              scopeType: "agent",
              scopeId: "agent-other",
              decision: "decline",
              topicFingerprint: "secret-other-dismissal",
              summary: "OTHER_AGENT_DISMISSAL_MUST_NOT_LEAK",
              nowIso: "2026-12-24T08:00:00.000Z",
              nowMs: Date.parse("2026-12-24T08:00:00.000Z"),
            });
            yield* store.recordFeedback({
              ownerScopeId: "local",
              scopeType: "owner",
              scopeId: "local",
              decision: "confirm",
              topicFingerprint: "reset-init",
              summary: "reset",
              nowIso: "2026-12-24T09:00:00.000Z",
              nowMs: Date.parse("2026-12-24T09:00:00.000Z"),
            });

            // 1. 主力私聊含本 Owner 发言与明确标记其他 Owner 的消息；群聊含 Hub 包装历史记录
            yield* insertThread("th-dm-duty", "主力私聊", { kind: "dm", agentId: "agent-duty" });
            yield* insertMessage(
              "m-1",
              "th-dm-duty",
              "user",
              "每次代码改动都先从第一性原理思考，不要打补丁。",
              "2026-12-25T09:00:00.000Z",
            );
            yield* insertMessage(
              "m-other-owner-dm",
              "th-dm-duty",
              "user",
              "OTHER_OWNER_LOCAL_DM_MUST_NOT_LEAK",
              "2026-12-25T09:02:00.000Z",
              { context: { clubMemoryInput: { ownerScopeId: "hub:other-owner" } } },
            );

            // 非值班 Agent 群聊有大量同事发言，验证绝不影响自动值班选人（仍选 agent-duty）
            yield* insertThread("th-room-other", "前端群", {
              kind: "room",
              agentId: "agent-other",
              hubRoomId: "room-2",
            });
            for (let i = 0; i < 10; i += 1) {
              yield* insertMessage(
                `m-colleague-spam-${i}`,
                "th-room-other",
                "user",
                `同事发言 ${i} 很长一段话用于测试活跃度隔离`,
                DateTime.formatIso(
                  DateTime.makeUnsafe(Date.parse("2026-12-25T09:05:00.000Z") + i * 1000),
                ),
                {
                  context: {
                    clubHubInput: { isOwner: false, text: `同事发言 ${i}` },
                    clubMemoryInput: { ownerScopeId: "other-colleague" },
                  },
                },
              );
            }

            // Hub 群聊中 Owner 触发的消息：message.text 含历史同事对话，clubHubInput.text 仅含 Owner 原话
            yield* insertThread("th-room-1", "核心群", {
              kind: "room",
              agentId: "agent-duty",
              hubRoomId: "room-1",
            });
            yield* insertMessage(
              "m-room-owner",
              "th-room-1",
              "user",
              "[历史群聊]\n同事甲: COLLEAGUE_HISTORY_IN_WRAPPER_MUST_NOT_LEAK\nOwner: 记得按童子军法则顺手清理坏味道。",
              "2026-12-25T09:10:00.000Z",
              {
                context: {
                  clubHubInput: {
                    isOwner: true,
                    text: "记得按童子军法则顺手清理触达范围内的坏味道。",
                  },
                  clubMemoryInput: { ownerScopeId: "local" },
                },
              },
            );
            // 历史群消息仅有 ownerScopeId 无 clubHubInput：必须跳过，绝不回退读 message.text 泄露同事原话
            yield* insertMessage(
              "m-room-legacy-no-hubinput",
              "th-room-1",
              "user",
              "LEGACY_HUB_WRAPPER_COLLEAGUE_MUST_NOT_LEAK",
              "2026-12-23T09:10:00.000Z",
              {
                context: {
                  clubMemoryInput: { ownerScopeId: "local" },
                },
              },
            );

            // 长任务（90 条消息）：验证取到最后一条真实结论，而非第 59 条
            yield* insertThread(
              "th-task-duty",
              "主力长任务",
              { kind: "task", agentId: "agent-duty" },
              "2026-12-25T09:30:00.000Z",
            );
            for (let i = 0; i < 90; i += 1) {
              yield* insertMessage(
                `m-long-${i}`,
                "th-task-duty",
                "assistant",
                i === 89 ? "FINAL_LONG_TASK_CONCLUSION_90" : `早期中间输出 ${i}`,
                DateTime.formatIso(
                  DateTime.makeUnsafe(Date.parse("2026-12-25T08:00:00.000Z") + i * 1000),
                ),
              );
            }

            // 2. 全部失败与部分发卡失败均返回 failed、保留错误且绝不推进游标，且返回 status.running === false
            failCardMode = "all";
            const failedDeliveryRun = yield* service.runNow();
            assert.equal(failedDeliveryRun.outcome, "failed");
            assert.equal(failedDeliveryRun.status.running, false);
            assert.isNull((yield* store.readState("local")).lastDreamAt);

            failCardMode = "second";
            cardCallCount = 0;
            const partialFailedRun = yield* service.runNow();
            assert.equal(partialFailedRun.outcome, "failed");
            assert.equal(partialFailedRun.proposedCount, 1);
            assert.equal(partialFailedRun.status.running, false);
            const stateAfterPartial = yield* store.readState("local");
            assert.isNull(stateAfterPartial.lastDreamAt);
            assert.isNotNull(stateAfterPartial.lastError);
            failCardMode = "none";

            // 3. 正常跑一次手动 Dreaming：验证隐私隔离 + 历史无 clubHubInput 跳过 + 长任务尾结论 + running=false
            const firstRun = yield* service.runNow();
            assert.equal(firstRun.outcome, "proposed", firstRun.message);
            assert.equal(firstRun.proposedCount, 1);
            assert.equal(firstRun.agentId, "agent-duty");
            assert.equal(firstRun.status.running, false);
            const dreamPrompt = capturedDreamPrompts.at(-1)!;
            assert.include(dreamPrompt, "第一性原理");
            assert.include(dreamPrompt, "童子军法则");
            assert.include(dreamPrompt, "FINAL_LONG_TASK_CONCLUSION_90");
            assert.notInclude(dreamPrompt, "COLLEAGUE_HISTORY_IN_WRAPPER_MUST_NOT_LEAK");
            assert.notInclude(dreamPrompt, "LEGACY_HUB_WRAPPER_COLLEAGUE_MUST_NOT_LEAK");
            assert.notInclude(dreamPrompt, "OTHER_OWNER_LOCAL_DM_MUST_NOT_LEAK");
            assert.notInclude(dreamPrompt, "OTHER_AGENT_DISMISSAL_MUST_NOT_LEAK");

            // 4. 启动事件监听：验证非值班 Agent 个人结案与群任务结案（requestId 合法且不泄露私人记忆）
            yield* service.start();
            yield* Effect.yieldNow;

            const makeSettledEvent = (
              threadId: string,
              settledIso: string,
              club: Record<string, unknown>,
            ) =>
              ({
                id: EventId.make(`evt-${threadId}`),
                threadId: ThreadId.make(threadId),
                occurredAt: DateTime.makeUnsafe(settledIso),
                type: "thread.settled" as const,
                payload: {
                  id: ThreadId.make(threadId),
                  projectId: ProjectId.make("proj-1"),
                  title: "已结案测试任务",
                  club,
                  lineage: { relationshipToParent: "root", sideChat: false },
                  settledAt: DateTime.makeUnsafe(settledIso),
                  archivedAt: null,
                } as unknown as OrchestrationV2AppThread,
              }) as unknown as OrchestrationV2DomainEvent;

            // 未配轻量模型时跳过
            yield* PubSub.publish(
              domainEvents,
              makeSettledEvent("th-no-light", "2026-12-25T10:05:00.000Z", {
                kind: "task",
                agentId: "agent-other",
              }),
            );
            for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
            assert.equal(capturedDigestPrompts.length, 0);

            // 启用轻量模型：个人任务结案 → 生成 agent 卡片
            lightGeneratorEnabled = true;
            digestMode = "agent";
            yield* insertThread(
              "th-task-other-2",
              "移动端底部安全区修复",
              { kind: "task", agentId: "agent-other" },
              "2026-12-25T10:10:00.000Z",
            );
            yield* insertMessage(
              "m-task-other-2-u",
              "th-task-other-2",
              "user",
              "修复底部输入框被 iPhone 底部手势条遮挡的问题。",
              "2026-12-25T10:08:00.000Z",
            );
            yield* insertMessage(
              "m-task-other-2-a",
              "th-task-other-2",
              "assistant",
              "已补齐 safe-area-inset-bottom 并通过实机验证。",
              "2026-12-25T10:09:00.000Z",
            );
            yield* PubSub.publish(
              domainEvents,
              makeSettledEvent("th-task-other-2", "2026-12-25T10:10:00.000Z", {
                kind: "task",
                agentId: "agent-other",
              }),
            );
            yield* Deferred.await(agentDigestDone);
            assert.isTrue(
              proposedCards.some(
                (card) =>
                  card.agentId === "agent-other" &&
                  card.topicFingerprint === "frontend-layout-check",
              ),
            );

            // 群任务结案 → requestId 符合 Hub 契约且绝不把私人 Agent 记忆或拒收记录送入模型
            digestMode = "room";
            yield* insertThread(
              "th-hub-task-1",
              "发布流程拍板",
              { kind: "task", agentId: "agent-other", hubRoomId: "room-1" },
              "2026-12-25T10:15:00.000Z",
            );
            yield* insertMessage(
              "m-hub-task-1-u",
              "th-hub-task-1",
              "user",
              "包装文本",
              "2026-12-25T10:12:00.000Z",
              {
                context: {
                  clubHubInput: { isOwner: true, text: "大家确认 UAT 验收后直接晋升生产镜像" },
                  clubMemoryInput: {
                    hubDispatchId: "dispatch-hub-1",
                    notebookRoomId: "room-1",
                    ownerScopeId: "local",
                  },
                },
              },
            );
            yield* insertMessage(
              "m-hub-task-1-a",
              "th-hub-task-1",
              "assistant",
              "已达成一致：UAT 通过后直接晋升生产镜像。",
              "2026-12-25T10:14:00.000Z",
            );
            yield* PubSub.publish(
              domainEvents,
              makeSettledEvent("th-hub-task-1", "2026-12-25T10:15:00.000Z", {
                kind: "task",
                agentId: "agent-other",
                hubRoomId: "room-1",
              }),
            );
            yield* Deferred.await(roomDigestDone);
            assert.equal(roomNotebookProposals.length, 1);
            assert.match(roomNotebookProposals[0]!.requestId, /^[A-Za-z0-9_-]+$/u);
            const roomDigestPrompt = capturedDigestPrompts.at(-1)!;
            assert.notInclude(roomDigestPrompt, "PRIVATE_AGENT_MEMORY_MUST_NOT_ENTER_ROOM_DIGEST");
            assert.notInclude(roomDigestPrompt, "OTHER_AGENT_DISMISSAL_MUST_NOT_LEAK");
          }).pipe(Effect.provide(testLayer));
        }),
      ),
  );
});
