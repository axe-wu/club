// @effect-diagnostics nodeBuiltinImport:off -- 由确认卡稳定生成幂等操作编号。
import * as NodeCrypto from "node:crypto";
import {
  applyClubMemoryEdit,
  CLUB_PRIVATE_MEMORY_MAX_BYTES,
  CLUB_ROOM_MEMORY_MAX_BYTES,
  ClubLearnRequestError,
  type ClubMemoryError,
  type ClubMemoryScope,
  type ClubMemoryEdit,
  CommandId,
  type ClubLearnRequestAnswerInput,
  type OrchestrationV2LearnRequestTarget,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { findClubDirectMessage, makeCardDmOpener } from "./ClubDirectMessages.ts";
import * as ClubMemories from "./ClubMemories.ts";
import { ClubMemoryDreamStore, normalizeDreamTopicFingerprint } from "./ClubMemoryDreamStore.ts";

export const operationIdFor = (turnItemId: TurnItemId) =>
  NodeCrypto.createHash("sha256").update(turnItemId).digest("hex");

type LearnRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "learn_request" }>;

export interface ClubLearnProposeInput {
  readonly summary: string;
  readonly content?: string;
  readonly scope?: ClubMemoryScope;
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly target?: OrchestrationV2LearnRequestTarget | undefined;
  readonly skillName?: string | undefined;
  readonly clientRequestId?: string | undefined;
}

export interface ClubLearnProposeResult {
  readonly status: "pending" | "saved" | "declined" | "failed";
  readonly turnItemId: TurnItemId;
  readonly targetPath: string;
  readonly roomRequestId?: string;
  readonly deliveredToThreadId?: ThreadId;
  readonly note?: string;
}

const HUB_PERSONAL_DELIVERY_NOTE =
  "已将个人记忆确认卡投递到你与 Owner 的私聊会话，待 Owner 在私聊中微调、确认或忽略后才会写入。";
const MAX_PENDING_LEARN_CARDS_PER_RUN = 3;
const MEMORY_MERGE_REMINDER_RATIO = 0.75;
const SAME_THREAD_DECLINED_NOTE =
  "提示：当前会话已有被用户忽略的同类记忆建议，非用户明确要求“记住”时请勿继续反复提议。";
const CAPACITY_MERGE_REMINDER_NOTE =
  "提示：该份记忆已用超 75% 容量，后续建议优先传入 oldContent 原位合并或精简旧条目，避免写满超限。";

