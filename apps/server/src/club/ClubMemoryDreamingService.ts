import * as NodeOS from "node:os";
import {
  CLUB_PRIVATE_MEMORY_MAX_BYTES,
  CLUB_ROOM_MEMORY_MAX_BYTES,
  ClubMemoryError,
  type ClubMemoryDreamRunResult,
  type ClubMemoryDreamStatus,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type ProviderInstanceId,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
  TurnItemId,
  applyClubMemoryEdit,
} from "@t3tools/contracts";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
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
  type ClubMemoryDreamDismissalRow,
  ClubMemoryDreamStore,
  normalizeDreamTopicFingerprint,
} from "./ClubMemoryDreamStore.ts";

const DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DREAM_FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;
const DREAM_MIN_OWNER_UTTERANCES = 15;
const DREAM_MIN_DISTINCT_THREADS = 2;
const DREAM_MIN_SETTLED_TASKS = 2;
const DREAM_CLEANUP_CAPACITY_RATIO = 0.6;
const DREAM_ACTIVITY_LOOKBACK_DAYS = 14;
const DREAM_TICK_INTERVAL = Duration.minutes(15);
const DREAM_BOOT_DELAY = Duration.minutes(2);

const ClubMemoryDreamProposal = Schema.Struct({
  scope: Schema.Literals(["owner", "agent"]),
  kind: Schema.Literals(["habit", "cleanup"]),
  topicFingerprint: Schema.String,
  summary: Schema.String,
  oldContent: Schema.optionalKey(Schema.String),
  newContent: Schema.String,
});
type ClubMemoryDreamProposal = typeof ClubMemoryDreamProposal.Type;

const ClubMemoryDreamModelOutput = Schema.Struct({
  proposals: Schema.Array(ClubMemoryDreamProposal),
});

const ClubTaskDigestProposal = Schema.Struct({
  scope: Schema.Literals(["agent", "room"]),
  topicFingerprint: Schema.String,
  summary: Schema.String,
  oldContent: Schema.optionalKey(Schema.String),
  newContent: Schema.String,
});

const ClubTaskDigestModelOutput = Schema.Struct({
  proposal: Schema.NullOr(ClubTaskDigestProposal),
});

interface OwnerUtteranceSample {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly createdAt: string;
  readonly text: string;
}

interface SettledTaskSample {
  readonly threadId: string;
  readonly title: string;
  readonly settledAt: string;
  readonly userNotes: ReadonlyArray<string>;
  readonly finalReply: string;
}