function normalizeLearnSummary(text: string): string {
  return text
    .replace(/^来自(?:群聊|群任务)(?:「[^」]*」)?：/u, "")
    .normalize("NFC")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/iu;

export function resolveLearnTargetPath(
  target: OrchestrationV2LearnRequestTarget,
  skillName?: string,
): { readonly targetPath: string; readonly normalizedSkillName?: string } | null {
  if (target === "memory") return null;
  if (target === "rules") return { targetPath: "AGENTS.md" };
  const raw = skillName?.trim() ?? "";
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  if (!slug || !SKILL_NAME_PATTERN.test(slug)) return null;
  return {
    targetPath: `.agents/skills/${slug}/SKILL.md`,
    normalizedSkillName: slug,
  };
}

function normalizeEntry(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

export function mergeLearnedContent(input: {
  readonly existing: string | null;
  readonly target: Exclude<OrchestrationV2LearnRequestTarget, "memory">;
  readonly summary: string;
  readonly content: string;
  readonly skillName?: string | undefined;
  readonly dateIso: string;
}): string {
  const entry = normalizeEntry(input.content);
  const existing = input.existing === null ? "" : normalizeEntry(input.existing);
  const dateTag = input.dateIso.slice(0, 10);

  if (input.target === "skill") {
    if (existing.length === 0) {
      const name = input.skillName ?? "learned-skill";
      const safeDescription = input.summary.replace(/\s+/gu, " ").trim().replace(/"/gu, '\\"');
      return `---\nname: ${name}\ndescription: "${safeDescription}"\n---\n\n${entry}\n`;
    }
    if (existing.includes(entry)) return `${existing}\n`;
    return `${existing}\n\n## ${input.summary} (${dateTag})\n\n${entry}\n`;
  }

  const defaultHeading = "# 项目规范";
  const formattedBlock =
    entry.startsWith("- ") || entry.startsWith("## ")
      ? entry
      : `- **${input.summary}**（${dateTag}）：${entry}`;

  if (existing.length === 0) {
    return `${defaultHeading}\n\n${formattedBlock}\n`;
  }
  if (existing.includes(entry) || existing.includes(formattedBlock)) {
    return `${existing}\n`;
  }
  return `${existing}\n\n${formattedBlock}\n`;
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";

const DREAM_LEARN_ITEM_PREFIX = "learn:dream:";

export interface ClubDreamCardProposeInput {
  readonly agentId: string;
  readonly scope: "owner" | "agent";
  readonly scopeId: string;
  readonly summary: string;
  readonly oldContent?: string | undefined;
  readonly newContent: string;
  readonly dreamCardKey: string;
  readonly topicFingerprint?: string | undefined;
}

export interface ClubDreamCardProposeResult {
  readonly status: "pending" | "saved" | "declined" | "failed" | "skipped";
  readonly turnItemId: TurnItemId;
  readonly dmThreadId: ThreadId;
}

export class ClubLearnRequests extends Context.Service<
  ClubLearnRequests,
  {
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: ClubLearnProposeInput,
    ) => Effect.Effect<ClubLearnProposeResult, OrchestratorMcpFailure>;
    readonly proposeDreamCard: (
      input: ClubDreamCardProposeInput,
    ) => Effect.Effect<ClubDreamCardProposeResult, OrchestratorMcpFailure>;
    readonly hasThreadRoomProposal: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly answer: (
      input: ClubLearnRequestAnswerInput,
      ownerAuthorized: boolean,
    ) => Effect.Effect<void, ClubLearnRequestError>;
  }
>()("t3/club/ClubLearnRequests") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const proposeLocks = yield* KeyedLock.make<RunId>();
  const answerLocks = yield* KeyedLock.make<TurnItemId>();
  const fileLocks = yield* KeyedLock.make<string>();
  const memories = yield* ClubMemories.ClubMemories;
  const dreamStore = Option.getOrUndefined(yield* Effect.serviceOption(ClubMemoryDreamStore));
  const openCardDm = yield* makeCardDmOpener;
  const roomProposalsByRun = new Map<
    RunId,
    Map<string, { readonly status: string; readonly summary: string }>
  >();
  const roomProposedThreads = new Set<ThreadId>();

  const hasThreadRoomProposal: ClubLearnRequests["Service"]["hasThreadRoomProposal"] = (threadId) =>
    Effect.sync(() => roomProposedThreads.has(threadId));

  const resolveAgentDmThreadId = Effect.fn("ClubLearnRequests.resolveAgentDmThreadId")(function* (
    agentId: string,
  ) {
    const { existing } = yield* findClubDirectMessage(agentId).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `查找 Agent 私聊会话失败：${errorMessage(cause)}`,
          }),
      ),
    );
    if (existing !== undefined) return existing.id;
    if (!openCardDm) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "暂时无法打开该 Agent 的私聊会话以投递记忆确认卡。",
      });
    }
    const opened = yield* openCardDm(agentId);
    return opened.threadId;
  });

  const readCard = (threadId: ThreadId, turnItemId: TurnItemId) =>
    threadManagement
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["learn_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) => {
          const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
          return item?.type === "learn_request" && records.thread.deletedAt === null
            ? { thread: records.thread, item }
            : undefined;
        }),
      );

  const propose: ClubLearnRequests["Service"]["propose"] = Effect.fn("ClubLearnRequests.propose")(
    function* (scope, input) {
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "club_memory_learn",
      );
      const threadId = threadScope.thread.threadId;
      const target: OrchestrationV2LearnRequestTarget = input.target ?? "memory";
      const resolved = resolveLearnTargetPath(target, input.skillName);
      if (target !== "memory" && resolved === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: '保存为技能时请提供有效的英文/数字短名称（如 skillName: "release-check"）。',
        });
      }

      const shell = yield* threadManagement.getThreadShell(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `读取当前会话失败：${errorMessage(cause)}`,
            }),
        ),
      );
      if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "当前会话不存在或已归档。",
        });
      }
      const runId: RunId | null = shell.activeRunId;
      if (runId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "只能在正在执行的会话轮次里弹出记忆确认卡。",
        });
      }

      return yield* proposeLocks.withLock(
        runId,
        Effect.gen(function* () {
          const records = yield* threadManagement
            .getThreadRecords(threadId, ["runs", "turnItems"], {
              turnItemTypes: ["learn_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `读取会话记录失败：${errorMessage(cause)}`,
                  }),
              ),
            );
          const run = records.runs.find((candidate) => candidate.id === runId);
          if (run === undefined || run.rootNodeId === null) {
            return yield* new OrchestratorMcpFailure({
              code: "parent_not_active",
              message: "未找到当前活动轮次。",
            });
          }

          const turnItemId = input.clientRequestId
            ? TurnItemId.make(`learn:${runId}:${input.clientRequestId}`)
            : TurnItemId.make(`learn:${runId}:${yield* random.uuidV4()}`);
          const roomRequestId = operationIdFor(turnItemId);

          const existing = records.turnItems.find(
            (candidate): candidate is LearnRequestItem =>
              candidate.type === "learn_request" && candidate.id === turnItemId,
          );
          if (existing !== undefined) {
            return {
              status: existing.learnStatus,
              turnItemId: existing.id,
              targetPath: existing.targetPath,
            };
          }

          const summary = input.summary.trim();
          const newContent = input.newContent ?? input.content?.trim() ?? "";
          const club = shell.club;
          const sourceRoomId =
            club?.kind === "room" || club?.kind === "task" ? club.hubRoomId : undefined;
          const memoryScope =
            target === "memory" ? (input.scope ?? (sourceRoomId ? "room" : "owner")) : undefined;
          const normalizedSummary = normalizeLearnSummary(summary);
          const provenance =
            memoryScope && (sourceRoomId || memoryScope === "owner")
              ? (yield* threadManagement
                  .getThreadRecords(threadId, ["messages"], {
                    messageIds: [run.userMessageId],
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: errorMessage(cause),
                        }),
                    ),
                  )).messages.find(({ id }) => id === run.userMessageId)?.context?.clubMemoryInput
              : undefined;

          const localLearnItems = records.turnItems.filter(
            (candidate): candidate is LearnRequestItem => candidate.type === "learn_request",
          );
          // 群聊/群任务里提议的私人记忆卡落在 Agent DM，通过源 runId 前缀归集计数与拒收检查。
          let dmOriginatedItems: ReadonlyArray<LearnRequestItem> = [];
          if (sourceRoomId !== undefined && club?.agentId !== undefined) {
            const { existing: dmThread } = yield* findClubDirectMessage(club.agentId).pipe(
              Effect.provideService(
                ThreadManagementService.ThreadManagementService,
                threadManagement,
              ),
              Effect.orElseSucceed(() => ({ existing: undefined })),
            );
            if (dmThread !== undefined) {
              const dmRecords = yield* threadManagement
                .getThreadRecords(dmThread.id, ["turnItems"], {
                  turnItemTypes: ["learn_request"],
                  messageRoles: [],
                })
                .pipe(Effect.orElseSucceed(() => undefined));
              if (dmRecords !== undefined) {
                const runPrefixes = records.runs.map((candidate) => `learn:${candidate.id}:`);
                dmOriginatedItems = dmRecords.turnItems.filter(
                  (candidate): candidate is LearnRequestItem =>
                    candidate.type === "learn_request" &&
                    runPrefixes.some((prefix) => candidate.id.startsWith(prefix)),
                );
              }
            }
          }
          const existingInDmByRun = dmOriginatedItems.find(
            (candidate) => candidate.id === turnItemId,
          );
          if (existingInDmByRun !== undefined) {
            return {
              status: existingInDmByRun.learnStatus,
              turnItemId: existingInDmByRun.id,
              targetPath: existingInDmByRun.targetPath,
              deliveredToThreadId: existingInDmByRun.threadId,
              ...(existingInDmByRun.learnStatus === "pending"
                ? { note: HUB_PERSONAL_DELIVERY_NOTE }
                : {}),
            };
          }

          const proposeError = (error: ClubMemoryError) =>
            new OrchestratorMcpFailure({
              code: error.code === "forbidden" ? "capability_denied" : "invalid_request",
              message: error.message,
            });
          const hubRequestsResult =
            sourceRoomId !== undefined
              ? yield* memories.listNotebookRequests(sourceRoomId).pipe(Effect.result)
              : undefined;
          if (hubRequestsResult?._tag === "Failure" && memoryScope === "room") {
            return yield* proposeError(hubRequestsResult.failure);
          }
          const hubRequests =
            hubRequestsResult?._tag === "Success" ? hubRequestsResult.success : undefined;
          const runRoomMap = roomProposalsByRun.get(runId);
          if (memoryScope === "room") {
            const existingHubReq = hubRequests?.find((req) => req.id === roomRequestId);
            if (existingHubReq !== undefined) {
              return {
                status: existingHubReq.status,
                turnItemId,
                targetPath: "room",
                roomRequestId: existingHubReq.id,
              };
            }
          }

          const allThreadLearnItems = [...localLearnItems, ...dmOriginatedItems];
          const runPrefix = `learn:${runId}:`;
          const pendingRoomIds = new Set<string>();
          if (hubRequests !== undefined) {
            for (const req of hubRequests) {
              if (req.sourceRoomId !== sourceRoomId || req.status !== "pending") continue;
              const matchesRunSeq =
                provenance?.hubMessageSeq !== undefined &&
                req.sourceSeq === provenance.hubMessageSeq &&
                (club?.agentId === undefined || req.agentId === club.agentId);
              if (matchesRunSeq || runRoomMap?.has(req.id)) {
                pendingRoomIds.add(req.id);
              }
            }
          }
          if (runRoomMap !== undefined) {
            for (const [reqId, tracked] of runRoomMap) {
              const hubKnown = hubRequests?.find((req) => req.id === reqId);
              if (hubKnown !== undefined) {
                if (hubKnown.status === "pending") pendingRoomIds.add(reqId);
              } else if (tracked.status === "pending") {
                pendingRoomIds.add(reqId);
              }
            }
          }
          const pendingInRun =
            localLearnItems.filter(
              (candidate) => candidate.runId === runId && candidate.learnStatus === "pending",
            ).length +
            dmOriginatedItems.filter(
              (candidate) =>
                candidate.id.startsWith(runPrefix) && candidate.learnStatus === "pending",
            ).length +
            pendingRoomIds.size;
          if (pendingInRun >= MAX_PENDING_LEARN_CARDS_PER_RUN) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `本轮已有 ${pendingInRun} 张待确认记忆卡（单轮上限 ${MAX_PENDING_LEARN_CARDS_PER_RUN} 张），请合并为更精炼的一条或等待用户处理后再提议。`,
            });
          }

          const sameTargetPath = memoryScope ?? resolved?.targetPath;
          const declinedSummaries: string[] = allThreadLearnItems
            .filter(
              (candidate) =>
                candidate.learnStatus === "declined" &&
                (memoryScope !== undefined
                  ? candidate.scope === memoryScope
                  : candidate.targetPath === sameTargetPath),
            )
            .map((candidate) => candidate.summary);
          if (memoryScope === "room" && hubRequests !== undefined) {
            for (const req of hubRequests) {
              if (req.sourceRoomId === sourceRoomId && req.status === "declined") {
                declinedSummaries.push(req.summary);
              }
            }
          }
          if (
            declinedSummaries.some(
              (declinedSummary) => normalizeLearnSummary(declinedSummary) === normalizedSummary,
            )
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "用户已在当前会话忽略过相同主题的记忆建议，请勿重复提议。",
            });
          }
          const notes: string[] = [];
          if (declinedSummaries.length > 0) {
            notes.push(SAME_THREAD_DECLINED_NOTE);
          }
          const edit: ClubMemoryEdit = {
            ...(input.oldContent === undefined ? {} : { oldContent: input.oldContent }),
            newContent,
          };
          if (memoryScope === "room") {
            if (!sourceRoomId || !provenance?.hubDispatchId || !provenance.notebookRoomId) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "当前触发消息没有可写入的群记忆",
              });
            }
            if (input.oldContent === undefined) {
              const roomCurrent = yield* memories
                .read("room", provenance.notebookRoomId)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (
                roomCurrent &&
                Buffer.byteLength(roomCurrent.content) >=
                  Math.floor(CLUB_ROOM_MEMORY_MAX_BYTES * MEMORY_MERGE_REMINDER_RATIO)
              ) {
                notes.push(CAPACITY_MERGE_REMINDER_NOTE);
              }
            }
            const request = yield* memories
              .proposeNotebook(sourceRoomId, {
                dispatchId: provenance.hubDispatchId,
                requestId: roomRequestId,
                summary,
                ...edit,
              })
              .pipe(Effect.mapError(proposeError));
            let trackedForRun = roomProposalsByRun.get(runId);
            if (!trackedForRun) {
              if (roomProposalsByRun.size >= 200) roomProposalsByRun.clear();
              trackedForRun = new Map();
              roomProposalsByRun.set(runId, trackedForRun);
            }
            trackedForRun.set(request.id, { status: request.status, summary: request.summary });
            roomProposedThreads.add(threadId);
            if (roomProposedThreads.size > 500) roomProposedThreads.clear();
            const combinedNote = notes.length > 0 ? notes.join("\n") : undefined;
            return {
              status: request.status,
              turnItemId,
              targetPath: "room",
              roomRequestId: request.id,
              ...(combinedNote !== undefined ? { note: combinedNote } : {}),
            };
          }

          const ownerScopeId = memories.ownerScope();
          const scopeId =
            memoryScope === "agent"
              ? club?.agentId
              : memoryScope === "owner"
                ? ownerScopeId
                : undefined;
          if (memoryScope !== undefined) {
            const requiresOwnerProvenance = sourceRoomId !== undefined || memoryScope === "owner";
            if (
              scopeId === undefined ||
              (requiresOwnerProvenance &&
                (ownerScopeId === undefined || provenance?.ownerScopeId !== ownerScopeId))
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "当前对话无法提议这份私人记忆",
              });
            }
            const current = yield* memories
              .read(memoryScope, scopeId)
              .pipe(Effect.mapError(proposeError));
            if (applyClubMemoryEdit(current.content, edit) === null) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: ClubMemories.CLUB_MEMORY_CONFLICT,
              });
            }
            if (
              input.oldContent === undefined &&
              Buffer.byteLength(current.content) >=
                Math.floor(CLUB_PRIVATE_MEMORY_MAX_BYTES * MEMORY_MERGE_REMINDER_RATIO)
            ) {
              notes.push(CAPACITY_MERGE_REMINDER_NOTE);
            }
          } else if (newContent.trim() === "") {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "请提供要保存的内容",
            });
          }

          const deliverToAgentDm =
            sourceRoomId !== undefined &&
            (memoryScope === "agent" || memoryScope === "owner") &&
            club?.agentId !== undefined;
          let targetThreadId: ThreadId = threadId;
          let cardRunId: RunId | null = runId;
          let cardNodeId = run.rootNodeId as typeof run.rootNodeId | null;
          let cardSummary = summary;
          if (deliverToAgentDm) {
            targetThreadId = yield* resolveAgentDmThreadId(club.agentId);
            cardRunId = null;
            cardNodeId = null;
            const sourceKindLabel = club.kind === "task" ? "群任务" : "群聊";
            const sourceTitle = shell.title.trim();
            const sourcePrefix = sourceTitle
              ? `来自${sourceKindLabel}「${sourceTitle}」：`
              : `来自${sourceKindLabel}：`;
            cardSummary = summary.startsWith(sourcePrefix) ? summary : `${sourcePrefix}${summary}`;
          }

          const content = newContent.trim() || input.oldContent?.trim() || summary;
          const targetPath = memoryScope ?? resolved!.targetPath;
          yield* threadManagement
            .dispatch({
              type: "learn_request.record",
              commandId: CommandId.make(`learn-request:${turnItemId}:create`),
              threadId: targetThreadId,
              runId: cardRunId,
              nodeId: cardNodeId,
              turnItemId,
              summary: cardSummary,
              content,
              target,
              targetPath,
              ...(memoryScope === undefined
                ? {}
                : { scope: memoryScope, scopeId: scopeId!, ...edit }),
              ...(resolved?.normalizedSkillName === undefined
                ? {}
                : { skillName: resolved.normalizedSkillName }),
              learnStatus: "pending",
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `弹出记忆确认卡失败：${errorMessage(cause)}`,
                  }),
              ),
            );

          if (deliverToAgentDm) {
            notes.unshift(HUB_PERSONAL_DELIVERY_NOTE);
          }
          const combinedNote = notes.length > 0 ? notes.join("\n") : undefined;
          return {
            status: "pending" as const,
            turnItemId,
            targetPath,
            ...(deliverToAgentDm ? { deliveredToThreadId: targetThreadId } : {}),
            ...(combinedNote !== undefined ? { note: combinedNote } : {}),
          };
        }),
      );
    },
  );

  const proposeDreamCard: ClubLearnRequests["Service"]["proposeDreamCard"] = Effect.fn(
    "ClubLearnRequests.proposeDreamCard",
  )(function* (input) {
    const dmThreadId = yield* resolveAgentDmThreadId(input.agentId);
    const topicPart = normalizeDreamTopicFingerprint(input.topicFingerprint ?? input.summary);
    const turnItemId = TurnItemId.make(
      topicPart
        ? `${DREAM_LEARN_ITEM_PREFIX}${input.dreamCardKey}:${topicPart}`
        : `${DREAM_LEARN_ITEM_PREFIX}${input.dreamCardKey}`,
    );
    const existing = yield* readCard(dmThreadId, turnItemId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `读取 Dreaming 记忆确认卡失败：${errorMessage(cause)}`,
          }),
      ),
    );
    if (existing !== undefined) {
      return {
        status: existing.item.learnStatus,
        turnItemId: existing.item.id,
        dmThreadId,
      };
    }
    const edit: ClubMemoryEdit = {
      ...(input.oldContent === undefined ? {} : { oldContent: input.oldContent }),
      newContent: input.newContent,
    };
    const current = yield* memories.read(input.scope, input.scopeId).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: error.message,
          }),
      ),
    );
    const merged = applyClubMemoryEdit(current.content, edit);
    if (
      merged === null ||
      merged === current.content ||
      Buffer.byteLength(merged) > CLUB_PRIVATE_MEMORY_MAX_BYTES ||
      merged.includes("\0")
    ) {
      return {
        status: "skipped" as const,
        turnItemId,
        dmThreadId,
      };
    }
    const summary = input.summary.trim().slice(0, 160);
    const content = input.newContent.trim() || input.oldContent?.trim() || summary;
    yield* threadManagement
      .dispatch({
        type: "learn_request.record",
        commandId: CommandId.make(`learn-request:${turnItemId}:create`),
        threadId: dmThreadId,
        runId: null,
        nodeId: null,
        turnItemId,
        summary,
        content,
        target: "memory",
        targetPath: input.scope,
        scope: input.scope,
        scopeId: input.scopeId,
        ...edit,
        learnStatus: "pending",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `投递 Dreaming 记忆确认卡失败：${errorMessage(cause)}`,
            }),
        ),
      );
    return {
      status: "pending" as const,
      turnItemId,
      dmThreadId,
    };
  });

  const recordDreamDecision = (
    item: LearnRequestItem,
    decision: "confirm" | "decline",
  ): Effect.Effect<void> => {
    if (!dreamStore || !item.id.startsWith(DREAM_LEARN_ITEM_PREFIX)) return Effect.void;
    if (item.scope !== "owner" && item.scope !== "agent") return Effect.void;
    const ownerScopeId = memories.ownerScope();
    if (!ownerScopeId) return Effect.void;
    const suffix = item.id.slice(DREAM_LEARN_ITEM_PREFIX.length);
    const colon = suffix.indexOf(":");
    const topicFingerprint = colon >= 0 ? suffix.slice(colon + 1) : item.summary;
    return Effect.gen(function* () {
      const now = yield* DateTime.now;
      yield* dreamStore.recordFeedback({
        ownerScopeId,
        scopeType: item.scope as "owner" | "agent",
        scopeId: item.scopeId ?? (item.scope === "owner" ? ownerScopeId : ""),
        decision,
        topicFingerprint,
        summary: item.summary,
        nowIso: DateTime.formatIso(now),
        nowMs: DateTime.toEpochMillis(now),
      });
    });
  };

  const answer: ClubLearnRequests["Service"]["answer"] = Effect.fn("ClubLearnRequests.answer")(
    function* (input, ownerAuthorized) {
      if (!ownerAuthorized) {
        return yield* new ClubLearnRequestError({
          code: "forbidden",
          message: "只有 Owner 可以确认这条记忆",
        });
      }
      return yield* answerLocks.withLock(
        input.turnItemId,
        Effect.gen(function* () {
          const found = yield* readCard(input.threadId, input.turnItemId).pipe(
            Effect.mapError(
              (cause) =>
                new ClubLearnRequestError({
                  code: "not_found",
                  message: `读取记忆确认卡失败：${errorMessage(cause)}`,
                }),
            ),
          );
          if (found === undefined || (found.item.runId === null) !== (found.item.nodeId === null)) {
            return yield* new ClubLearnRequestError({
              code: "not_found",
              message: "未找到对应的记忆确认卡。",
            });
          }
          const { thread, item } = found;
          if (item.learnStatus !== "pending") {
            return yield* new ClubLearnRequestError({
              code: "already_answered",
              message: "这条记忆建议已经处理过了。",
            });
          }
          const newContent = input.editedContent ?? item.newContent ?? item.content;
          const finalContent = newContent.trim() || item.content;

          const recordOutcome = (learnStatus: LearnRequestItem["learnStatus"], failure?: string) =>
            threadManagement
              .dispatch({
                type: "learn_request.record",
                commandId: CommandId.make(`learn-request:${item.id}:${learnStatus}`),
                threadId: item.threadId,
                runId: item.runId,
                nodeId: item.nodeId,
                turnItemId: item.id,
                summary: item.summary,
                content: finalContent,
                target: item.target,
                targetPath: item.targetPath,
                ...(item.scope === undefined
                  ? {}
                  : {
                      scope: item.scope,
                      ...(item.scopeId === undefined ? {} : { scopeId: item.scopeId }),
                      ...(item.oldContent === undefined ? {} : { oldContent: item.oldContent }),
                      newContent,
                    }),
                ...(item.skillName === undefined ? {} : { skillName: item.skillName }),
                learnStatus,
                ...(failure === undefined ? {} : { failure }),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ClubLearnRequestError({
                      code: "write_failed",
                      message: `更新确认卡状态失败：${errorMessage(cause)}`,
                    }),
                ),
              );

          if (input.decision === "decline") {
            yield* recordOutcome("declined");
            yield* recordDreamDecision(item, "decline");
            return;
          }

          if (item.target === "memory") {
            if (!item.scopeId || (item.scope !== "agent" && item.scope !== "owner")) {
              return yield* new ClubLearnRequestError({
                code: "invalid_target",
                message: "这是一张旧记忆卡，请重新发起记忆建议",
              });
            }
            if (item.scope === "agent" && thread.club?.agentId !== item.scopeId) {
              return yield* new ClubLearnRequestError({
                code: "forbidden",
                message: "会话的 Agent 已变更，请重新发起记忆建议",
              });
            }
            yield* memories
              .save(
                item.scope,
                item.scopeId,
                {
                  ...(item.oldContent === undefined ? {} : { oldContent: item.oldContent }),
                  newContent,
                },
                operationIdFor(item.id),
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new ClubLearnRequestError({
                      code:
                        error.code === "conflict" || error.code === "forbidden"
                          ? error.code
                          : error.code === "invalid_request"
                            ? "invalid_target"
                            : "write_failed",
                      message: error.message,
                    }),
                ),
              );
            yield* recordOutcome("saved");
            yield* recordDreamDecision(item, "confirm");
            return;
          }

          const projectOption = yield* projectService.getById(thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new ClubLearnRequestError({
                  code: "invalid_target",
                  message: `未找到所属项目工作区：${errorMessage(cause)}`,
                }),
            ),
          );
          if (Option.isNone(projectOption)) {
            yield* recordOutcome("failed", "当前会话未绑定项目工作区，无法写入文件。");
            return yield* new ClubLearnRequestError({
              code: "invalid_target",
              message: "当前会话未绑定项目工作区，无法写入文件。",
            });
          }
          const project = projectOption.value;

          const resolved = resolveLearnTargetPath(item.target, item.skillName);
          if (resolved === null || resolved.targetPath !== item.targetPath) {
            yield* recordOutcome("failed", "目标记忆文件路径不合法。");
            return yield* new ClubLearnRequestError({
              code: "invalid_target",
              message: "目标记忆文件路径不合法。",
            });
          }

          const cwd = project.workspaceRoot;
          const now = yield* DateTime.now;
          const target = item.target;
          const writeEffect = fileLocks.withLock(
            `${cwd}/${item.targetPath}`,
            Effect.gen(function* () {
              const existing = yield* workspaceFileSystem.readFile({
                cwd,
                relativePath: item.targetPath,
                allowMissing: true,
              });
              if (existing.truncated) {
                return yield* new ClubLearnRequestError({
                  code: "write_failed",
                  message: "目标文件过大，无法安全保存",
                });
              }
              const merged = mergeLearnedContent({
                existing: existing.exists === false ? null : existing.contents,
                target,
                summary: item.summary,
                content: finalContent,
                skillName: item.skillName,
                dateIso: DateTime.formatIso(now),
              });
              yield* workspaceFileSystem.writeFile({
                cwd,
                relativePath: item.targetPath,
                contents: merged,
              });
            }),
          );

          const written = yield* writeEffect.pipe(Effect.result);
          if (written._tag === "Failure") {
            const reason = errorMessage(written.failure);
            yield* recordOutcome("failed", reason);
            return yield* new ClubLearnRequestError({
              code: "write_failed",
              message: `写入 ${item.targetPath} 失败：${reason}`,
            });
          }

          yield* recordOutcome("saved");
        }),
      );
    },
  );

  return ClubLearnRequests.of({ propose, proposeDreamCard, hasThreadRoomProposal, answer });
});

export const layer = Layer.effect(ClubLearnRequests, make);