const LOG_NOISE_LINE_PATTERN =
  /^(?:\s*at\s+\S+|\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\s*(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\b|diff --git |index [0-9a-f]+\.\.[0-9a-f]+|@@ |\+\+\+ |--- )/u;

export function sanitizeOwnerUtterance(raw: string): string | null {
  const withoutCode = raw.replace(/```[\s\S]*?```/gu, " ").replace(/`[^`]{80,}`/gu, " ");
  const filteredLines = withoutCode
    .split(/\r?\n/u)
    .filter((line) => !LOG_NOISE_LINE_PATTERN.test(line));
  const collapsed = filteredLines.join(" ").replace(/\s+/gu, " ").trim();
  if (collapsed.length < 6) return null;
  if (collapsed.startsWith("/")) return null;
  if (collapsed.startsWith("[T3 Code:") || collapsed.startsWith("<")) return null;
  if (
    /^(好的|收到|ok|yes|no|嗯|行|可以|继续|继续吧|go|lgtm|谢谢|thanks)[!！。.~～]*$/iu.test(
      collapsed,
    )
  ) {
    return null;
  }
  return collapsed.length > 320 ? `${collapsed.slice(0, 320)}…` : collapsed;
}

function cleanAssistantReply(raw: string, maxLength: number): string {
  const text = raw
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function buildClubMemoryDreamPrompt(input: {
  readonly nowIso: string;
  readonly dutyAgentName: string;
  readonly dutyAgentDescription: string;
  readonly ownerMemory: string;
  readonly agentMemory: string;
  readonly ownerUtterances: ReadonlyArray<OwnerUtteranceSample>;
  readonly settledTasks: ReadonlyArray<SettledTaskSample>;
  readonly dismissals: ReadonlyArray<ClubMemoryDreamDismissalRow>;
}): string {
  const today = input.nowIso.slice(0, 10);
  const utterancesText =
    input.ownerUtterances.length === 0
      ? "（无新增 Owner 发言）"
      : input.ownerUtterances
          .map(
            (u, i) =>
              `${i + 1}. [${u.createdAt.slice(0, 16)}] 《${u.threadTitle || "未命名会话"}》：${u.text}`,
          )
          .join("\n");
  const tasksText =
    input.settledTasks.length === 0
      ? "（无新增已结案任务）"
      : input.settledTasks
          .map((t, i) => {
            const notes =
              t.userNotes.length > 0 ? `\n   用户要求/纠偏：${t.userNotes.join(" | ")}` : "";
            const reply = t.finalReply ? `\n   最终结论：${t.finalReply}` : "";
            return `${i + 1}. [${t.settledAt.slice(0, 10)}] 《${t.title}》${notes}${reply}`;
          })
          .join("\n");
  const dismissalsText =
    input.dismissals.length === 0
      ? "（无）"
      : input.dismissals
          .map((d) => `- [${d.scopeType}] (${d.topicFingerprint}) ${d.summary}`)
          .join("\n");

  return `你是 Club 3.0 的记忆整理助手（Dreaming）。当前日期：${today}（ISO: ${input.nowIso}）。
当前唯一值班 Agent：「${input.dutyAgentName}」（职责：${input.dutyAgentDescription || "通用助手"}）。

你的任务是在零信息丢失、极度克制的前提下，同时做两件事：
1. **跨会话习惯/偏好发现（kind="habit"）**：
   - 重点挖掘在 **≥2 个不同会话** 中反复出现的 Owner 原则、工作方法、表达偏好（例如反复强调“第一性原理”“童子军法则”等），或值班 Agent 已结案任务中明确踩出且可长期复用的经验。
   - **默认输出空数组 []**：如果没有明显跨会话重复规律或高价值纠偏，宁可什么都不提！
   - 严禁记录：单次任务细节、一次性排障步骤、临时情绪、密钥/Token。
   - **三层归属**：换一个 Agent 干活也成立 → scope="owner"；仅对「${input.dutyAgentName}」这个角色成立 → scope="agent"。绝不涉及群记忆。
   - **人性化 summary**：如果来自跨会话重复，请在 summary 中自然点出依据（例如：“最近 3 个任务你都强调了……要不要记入长期偏好？”），不超过 120 字。
2. **记忆整理去重（kind="cleanup"）**：
   - 仅当现有 owner 或 agent 记忆存在**明显重复条目**或**已过期的带日期临时事项（早于 ${today}）**时才提出 1 条整理建议。
   - 必须提供精确的 \`oldContent\`（逐字匹配原记忆中唯一存在的原文片段）与整理后的 \`newContent\`，确保**零有效信息丢失**。

通用铁律：
- **严格跟随用户原语言**（中文对话写中文记忆，保留专有名词、路径、代码原文）。
- **时间锚点**：阶段性/临时事项必须写绝对日期（如 [截至 2026-12-30]），绝不用“明天/下周/最近”。
- **尊重拒收黑名单**：用户曾忽略过的主题绝不再提。
- **数量上限**：最多输出 2 条提案（habit 与 cleanup 最多各 1 条）。若无高置信建议，输出 {"proposals": []}。

---
### 现有 Owner 长期偏好（上限 8KB，当前 ${Buffer.byteLength(input.ownerMemory)} 字节）
${input.ownerMemory || "（当前为空）"}

### 现有值班 Agent「${input.dutyAgentName}」长期记忆（上限 8KB，当前 ${Buffer.byteLength(input.agentMemory)} 字节）
${input.agentMemory || "（当前为空）"}

### 用户已忽略主题（严禁再次提议）
${dismissalsText}

### 近期跨会话 Owner 纯用户原话
${utterancesText}

### 值班 Agent 近期已结案任务摘要
${tasksText}

---
仅输出合法 JSON 对象，不要附加任何解释或 Markdown 代码围栏：
{"proposals":[{"scope":"owner"|"agent","kind":"habit"|"cleanup","topicFingerprint":"简短英文或中文主题键","summary":"给用户看的简短说明","oldContent":"更新/整理时逐字引用唯一原文，纯新增时省略此字段","newContent":"保留或新增的 Markdown 内容"}]}`;
}

function buildClubTaskFinishDigestPrompt(
  input:
    | {
        readonly targetScope: "room";
        readonly nowIso: string;
        readonly taskTitle: string;
        readonly userNotes: ReadonlyArray<string>;
        readonly finalReply: string;
        readonly roomMemory: string;
      }
    | {
        readonly targetScope: "agent";
        readonly nowIso: string;
        readonly agentName: string;
        readonly taskTitle: string;
        readonly userNotes: ReadonlyArray<string>;
        readonly finalReply: string;
        readonly agentMemory: string;
        readonly dismissals: ReadonlyArray<ClubMemoryDreamDismissalRow>;
      },
): string {
  const today = input.nowIso.slice(0, 10);
  if (input.targetScope === "room") {
    return `你是 Club 3.0 群任务收口记忆复盘助手。当前日期：${today}。
群任务刚刚验收完成，请判断本次群任务是否达成了**明确的团队共识、发布/架构拍板或群协作约定**，且尚未写入群项目记忆。

规则：
- **默认返回 {"proposal": null}**。普通完成、一次性改动或已有群记忆覆盖时返回 null。
- 仅允许输出 scope="room"；绝不记录任何私人偏好或个人工作习惯。
- 必须跟随讨论原语言；临时事项写绝对日期；如与现有群记忆同主题，优先传 \`oldContent\` 原位合并。

### 当前群项目记忆（上限 16KB）
${input.roomMemory || "（当前为空）"}

### 已完成群任务：《${input.taskTitle}》
群内讨论要点：
${input.userNotes.map((n, i) => `${i + 1}. ${n}`).join("\n") || "（无）"}

最终结论：
${input.finalReply || "（无）"}

仅输出合法 JSON 对象：
{"proposal": null | {"scope":"room","topicFingerprint":"主题键","summary":"一句话说明","oldContent":"可选唯一原文","newContent":"Markdown 正文"}}`;
  }

  return `你是 Club 3.0 任务收口记忆复盘助手。当前日期：${today}。
任务刚刚验收完成，请判断本次任务是否产出了**仅对「${input.agentName}」未来干活可长期复用**且尚未记录的踩坑经验或方法论。

规则：
- **默认返回 {"proposal": null}**。普通完成、一次性改动或已有记忆覆盖时返回 null。
- 仅允许输出 scope="agent"。
- 必须跟随用户原语言；临时事项写绝对日期；如与现有记忆同主题，优先传 \`oldContent\` 原位合并。
- 严禁提议用户已忽略主题：${input.dismissals.map((d) => d.summary).join("；") || "无"}。

### 现有 Agent「${input.agentName}」记忆
${input.agentMemory || "（当前为空）"}

### 已完成任务：《${input.taskTitle}》
用户要求与中途纠偏：
${input.userNotes.map((n, i) => `${i + 1}. ${n}`).join("\n") || "（无）"}

最终结论：
${input.finalReply || "（无）"}

仅输出合法 JSON 对象：
{"proposal": null | {"scope":"agent","topicFingerprint":"主题键","summary":"一句话说明","oldContent":"可选唯一原文","newContent":"Markdown 正文"}}`;
}

export class ClubMemoryDreamingService extends Context.Service<
  ClubMemoryDreamingService,
  {
    readonly getStatus: () => Effect.Effect<ClubMemoryDreamStatus, ClubMemoryError>;
    readonly runNow: () => Effect.Effect<ClubMemoryDreamRunResult, ClubMemoryError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/club/ClubMemoryDreamingService") {}

interface StoredThreadPayload {
  readonly club?: OrchestrationV2AppThread["club"];
  readonly lineage?: OrchestrationV2AppThread["lineage"];
  readonly settledAt?: string | null;
  readonly archivedAt?: string | null;
}

interface StoredMessagePayload {
  readonly text: string;
  readonly createdBy?: OrchestrationV2ConversationMessage["createdBy"];
  readonly scheduledTaskId?: string;
  readonly context?: OrchestrationV2ConversationMessage["context"];
}

interface ThreadRow {
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly payloadJson: string;
}

interface MessageRow {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly threadPayloadJson: string;
  readonly createdAt: string;
  readonly payloadJson: string;
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isSharedClubThread(thread: Pick<OrchestrationV2AppThread, "club">): boolean {
  return (
    thread.club?.kind === "room" ||
    (thread.club?.kind === "task" && thread.club.hubRoomId !== undefined)
  );
}

function extractOwnedUserText(
  thread: StoredThreadPayload,
  message: StoredMessagePayload,
  ownerScopeId: string,
): string | null {
  if (thread.lineage?.relationshipToParent === "subagent" || thread.lineage?.sideChat === true) {
    return null;
  }
  if (message.scheduledTaskId !== undefined || message.context?.clubAgentInput !== undefined) {
    return null;
  }
  const shared = isSharedClubThread({ club: thread.club });
  const msgOwnerScope = message.context?.clubMemoryInput?.ownerScopeId;
  if (shared) {
    if (msgOwnerScope !== ownerScopeId) return null;
    const hubInput = message.context?.clubHubInput;
    // 历史群消息无 clubHubInput 时 message.text 可能混入此前同事发言，宁可跳过也不泄露。
    if (hubInput === undefined || hubInput.isOwner !== true) return null;
    return hubInput.text;
  }
  if (message.createdBy !== "user") return null;
  if (msgOwnerScope !== undefined && msgOwnerScope !== ownerScopeId) return null;
  return message.text;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const memories = yield* ClubMemories.ClubMemories;
  const learnRequests = yield* ClubLearnRequests.ClubLearnRequests;
  const dreamStore = yield* ClubMemoryDreamStore;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const orchestrator = yield* Orchestrator.OrchestratorV2;

  const runningRef = yield* Ref.make(false);
  const settledTaskCache = new Set<string>();

  const listProviderSnapshots = () =>
    providerRegistry.listInstances.pipe(
      Effect.flatMap((instances) =>
        Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
      ),
      Effect.orElseSucceed(() => []),
    );

  const queryAgentActivity = Effect.fn("ClubMemoryDreaming.queryAgentActivity")(function* (
    ownerScopeId: string | undefined,
    sinceIso: string,
  ) {
    if (!ownerScopeId) return [] as ReadonlyArray<ClubAgentActivitySample>;
    const rows = yield* sql<{
      readonly threadPayloadJson: string;
      readonly createdAt: string;
      readonly messagePayloadJson: string;
    }>`
      SELECT
        t.payload_json AS threadPayloadJson,
        m.created_at AS createdAt,
        m.payload_json AS messagePayloadJson
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      WHERE t.deleted_at IS NULL
        AND m.role = 'user'
        AND m.streaming = 0
        AND m.created_at >= ${sinceIso}
      ORDER BY m.created_at DESC
      LIMIT 2000
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly threadPayloadJson: string;
            readonly createdAt: string;
            readonly messagePayloadJson: string;
          }>,
      ),
    );
    const byAgent = new Map<
      string,
      { ownerMessageCount: number; latestActivityAt: string | null }
    >();
    for (const row of rows) {
      const thread = parseJsonSafe<StoredThreadPayload>(row.threadPayloadJson);
      const message = parseJsonSafe<StoredMessagePayload>(row.messagePayloadJson);
      const agentId = thread?.club?.agentId;
      if (!thread || !message || !agentId) continue;
      if (extractOwnedUserText(thread, message, ownerScopeId) === null) continue;
      const existing = byAgent.get(agentId) ?? { ownerMessageCount: 0, latestActivityAt: null };
      existing.ownerMessageCount += 1;
      if (!existing.latestActivityAt || row.createdAt > existing.latestActivityAt) {
        existing.latestActivityAt = row.createdAt;
      }
      byAgent.set(agentId, existing);
    }
    return [...byAgent.entries()].map(([agentId, value]): ClubAgentActivitySample => ({
      agentId,
      ownerMessageCount: value.ownerMessageCount,
      latestActivityAt: value.latestActivityAt,
    }));
  });

  const hasActiveRuns = () =>
    sql<{ readonly cnt: number }>`
      SELECT COUNT(1) AS cnt FROM orchestration_v2_projection_runs
      WHERE status IN ('preparing', 'queued', 'starting', 'running')
    `.pipe(
      Effect.map(([row]) => (row?.cnt ?? 0) > 0),
      Effect.orElseSucceed(() => false),
    );

  const hasPendingDreamCard = (agentId: string) =>
    sql<{ readonly threadPayloadJson: string; readonly itemPayloadJson: string }>`
      SELECT
        t.payload_json AS threadPayloadJson,
        i.payload_json AS itemPayloadJson
      FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
      WHERE t.deleted_at IS NULL
        AND i.type = 'learn_request'
        AND i.turn_item_id LIKE 'learn:dream:%'
    `.pipe(
      Effect.map((rows) =>
        rows.some((row) => {
          const thread = parseJsonSafe<StoredThreadPayload>(row.threadPayloadJson);
          const item = parseJsonSafe<{ learnStatus?: string }>(row.itemPayloadJson);
          return (
            thread?.club?.kind === "dm" &&
            thread.club.agentId === agentId &&
            item?.learnStatus === "pending"
          );
        }),
      ),
      Effect.orElseSucceed(() => false),
    );

  const collectOwnerUtterances = Effect.fn("ClubMemoryDreaming.collectOwnerUtterances")(function* (
    ownerScopeId: string,
    sinceIso: string | null,
  ) {
    const rows = yield* (
      sinceIso
        ? sql<MessageRow>`
            SELECT
              m.thread_id AS threadId,
              t.title AS threadTitle,
              t.payload_json AS threadPayloadJson,
              m.created_at AS createdAt,
              m.payload_json AS payloadJson
            FROM orchestration_v2_projection_messages m
            JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
            WHERE t.deleted_at IS NULL
              AND m.role = 'user'
              AND m.streaming = 0
              AND m.created_at > ${sinceIso}
            ORDER BY m.created_at DESC
            LIMIT 400
          `
        : sql<MessageRow>`
            SELECT
              m.thread_id AS threadId,
              t.title AS threadTitle,
              t.payload_json AS threadPayloadJson,
              m.created_at AS createdAt,
              m.payload_json AS payloadJson
            FROM orchestration_v2_projection_messages m
            JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
            WHERE t.deleted_at IS NULL
              AND m.role = 'user'
              AND m.streaming = 0
            ORDER BY m.created_at DESC
            LIMIT 250
          `
    ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<MessageRow>));

    const utterances: OwnerUtteranceSample[] = [];
    let latestMessageAt: string | null = sinceIso;
    let totalChars = 0;

    for (const row of rows) {
      if (!latestMessageAt || row.createdAt > latestMessageAt) {
        latestMessageAt = row.createdAt;
      }
      const thread = parseJsonSafe<StoredThreadPayload>(row.threadPayloadJson);
      const message = parseJsonSafe<StoredMessagePayload>(row.payloadJson);
      if (!thread || !message) continue;
      const rawOwnerText = extractOwnedUserText(thread, message, ownerScopeId);
      if (rawOwnerText === null) continue;
      const cleaned = sanitizeOwnerUtterance(rawOwnerText);
      if (!cleaned) continue;
      if (utterances.length >= 80 || totalChars + cleaned.length > 8_000) break;
      utterances.push({
        threadId: row.threadId,
        threadTitle: row.threadTitle,
        createdAt: row.createdAt,
        text: cleaned,
      });
      totalChars += cleaned.length;
    }

    return {
      utterances: utterances.toReversed(),
      latestMessageAt,
    };
  });

  const collectAgentSettledTasks = Effect.fn("ClubMemoryDreaming.collectAgentSettledTasks")(
    function* (agentId: string, ownerScopeId: string, sinceIso: string | null) {
      const threads = yield* sql<ThreadRow>`
        SELECT
          thread_id AS threadId,
          title,
          updated_at AS updatedAt,
          payload_json AS payloadJson
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
        ORDER BY updated_at DESC
        LIMIT 120
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadRow>));

      const matched: Array<{
        readonly threadId: string;
        readonly title: string;
        readonly settledAt: string;
        readonly thread: StoredThreadPayload;
      }> = [];
      for (const row of threads) {
        const thread = parseJsonSafe<StoredThreadPayload>(row.payloadJson);
        if (!thread || thread.club?.kind !== "task" || thread.club.agentId !== agentId) continue;
        if (!thread.settledAt || thread.archivedAt) continue;
        if (sinceIso && thread.settledAt <= sinceIso) continue;
        matched.push({
          threadId: row.threadId,
          title: row.title,
          settledAt: thread.settledAt,
          thread,
        });
        if (matched.length >= 8) break;
      }

      const samples: SettledTaskSample[] = [];
      for (const task of matched) {
        // 倒序取最新 80 条再反转，确保长任务始终拿到真正的最终结论与后期纠偏。
        const recentRows = yield* sql<{ readonly role: string; readonly payloadJson: string }>`
          SELECT role, payload_json AS payloadJson
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${task.threadId} AND streaming = 0
          ORDER BY created_at DESC
          LIMIT 80
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly role: string; readonly payloadJson: string }>,
          ),
        );
        const messages = recentRows.toReversed();
        const userNotes: string[] = [];
        let finalReply = "";
        for (const msgRow of messages) {
          const msg = parseJsonSafe<StoredMessagePayload>(msgRow.payloadJson);
          if (!msg) continue;
          if (msgRow.role === "user") {
            const rawText = extractOwnedUserText(task.thread, msg, ownerScopeId);
            if (rawText === null) continue;
            const cleaned = sanitizeOwnerUtterance(rawText);
            if (cleaned) {
              userNotes.push(cleaned);
              if (userNotes.length > 5) userNotes.shift();
            }
          } else if (msgRow.role === "assistant" && msg.text.trim()) {
            const text = cleanAssistantReply(msg.text, 400);
            if (text) finalReply = text;
          }
        }
        samples.push({
          threadId: task.threadId,
          title: task.title,
          settledAt: task.settledAt,
          userNotes,
          finalReply,
        });
      }
      return samples;
    },
  );

  const findEnabledTextGenerator = (
    settings: ServerSettingsValue,
  ): { readonly instanceId: ProviderInstanceId; readonly model: string } | null => {
    const preferred = settings.textGenerationModelSelection;
    const preferredConfig = Object.hasOwn(settings.textGenerators, preferred.instanceId)
      ? settings.textGenerators[preferred.instanceId]
      : undefined;
    if (preferredConfig?.enabled) {
      return { instanceId: preferred.instanceId, model: preferred.model };
    }
    return null;
  };

  /** 调用模型解析结构化 JSON；`requireLightTextGenerator=true` 时严禁降级到 Coding Agent。 */
  const runStructuredPrompt = Effect.fn("ClubMemoryDreaming.runStructuredPrompt")(function* <
    S extends Schema.Top,
  >(input: {
    readonly prompt: string;
    readonly outputSchema: S;
    readonly preferredModelSelection: ModelSelection | null;
    readonly requireLightTextGenerator: boolean;
  }) {
    const settings = yield* settingsService.getSettings;
    const cwd = NodeOS.tmpdir();
    const lightGenerator = findEnabledTextGenerator(settings);
    if (lightGenerator) {
      const runner = yield* textGenerators.runner(lightGenerator.instanceId);
      if (runner) {
        return yield* runner({
          operation: "clubMemoryDream",
          cwd,
          prompt: input.prompt,
          outputSchema: input.outputSchema,
          modelSelection: {
            instanceId: lightGenerator.instanceId,
            model: lightGenerator.model,
          },
        });
      }
    }
    if (input.requireLightTextGenerator) {
      return undefined;
    }
    const selection = input.preferredModelSelection ?? settings.textGenerationModelSelection;
    const wrappedPrompt = `${input.prompt}\n\n重要：请将上述完整 JSON 字符串原文放入输出字段 transcription 中，不要增删任何字符。`;
    const reply = yield* textGeneration.generateTranscriptionPostProcessing(
      {
        cwd,
        prompt: wrappedPrompt,
        modelSelection: selection,
      },
      true,
    );
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(input.outputSchema));
    return yield* decode(extractJsonObject(reply.transcription));
  });

  const buildStatus = Effect.fn("ClubMemoryDreaming.buildStatus")(function* () {
    const settings = yield* settingsService.getSettings;
    const providers = yield* listProviderSnapshots();
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const sinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs - DREAM_ACTIVITY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000),
    );
    const ownerScopeId = memories.ownerScope();
    const activity = yield* queryAgentActivity(ownerScopeId, sinceIso);
    const selection = selectClubMemoryDreamAgent({
      settings: settings.clubMemoryDreaming,
      clubAgents: settings.clubAgents,
      providers,
      activity,
      nowMs,
    });
    const state = ownerScopeId
      ? yield* dreamStore.readState(ownerScopeId)
      : {
          ownerScopeId: "",
          lastDreamAt: null,
          lastAttemptAt: null,
          lastScannedMessageAt: null,
          consecutiveDeclines: 0,
          cooldownUntil: null,
          lastAgentId: null,
          lastStatus: null,
          lastError: null,
        };
    const running = yield* Ref.get(runningRef);
    return {
      status: {
        effectiveEnabled: selection.effectiveEnabled,
        selectionMode: selection.selectionMode,
        configuredAgentId: selection.configuredAgentId,
        resolvedAgentId: selection.resolvedAgentId,
        resolvedAgentName: selection.resolvedAgentName,
        resolution: selection.resolution,
        unavailableReason: selection.unavailableReason,
        running,
        lastDreamAt: state.lastDreamAt,
        lastStatus: state.lastStatus,
        lastError: state.lastError,
        cooldownUntil: state.cooldownUntil,
        consecutiveDeclines: state.consecutiveDeclines,
      } satisfies ClubMemoryDreamStatus,
      selection,
      state,
      settings,
      providers,
      nowIso: DateTime.formatIso(now),
      nowMs,
      ownerScopeId,
    };
  });

  const executeDream = Effect.fn("ClubMemoryDreaming.executeDream")(function* (manual: boolean) {
    const acquired = yield* Ref.modify(runningRef, (running) =>
      running ? ([false, true] as const) : ([true, true] as const),
    );
    if (!acquired) {
      const { status } = yield* buildStatus();
      return {
        outcome: "skipped",
        proposedCount: 0,
        agentId: status.resolvedAgentId,
        dmThreadId: null,
        message: "记忆做梦正在运行中，请稍候。",
        status,
      } satisfies ClubMemoryDreamRunResult;
    }

    return yield* Effect.gen(function* () {
      const snapshot = yield* buildStatus();
      const { selection, state, settings, ownerScopeId, nowIso, nowMs } = snapshot;

      const finishWithStatus = (
        buildResult: (status: ClubMemoryDreamStatus) => ClubMemoryDreamRunResult,
      ) =>
        buildStatus().pipe(Effect.map(({ status }) => buildResult({ ...status, running: false })));

      const finishSkipped = (message: string) =>
        finishWithStatus((status) => ({
          outcome: "skipped",
          proposedCount: 0,
          agentId: selection.resolvedAgentId,
          dmThreadId: null,
          message,
          status,
        }));

      if (!ownerScopeId) {
        return yield* finishSkipped("当前尚未绑定 Owner 记忆作用域，暂无法做梦。");
      }
      if (!selection.effectiveEnabled || selection.resolution === "disabled") {
        return yield* finishSkipped("记忆做梦已关闭。");
      }
      if (selection.resolution !== "ready" || !selection.resolvedAgentId) {
        return yield* finishSkipped(selection.unavailableReason ?? "当前没有可用的做梦 Agent。");
      }

      const dutyAgentId = selection.resolvedAgentId;
      const dutyAgent = settings.clubAgents[dutyAgentId];
      if (!dutyAgent) {
        return yield* finishSkipped("值班做梦 Agent 不存在。");
      }

      if (!manual) {
        if (state.cooldownUntil && Date.parse(state.cooldownUntil) > nowMs) {
          return yield* finishSkipped("处于拒收冷却期内，暂缓本次做梦。");
        }
        if (
          state.lastStatus === "failed" &&
          state.lastAttemptAt &&
          nowMs - Date.parse(state.lastAttemptAt) < DREAM_FAILURE_BACKOFF_MS
        ) {
          return yield* finishSkipped("上次做梦失败后处于退避窗口内，稍后重试。");
        }
        if (state.lastDreamAt && nowMs - Date.parse(state.lastDreamAt) < DREAM_MIN_INTERVAL_MS) {
          return yield* finishSkipped("距离上次做梦不足 24 小时。");
        }
        if ((yield* hasActiveRuns()) || (yield* hasPendingDreamCard(dutyAgentId))) {
          return yield* finishSkipped("当前有活跃任务或未处理的记忆确认卡，等待空闲后再做梦。");
        }
      }

      const [{ utterances, latestMessageAt }, settledTasks, ownerMem, agentMem, dismissals] =
        yield* Effect.all([
          collectOwnerUtterances(ownerScopeId, manual ? null : state.lastScannedMessageAt),
          collectAgentSettledTasks(dutyAgentId, ownerScopeId, manual ? null : state.lastDreamAt),
          memories.read("owner", ownerScopeId),
          memories.read("agent", dutyAgentId),
          // 仅读取 owner 与当前值班 Agent 自己的拒收记录，绝不暴露其他 Agent 的拒收摘要。
          dreamStore.listDismissals(ownerScopeId, {
            scopes: [
              { scopeType: "owner", scopeId: ownerScopeId },
              { scopeType: "agent", scopeId: dutyAgentId },
            ],
            limit: 30,
          }),
        ]);

      const distinctThreads = new Set(utterances.map((u) => u.threadId)).size;
      const ownerNearCap =
        Buffer.byteLength(ownerMem.content) >=
        Math.floor(CLUB_PRIVATE_MEMORY_MAX_BYTES * DREAM_CLEANUP_CAPACITY_RATIO);
      const agentNearCap =
        Buffer.byteLength(agentMem.content) >=
        Math.floor(CLUB_PRIVATE_MEMORY_MAX_BYTES * DREAM_CLEANUP_CAPACITY_RATIO);

      if (
        !manual &&
        !(
          utterances.length >= DREAM_MIN_OWNER_UTTERANCES &&
          distinctThreads >= DREAM_MIN_DISTINCT_THREADS
        ) &&
        settledTasks.length < DREAM_MIN_SETTLED_TASKS &&
        !ownerNearCap &&
        !agentNearCap
      ) {
        return yield* finishSkipped("新增跨会话内容尚未达到做梦门槛。");
      }

      if (
        utterances.length === 0 &&
        settledTasks.length === 0 &&
        !ownerMem.content &&
        !agentMem.content
      ) {
        return yield* finishSkipped("暂无可整理的新对话或记忆内容。");
      }

      const prompt = buildClubMemoryDreamPrompt({
        nowIso,
        dutyAgentName: dutyAgent.name,
        dutyAgentDescription: dutyAgent.description,
        ownerMemory: ownerMem.content,
        agentMemory: agentMem.content,
        ownerUtterances: utterances,
        settledTasks,
        dismissals,
      });

      const generated = yield* runStructuredPrompt({
        prompt,
        outputSchema: ClubMemoryDreamModelOutput,
        preferredModelSelection: dutyAgent.modelSelection,
        requireLightTextGenerator: false,
      }).pipe(Effect.result);

      if (generated._tag === "Failure" || generated.success === undefined) {
        const errMsg =
          generated._tag === "Failure" ? String(generated.failure) : "未找到可用的文本生成模型";
        yield* dreamStore.recordRunResult({
          ownerScopeId,
          lastAttemptAt: nowIso,
          lastAgentId: dutyAgentId,
          lastStatus: "failed",
          lastError: errMsg.slice(0, 300),
        });
        return yield* finishWithStatus((status) => ({
          outcome: "failed",
          proposedCount: 0,
          agentId: dutyAgentId,
          dmThreadId: null,
          message: `记忆做梦执行失败：${errMsg.slice(0, 160)}`,
          status,
        }));
      }

      const selected: ClubMemoryDreamProposal[] = [];
      const seenKinds = new Set<string>();
      for (const proposal of generated.success.proposals) {
        if (selected.length >= 2) break;
        if (seenKinds.has(proposal.kind)) continue;
        const fp =
          normalizeDreamTopicFingerprint(proposal.topicFingerprint) ||
          normalizeDreamTopicFingerprint(proposal.summary);
        if (!fp) continue;
        if (!proposal.summary.trim() || (!proposal.newContent.trim() && !proposal.oldContent)) {
          continue;
        }
        const scopeId = proposal.scope === "owner" ? ownerScopeId : dutyAgentId;
        // 最终判重查完整拒收表，不受提示词 30 条窗口截断限制。
        const dismissed = yield* dreamStore.isDismissed({
          ownerScopeId,
          scopeType: proposal.scope,
          scopeId,
          topicFingerprint: fp,
        });
        if (dismissed) continue;
        seenKinds.add(proposal.kind);
        selected.push(proposal);
      }

      let proposedCount = 0;
      let dmThreadId: string | null = null;
      let deliveryFailureMsg: string | null = null;
      const runStamp = nowIso.replace(/[^0-9]/gu, "").slice(0, 14);
      for (let index = 0; index < selected.length; index += 1) {
        const proposal = selected[index]!;
        const scopeId = proposal.scope === "owner" ? ownerScopeId : dutyAgentId;
        const res = yield* learnRequests
          .proposeDreamCard({
            agentId: dutyAgentId,
            scope: proposal.scope,
            scopeId,
            summary: proposal.summary,
            oldContent: proposal.oldContent,
            newContent: proposal.newContent,
            dreamCardKey: `${runStamp}-${index}`,
            topicFingerprint: proposal.topicFingerprint,
          })
          .pipe(Effect.result);
        if (res._tag === "Success" && res.success.status === "pending") {
          proposedCount += 1;
          dmThreadId = res.success.dmThreadId;
        } else if (res._tag === "Failure") {
          deliveryFailureMsg ??= String(res.failure);
        }
      }

      // 只要存在任一发卡失败（含部分失败），保留错误且不推进游标，确保未送达建议保留重试机会。
      if (deliveryFailureMsg !== null) {
        yield* dreamStore.recordRunResult({
          ownerScopeId,
          lastAttemptAt: nowIso,
          lastAgentId: dutyAgentId,
          lastStatus: "failed",
          lastError: deliveryFailureMsg.slice(0, 300),
        });
        return yield* finishWithStatus((status) => ({
          outcome: "failed",
          proposedCount,
          agentId: dutyAgentId,
          dmThreadId,
          message:
            proposedCount > 0
              ? `已投递 ${proposedCount} 条记忆确认卡，另有建议投递失败：${deliveryFailureMsg.slice(0, 140)}`
              : `记忆确认卡投递失败：${deliveryFailureMsg.slice(0, 160)}`,
          status,
        }));
      }

      yield* dreamStore.recordRunResult({
        ownerScopeId,
        lastDreamAt: nowIso,
        lastAttemptAt: nowIso,
        lastScannedMessageAt: latestMessageAt ?? nowIso,
        lastAgentId: dutyAgentId,
        lastStatus: proposedCount > 0 ? "proposed" : "no_changes",
        lastError: null,
      });

      return yield* finishWithStatus((status) => ({
        outcome: proposedCount > 0 ? "proposed" : "no_changes",
        proposedCount,
        agentId: dutyAgentId,
        dmThreadId,
        message:
          proposedCount > 0
            ? `已由「${dutyAgent.name}」生成 ${proposedCount} 条记忆确认卡并投递至私聊。`
            : "本次复盘未发现需要新增或整理的记忆。",
        status,
      }));
    }).pipe(Effect.ensuring(Ref.set(runningRef, false)));
  });

  const hasPriorTaskLearnCard = Effect.fn("ClubMemoryDreaming.hasPriorTaskLearnCard")(function* (
    threadId: ThreadId,
    agentId: string,
    hubRoomId: string | undefined,
  ) {
    if (yield* learnRequests.hasThreadRoomProposal(threadId)) return true;
    if (hubRoomId !== undefined) {
      const hubRequests = yield* memories.listNotebookRequests(hubRoomId).pipe(Effect.result);
      // 无法确认 Hub 群记忆卡历史状态时宁可跳过兜底复盘，避免未知状态误判为无卡片而重复打扰。
      if (hubRequests._tag === "Failure") return true;
      if (hubRequests.success.some((req) => req.sourceRoomId === hubRoomId)) {
        return true;
      }
    }
    const isActiveOrDecided = (payloadJson: string) => {
      const parsed = parseJsonSafe<{ learnStatus?: string }>(payloadJson);
      return (
        parsed?.learnStatus === "saved" ||
        parsed?.learnStatus === "declined" ||
        parsed?.learnStatus === "pending"
      );
    };

    const directCards = yield* sql<{ readonly payloadJson: string }>`
      SELECT payload_json AS payloadJson
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND type = 'learn_request'
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly payloadJson: string }>));
    if (directCards.some((row) => isActiveOrDecided(row.payloadJson))) return true;

    // 群任务里提议的私人记忆卡落在 Agent DM，通过 turn_item_id 中的源 runId 关联识别。
    const runRows = yield* sql<{ readonly runId: string }>`
      SELECT run_id AS runId
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly runId: string }>));
    if (runRows.length === 0) return false;
    const runPrefixes = runRows.map((row) => `learn:${row.runId}:`);
    const dmCards = yield* sql<{
      readonly threadPayloadJson: string;
      readonly itemId: string;
      readonly payloadJson: string;
    }>`
      SELECT
        t.payload_json AS threadPayloadJson,
        i.turn_item_id AS itemId,
        i.payload_json AS payloadJson
      FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
      WHERE t.deleted_at IS NULL
        AND i.type = 'learn_request'
        AND i.turn_item_id LIKE 'learn:%'
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly threadPayloadJson: string;
            readonly itemId: string;
            readonly payloadJson: string;
          }>,
      ),
    );
    return dmCards.some((row) => {
      const t = parseJsonSafe<StoredThreadPayload>(row.threadPayloadJson);
      return (
        t?.club?.kind === "dm" &&
        t.club.agentId === agentId &&
        runPrefixes.some((prefix) => row.itemId.startsWith(prefix)) &&
        isActiveOrDecided(row.payloadJson)
      );
    });
  });

  /**
   * 事件节点收口兜底（任务验收完成时触发，覆盖非值班 Agent 与群任务）：
   * 仅当配置了独立轻量 TextGenerator、不在冷却期、且该任务未提出过记忆时运行。
   */
  const runTaskFinishDigest = Effect.fn("ClubMemoryDreaming.runTaskFinishDigest")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (
      thread.club?.kind !== "task" ||
      !thread.club.agentId ||
      thread.settledAt === null ||
      thread.archivedAt !== null
    ) {
      return;
    }
    const settledIso = DateTime.formatIso(thread.settledAt);
    const dedupeKey = `${thread.id}:${settledIso}`;
    if (settledTaskCache.has(dedupeKey)) return;
    settledTaskCache.add(dedupeKey);
    if (settledTaskCache.size > 500) settledTaskCache.clear();

    const ownerScopeId = memories.ownerScope();
    if (!ownerScopeId) return;
    const settings = yield* settingsService.getSettings;
    if (!findEnabledTextGenerator(settings)) return;
    const agentId = thread.club.agentId;
    const agent = settings.clubAgents[agentId];
    if (!agent) return;

    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);
    const state = yield* dreamStore.readState(ownerScopeId);
    if (state.cooldownUntil && Date.parse(state.cooldownUntil) > nowMs) return;

    if (yield* hasPriorTaskLearnCard(thread.id, agentId, thread.club.hubRoomId)) {
      return;
    }

    const shared = isSharedClubThread(thread);
    // 倒序取最新 80 条再反转，确保长任务拿到真正的最终结论与后期纠偏。
    const recentRows = yield* sql<{ readonly role: string; readonly payloadJson: string }>`
      SELECT role, payload_json AS payloadJson
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${thread.id} AND streaming = 0
      ORDER BY created_at DESC
      LIMIT 80
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly role: string; readonly payloadJson: string }>,
      ),
    );
    const messages = recentRows.toReversed();

    const userNotes: string[] = [];
    let finalReply = "";
    let lastRoomProvenance: { hubDispatchId: string; notebookRoomId: string } | undefined;
    for (const msgRow of messages) {
      const msg = parseJsonSafe<StoredMessagePayload>(msgRow.payloadJson);
      if (!msg) continue;
      if (msgRow.role === "user") {
        const memInput = msg.context?.clubMemoryInput;
        if (memInput?.hubDispatchId && memInput.notebookRoomId) {
          lastRoomProvenance = {
            hubDispatchId: memInput.hubDispatchId,
            notebookRoomId: memInput.notebookRoomId,
          };
        }
        const rawText = shared
          ? (msg.context?.clubHubInput?.text ?? null)
          : extractOwnedUserText({ club: thread.club, lineage: thread.lineage }, msg, ownerScopeId);
        if (rawText === null) continue;
        const cleaned = sanitizeOwnerUtterance(rawText);
        if (cleaned) {
          userNotes.push(cleaned);
          if (userNotes.length > 6) userNotes.shift();
        }
      } else if (msgRow.role === "assistant" && msg.text.trim()) {
        const text = cleanAssistantReply(msg.text, 600);
        if (text) finalReply = text;
      }
    }
    if (userNotes.length === 0 && !finalReply) return;

    const canProposeRoom =
      shared &&
      thread.club.hubRoomId !== undefined &&
      lastRoomProvenance !== undefined &&
      memories.hasNotebook(lastRoomProvenance.notebookRoomId);

    // 严守三层隐私边界：群任务复盘仅输入群记忆与群讨论（绝不混入私人 Agent 记忆或拒收记录）；
    // 个人任务复盘仅输入该 Agent 自己的记忆与该 Agent 自己的拒收记录。
    if (canProposeRoom) {
      const roomMem = yield* memories.read("room", lastRoomProvenance!.notebookRoomId).pipe(
        Effect.orElseSucceed(() => ({
          content: "",
          version: 0,
          updatedAt: null,
          updatedBy: null,
        })),
      );
      const prompt = buildClubTaskFinishDigestPrompt({
        targetScope: "room",
        nowIso,
        taskTitle: thread.title,
        userNotes,
        finalReply,
        roomMemory: roomMem.content,
      });
      const generated = yield* runStructuredPrompt({
        prompt,
        outputSchema: ClubTaskDigestModelOutput,
        preferredModelSelection: null,
        requireLightTextGenerator: true,
      }).pipe(Effect.result);
      if (generated._tag === "Failure" || !generated.success?.proposal) return;
      const proposal = generated.success.proposal;
      if (proposal.scope !== "room" || !thread.club.hubRoomId || !lastRoomProvenance) return;
      const fp =
        normalizeDreamTopicFingerprint(proposal.topicFingerprint) ||
        normalizeDreamTopicFingerprint(proposal.summary);
      if (!fp) return;
      const merged = applyClubMemoryEdit(roomMem.content, {
        ...(proposal.oldContent === undefined ? {} : { oldContent: proposal.oldContent }),
        newContent: proposal.newContent,
      });
      if (
        merged === null ||
        merged === roomMem.content ||
        Buffer.byteLength(merged) > CLUB_ROOM_MEMORY_MAX_BYTES
      ) {
        return;
      }
      const requestId = ClubLearnRequests.operationIdFor(
        TurnItemId.make(`digest:${thread.id}:${fp}`),
      );
      yield* memories
        .proposeNotebook(thread.club.hubRoomId, {
          dispatchId: lastRoomProvenance.hubDispatchId,
          requestId,
          summary: proposal.summary.trim().slice(0, 160),
          ...(proposal.oldContent === undefined ? {} : { oldContent: proposal.oldContent }),
          newContent: proposal.newContent,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("ClubMemoryDreaming room digest proposeNotebook failed", {
              threadId: thread.id,
              error,
            }),
          ),
        );
      return;
    }

    if (shared) return;

    const [agentMem, dismissals] = yield* Effect.all([
      memories.read("agent", agentId),
      dreamStore.listDismissals(ownerScopeId, {
        scopes: [{ scopeType: "agent", scopeId: agentId }],
        limit: 30,
      }),
    ]);

    const prompt = buildClubTaskFinishDigestPrompt({
      targetScope: "agent",
      nowIso,
      agentName: agent.name,
      taskTitle: thread.title,
      userNotes,
      finalReply,
      agentMemory: agentMem.content,
      dismissals,
    });

    const generated = yield* runStructuredPrompt({
      prompt,
      outputSchema: ClubTaskDigestModelOutput,
      preferredModelSelection: null,
      requireLightTextGenerator: true,
    }).pipe(Effect.result);

    if (generated._tag === "Failure" || !generated.success?.proposal) return;
    const proposal = generated.success.proposal;
    if (proposal.scope !== "agent") return;
    const fp =
      normalizeDreamTopicFingerprint(proposal.topicFingerprint) ||
      normalizeDreamTopicFingerprint(proposal.summary);
    if (!fp) return;
    if (
      yield* dreamStore.isDismissed({
        ownerScopeId,
        scopeType: "agent",
        scopeId: agentId,
        topicFingerprint: fp,
      })
    ) {
      return;
    }

    yield* learnRequests
      .proposeDreamCard({
        agentId,
        scope: "agent",
        scopeId: agentId,
        summary: `来自已完成任务「${thread.title}」：${proposal.summary.trim()}`,
        oldContent: proposal.oldContent,
        newContent: proposal.newContent,
        dreamCardKey: `task-${thread.id.slice(-12)}`,
        topicFingerprint: fp,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("ClubMemoryDreaming agent digest card failed", {
            threadId: thread.id,
            error,
          }),
        ),
      );
  });

  const getStatus: ClubMemoryDreamingService["Service"]["getStatus"] = () =>
    buildStatus().pipe(
      Effect.map(({ status }) => status),
      Effect.mapError(
        (cause) =>
          new ClubMemoryError({
            code: "unavailable",
            message: `读取记忆做梦状态失败：${String(cause)}`,
          }),
      ),
    );

  const runNow: ClubMemoryDreamingService["Service"]["runNow"] = () =>
    executeDream(true).pipe(
      Effect.mapError(
        (cause) =>
          new ClubMemoryError({
            code: "unavailable",
            message: `执行记忆做梦失败：${String(cause)}`,
          }),
      ),
    );

  const start: ClubMemoryDreamingService["Service"]["start"] = Effect.fn(
    "ClubMemoryDreamingService.start",
  )(function* () {
    yield* forkParked(
      Effect.sleep(DREAM_BOOT_DELAY).pipe(
        Effect.andThen(
          Effect.forever(
            executeDream(false).pipe(
              Effect.catch((error) =>
                Effect.logWarning("ClubMemoryDreaming tick failed", { error }),
              ),
              Effect.andThen(Effect.sleep(DREAM_TICK_INTERVAL)),
            ),
          ),
        ),
      ),
    );

    const digestFibers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      orchestrator.streamDomainEvents.pipe(
        Stream.runForEach((event) => {
          if (event.type !== "thread.settled") return Effect.void;
          const thread = event.payload;
          if (
            thread.club?.kind !== "task" ||
            thread.settledAt === null ||
            thread.archivedAt !== null
          ) {
            return Effect.void;
          }
          return FiberMap.run(
            digestFibers,
            thread.id,
            runTaskFinishDigest(thread).pipe(
              Effect.catch((error) =>
                Effect.logWarning("ClubMemoryDreaming task digest failed", {
                  threadId: thread.id,
                  error,
                }),
              ),
            ),
          );
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("ClubMemoryDreaming domain event stream stopped", { cause }),
        ),
      ),
    );
  });

  return ClubMemoryDreamingService.of({
    getStatus,
    runNow,
    start,
  });
});

export const layer = Layer.effect(ClubMemoryDreamingService, make);
