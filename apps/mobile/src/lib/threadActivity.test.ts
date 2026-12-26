import {
  MessageId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  RuntimeRequestId,
  NodeId,
  PlanId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  checkpointFileTotals,
  deriveThreadCheckpointSummaries,
} from "@t3tools/client-runtime/state/thread-checkpoints";
import { summarizeToolGroup } from "@t3tools/client-runtime/work-log/presentation";
import { getReviewSectionIdForCheckpoint } from "../features/review/reviewModel";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildThreadFeed,
  createWorkRowCopyCoordinator,
  deriveClubLiveAgentActivity,
  formatItemCopyText,
  providerErrorPresentation,
  resolveWorkRowCopyText,
  workEntryRowLabel,
  threadFeedCompactionLabels,
  createThreadFeedCache,
  deriveThreadFeedPresentation,
  messageFoldRunId,
  type ThreadFeedCache,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "./threadActivity";

const threadId = ThreadId.make("thread-1");
const sourceThreadId = ThreadId.make("thread-source");
const runId = RunId.make("run-1");

it.each(["info", "warning", "error", undefined] as const)(
  "renders %s system notice severity",
  (level) => {
    const item = {
      ...base("notice", "2026-08-29T00:00:00.000Z", 1),
      type: "system_notice" as const,
      message: "Extension notice",
      ...(level === undefined ? {} : { level }),
    };
    const activity = buildThreadFeed([projected(item, 0)]).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0];
    expect(activity?.icon).toBe(level === "info" ? "zap" : "warning");
    expect(activity?.summary).toBe(item.message);
  },
);

it("shows a captured MCP app for a failed deferred write", () => {
  const mcpApp = {
    attachmentId: "deferred-app-html",
    server: "github",
    tool: "create_pull_request",
    resourceUri: "ui://github-mcp-server/pr-create",
  };
  const item: OrchestrationV2TurnItem = {
    ...base("deferred-app", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "github.create_pull_request",
    status: "failed",
    input: {},
    output: { t3McpApp: mcpApp, result: { content: [], isError: true } },
  };
  expect(buildThreadFeed([projected(item, 0)])).toMatchObject([
    { type: "activity-group" },
    { type: "mcp-app", app: mcpApp },
  ]);
});

it("keeps an MCP app call's tool activity beside its app card", () => {
  const mcpApp = {
    attachmentId: "repro-app-html",
    server: "repro",
    tool: "aggregate_rum_events",
    resourceUri: "ui://repro/dataviz",
  };
  const item: OrchestrationV2TurnItem = {
    ...base("repro-app", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "repro.aggregate_rum_events",
    input: { query: "@type:view" },
    output: {
      t3McpApp: mcpApp,
      result: { content: [{ type: "text", text: "Notice\nview\tcount\n/home\t42" }] },
    },
  };
  const feed = buildThreadFeed([projected(item, 0)]);
  expect(feed).toContainEqual(expect.objectContaining({ type: "mcp-app", app: mcpApp }));
  const activities = feed.flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  );
  expect(activities).toHaveLength(1);
  expect(activities[0]?.getFullDetail()).toContain("@type:view");
});

it("keeps historical plan detail accessible from its paged turn item", () => {
  const item = {
    ...base("historical-plan", "2026-08-29T00:00:00.000Z", 1),
    type: "proposed_plan",
    planId: "plan-historical",
    markdown: "Full historical plan text",
    streaming: false,
  } as OrchestrationV2TurnItem;

  const entries = buildThreadFeed([projected(item, 0)]);
  const activity = entries.flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  )[0];
  expect(activity?.detail).toBe("Full historical plan text");
  expect(activity?.getFullDetail()).toBe("Full historical plan text");
  expect(activity?.getCopyText()).toBe("Full historical plan text\n");
  expect(activity?.prominent).toBe(true);
  const presented = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(), 0),
      projected(command(), 1),
      projected(item, 2),
      projected(assistantMessage(), 3),
    ]),
    null,
    new Set(),
  );
  expect(presented.map((entry) => entry.type)).toEqual([
    "message",
    "run-fold",
    "activity-group",
    "message",
  ]);
  expect(presented[2]).toMatchObject({ activities: [{ projectedItem: { item } }] });
});

it("shows a compact command as one mobile divider before, during, and after compaction", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const prompt = projected({ ...userMessage(), text: "/compact", idleCompaction: "onReturn" }, 0);
  const latestRun = { runId, status: "running" as const, startedAt, completedAt: null };
  const present = (items: OrchestrationV2ProjectedTurnItem[]) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items),
      latestRun,
      new Set(),
      new Set(),
      startedAt,
    );

  const waiting = present([prompt]);
  expect(waiting.map((entry) => entry.type)).toEqual(["message"]);
  expect(waiting[0]?.type === "message" ? waiting[0].message.idleCompaction : null).toBe(
    "onReturn",
  );
  for (const status of ["running", "completed", "failed"] as const) {
    const compaction = projected(
      {
        ...base("compaction", "2026-06-20T00:00:02.000Z", 1),
        type: "compaction",
        driver: ProviderDriverKind.make("claude"),
        status,
        beforeTokenCount: 100_000,
        ...(status === "completed" ? { afterTokenCount: 20_000 } : {}),
        ...(status === "failed" ? { summary: "Not enough messages to compact." } : {}),
      },
      1,
    );
    const rows = present([prompt, compaction]);
    expect(rows.map((entry) => entry.type)).toEqual(["activity-group"]);
    expect(
      rows[0]?.type === "activity-group" ? rows[0].activities[0]?.projectedItem.item : null,
    ).toMatchObject({ type: "compaction", status });
  }
});

it("shows a skipped compaction as one stopped row, without a separate interrupted row", () => {
  const prompt = projected({ ...userMessage(), text: "/compact", idleCompaction: "onReturn" }, 0);
  const compaction = projected(
    {
      ...base("compaction", "2026-06-20T00:00:02.000Z", 1),
      type: "compaction",
      driver: ProviderDriverKind.make("claude"),
      status: "interrupted",
    },
    1,
  );
  const interrupted = projected(
    {
      ...base("interrupt-result", "2026-06-20T00:00:03.000Z", 2),
      type: "run_interrupt_result",
      status: "interrupted",
      message: "Skipped compaction to send a queued message",
    },
    2,
  );
  const rows = deriveThreadFeedPresentation(
    buildThreadFeed([prompt, compaction, interrupted]),
    {
      runId,
      status: "interrupted",
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:03.000Z",
    },
    new Set(),
  );

  expect(rows.map((entry) => entry.type)).toEqual(["activity-group"]);
  expect(
    rows[0]?.type === "activity-group"
      ? rows[0].activities.map((a) => a.projectedItem.item.type)
      : null,
  ).toEqual(["compaction"]);
});

it("keeps the interrupted row for a compaction stopped before its provider started", () => {
  const rows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected({ ...userMessage(), text: "/compact" }, 0),
      projected(
        {
          ...base("interrupt-result", "2026-06-20T00:00:03.000Z", 1),
          type: "run_interrupt_result",
          status: "interrupted",
          message: "Run interrupted before provider start",
        },
        1,
      ),
    ]),
    {
      runId,
      status: "interrupted",
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:03.000Z",
    },
    new Set(),
  );

  expect(
    rows.flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.map((activity) => activity.projectedItem.item.type)
        : [],
    ),
  ).toContain("run_interrupt_result");
});

it.each(["/compact", "Continue"])(
  "keeps a completed compaction divider visible while other settled work folds for %s",
  (promptText) => {
    const rows = deriveThreadFeedPresentation(
      buildThreadFeed([
        projected({ ...userMessage(), text: promptText }, 0),
        projected(command(), 1),
        projected(
          {
            ...base("compaction", "2026-06-20T00:00:03.000Z", 2),
            type: "compaction",
            driver: ProviderDriverKind.make("claude"),
            status: "completed",
            beforeTokenCount: 100_000,
            afterTokenCount: 20_000,
          },
          2,
        ),
      ]),
      {
        runId,
        status: "completed",
        startedAt: "2026-06-20T00:00:01.000Z",
        completedAt: "2026-06-20T00:00:03.000Z",
      },
      new Set(),
    );
    expect(rows.filter((entry) => entry.type === "run-fold")).toHaveLength(1);
    const activities = rows.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem.item)).toMatchObject([
      {
        type: "compaction",
        status: "completed",
        beforeTokenCount: 100_000,
        afterTokenCount: 20_000,
      },
    ]);
    if (promptText === "/compact") {
      expect(rows.some((entry) => entry.type === "message")).toBe(false);
    }
  },
);

it("keeps only the latest compaction divider visible when a turn that compacted twice folds", () => {
  const compaction = (id: string, ordinal: number, beforeTokenCount: number) => ({
    ...base(id, "2026-06-20T00:00:03.000Z", ordinal),
    type: "compaction" as const,
    driver: ProviderDriverKind.make("claude"),
    status: "completed" as const,
    beforeTokenCount,
    afterTokenCount: 20_000,
  });
  const feed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(compaction("first-compaction", 1, 100_000), 1),
    projected(command(), 2),
    projected(compaction("second-compaction", 3, 90_000), 3),
  ]);
  const latestRun = {
    runId,
    status: "completed" as const,
    startedAt: "2026-06-20T00:00:01.000Z",
    completedAt: "2026-06-20T00:00:03.000Z",
  };
  const compactionsIn = (rows: ReadonlyArray<ThreadFeedEntry>) =>
    rows.flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.flatMap(({ projectedItem: { item } }) =>
            item.type === "compaction" ? [item.beforeTokenCount] : [],
          )
        : [],
    );
  const collapsed = deriveThreadFeedPresentation(feed, latestRun, new Set());
  expect(collapsed.filter((entry) => entry.type === "run-fold")).toHaveLength(1);
  expect(compactionsIn(collapsed)).toEqual([90_000]);
  expect(compactionsIn(deriveThreadFeedPresentation(feed, latestRun, new Set([runId])))).toEqual([
    100_000, 90_000,
  ]);
});

it("binds a persisted resume answer only to the next compaction in its run", () => {
  const requestId = RuntimeRequestId.make("resume-compaction");
  const question = projected(
    {
      ...base("resume-question", "2026-06-20T00:00:02.000Z", 1),
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: {
        requestId,
        questionTextById: {
          resume:
            "This session is 2h 10m old and uses 200,000 tokens. Compact it before continuing?",
        },
        answers: { resume: "Compact and continue" },
        attachmentsByQuestionId: {},
      },
    },
    1,
  );
  const compaction = (id: string, position: number, status: "running" | "completed") =>
    projected(
      {
        ...base(id, `2026-06-20T00:00:0${position + 1}.000Z`, position),
        type: "compaction",
        driver: ProviderDriverKind.make("claude"),
        status,
        beforeTokenCount: 200_000,
      },
      position,
    );
  for (const status of ["running", "completed"] as const) {
    // Rebuild from persisted items, without a live question or prior feed cache.
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      question,
      compaction("resume-compact", 2, "completed"),
      compaction("auto-compact", 3, status),
    ]);
    const labels = threadFeedCompactionLabels(feed);
    const compactRows = feed.filter(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities[0]?.projectedItem.item.type === "compaction",
    );
    expect(compactRows).toHaveLength(2);
    expect(labels.get(compactRows[0]!.id)).toEqual({
      title: "Context compacted after 2h 10m idle",
      compacting: "Compacting…",
    });
    expect(labels.get(compactRows[1]!.id)).toBeUndefined();
  }
});

it("formats provider retry progress and countdown metadata across single and collapsed mobile feed rows", () => {
  const retryItem: Extract<OrchestrationV2TurnItem, { readonly type: "error" }> = {
    ...base("retry-1", "2026-06-20T00:00:05.000Z", 1),
    title: "Provider retry",
    type: "error",
    status: "running",
    failure: {
      class: "provider_error",
      message: "Upstream gateway error (502 Bad Gateway).",
      code: "502",
      retryable: true,
    },
    retry: {
      attempt: 2,
      maxAttempts: 5,
      retryDelayMs: 3_500,
    },
  };
  expect(providerErrorPresentation(retryItem)).toEqual({
    label: "Retrying provider (2/5)",
    detail: "Upstream gateway error (502 Bad Gateway). Retrying in 3.5s.",
  });
  expect(providerErrorPresentation({ ...retryItem, status: "completed" }).label).toBe(
    "Provider recovered (2/5 retries)",
  );
  expect(
    providerErrorPresentation({
      ...retryItem,
      status: "failed",
      failure: { ...retryItem.failure, class: "usage_limit" },
    }).label,
  ).toBe("Usage limit reached after 2/5 retries");

  const latestRun: ThreadFeedLatestRun = {
    runId,
    status: "running",
    startedAt: "2026-06-20T00:00:01.000Z",
    completedAt: null,
  };
  const singleFeed = deriveThreadFeedPresentation(
    buildThreadFeed([projected(retryItem, 1)]),
    latestRun,
    new Set(),
    new Set(),
    latestRun.startedAt,
  );
  const singleGroup = singleFeed.find((entry) => entry.type === "activity-group");
  expect(singleGroup?.type).toBe("activity-group");
  if (singleGroup?.type === "activity-group") {
    expect(singleGroup.activities[0]?.groupStandIn?.label).toBe("Retrying provider (2/5)");
    expect(workEntryRowLabel(singleGroup.activities[0]!.workEntry)).toBe("Retrying provider (2/5)");
  }

  const commandItem: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> = {
    ...base("cmd-1", "2026-06-20T00:00:02.000Z", 0),
    type: "command_execution",
    input: "echo hi",
    output: "hi",
    exitCode: 0,
  };
  const collapsedFeed = deriveThreadFeedPresentation(
    buildThreadFeed([projected(commandItem, 1), projected(retryItem, 2)]),
    latestRun,
    new Set(),
    new Set(),
    latestRun.startedAt,
  );
  const workToggle = collapsedFeed.find((entry) => entry.type === "work-toggle");
  expect(workToggle).toMatchObject({
    type: "work-toggle",
    summary: "Retrying provider (2/5)",
    activeRetry: {
      updatedAtMs: DateTime.toEpochMillis(retryItem.updatedAt),
      retryDelayMs: 3_500,
    },
  });
});

function base(id: string, updatedAt: string, ordinal: number) {
  const timestamp = DateTime.makeUnsafe(updatedAt);
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
  };
}

function projected(
  item: OrchestrationV2TurnItem,
  position: number,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility,
    sourceThreadId: visibility === "local" ? threadId : sourceThreadId,
    sourceItemId: item.id,
    item,
  };
}

function userMessage(updatedAt = "2026-06-20T00:00:01.000Z") {
  return {
    ...base("item-user", updatedAt, 0),
    type: "user_message" as const,
    messageId: MessageId.make("message-user"),
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    inputIntent: "turn_start" as const,
    text: "Run checks",
    attachments: [],
  };
}

function command(updatedAt = "2026-06-20T00:00:02.000Z") {
  return {
    ...base("item-command", updatedAt, 1),
    type: "command_execution" as const,
    input: "vp check",
    output: "ok",
    exitCode: 0,
  };
}

function assistantMessage(updatedAt = "2026-06-20T00:00:03.000Z") {
  return {
    ...base("item-assistant", updatedAt, 2),
    type: "assistant_message" as const,
    messageId: MessageId.make("message-assistant"),
    text: "Done",
    streaming: false,
  };
}

describe("buildThreadFeed", () => {
  it("preserves public collaborator replies whose body is read from the source thread", () => {
    const empty = { ...assistantMessage(), text: "" };
    const clubSource = { threadId: sourceThreadId, itemId: empty.id, agentId: "reviewer" };
    for (const streaming of [true, false]) {
      const reply = {
        ...empty,
        id: TurnItemId.make("public-reply"),
        messageId: MessageId.make("public-reply"),
        runId: null,
        streaming,
        clubSource,
      };
      expect(buildThreadFeed([projected(empty, 0), projected(reply, 1)])).toMatchObject([
        {
          type: "message",
          id: reply.messageId,
          message: { streaming, projectedItem: { item: { clubSource } } },
        },
      ]);
    }
  });

  it("keeps async answers in question history instead of user bubbles", () => {
    const requestId = RuntimeRequestId.make("question");
    const question: OrchestrationV2TurnItem = {
      ...base("question", "2026-06-20T00:00:01.000Z", 0),
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} },
    };
    const reply: OrchestrationV2TurnItem = {
      ...userMessage(),
      id: TurnItemId.make("answer"),
      messageId: MessageId.make(`async-answer:${requestId}`),
    };
    const feed = buildThreadFeed([projected(question, 0), projected(reply, 1)]);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      type: "activity-group",
      activities: [{ workEntry: { questionAnswer: question.questionAnswer } }],
    });
    expect(buildThreadFeed([projected(reply, 0)])[0]?.type).toBe("message");
  });

  it.each([false, true])(
    "shows an async answer that started a later run where that run begins (cache: %s)",
    (cached) => {
      const requestId = RuntimeRequestId.make("late-question");
      const inRun = (item: OrchestrationV2TurnItem, run: string, position: number) =>
        projected({ ...item, runId: RunId.make(run) }, position);
      const message = (id: string, role: "user" | "assistant"): OrchestrationV2TurnItem => ({
        ...(role === "user" ? userMessage() : assistantMessage()),
        id: TurnItemId.make(id),
        messageId: MessageId.make(id),
      });
      const answerMessageId = `async-answer:${requestId}`;
      const settledPrefix = [
        inRun(
          {
            ...base("late-question", "2026-06-20T00:00:01.000Z", 0),
            type: "user_input_request",
            requestId,
            questions: [],
            questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} },
          },
          "run-8",
          0,
        ),
        inRun(message("queued", "user"), "run-9", 1),
        inRun(message("reply-9", "assistant"), "run-9", 2),
      ];
      const rows = [
        ...settledPrefix,
        inRun(message(answerMessageId, "user"), "run-10", 3),
        inRun(message("reply-10", "assistant"), "run-10", 4),
      ];
      const cache = cached ? createThreadFeedCache() : undefined;
      if (cache) buildThreadFeed(settledPrefix, { cache });
      expect(
        buildThreadFeed(rows, { cache }).flatMap((entry) =>
          entry.type === "message" ? [entry.id] : [],
        ),
      ).toEqual(["queued", "reply-9", answerMessageId, "reply-10"]);
    },
  );

  it.each([false, true])(
    "keeps answered questions outside settled work (attachments only: %s)",
    (attachmentsOnly) => {
      const requestId = RuntimeRequestId.make("answered-question");
      const question: OrchestrationV2TurnItem = {
        ...base("answered-question", "2026-06-20T00:00:02.500Z", 2),
        type: "user_input_request",
        requestId,
        questions: [],
        questionAnswer: {
          requestId,
          questionTextById: { color: "Which color?" },
          answers: { color: attachmentsOnly ? "" : "Blue" },
          attachmentsByQuestionId: attachmentsOnly
            ? {
                color: [
                  {
                    type: "file",
                    id: "color-file",
                    name: "color.txt",
                    mimeType: "text/plain",
                    sizeBytes: 4,
                  },
                ],
              }
            : {},
        },
      };
      const feed = buildThreadFeed([
        projected(userMessage(), 0),
        projected(command(), 1),
        projected(question, 2),
        projected(assistantMessage(), 3),
      ]);
      const presented = deriveThreadFeedPresentation(feed, null, new Set());
      expect(presented.map((entry) => entry.type)).toEqual([
        "message",
        "run-fold",
        "activity-group",
        "message",
      ]);
      expect(presented[2]).toMatchObject({
        activities: [{ workEntry: { questionAnswer: question.questionAnswer } }],
      });
      expect(
        deriveThreadFeedPresentation(feed, null, new Set([runId])).map((entry) => entry.type),
      ).toEqual(["message", "run-fold", "activity-group", "activity-group", "message"]);
    },
  );

  it.each([false, true])(
    "carries a late checkpoint to only the final answer without changing cached messages (cache: %s)",
    (cached) => {
      const cache = cached ? createThreadFeedCache() : undefined;
      const earlier = {
        ...assistantMessage(),
        id: TurnItemId.make("earlier-item"),
        messageId: MessageId.make("earlier-message"),
        text: "Working on the files",
      };
      const final = assistantMessage("2026-06-20T00:00:04.000Z");
      const rows = [projected(earlier, 0), projected(final, 1)];
      const before = buildThreadFeed(rows, { cache });
      const [summary] = deriveThreadCheckpointSummaries({
        messages: [earlier, final].map((message) => ({
          ...message,
          id: message.messageId,
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          attachments: [],
          createdAt: message.startedAt,
        })),
        checkpoints: [
          {
            id: CheckpointId.make("checkpoint-final"),
            threadId,
            scopeId: CheckpointScopeId.make("scope"),
            runId,
            nodeId: NodeId.make("node"),
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 2,
            ref: CheckpointRef.make("checkpoint-ref"),
            status: "ready",
            capturedAt: final.updatedAt,
            files: [
              { path: "src/one.ts", kind: "modified", additions: 10, deletions: 2 },
              { path: "src/two.ts", kind: "added", additions: 5, deletions: 0 },
            ],
          },
        ],
      });
      expect(summary).toBeDefined();
      if (!summary) return;
      const after = buildThreadFeed(rows, { checkpointSummaries: [summary], cache });
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toMatchObject({
        type: "message",
        message: { id: final.messageId, checkpointSummary: summary },
      });
      expect(before[1]).not.toHaveProperty("message.checkpointSummary");
      expect(getReviewSectionIdForCheckpoint(summary)).toBe("turn:2");
      const fallback = deriveThreadFeedPresentation(
        [after.at(-1)!],
        null,
        new Set(),
        new Set(),
        null,
        false,
        cache,
      );
      expect(fallback.at(-1)).toMatchObject({ message: { checkpointSummary: summary } });
      const workRows = [
        projected(userMessage(), 0),
        projected(command(), 1),
        projected({ ...command(), id: TurnItemId.make("second-command") }, 2),
        projected(final, 3),
      ];
      const workBefore = buildThreadFeed(workRows, { cache });
      deriveThreadFeedPresentation(workBefore, null, new Set(), new Set(), null, false, cache);
      const workAfter = buildThreadFeed(workRows, { checkpointSummaries: [summary], cache });
      for (const expanded of [new Set<RunId>(), new Set([runId])]) {
        const presented = deriveThreadFeedPresentation(
          workAfter,
          null,
          expanded,
          new Set(),
          null,
          false,
          cache,
        );
        expect(presented.find((entry) => entry.type === "run-fold")).toMatchObject({
          checkpointSummary: summary,
        });
        expect(presented.at(-1)).not.toHaveProperty("message.checkpointSummary");
      }
      const active = deriveThreadFeedPresentation(
        workAfter,
        {
          runId,
          status: "running",
          startedAt: "2026-06-20T00:00:00.000Z",
          completedAt: null,
        },
        new Set(),
        new Set(),
        null,
        false,
        cache,
      );
      expect(active.find((entry) => entry.type === "work-toggle")).toMatchObject({
        checkpointSummary: summary,
      });
      expect(active.at(-1)).not.toHaveProperty("message.checkpointSummary");
      expect(workBefore.at(-1)).not.toHaveProperty("message.checkpointSummary");

      // Club conversation mode keeps checkpointSummary on the final assistant reply instead of
      // lifting it onto the earlier run-fold/work-toggle row, falling back only when no final
      // text reply exists.
      const clubPresented = deriveThreadFeedPresentation(
        workAfter,
        null,
        new Set(),
        new Set(),
        null,
        false,
        cache,
        { toolCallVisibility: "showAll", revealedMessageId: null, clubConversation: true },
      );
      expect(clubPresented.find((entry) => entry.type === "run-fold")).not.toHaveProperty(
        "checkpointSummary",
      );
      expect(clubPresented.at(-1)).toMatchObject({
        type: "message",
        message: { id: final.messageId, checkpointSummary: summary },
      });

      const emptyReply = {
        ...assistantMessage(),
        id: TurnItemId.make("club-empty-reply"),
        messageId: MessageId.make("club-empty-reply-msg"),
        text: "   ",
      };
      const clubNoTextSummary = { ...summary, assistantMessageId: emptyReply.messageId };
      const clubNoTextFeed = buildThreadFeed(
        [projected(userMessage(), 0), projected(command(), 1), projected(emptyReply, 2)],
        { checkpointSummaries: [clubNoTextSummary] },
      );
      const clubNoTextPresented = deriveThreadFeedPresentation(
        clubNoTextFeed,
        null,
        new Set(),
        new Set(),
        null,
        false,
        undefined,
        { toolCallVisibility: "showAll", revealedMessageId: null, clubConversation: true },
      );
      expect(clubNoTextPresented.find((entry) => entry.type === "run-fold")).toMatchObject({
        checkpointSummary: clubNoTextSummary,
      });

      for (const checkpoint of [
        { ...summary, files: [] },
        ...(["missing", "error", "stale"] as const).map((status) => ({ ...summary, status })),
        { ...summary, runId: RunId.make("another-run") },
        { ...summary, assistantMessageId: MessageId.make("unloaded-message") },
      ]) {
        expect(buildThreadFeed(rows, { checkpointSummaries: [checkpoint], cache })).toEqual(before);
      }
      expect(buildThreadFeed(rows, { cache })).toEqual(before);
    },
  );

  it("omits cached tool output and patch bodies from expanded and copied activity", () => {
    const rawOutput = "RAW_TOOL_OUTPUT";
    const items: OrchestrationV2TurnItem[] = [
      { ...command(), output: rawOutput },
      {
        ...base("dynamic-output", "2026-06-20T00:00:03.000Z", 2),
        type: "dynamic_tool",
        toolName: "example",
        input: { query: "keep input" },
        output: { text: rawOutput },
      },
      {
        ...base("file-output", "2026-06-20T00:00:04.000Z", 3),
        type: "file_change",
        fileName: "src/example.ts",
        diffStr: rawOutput,
        oldStr: rawOutput,
        newStr: rawOutput,
      },
    ];
    const activities = buildThreadFeed(items.map((item, index) => projected(item, index))).flatMap(
      (entry) => (entry.type === "activity-group" ? entry.activities : []),
    );
    expect(activities).toHaveLength(3);
    for (const activity of activities) {
      expect(activity.workEntry.detail).toBeUndefined();
      expect(activity.getFullDetail()).not.toContain(rawOutput);
      expect(activity.getCopyText()).not.toContain(rawOutput);
    }
    expect(activities[0]?.detail).toBe("vp check");
    expect(activities[1]?.getFullDetail()).toContain("keep input");
    expect(activities[2]?.detail).toBe("src/example.ts");
    expect(items[0]).toMatchObject({ output: rawOutput });
  });

  it("counts every file of a multi-file patch", () => {
    const item: OrchestrationV2TurnItem = {
      ...base("multi-file-change", "2026-06-20T00:00:04.000Z", 3),
      type: "file_change",
      fileName: "src/a.ts",
      changes: [
        { operation: "update", path: "src/a.ts" },
        { operation: "add", path: "src/b.ts" },
        { operation: "update", path: "src/renamed.ts", oldPath: "src/original.ts" },
      ],
    };
    const activity = buildThreadFeed([projected(item, 0)]).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0]!;
    expect(workEntryRowLabel(activity.workEntry)).toBe("src/a.ts +2 more");
    expect(summarizeToolGroup([activity.workEntry]).summary).toBe("Changed 3 files");
  });

  it("anchors feedback before later committed turns", () => {
    const laterUser = {
      ...userMessage("2026-08-29T00:00:05.000Z"),
      id: TurnItemId.make("item-later-user"),
      messageId: MessageId.make("message-later-user"),
      ordinal: 2,
      text: "Later user turn",
    };
    const laterAssistant = {
      ...assistantMessage("2026-08-29T00:00:04.000Z"),
      id: TurnItemId.make("item-later-assistant"),
      messageId: MessageId.make("message-later-assistant"),
      ordinal: 3,
      text: "Later assistant turn",
    };
    const localMessage = (id: string, role: "user" | "assistant") => ({
      id: MessageId.make(id),
      role,
      text: id,
      turnId: null,
      streaming: false,
      createdAt: "2026-08-29T00:00:03.000Z",
      updatedAt: "2026-08-29T00:00:03.000Z",
    });
    const feed = buildThreadFeed(
      [
        projected(userMessage("2026-08-29T00:00:01.000Z"), 0),
        projected(laterUser, 1),
        projected(laterAssistant, 2),
      ],
      {
        anchoredMessages: [
          localMessage("feedback-user", "user"),
          localMessage("feedback-assistant", "assistant"),
          localMessage("message-later-user", "user"),
        ],
      },
    );
    const messages = feed.filter((entry) => entry.type === "message");

    expect(messages.map((entry) => entry.id)).toEqual([
      "message-user",
      "feedback-user",
      "feedback-assistant",
      "message-later-user",
      "message-later-assistant",
    ]);
    expect(
      messages
        .filter((entry) => entry.id.startsWith("feedback-"))
        .every((entry) => entry.message.projectedItem === undefined),
    ).toBe(true);
  });

  it("preserves authoritative V2 order instead of sorting reconstructed collections", () => {
    const rows = [
      projected(userMessage("2026-06-20T00:00:03.000Z"), 0),
      projected(command("2026-06-20T00:00:01.000Z"), 1),
      projected(assistantMessage("2026-06-20T00:00:02.000Z"), 2),
    ];

    const feed = buildThreadFeed(rows);
    expect(feed.map((entry) => entry.type)).toEqual(["message", "activity-group", "message"]);
    expect(feed.map((entry) => entry.id)).toEqual([
      "message-user",
      "local:thread-1:item-command",
      "message-assistant",
    ]);
    const activity = feed.find((entry) => entry.type === "activity-group")?.activities[0];
    expect(activity?.projectedItem).toBe(rows[1]);
    expect(activity?.getFullDetail()).toContain('"input": "vp check"');
  });

  it("keeps adjacent work from different V2 attempts in separate groups", () => {
    const firstRootNodeId = NodeId.make("node-attempt-1");
    const secondRootNodeId = NodeId.make("node-attempt-2");
    const firstCommand = { ...command(), nodeId: firstRootNodeId };
    const secondCommand = {
      ...command("2026-06-20T00:00:03.000Z"),
      id: TurnItemId.make("item-command-retry"),
      ordinal: 2,
      nodeId: secondRootNodeId,
    };
    const attempts = [
      {
        id: RunAttemptId.make("attempt-1"),
        runId,
        attemptOrdinal: 1,
        rootNodeId: firstRootNodeId,
        providerInstanceId: ProviderInstanceId.make("provider-instance-1"),
        providerThreadId: ProviderThreadId.make("provider-thread-1"),
        providerTurnId: null,
        reason: "initial",
        status: "completed",
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
      },
      {
        id: RunAttemptId.make("attempt-2"),
        runId,
        attemptOrdinal: 2,
        rootNodeId: secondRootNodeId,
        providerInstanceId: ProviderInstanceId.make("provider-instance-1"),
        providerThreadId: ProviderThreadId.make("provider-thread-1"),
        providerTurnId: null,
        reason: "retry",
        status: "completed",
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:03.000Z"),
      },
    ] satisfies ReadonlyArray<OrchestrationV2RunAttempt>;

    const feed = buildThreadFeed([projected(firstCommand, 0), projected(secondCommand, 1)], {
      attempts,
    });

    expect(feed).toHaveLength(2);
    expect(
      feed.map((entry) =>
        entry.type === "activity-group" ? entry.activities[0]?.attemptId : null,
      ),
    ).toEqual(["attempt-1", "attempt-2"]);
  });

  it("retains inherited and synthetic rows with their original projected identity", () => {
    const inherited = projected(command(), 0, "inherited");
    const { providerThreadId: _providerThreadId, ...forkBase } = base(
      "item-fork",
      "2026-06-20T00:00:03.000Z",
      2,
    );
    const synthetic = projected(
      {
        ...forkBase,
        type: "fork",
        source: { type: "run", threadId: sourceThreadId, runId },
        targetThreadId: threadId,
      },
      1,
      "synthetic",
    );

    const feed = buildThreadFeed([inherited, synthetic]);
    const activities = feed.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem)).toEqual([inherited, synthetic]);
    expect(activities.map((activity) => activity.projectedItem.visibility)).toEqual([
      "inherited",
      "synthetic",
    ]);
    expect(activities.at(-1)?.prominent).toBe(true);
  });

  it.each([
    ["local", undefined],
    ["inherited", undefined],
    ["synthetic", undefined],
    ["synthetic", "Forked from conversation"],
  ] as const)(
    "labels a %s fork row with title %s without exposing its target ID",
    (visibility, title) => {
      const { providerThreadId: _providerThreadId, ...forkBase } = base(
        "item-fork",
        "2026-06-20T00:00:03.000Z",
        2,
      );
      const activity = buildThreadFeed([
        projected(
          {
            ...forkBase,
            type: "fork",
            title: title ?? null,
            source: { type: "run", threadId: sourceThreadId, runId },
            targetThreadId: threadId,
          },
          0,
          visibility,
        ),
      ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []))[0]!;

      expect(workEntryRowLabel(activity.workEntry)).toBe(title ?? "Thread forked");
      expect(workEntryRowLabel(activity.workEntry, true)).toBe(title ?? "Thread forked");
      expect(activity.canExpand).toBe(true);
      expect(activity.getFullDetail()).toContain(threadId);
    },
  );

  it("keeps intermediate progress messages visible while folding tools and naming the turn fold", () => {
    const middle = {
      ...assistantMessage("2026-06-20T00:00:02.500Z"),
      id: TurnItemId.make("item-middle"),
      messageId: MessageId.make("message-middle"),
      text: "Needle found in the build config.",
    };
    const items = [userMessage(), command(), middle, assistantMessage()];
    for (const runless of [false, true]) {
      const feed = buildThreadFeed(
        items.map((item, position) =>
          projected(runless ? { ...item, runId: null } : item, position),
        ),
      );
      const ids = (expanded: ReadonlySet<RunId>) =>
        deriveThreadFeedPresentation(feed, null, expanded).map((entry) => entry.id);
      const foldRunId = messageFoldRunId(
        feed,
        "message-middle",
        deriveThreadFeedPresentation(feed, null, new Set()),
      );
      expect(foldRunId, String(runless)).toBe(runless ? "runless:message-user" : runId);
      expect(ids(new Set())).toContain("message-middle");
      expect(ids(new Set([foldRunId!]))).toContain("message-middle");
    }
    expect(
      messageFoldRunId(buildThreadFeed([projected(userMessage(), 0)]), "message-user", []),
    ).toBe(null);
  });

  it("keeps visible process messages outside the settled fold while still folding tool calls", () => {
    const opening = {
      ...assistantMessage("2026-06-20T00:00:01.500Z"),
      id: TurnItemId.make("item-opening"),
      messageId: MessageId.make("message-opening"),
      text: "I will check the deployment configuration.",
    };
    const middle = {
      ...assistantMessage("2026-06-20T00:00:02.500Z"),
      id: TurnItemId.make("item-middle"),
      messageId: MessageId.make("message-middle"),
      text: "The configuration is valid; checking the build next.",
    };
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(opening, 1),
      projected(command(), 2),
      projected(middle, 3),
      projected(assistantMessage(), 4),
    ]);
    const latestRun = {
      runId,
      status: "completed" as const,
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:03.000Z",
    };

    const collapsed = deriveThreadFeedPresentation(feed, latestRun, new Set());
    expect(collapsed.map((entry) => entry.id)).toEqual([
      "message-user",
      "message-opening",
      "run-fold:run-1",
      "message-middle",
      "message-assistant",
    ]);
    expect(collapsed[2]).toMatchObject({
      type: "run-fold",
      createdAt: "2026-06-20T00:00:02.000Z",
      label: "Worked for 2s",
    });

    const expanded = deriveThreadFeedPresentation(feed, latestRun, new Set([runId]));
    expect(expanded.map((entry) => entry.type)).toEqual([
      "message",
      "message",
      "run-fold",
      "activity-group",
      "message",
      "message",
    ]);
    const anchor = {
      ...command(),
      deferredWork: { cursor: "old-work", itemCount: 100, lastOrdinal: 100 },
    };
    const deferredFeed = buildThreadFeed([projected(userMessage(), 0), projected(anchor, 1)]);
    const running = { ...latestRun, status: "running" as const, completedAt: null };
    const deferredRows = deriveThreadFeedPresentation(deferredFeed, running, new Set());
    const disclosure = deferredRows.find((entry) => entry.type === "run-fold");
    expect(disclosure).toMatchObject({ deferredWorkItemIds: [anchor.id], expanded: false });
    if (disclosure?.type !== "run-fold") throw new Error("Expected deferred work disclosure");
    expect(
      deriveThreadFeedPresentation(deferredFeed, running, new Set([disclosure.runId])).find(
        (entry) => entry.type === "work-toggle",
      ),
    ).toMatchObject({
      type: "work-toggle",
      deferredWorkItemIds: [anchor.id],
      hiddenCount: 100,
      expanded: false,
    });
    expect(expanded[4]).toMatchObject({ message: { id: middle.messageId, text: middle.text } });

    const active = deriveThreadFeedPresentation(
      feed,
      { ...latestRun, status: "running", completedAt: null },
      new Set(),
    );
    expect(active.filter((entry) => entry.type === "message").map((entry) => entry.id)).toEqual([
      "message-user",
      "message-opening",
      "message-middle",
      "message-assistant",
    ]);
  });

  it("surfaces viewed images from collapsed tools once without duplicating when expanded", () => {
    const readImage = (id: string, path: string, createdAt: string): OrchestrationV2TurnItem => ({
      ...base(id, createdAt, 2),
      type: "dynamic_tool",
      toolName: "generate_image",
      input: { prompt: "preview" },
      output: { imagePath: path },
      viewedImagePath: path,
    });
    const middle = {
      ...assistantMessage("2026-06-20T00:00:02.500Z"),
      id: TurnItemId.make("item-middle"),
      messageId: MessageId.make("message-middle"),
      text: "第一版截图出来了",
    };
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(readImage("img-1", "/workspace/shots/a.png", "2026-06-20T00:00:02.000Z"), 1),
      projected(readImage("img-2", "/workspace/shots/b.png", "2026-06-20T00:00:02.100Z"), 2),
      projected(middle, 3),
      projected(assistantMessage("2026-06-20T00:00:03.000Z"), 4),
    ]);
    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    const collapsedImages = collapsed.filter((entry) => entry.type === "viewed-images");
    expect(collapsedImages).toHaveLength(1);
    expect(collapsedImages[0]?.paths).toEqual(["/workspace/shots/a.png", "/workspace/shots/b.png"]);
    expect(collapsed.map((entry) => entry.type)).toEqual([
      "message",
      "run-fold",
      "viewed-images",
      "message",
      "message",
    ]);

    const expanded = deriveThreadFeedPresentation(feed, null, new Set([runId]));
    const expandedImages = expanded.filter((entry) => entry.type === "viewed-images");
    expect(expandedImages).toHaveLength(1);
    expect(expandedImages[0]?.paths).toEqual(["/workspace/shots/a.png", "/workspace/shots/b.png"]);

    const toggle = expanded.find((entry) => entry.type === "work-toggle");
    expect(toggle?.type).toBe("work-toggle");
    const expandedTools = deriveThreadFeedPresentation(
      feed,
      null,
      new Set([runId]),
      toggle?.type === "work-toggle" ? new Set([toggle.groupId]) : new Set(),
    );
    expect(expandedTools.filter((entry) => entry.type === "viewed-images")).toHaveLength(1);
    const toolDetails = expandedTools.find(
      (entry) => entry.type === "activity-group" && entry.id.startsWith("work-details:"),
    );
    expect(toolDetails?.type === "activity-group" && toolDetails.viewedImagesShownInStrip).toBe(
      true,
    );
  });

  it("keeps consecutive visible assistant replies uncollapsed when there are no tool calls", () => {
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:02.000Z"),
          id: TurnItemId.make("item-opening"),
          messageId: MessageId.make("message-opening"),
          text: "The result is ready.",
        },
        1,
      ),
      projected(assistantMessage(), 2),
    ]);

    const presented = deriveThreadFeedPresentation(feed, null, new Set());
    expect(presented.map((entry) => entry.id)).toEqual([
      "message-user",
      "message-opening",
      "message-assistant",
    ]);
  });

  it("splits a settled turn's work fold at a steer while keeping progress replies visible", () => {
    const steer = {
      ...userMessage("2026-06-20T00:00:04.000Z"),
      id: TurnItemId.make("item-steer"),
      messageId: MessageId.make("message-steer"),
      inputIntent: "steer" as const,
    };
    const after = { ...command("2026-06-20T00:00:06.000Z"), id: TurnItemId.make("item-after") };
    const progress = {
      ...assistantMessage("2026-06-20T00:00:07.000Z"),
      id: TurnItemId.make("item-progress"),
      messageId: MessageId.make("message-progress"),
    };
    const feed = buildThreadFeed(
      [
        userMessage(),
        command(),
        steer,
        after,
        progress,
        assistantMessage("2026-06-20T00:00:09.000Z"),
      ].map((item, position) => projected(item, position)),
    );

    expect(
      deriveThreadFeedPresentation(feed, null, new Set()).map((entry) =>
        entry.type === "message" ? entry.id : entry.type,
      ),
    ).toEqual([
      "message-user",
      "run-fold",
      "message-steer",
      "run-fold",
      "message-progress",
      "message-assistant",
    ]);
    const foldRunId = messageFoldRunId(
      feed,
      "message-progress",
      deriveThreadFeedPresentation(feed, null, new Set()),
    );
    expect(
      deriveThreadFeedPresentation(feed, null, new Set([foldRunId!])).map((entry) =>
        entry.type === "message" ? entry.id : entry.type,
      ),
    ).toEqual([
      "message-user",
      "run-fold",
      "message-steer",
      "run-fold",
      "activity-group",
      "message-progress",
      "message-assistant",
    ]);

    // Hiding tools leaves no output before the steer, so nothing splits there.
    const hideAll = (expanded: ReadonlySet<RunId>) =>
      deriveThreadFeedPresentation(feed, null, expanded, new Set(), null, false, undefined, {
        toolCallVisibility: "hideAll",
        revealedMessageId: null,
      });
    expect(hideAll(new Set()).map((entry) => entry.id)).toContain("message-progress");
  });

  it("folds subagents while keeping created-thread and fork cards visible", () => {
    const { providerThreadId: _providerThreadId, ...forkBase } = base(
      "item-fork",
      "2026-06-20T00:00:02.000Z",
      2,
    );
    const resourceItems = [
      {
        ...base("item-subagent", "2026-06-20T00:00:01.500Z", 1),
        type: "subagent",
        subagentId: NodeId.make("child-agent"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: sourceThreadId,
        prompt: "Inspect the deployment configuration",
        result: "Configuration is valid",
      },
      {
        ...forkBase,
        type: "fork",
        source: { type: "run", threadId, runId },
        targetThreadId: sourceThreadId,
      },
      {
        ...base("item-created-thread", "2026-06-20T00:00:04.000Z", 4),
        type: "thread_created",
        targetThreadId: sourceThreadId,
        targetRunId: null,
        targetProviderInstanceId: ProviderInstanceId.make("codex"),
        targetModel: "gpt-5.4",
      },
    ] satisfies ReadonlyArray<OrchestrationV2TurnItem>;
    const projectedResources = [
      projected(resourceItems[0]!, 1),
      projected(resourceItems[1]!, 2),
      projected(resourceItems[2]!, 4),
    ];
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projectedResources[0]!,
      projectedResources[1]!,
      projected(command("2026-06-20T00:00:03.000Z"), 3),
      projectedResources[2]!,
      projected(assistantMessage("2026-06-20T00:00:05.000Z"), 5),
    ]);

    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.map((entry) => entry.type)).toEqual([
      "message",
      "run-fold",
      "activity-group",
      "message",
      "activity-group",
    ]);
    expect(collapsed[1]).toMatchObject({
      type: "run-fold",
      createdAt: "2026-06-20T00:00:01.500Z",
    });
    expect(
      collapsed.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem)
          : [],
      ),
    ).toEqual(projectedResources.slice(1));
    expect(collapsed[4]).toMatchObject({
      type: "activity-group",
      id: "summary:local:thread-1:item-created-thread",
      resourceSummary: true,
    });
    const expanded = deriveThreadFeedPresentation(feed, null, new Set([runId]));
    expect(
      expanded.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((activity) => activity.projectedItem.item.type === "subagent"),
      ),
    ).toBe(true);
    expect(
      expanded.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.id === "local:thread-1:item-created-thread" &&
          entry.resourceSummary === undefined,
      ),
    ).toBe(true);
    expect(
      expanded.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.id === "summary:local:thread-1:item-created-thread" &&
          entry.resourceSummary === true,
      ),
    ).toBe(true);
  });

  it("keeps thread_created visible in place when no terminal assistant message exists, and attaches summaries after terminal reply in zen mode", () => {
    const createdItem = {
      ...base("item-created-task", "2026-06-20T00:00:02.000Z", 1),
      type: "thread_created" as const,
      title: "修复移动端任务卡片",
      targetThreadId: sourceThreadId,
      targetRunId: null,
      targetProviderInstanceId: ProviderInstanceId.make("codex"),
      targetModel: "gpt-5.4",
    } satisfies OrchestrationV2TurnItem;

    const noReplyFeed = buildThreadFeed([projected(userMessage(), 0), projected(createdItem, 1)]);
    const noReplyRows = deriveThreadFeedPresentation(noReplyFeed, null, new Set());
    expect(noReplyRows.map((entry) => entry.type)).toEqual(["message", "activity-group"]);
    expect(noReplyRows[1]).toMatchObject({
      type: "activity-group",
      id: "local:thread-1:item-created-task",
    });

    const withReplyFeed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(createdItem, 1),
      projected(assistantMessage("2026-06-20T00:00:03.000Z"), 2),
    ]);
    const zenRows = deriveThreadFeedPresentation(
      withReplyFeed,
      null,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "zen", revealedMessageId: null },
    );
    expect(zenRows.map((entry) => entry.type)).toEqual(["message", "message", "activity-group"]);
    expect(zenRows[2]).toMatchObject({
      type: "activity-group",
      id: "summary:local:thread-1:item-created-task",
      resourceSummary: true,
    });
  });

  it("keeps a settled run's still-running subagents visible while its other work folds", () => {
    const subagent = (
      id: string,
      updatedAt: string,
      ordinal: number,
      status: OrchestrationV2TurnItem["status"],
    ): OrchestrationV2TurnItem => ({
      ...base(id, updatedAt, ordinal),
      providerTurnId: ProviderTurnId.make("provider-turn-1"),
      status,
      completedAt: status === "running" ? null : DateTime.makeUnsafe(updatedAt),
      type: "subagent",
      subagentId: NodeId.make(id),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: sourceThreadId,
      prompt: `Inspect ${id}`,
      result: null,
    });
    const latestRun = {
      runId,
      status: "completed" as const,
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:05.000Z",
    };
    const present = (children: ReadonlyArray<OrchestrationV2TurnItem>) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([
          projected(userMessage(), 0),
          projected(command("2026-06-20T00:00:02.000Z"), 1),
          ...children.map((child, index) => projected(child, index + 2)),
          projected(assistantMessage("2026-06-20T00:00:05.000Z"), 5),
        ]),
        latestRun,
        new Set(),
      );
    const visibleSubagentIds = (presented: ReadonlyArray<ThreadFeedEntry>) =>
      presented.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.flatMap((activity) =>
              activity.projectedItem.item.type === "subagent"
                ? [activity.projectedItem.item.id]
                : [],
            )
          : [],
      );

    const live = present([subagent("item-live", "2026-06-20T00:00:03.000Z", 2, "running")]);
    expect(live.map((entry) => entry.type)).toEqual([
      "message",
      "run-fold",
      "activity-group",
      "message",
    ]);
    expect(visibleSubagentIds(live)).toEqual(["item-live"]);

    const mixed = present([
      subagent("item-done", "2026-06-20T00:00:03.000Z", 2, "completed"),
      subagent("item-live", "2026-06-20T00:00:04.000Z", 3, "running"),
    ]);
    expect(visibleSubagentIds(mixed)).toEqual(["item-done", "item-live"]);

    const finished = present([subagent("item-done", "2026-06-20T00:00:03.000Z", 2, "completed")]);
    expect(finished.map((entry) => entry.type)).toEqual(["message", "run-fold", "message"]);
  });

  it("folds each run of a provider-native subagent thread like a normal turn", () => {
    const runless = <T extends OrchestrationV2TurnItem>(item: T, id: string, ordinal: number) => ({
      ...item,
      id: TurnItemId.make(id),
      runId: null,
      ordinal,
    });
    const prompt = (id: string, ordinal: number, at: string) =>
      runless(
        { ...userMessage(at), messageId: MessageId.make(id), creationSource: "provider" as const },
        id,
        ordinal,
      );
    const answer = (id: string, ordinal: number, at: string) =>
      runless({ ...assistantMessage(at), messageId: MessageId.make(id) }, id, ordinal);
    const { exitCode: _exitCode, ...completedCommand } = command("2026-06-20T00:01:17.000Z");
    const feed = (resumeRunning: boolean) =>
      buildThreadFeed(
        [
          prompt("launch", 1, "2026-06-20T00:00:00.000Z"),
          runless(command("2026-06-20T00:00:04.000Z"), "launch-ls", 2),
          answer("launch-answer", 3, "2026-06-20T00:00:08.000Z"),
          prompt("resume", 4, "2026-06-20T00:01:12.000Z"),
          resumeRunning
            ? runless(
                { ...completedCommand, status: "running", completedAt: null, output: "" },
                "resume-ls",
                5,
              )
            : runless(command("2026-06-20T00:01:17.000Z"), "resume-ls", 5),
          ...(resumeRunning ? [] : [answer("resume-answer", 6, "2026-06-20T00:01:20.000Z")]),
        ].map((item, position) => projected(item, position)),
      );
    const shape = (entries: ReadonlyArray<ThreadFeedEntry>) =>
      entries.map((entry) =>
        entry.type === "run-fold"
          ? `fold:${entry.label}`
          : entry.type === "message"
            ? `${entry.message.role}:${entry.message.id}`
            : entry.type,
      );

    const settled = deriveThreadFeedPresentation(feed(false), null, new Set());
    expect(shape(settled)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);
    const launchFold = settled.find((entry) => entry.type === "run-fold");
    if (launchFold?.type !== "run-fold") throw new Error("Expected the launch fold");
    expect(
      shape(deriveThreadFeedPresentation(feed(false), null, new Set([launchFold.runId]))),
    ).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "activity-group",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);

    const working = deriveThreadFeedPresentation(
      feed(true),
      null,
      new Set(),
      new Set(),
      "2026-06-20T00:01:12.000Z",
      true,
    );
    expect(shape(working)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Working",
      "activity-group",
    ]);
    // The live timer row becomes the settled fold in place.
    expect(working[4]?.id).toBe(settled[4]?.id);
  });

  it("keeps imported V1 turns folded once the thread's first V2 run starts", () => {
    const imported = <T extends OrchestrationV2TurnItem>(item: T, id: string) => ({
      ...item,
      id: TurnItemId.make(id),
      runId: null,
    });
    const presented = (start: OrchestrationV2TurnItem) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(
          [
            imported(userMessage("2026-06-20T00:00:00.000Z"), "imported-prompt"),
            imported(
              {
                ...assistantMessage("2026-06-20T00:00:02.000Z"),
                messageId: MessageId.make("update"),
              },
              "imported-update",
            ),
            imported(command("2026-06-20T00:00:04.000Z"), "imported-ls"),
            imported(
              {
                ...assistantMessage("2026-06-20T00:00:08.000Z"),
                messageId: MessageId.make("answer"),
              },
              "imported-answer",
            ),
            start,
          ].map((item, position) => projected(item, position)),
        ),
        { runId, status: "running", startedAt: "2026-06-20T00:01:00.000Z", completedAt: null },
        new Set(),
        new Set(),
        "2026-06-20T00:01:00.000Z",
      )
        .slice(0, 3)
        .map((entry) => (entry.type === "message" ? entry.message.role : entry.type));

    expect(
      presented({
        ...userMessage("2026-06-20T00:01:00.000Z"),
        id: TurnItemId.make("new-prompt"),
        messageId: MessageId.make("new-prompt"),
      }),
    ).toEqual(["user", "assistant", "run-fold"]);
    expect(
      presented({
        ...base("wake", "2026-06-20T00:01:00.000Z", 4),
        type: "notification",
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "Background task finished",
      }),
    ).toEqual(["user", "assistant", "run-fold"]);
  });

  it("keeps a provider-native subagent's runless tool call live while it works", () => {
    const startedAt = "2026-06-20T00:00:01.000Z";
    const { exitCode: _exitCode, ...completedCommand } = command();
    const runningCommand: OrchestrationV2TurnItem = {
      ...completedCommand,
      runId: null,
      status: "running",
      completedAt: null,
      output: "",
    };
    const feed = buildThreadFeed([
      projected({ ...userMessage(), runId: null }, 0),
      projected(runningCommand, 1),
    ]);

    const presented = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      startedAt,
      true,
    );
    expect(presented.find((entry) => entry.type === "activity-group")).toMatchObject({
      id: "live-activity-row",
      activities: [{ live: true, groupStandIn: { label: "Running vp" } }],
    });
    expect(presented.some((entry) => entry.type === "thinking")).toBe(false);
  });

  it("does not show Thinking once the open run's provider turn has ended", () => {
    const startedAt = "2026-04-01T00:00:01.000Z";
    const run = { runId, status: "running" as const, startedAt, completedAt: null };
    expect(
      deriveThreadFeedPresentation(
        [],
        { ...run, turnEnded: true },
        new Set(),
        new Set(),
        startedAt,
      ).map((row) => row.type),
    ).toEqual(["run-fold"]);
  });
  it("hides tool calls or everything but the final answer", () => {
    const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
    const say = (name: string, second: number, user = false, steer = false) => ({
      ...(user ? userMessage(at(second)) : assistantMessage(at(second))),
      id: TurnItemId.make(name),
      messageId: MessageId.make(name),
      text: name,
      ...(steer ? { inputIntent: "steer" as const } : {}),
    });
    const ran = (name: string, second: number, status: "completed" | "failed") => ({
      ...command(at(second)),
      id: TurnItemId.make(name),
      status,
    });
    const [user, step, passed, failed, final] = [
      say("user", 1, true),
      say("step", 2),
      ran("passed", 3, "completed"),
      ran("failed", 4, "failed"),
      say("final", 5),
    ];
    const running = { runId, status: "running" as const, startedAt: at(1), completedAt: null };
    const rows = (
      items: ReadonlyArray<OrchestrationV2TurnItem>,
      toolCallVisibility: "hideSuccessful" | "hideAll" | "zen",
      latestRun: ThreadFeedLatestRun | null = null,
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(items.map((item, index) => projected(item, index))),
        latestRun,
        new Set([runId]),
        new Set(),
        latestRun ? at(1) : null,
        false,
        undefined,
        { toolCallVisibility, revealedMessageId: null },
      ).map((row) =>
        row.type === "activity-group"
          ? row.activities.map((activity) => activity.projectedItem.item.id).join("+")
          : row.type === "thinking"
            ? `thinking:${row.label ?? ""}`
            : row.type === "run-fold"
              ? "fold"
              : row.id,
      );

    const turn = [user, step, passed, failed, final];
    expect(rows(turn, "hideSuccessful")).toEqual(["user", "step", "fold", "failed", "final"]);
    expect(rows(turn, "hideAll")).toEqual(["user", "step", "final"]);
    expect(rows(turn, "zen")).toEqual(["user", "final"]);
    const [steer, answer] = [say("steer", 2, true, true), say("answer", 3)];
    expect(rows([user, steer, answer, final], "zen")).toEqual(["user", "steer", "answer", "final"]);
    const commentary = { ...step, phase: "commentary" as const };
    expect(rows([user, commentary, steer, final], "zen")).toEqual(["user", "steer", "final"]);
    for (const phase of ["commentary", "partial_answer", "final_answer", undefined] as const) {
      const partial = { ...answer, ...(phase === undefined ? {} : { phase }) };
      const interrupted = buildThreadFeed(
        [user, passed, partial, steer, final].map((item, index) => projected(item, index)),
      );
      expect(
        deriveThreadFeedPresentation(interrupted, null, new Set()).some(
          (row) => row.type === "message" && row.message.id === answer.messageId,
        ),
      ).toBe(true);
      expect(rows([user, partial, steer, final], "zen").includes("answer")).toBe(
        phase === "final_answer",
      );
    }
    const confirmed = { ...answer, phase: "final_answer" as const };
    const continued = buildThreadFeed(
      [user, confirmed, passed, final].map((item, index) => projected(item, index)),
    );
    expect(
      deriveThreadFeedPresentation(continued, null, new Set()).some(
        (row) => row.type === "message" && row.message.id === answer.messageId,
      ),
    ).toBe(true);
    expect(rows([user, confirmed, passed, final], "zen")).toEqual(["user", "answer", "final"]);
    expect(rows([user, steer, step, passed, final], "zen")).toEqual(["user", "steer", "final"]);
    expect(rows([user, steer, answer, step], "zen", running)).toEqual([
      "user",
      "steer",
      "answer",
      "thinking:step",
    ]);
    expect(rows([user, step, passed], "zen", running)).toEqual(["user", "thinking:step"]);
    expect(rows(turn, "zen", { ...running, turnEnded: true })).toEqual(["user", "final"]);
    const nextRun = { ...running, runId: RunId.make("run-2") };
    const followUp = { ...say("follow-up", 6, true), runId: nextRun.runId };
    expect(rows([...turn, followUp], "zen", nextRun)).toEqual([
      "user",
      "final",
      "follow-up",
      "thinking:",
    ]);
    const wake: OrchestrationV2TurnItem = {
      ...base("wake", at(6), 5),
      runId: nextRun.runId,
      type: "notification",
      source: { kind: "background_task" },
      outcome: "completed",
      summary: "Task finished",
    };
    expect(rows([user, final, wake], "zen", nextRun)).toEqual([
      "user",
      "final",
      "wake",
      "thinking:",
    ]);
  });
});

describe("retained v2 feed presentation", () => {
  it("retains unchanged rows while the assistant streams", () => {
    const rows = [
      projected(userMessage(), 0),
      projected(command(), 1),
      projected({ ...assistantMessage(), streaming: true }, 2),
    ];
    const latestRun = {
      runId,
      status: "running" as const,
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: null,
    };
    const before = buildThreadFeed(rows);
    const beforePresentation = deriveThreadFeedPresentation(
      before,
      latestRun,
      new Set(),
      new Set(),
      latestRun.startedAt,
    );
    const after = buildThreadFeed([
      rows[0]!,
      rows[1]!,
      projected(
        { ...assistantMessage("2026-06-20T00:00:04.000Z"), text: "Still working", streaming: true },
        2,
      ),
    ]);
    const afterPresentation = deriveThreadFeedPresentation(
      after,
      latestRun,
      new Set(),
      new Set(),
      latestRun.startedAt,
    );
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[2]);
    expect(afterPresentation[0]).toBe(beforePresentation[0]);
    expect(afterPresentation[1]).toBe(beforePresentation[1]);
  });

  it.each([
    { envelope: "direct", output: { taskId: "a" } },
    { envelope: "structured", output: { structuredContent: { taskId: "a" } } },
    { envelope: "text", output: { content: [{ type: "text", text: '{"taskId":"a"}' }] } },
  ])(
    "folds matched $envelope delegations without hiding pending, failed or unmatched calls",
    ({ output }) => {
      const agent = (
        id: string,
        index: number,
        origin = "app_owned" as "app_owned" | "provider_native",
      ) =>
        projected(
          {
            ...base(id, "2026-06-20T00:00:01.000Z", index),
            type: "subagent",
            subagentId: NodeId.make(id),
            origin,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make(`child-${id}`),
            prompt: "Identical task",
            result: "Done",
          },
          index,
        );
      const delegation = (
        id: string,
        index: number,
        overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>> = {},
      ) =>
        projected(
          {
            ...base(id, "2026-06-20T00:00:02.000Z", index),
            type: "dynamic_tool",
            toolName: "t3-code.delegate_task",
            input: { task: "Identical task" },
            output,
            ...overrides,
          },
          index,
        );
      const feed = buildThreadFeed([
        agent("a", 1),
        delegation("matched", 2),
        agent("b", 3),
        delegation("pending", 4, { status: "running", output: null }),
        delegation("unmatched", 5, { output: { taskId: "missing" } }),
        delegation("failed", 6, { status: "failed" }),
        delegation("error-output", 7, { output: { taskId: "a", isError: true } }),
        delegation("other-run", 8, { runId: RunId.make("other-run") }),
        agent("native", 9, "provider_native"),
        delegation("native-delegation", 10, { output: { taskId: "native" } }),
      ]);
      const groups = feed.flatMap((entry) =>
        entry.type === "activity-group"
          ? [entry.activities.map((activity) => activity.projectedItem.item.id)]
          : [],
      );
      expect(groups[0]).toEqual(["a", "b"]);
      expect(groups.flat()).toEqual([
        "a",
        "b",
        "pending",
        "unmatched",
        "failed",
        "error-output",
        "other-run",
        "native",
        "native-delegation",
      ]);
      const presented = deriveThreadFeedPresentation(
        feed,
        null,
        new Set([runId, RunId.make("other-run")]),
      );
      expect(
        presented.find(
          (entry) =>
            entry.type === "activity-group" && entry.activities[0]?.projectedItem.item.id === "a",
        )?.continuesWorkLog,
      ).toBeUndefined();
    },
  );

  it("groups only adjacent subagents in the same run, keeping their child links", () => {
    const agent = (id: string, index: number, agentRunId = runId) =>
      projected(
        {
          ...base(id, `2026-06-20T00:00:0${index}.000Z`, index),
          type: "subagent",
          runId: agentRunId,
          subagentId: NodeId.make(id),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make(`child-${id}`),
          prompt: "Solve the puzzle",
          result: "Done",
        },
        index,
      );
    const feed = buildThreadFeed([
      agent("a", 1),
      agent("b", 2),
      projected(command("2026-06-20T00:00:03.000Z"), 3),
      agent("c", 4),
      agent("d", 5, RunId.make("other-run")),
    ]);
    expect(
      feed.flatMap((entry) =>
        entry.type === "activity-group"
          ? [entry.activities.map((activity) => activity.projectedItem.item.id)]
          : [],
      ),
    ).toEqual([["a", "b"], ["item-command"], ["c"], ["d"]]);
    const presented = deriveThreadFeedPresentation(
      feed,
      null,
      new Set([runId, RunId.make("other-run")]),
    );
    const groups = presented.flatMap((entry) =>
      entry.type === "activity-group" && entry.activities[0]?.projectedItem.item.type === "subagent"
        ? [entry]
        : [],
    );
    expect(groups.map((entry) => entry.activities.length)).toEqual([2, 1, 1]);
    expect(groups[0]?.activities.map((activity) => activity.projectedItem.item)).toMatchObject([
      { childThreadId: "child-a" },
      { childThreadId: "child-b" },
    ]);
  });
});

describe("subagent continued by a later turn", () => {
  const run2 = RunId.make("run-2");
  const at = (second: number) => `2026-10-09T10:00:${String(second).padStart(2, "0")}.000Z`;
  const item = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...base(id, at(second), ordinal),
    runId: itemRunId,
  });
  const user = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...item(id, itemRunId, ordinal, second),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    inputIntent: "turn_start" as const,
    text: `Prompt ${id}`,
    attachments: [],
  });
  const assistant = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...item(id, itemRunId, ordinal, second),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  const reasoning = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...item(id, itemRunId, ordinal, second),
    type: "reasoning" as const,
    text: "Thinking",
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    user("prompt-1", runId, 1_000_001, 0),
    reasoning("reasoning-1", runId, 1_000_002, 1),
    {
      ...item("subagent", run2, 1_000_003, 2),
      type: "subagent",
      subagentId: NodeId.make("subagent"),
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: null,
      prompt: "Research the bug",
      result: "Found it",
    },
    assistant("answer-1", runId, 1_000_004, 3),
    user("prompt-2", run2, 2_000_001, 30),
    reasoning("reasoning-2", run2, 2_000_002, 31),
    assistant("answer-2", run2, 2_000_003, 32),
    {
      ...item("send-message", run2, 2_000_004, 33),
      type: "dynamic_tool",
      toolName: "SendMessage",
      input: { to: "subagent" },
      output: "Sent",
    },
    assistant("closing-2", run2, 2_000_005, 41),
  ];

  it("keeps each turn's fold between its own prompt and answer", () => {
    const feed = buildThreadFeed(items.map((entry, index) => projected(entry, index)));
    const presented = deriveThreadFeedPresentation(
      feed,
      { runId: run2, status: "completed", startedAt: at(30), completedAt: at(41) },
      new Set(),
    );
    expect(presented.map((entry) => entry.id)).toEqual([
      "prompt-1",
      `run-fold:${runId}`,
      "answer-1",
      "prompt-2",
      `run-fold:${run2}`,
      "answer-2",
      "closing-2",
    ]);

    // While the run works, its fold row already holds that slot with a live timer.
    const live = deriveThreadFeedPresentation(
      feed,
      { runId: run2, status: "running", startedAt: at(30), completedAt: null },
      new Set(),
      new Set(),
      at(30),
    );
    expect(live.slice(3, 6).map((entry) => entry.id)).toEqual([
      "prompt-2",
      `run-fold:${run2}`,
      expect.not.stringMatching(/^run-fold:/),
    ]);
    expect(live[4]).toMatchObject({ workingSince: at(30) });
    expect(live.filter((entry) => entry.type === "run-fold")).toHaveLength(2);
  });

  it("puts the live fold after a plan the settled fold leaves in view", () => {
    const planned = buildThreadFeed(
      [
        user("prompt", run2, 1, 0),
        {
          ...item("plan", run2, 2, 1),
          type: "proposed_plan",
          planId: "plan",
          markdown: "The plan",
          streaming: false,
        } as OrchestrationV2TurnItem,
        reasoning("reasoning", run2, 3, 2),
        assistant("closing", run2, 4, 9),
      ].map((entry, index) => projected(entry, index)),
    );
    const ids = (running: boolean) =>
      deriveThreadFeedPresentation(
        planned,
        running
          ? { runId: run2, status: "running", startedAt: at(0), completedAt: null }
          : { runId: run2, status: "completed", startedAt: at(0), completedAt: at(9) },
        new Set(),
        new Set(),
        running ? at(0) : null,
      ).map((entry) => entry.id);
    const settledIds = ids(false);
    const foldIndex = settledIds.indexOf(`run-fold:${run2}`);
    expect(foldIndex).toBeGreaterThan(1);
    expect(ids(true).indexOf(`run-fold:${run2}`)).toBe(foldIndex);
  });
});

it("stops stranded thinking after a steer and follows the next thought or tool", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const thought = (id: string): OrchestrationV2TurnItem => ({
    ...base(id, at, 1),
    type: "reasoning",
    status: "running",
    completedAt: null,
    streaming: true,
    text: id,
  });
  const first = thought("first-thought");
  const next = thought("next-thought");
  const steer = { ...userMessage(at), inputIntent: "steer" as const };
  const tool = { ...command(at), status: "running" as const, completedAt: null };
  const rows = (items: ReadonlyArray<OrchestrationV2TurnItem>, expanded = new Set<string>()) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items.map((item, position) => projected(item, position))),
      { runId, status: "running", startedAt: at, completedAt: null },
      new Set(),
      expanded,
      at,
    );
  expect(rows([first]).find((row) => row.type === "work-toggle")).toMatchObject({
    summary: "Thinking",
    thought: "first-thought",
    live: true,
    shimmer: true,
  });
  const afterSteer = rows([first, steer]);
  expect(afterSteer.find((row) => row.type === "work-toggle")).toMatchObject({
    live: false,
    shimmer: false,
  });
  expect(afterSteer.at(-1)?.type).toBe("thinking");
  const header = afterSteer.find((row) => row.type === "work-toggle");
  if (header?.type !== "work-toggle") throw new Error("Expected thought toggle");
  const expanded = rows([first, steer], new Set([header.groupId]));
  expect(expanded.find((row) => row.type === "work-toggle")).toMatchObject({ summary: "Thought" });
  expect(expanded.find((row) => row.type === "activity-group")).toMatchObject({
    activities: [{ lifecycleStatus: "completed", workEntry: { toolLifecycleStatus: "completed" } }],
  });
  for (const items of [
    [first, steer, next],
    [first, next],
    [first, steer, next, tool],
  ]) {
    const live = rows(items).filter((row) => row.type === "work-toggle" && row.shimmer);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject(
      items.at(-1)!.type === "reasoning"
        ? { summary: "Thinking", thought: "next-thought" }
        : { summary: "Running vp" },
    );
  }
  expect(first.status).toBe("running");
});

it.each(["provider_error", "usage_limit"] as const)(
  "keeps a historical %s failure visible while folding preceding tool work",
  (failureClass) => {
    const at = "2026-06-20T00:00:03.000Z";
    const error: OrchestrationV2TurnItem = {
      ...base("failure", at, 2),
      type: "error",
      status: "failed",
      failure: {
        class: failureClass,
        message: "The provider stopped this turn.\nRetry later.",
        code: null,
        retryable: true,
      },
    };
    const command: OrchestrationV2TurnItem = {
      ...base("command", "2026-06-20T00:00:02.000Z", 1),
      type: "command_execution",
      input: "pwd",
      output: "",
      exitCode: 0,
    };
    const sourceFeed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(command, 1),
      projected(error, 2),
    ]);
    const feed = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "completed", startedAt: at, completedAt: at },
      new Set(),
    );
    const whileWorking = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "running", startedAt: at, completedAt: null },
      new Set(),
    );
    for (const entry of feed) {
      expect(whileWorking.find((row) => row.id === entry.id)).toBe(entry);
    }
    expect(feed.map((entry) => entry.type)).toEqual(["message", "run-fold", "activity-group"]);
    expect(feed[1]).toMatchObject({ type: "run-fold", expanded: false });
    const activities = feed.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem.item.id)).toEqual(["failure"]);
    expect(activities.at(-1)).toMatchObject({
      detail: error.failure.message,
      createdAt: at,
      canExpand: false,
      prominent: true,
    });
    const expanded = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "completed", startedAt: at, completedAt: at },
      new Set([runId]),
    );
    expect(
      expanded.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem.item.id)
          : [],
      ),
    ).toEqual(["command", "failure"]);
  },
);

describe("streamed feed updates", () => {
  const runs = [RunId.make("run-1"), RunId.make("run-2"), RunId.make("run-3")] as const;
  const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
  const item = (id: string, second: number, run: RunId) => ({
    ...base(id, at(second), second),
    runId: run,
  });
  const user = (
    id: string,
    second: number,
    run: RunId,
  ): Extract<OrchestrationV2TurnItem, { type: "user_message" }> => ({
    ...item(id, second, run),
    type: "user_message",
    messageId: MessageId.make(`message-${id}`),
    createdBy: "user",
    creationSource: "mobile",
    inputIntent: "turn_start",
    text: `Prompt ${id}`,
    attachments: [],
  });
  const reply = (id: string, second: number, run: RunId, text = "Done", streaming = false) =>
    ({
      ...item(id, second, run),
      ...(streaming ? { status: "running" as const, completedAt: null } : {}),
      type: "assistant_message",
      messageId: MessageId.make(`message-${id}`),
      text,
      streaming,
    }) satisfies OrchestrationV2TurnItem;
  const shell = (id: string, second: number, run: RunId): OrchestrationV2TurnItem => ({
    ...item(id, second, run),
    type: "command_execution",
    input: `echo ${id}`,
    output: id,
    exitCode: 0,
  });
  const requestId = RuntimeRequestId.make("request-color");
  const question = (answered: boolean): OrchestrationV2TurnItem => ({
    ...item("question", 12, runs[1]),
    type: "user_input_request",
    requestId,
    questions: [],
    ...(answered
      ? { questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} } }
      : {}),
  });
  const answer: OrchestrationV2TurnItem = {
    ...user("answer", 40, runs[1]),
    messageId: MessageId.make(`async-answer:${requestId}`),
  };
  const delegation: OrchestrationV2TurnItem = {
    ...item("delegation", 3, runs[0]),
    type: "dynamic_tool",
    toolName: "t3-code.delegate_task",
    input: { task: "Check" },
    output: { taskId: "child" },
  };
  const lateChild: OrchestrationV2TurnItem = {
    ...item("late-child", 30, runs[0]),
    type: "subagent",
    subagentId: NodeId.make("child"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: sourceThreadId,
    prompt: "Check",
    result: "Fine",
  };
  const resumed: OrchestrationV2TurnItem = {
    ...lateChild,
    ...item("resumed", 3, runs[2]),
    subagentId: NodeId.make("resumed"),
    origin: "provider_native",
    childThreadId: null,
  };
  const history: OrchestrationV2TurnItem[] = [
    user("u1", 1, runs[0]),
    shell("s1", 2, runs[0]),
    delegation,
    reply("a1", 4, runs[0]),
    user("u2", 10, runs[1]),
    shell("s2", 11, runs[1]),
    question(false),
    reply("a2", 13, runs[1]),
    user("u3", 20, runs[2]),
    shell("s3", 21, runs[2]),
  ];
  const running = {
    runId: runs[2],
    status: "running" as const,
    startedAt: at(20),
    completedAt: null,
  };
  const settled = { ...running, status: "completed" as const, completedAt: at(50) };
  // Each step is what one streamed event leaves behind, including the edits
  // that reach back into earlier runs.
  const steps: ReadonlyArray<{
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly latestRun: ThreadFeedLatestRun;
  }> = [
    { items: [...history, reply("a3", 22, runs[2], "W", true)], latestRun: running },
    { items: [...history, reply("a3", 22, runs[2], "Wor", true)], latestRun: running },
    {
      items: [...history, reply("a3", 22, runs[2], "Working", true), shell("s4", 23, runs[2])],
      latestRun: running,
    },
    {
      items: [
        ...history,
        reply("a3", 22, runs[2], "Working", true),
        shell("s4", 23, runs[2]),
        lateChild,
      ],
      latestRun: running,
    },
    {
      items: [
        ...history.map((entry) => (entry.id === "question" ? question(true) : entry)),
        reply("a3", 22, runs[2], "Working", true),
        shell("s4", 23, runs[2]),
        lateChild,
        answer,
      ],
      latestRun: running,
    },
    {
      items: [
        ...history.slice(0, 9),
        shell("inserted", 20, runs[2]),
        ...history.slice(9),
        reply("a3", 22, runs[2], "Working", true),
        shell("s4", 23, runs[2]),
      ],
      latestRun: running,
    },
    {
      items: [...history, reply("a3", 22, runs[2], "Working on it"), shell("s4", 23, runs[2])],
      latestRun: running,
    },
    {
      items: [...history, reply("a3", 22, runs[2], "Working on it"), shell("s4", 23, runs[2])],
      latestRun: settled,
    },
    {
      items: [
        ...history,
        reply("a3", 22, runs[2], "Working on it"),
        shell("s4", 23, runs[2]),
        shell("late-s1", 45, runs[0]),
      ],
      latestRun: settled,
    },
    // The first run's fold above was timed to the late item; dropping it must reach back too.
    {
      items: [...history, reply("a3", 22, runs[2], "Working on it"), shell("s4", 23, runs[2])],
      latestRun: settled,
    },
    // The latest run resumes a subagent from the first run: the item moves to
    // the latest run but keeps its place, so it folds with the first run.
    {
      items: [
        ...history.slice(0, 3),
        resumed,
        ...history.slice(3),
        reply("a3", 22, runs[2], "Working on it"),
        shell("s4", 23, runs[2]),
      ],
      latestRun: running,
    },
    {
      items: [
        ...history.slice(0, 3),
        resumed,
        ...history.slice(3),
        reply("a3", 22, runs[2], "Working on it"),
        shell("s4", 23, runs[2]),
        reply("a4", 24, runs[2], "Still", true),
      ],
      latestRun: running,
    },
  ];
  // Like the projection reducer, an unchanged item at an unchanged position keeps its row.
  const rowsByItem = new Map<
    OrchestrationV2TurnItem,
    Map<number, OrchestrationV2ProjectedTurnItem>
  >();
  const row = (entry: OrchestrationV2TurnItem, position: number) => {
    const byPosition = rowsByItem.get(entry) ?? new Map<number, OrchestrationV2ProjectedTurnItem>();
    rowsByItem.set(entry, byPosition);
    const cached = byPosition.get(position) ?? projected(entry, position);
    byPosition.set(position, cached);
    return cached;
  };
  const present = (
    step: (typeof steps)[number],
    expandedRunIds: ReadonlySet<RunId>,
    cache?: ThreadFeedCache,
  ) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(step.items.map(row), { cache }),
      step.latestRun,
      expandedRunIds,
      new Set(),
      step.latestRun.status === "running" ? at(20) : null,
      false,
      cache,
    );

  it.each([
    { folds: "collapsed", expandedRunIds: new Set<RunId>() },
    { folds: "expanded", expandedRunIds: new Set<RunId>(runs) },
  ])("matches a fresh build after every update with $folds runs", ({ expandedRunIds }) => {
    const cache = createThreadFeedCache();
    const streamed = steps.map((step) => present(step, expandedRunIds, cache));
    const fresh = steps.map((step) => present(step, expandedRunIds));
    // Closures on activities are not part of what a row shows.
    const values = (rows: ReadonlyArray<ThreadFeedEntry>) => JSON.parse(JSON.stringify(rows));
    for (const [index, rows] of streamed.entries()) {
      expect(values(rows), `step ${index}`).toEqual(values(fresh[index]!));
    }
  });

  it("hides a delegation once its child reaches back into the earlier run", () => {
    const showsDelegation = (step: (typeof steps)[number]) =>
      buildThreadFeed(step.items.map(row)).some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((activity) => activity.projectedItem.item.id === "delegation"),
      );
    expect(showsDelegation(steps[2]!)).toBe(true);
    expect(showsDelegation(steps[3]!)).toBe(false);
  });
});

it.each([false, true])(
  "shows a short live approval header while preserving the command (grouped: %s)",
  (grouped) => {
    const at = "2026-06-20T00:00:02.000Z";
    const prompt = `python3 - <<'PY'\n${"print('approval')\n".repeat(400)}PY`;
    const approval: OrchestrationV2TurnItem = {
      ...base("long-approval", at, 2),
      type: "approval_request",
      status: "waiting",
      completedAt: null,
      requestId: RuntimeRequestId.make("long-approval"),
      requestKind: "command",
      prompt,
    };
    const presented = deriveThreadFeedPresentation(
      buildThreadFeed([
        projected(userMessage(), 0),
        ...(grouped ? [projected(command(), 1)] : []),
        projected(approval, 2),
      ]),
      { runId, status: "running", startedAt: at, completedAt: null },
      new Set(),
      new Set(),
      at,
    );
    const header = presented.find((row) =>
      grouped ? row.type === "work-toggle" : row.type === "activity-group",
    );
    const label =
      header?.type === "work-toggle"
        ? header.summary
        : header?.type === "activity-group"
          ? header.activities[0]?.groupStandIn?.label
          : undefined;
    expect(label).toBe("Approval requested");
    const feed = buildThreadFeed([projected(approval, 0)]);
    const activity = feed.flatMap((row) =>
      row.type === "activity-group" ? row.activities : [],
    )[0]!;
    expect(activity.detail).toBe(prompt);
    expect(JSON.parse(activity.getFullDetail()!).item).toMatchObject({ prompt });
    expect(activity.getCopyText()).toContain(prompt);
  },
);

it("caps live thought previews while preserving reasoning detail", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const text = "Considering the pending approval\n".repeat(100);
  const thought: OrchestrationV2TurnItem = {
    ...base("long-thought", at, 1),
    type: "reasoning",
    status: "running",
    completedAt: null,
    text,
    streaming: true,
  };
  const feed = buildThreadFeed([projected(userMessage(), 0), projected(thought, 1)]);
  const rows = deriveThreadFeedPresentation(
    feed,
    { runId, status: "running", startedAt: at, completedAt: null },
    new Set(),
    new Set(),
    at,
  );
  const header = rows.find((row) => row.type === "work-toggle");
  expect(header).toMatchObject({ summary: "Thinking", live: true });
  expect(header?.thought).toMatch(/^Considering the pending approval/);
  expect(header?.thought).not.toContain("\n");
  expect(header!.thought!.length).toBeLessThanOrEqual(203);
  const activity = feed.flatMap((row) => (row.type === "activity-group" ? row.activities : []))[0]!;
  expect(activity.detail).toBe(text);
  expect(JSON.parse(activity.getFullDetail()!).item).toMatchObject({ text });
  expect(activity.getCopyText()).toContain(text);
});

it("preserves earlier user messages and assistant replies across cached restarts after thread_created summaries", () => {
  const at = (seconds: number) => `2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`;
  const runA = RunId.make("run-a");
  const runB = RunId.make("run-b");
  const runC = RunId.make("run-c");
  const runD = RunId.make("run-d");
  const userTurn = (
    id: string,
    ordinal: number,
    run: RunId,
    text: string,
  ): OrchestrationV2TurnItem => ({
    ...base(id, at(ordinal), ordinal),
    runId: run,
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "mobile",
    inputIntent: "turn_start",
  });
  const replyTurn = (
    id: string,
    ordinal: number,
    run: RunId,
    text: string,
    streaming = false,
  ): OrchestrationV2TurnItem => ({
    ...base(id, at(ordinal), ordinal),
    runId: run,
    status: streaming ? "running" : "completed",
    completedAt: streaming ? null : DateTime.makeUnsafe(at(ordinal)),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
  });
  const createdThread = (id: string, ordinal: number, run: RunId): OrchestrationV2TurnItem => ({
    ...base(id, at(ordinal), ordinal),
    runId: run,
    type: "thread_created",
    title: `任务 ${id}`,
    targetThreadId: sourceThreadId,
    targetRunId: null,
    targetProviderInstanceId: ProviderInstanceId.make("codex"),
    targetModel: "gpt-5.4",
  });
  const workItem = (id: string, ordinal: number, run: RunId): OrchestrationV2TurnItem => ({
    ...base(id, at(ordinal), ordinal),
    runId: run,
    type: "command_execution",
    input: `echo ${id}`,
    output: id,
    exitCode: 0,
  });

  const baseItems: OrchestrationV2TurnItem[] = [
    userTurn("u-a", 1, runA, "建第一个任务"),
    workItem("w-a", 2, runA),
    createdThread("tc-a", 3, runA),
    replyTurn("a-a", 4, runA, "已建任务 #8"),
    userTurn("u-b", 5, runB, "我觉得你搞麻烦了"),
    workItem("w-b", 6, runB),
    createdThread("tc-b", 7, runB),
    replyTurn("a-b", 8, runB, "已建任务 #9"),
    userTurn("u-c", 9, runC, "继续讨论协调功能"),
    workItem("w-c", 10, runC),
    replyTurn("a-c", 11, runC, "建议拆成三层"),
    userTurn("u-d", 12, runD, "我没看懂，画个流程图"),
  ];
  const projectedRows = baseItems.map((item, position) => projected(item, position));
  const latestRun: ThreadFeedLatestRun = {
    runId: runD,
    status: "running",
    startedAt: at(12),
    completedAt: null,
  };

  for (const mode of [
    { label: "collapsed", expanded: new Set<RunId>(), visibility: "showAll" as const },
    { label: "expanded", expanded: new Set<RunId>([runA, runB]), visibility: "showAll" as const },
    { label: "zen", expanded: new Set<RunId>(), visibility: "zen" as const },
  ]) {
    const cache = createThreadFeedCache();
    const display = { toolCallVisibility: mode.visibility, revealedMessageId: null };
    const feed1 = buildThreadFeed(projectedRows, { cache });
    const first = deriveThreadFeedPresentation(
      feed1,
      latestRun,
      mode.expanded,
      new Set(),
      at(12),
      false,
      cache,
      display,
    );
    // 复现真实场景：无新 run 变更时再次触发 derive（例如重渲染或当前轮新增工具/回复），
    // presentationRestart 会从缓存的最后一条用户消息处切片复用前缀。
    const rerendered = deriveThreadFeedPresentation(
      buildThreadFeed(projectedRows, { cache }),
      latestRun,
      mode.expanded,
      new Set(),
      at(12),
      false,
      cache,
      display,
    );
    const nextRows = [
      ...projectedRows,
      projected(workItem("w-d", 13, runD), projectedRows.length),
      projected(replyTurn("a-d", 14, runD, "核心就记住两点", true), projectedRows.length + 1),
    ];
    const streamed = deriveThreadFeedPresentation(
      buildThreadFeed(nextRows, { cache }),
      latestRun,
      mode.expanded,
      new Set(),
      at(12),
      false,
      cache,
      display,
    );
    const fresh = deriveThreadFeedPresentation(
      buildThreadFeed(nextRows),
      latestRun,
      mode.expanded,
      new Set(),
      at(12),
      false,
      undefined,
      display,
    );

    const messageIds = (rows: ReadonlyArray<ThreadFeedEntry>) =>
      rows.flatMap((entry) => (entry.type === "message" ? [entry.id] : []));
    expect(messageIds(first), `${mode.label} first`).toEqual([
      "u-a",
      "a-a",
      "u-b",
      "a-b",
      "u-c",
      "a-c",
      "u-d",
    ]);
    expect(messageIds(rerendered), `${mode.label} rerendered`).toEqual([
      "u-a",
      "a-a",
      "u-b",
      "a-b",
      "u-c",
      "a-c",
      "u-d",
    ]);
    expect(JSON.parse(JSON.stringify(streamed)), `${mode.label} streamed`).toEqual(
      JSON.parse(JSON.stringify(fresh)),
    );
  }
});

it("never folds or drops collaborating clubSource public replies under a runless user prompt", () => {
  const userPrompt: OrchestrationV2TurnItem = {
    ...base("club-user-1", "2026-06-20T00:00:01.000Z", 0),
    runId: null,
    type: "user_message",
    messageId: MessageId.make("club-user-1"),
    text: "@Kobe @Sol 分别给一下建议",
    attachments: [],
    createdBy: "user",
    creationSource: "mobile",
    inputIntent: "turn_start",
  };
  const peerReply = (
    id: string,
    ordinal: number,
    agentId: string,
    updatedAt: string,
  ): OrchestrationV2TurnItem => ({
    ...base(id, updatedAt, ordinal),
    runId: null,
    type: "assistant_message",
    messageId: MessageId.make(id),
    text: "",
    streaming: false,
    clubSource: {
      threadId: sourceThreadId,
      itemId: TurnItemId.make(`src-${id}`),
      agentId,
    },
  });
  const feed = buildThreadFeed([
    projected(userPrompt, 0),
    projected(peerReply("reply-kobe", 1, "agent-kobe", "2026-06-20T00:00:02.000Z"), 1),
    projected(peerReply("reply-sol", 2, "agent-sol", "2026-06-20T00:00:03.000Z"), 2),
  ]);

  const showAllRows = deriveThreadFeedPresentation(feed, null, new Set());
  expect(showAllRows.some((entry) => entry.type === "run-fold")).toBe(false);
  expect(showAllRows.flatMap((entry) => (entry.type === "message" ? [entry.id] : []))).toEqual([
    "club-user-1",
    "reply-kobe",
    "reply-sol",
  ]);

  const zenRows = deriveThreadFeedPresentation(
    feed,
    null,
    new Set(),
    new Set(),
    null,
    false,
    undefined,
    { toolCallVisibility: "zen", revealedMessageId: null },
  );
  expect(zenRows.flatMap((entry) => (entry.type === "message" ? [entry.id] : []))).toEqual([
    "club-user-1",
    "reply-kobe",
    "reply-sol",
  ]);
});

it("hides internal clubAgentInput and clubInternalWake messages while keeping the primary reply they trigger", () => {
  const wakeRunId = RunId.make("run:club-wake");
  const wakeInput: OrchestrationV2TurnItem = {
    ...base("club-wake-send", "2026-06-20T00:00:01.000Z", 0),
    runId: wakeRunId,
    type: "user_message",
    messageId: MessageId.make("club-wake-send"),
    text: "收到同一任务的定向消息。",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    inputIntent: "turn_start",
    context: {
      version: 1,
      records: [],
      clubAgentInput: {
        senderName: "Kobe",
        requiresReply: true,
      },
    },
  };
  const dmWakeRunId = RunId.make("run:dm-internal-wake");
  const dmWakeInput: OrchestrationV2TurnItem = {
    ...base("club-dm-wake-input", "2026-06-20T00:00:03.000Z", 2),
    runId: dmWakeRunId,
    type: "user_message",
    messageId: MessageId.make("club-dm-wake-input"),
    text: "[系统内部唤醒·任务跟踪完成]",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    inputIntent: "turn_start",
    context: {
      version: 1,
      records: [],
      clubInternalWake: {
        kind: "task_tracking",
        trackingId: "track:1",
      },
    },
  };
  const primaryReply: OrchestrationV2TurnItem = {
    ...base("primary-reply", "2026-06-20T00:00:02.000Z", 1),
    runId: wakeRunId,
    type: "assistant_message",
    messageId: MessageId.make("primary-reply"),
    text: "已收到并继续处理。",
    streaming: false,
    phase: "final_answer",
  };
  const dmReply: OrchestrationV2TurnItem = {
    ...base("dm-reply", "2026-06-20T00:00:04.000Z", 3),
    runId: dmWakeRunId,
    type: "assistant_message",
    messageId: MessageId.make("dm-reply"),
    text: "任务 #61 和 #62 已全部完成。",
    streaming: false,
    phase: "final_answer",
  };
  const feed = buildThreadFeed([
    projected(wakeInput, 0),
    projected(primaryReply, 1),
    projected(dmWakeInput, 2),
    projected(dmReply, 3),
  ]);
  const rows = deriveThreadFeedPresentation(feed, null, new Set());
  expect(rows.flatMap((entry) => (entry.type === "message" ? [entry.id] : []))).toEqual([
    "primary-reply",
    "dm-reply",
  ]);
});

it("does not append a trailing thinking bar while the active run is already streaming a reply or running a non-tail tool", () => {
  const at = (seconds: number) => `2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`;
  const running: ThreadFeedLatestRun = {
    runId,
    status: "running",
    startedAt: at(1),
    completedAt: null,
  };
  const streamingReply: OrchestrationV2TurnItem = {
    ...assistantMessage(at(3)),
    status: "running",
    completedAt: null,
    text: "核心就记住两点",
    streaming: true,
  };

  // 1. 当前轮已有正在流式输出的正文气泡时，底部不能再叠加一条「正在思考…」横条
  const streamingFeed = buildThreadFeed([
    projected(userMessage(at(1)), 0),
    projected(command(at(2)), 1),
    projected(streamingReply, 2),
  ]);
  const streamingRows = deriveThreadFeedPresentation(
    streamingFeed,
    running,
    new Set(),
    new Set(),
    at(1),
  );
  expect(streamingRows.some((row) => row.type === "thinking")).toBe(false);

  // 流式回复已结束但本轮仍在继续（例如即将发起下一轮工具调用）时，允许恢复显示 thinking
  const pausedReply: OrchestrationV2TurnItem = {
    ...streamingReply,
    status: "completed",
    completedAt: DateTime.makeUnsafe(at(4)),
    streaming: false,
  };
  const pausedRows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(at(1)), 0),
      projected(command(at(2)), 1),
      projected(pausedReply, 2),
    ]),
    running,
    new Set(),
    new Set(),
    at(1),
  );
  expect(pausedRows.at(-1)?.type).toBe("thinking");

  // zen 模式下流式正文被隐藏，仍需保留 thinking 预览行
  const zenStreamingRows = deriveThreadFeedPresentation(
    streamingFeed,
    running,
    new Set(),
    new Set(),
    at(1),
    false,
    undefined,
    { toolCallVisibility: "zen", revealedMessageId: null },
  );
  expect(zenStreamingRows.at(-1)).toMatchObject({ type: "thinking", label: "核心就记住两点" });

  // 2. 当前轮前面已有仍在运行中的非尾部工具组（后面跟着非流式过渡消息等其他行）时，
  // 不能再在尾部额外挂一条「正在思考…」横条，避免双运行横条并存
  const { exitCode: _exitCode, ...baseCommand } = command(at(2));
  const runningTool: OrchestrationV2TurnItem = {
    ...baseCommand,
    id: TurnItemId.make("running-tool"),
    status: "running",
    completedAt: null,
    output: "",
  };
  const nonTailRunningRows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(at(1)), 0),
      projected(command(at(2)), 1),
      projected(runningTool, 2),
      projected(pausedReply, 3),
    ]),
    running,
    new Set(),
    new Set(),
    at(1),
  );
  expect(nonTailRunningRows.some((row) => row.type === "work-toggle" && row.live)).toBe(true);
  expect(nonTailRunningRows.some((row) => row.type === "thinking")).toBe(false);

  // 单个运行中工具（非尾部，渲染为 work-live:* 单条 activity-group）同理不叠加 thinking
  const loneNonTailRunningRows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(at(1)), 0),
      projected(runningTool, 1),
      projected(pausedReply, 2),
    ]),
    running,
    new Set(),
    new Set(),
    at(1),
  );
  expect(
    loneNonTailRunningRows.some(
      (row) => row.type === "activity-group" && row.id.startsWith("work-live:"),
    ),
  ).toBe(true);
  expect(loneNonTailRunningRows.some((row) => row.type === "thinking")).toBe(false);
});

it("keeps todo_list items as standalone rows outside adjacent tool groups", () => {
  const at = (seconds: number) => `2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`;
  const running: ThreadFeedLatestRun = {
    runId,
    status: "running",
    startedAt: at(1),
    completedAt: null,
  };
  const todoItem: OrchestrationV2TurnItem = {
    ...base("todo-1", at(3), 2),
    type: "todo_list",
    planId: PlanId.make("plan-1"),
    steps: [
      { id: "step-1", text: "核实当前候选与后台权限", status: "completed" },
      { id: "step-2", text: "准备正式部署", status: "running" },
      { id: "step-3", text: "验收并切换", status: "pending" },
    ],
  };
  const feed = buildThreadFeed([
    projected(userMessage(at(1)), 0),
    projected(command(at(2)), 1),
    projected(todoItem, 2),
    projected({ ...command(at(4)), id: TurnItemId.make("cmd-2") }, 3),
  ]);
  const rows = deriveThreadFeedPresentation(feed, running, new Set(), new Set(), at(1));
  const todoRow = rows.find(
    (row) =>
      row.type === "activity-group" &&
      row.activities.length === 1 &&
      row.activities[0]?.projectedItem.item.type === "todo_list",
  );
  expect(todoRow).toBeDefined();
  if (todoRow?.type === "activity-group") {
    expect(todoRow.activities[0]?.icon).toBe("list-todo");
    expect(todoRow.activities[0]?.summary).toBe("Tasks 1/3 · 准备正式部署");
  }
});

describe("deriveClubLiveAgentActivity", () => {
  it("derives live localized step labels, flags stripped reasoning, and handles queued/failure states", () => {
    const at = (seconds: number) => `2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`;
    const runningCmd: OrchestrationV2TurnItem = {
      ...base("live-cmd", at(2), 1),
      type: "command_execution",
      status: "running",
      input: "rg ingress deploy/",
      output: "",
    };
    const fullReasoning: OrchestrationV2TurnItem = {
      ...base("live-reason", at(1), 0),
      type: "reasoning",
      status: "completed",
      streaming: false,
      text: "**Removing invalid ingress**\nInspecting manifest",
    };
    const {
      text: _strippedText,
      updatedAt: _strippedUpdatedAt,
      ...strippedReasoningItem
    } = fullReasoning;
    const strippedReasoningRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("live-reason"),
      item: strippedReasoningItem,
    };

    // quiet 结构剥离了 reasoning.text 时应标记 needsLiveItems 并展示当前命令
    const quietResult = deriveClubLiveAgentActivity({
      visibleTurnItems: [strippedReasoningRow, projected(runningCmd, 1)],
      fallbackRunId: runId,
      fallbackRunStatus: "running",
      isRuntimeWorking: true,
    });
    expect(quietResult.needsLiveItems).toBe(true);
    expect(quietResult.isWorking).toBe(true);
    expect(quietResult.label).toBe("正在运行 rg");

    // 传入完整 visibleTurnItems 后优先展示实时工具动作，其后拼接思考标题避免窄屏截断核心动作
    const liveResult = deriveClubLiveAgentActivity({
      visibleTurnItems: [projected(fullReasoning, 0), projected(runningCmd, 1)],
      fallbackRunId: runId,
      fallbackRunStatus: "running",
      isRuntimeWorking: true,
    });
    expect(liveResult.needsLiveItems).toBe(false);
    expect(liveResult.label).toBe("正在运行 rg · Removing invalid ingress");
    expect(liveResult.steps).toHaveLength(2);

    // 排队态返回「排队中」且不要求订阅实时项
    const queuedResult = deriveClubLiveAgentActivity({
      visibleTurnItems: [],
      fallbackRunId: runId,
      fallbackRunStatus: "queued",
      isRuntimeWorking: false,
    });
    expect(queuedResult.isQueued).toBe(true);
    expect(queuedResult.isWorking).toBe(false);
    expect(queuedResult.label).toBe("Queued");

    // 失败工具标红且不暴露内部 thread:mcp ID
    const failedTool: OrchestrationV2TurnItem = {
      ...base("live-fail", at(3), 2),
      type: "dynamic_tool",
      status: "failed",
      toolName: "thread:mcp:084a9d9c-9cb8-46b1-a2e6-17bad30041",
      title: "thread:mcp:084a9d9c-9cb8-46b1-a2e6-17bad30041",
      input: null,
      output: { error: "boom" },
    };
    const failedResult = deriveClubLiveAgentActivity({
      visibleTurnItems: [projected(failedTool, 2)],
      fallbackRunId: runId,
      fallbackRunStatus: "failed",
      isRuntimeWorking: false,
    });
    expect(failedResult.hasFailure).toBe(true);
    expect(failedResult.label).not.toContain("thread:mcp:");

    // 重试中输出格式化进度与实时倒计时元数据，恢复/失败后清除倒计时
    const runningRetry: OrchestrationV2TurnItem = {
      ...base("live-retry", at(4), 3),
      type: "error",
      status: "running",
      title: "Provider retry",
      failure: {
        class: "provider_error",
        message: "Upstream gateway error (502 Bad Gateway).",
        code: "502",
        retryable: true,
      },
      retry: {
        attempt: 2,
        maxAttempts: 5,
        retryDelayMs: 3_500,
      },
    };
    // 重试中即使前序有思考摘要，折叠栏也仅展示重试进度以免末尾倒计时在窄屏被省略，思考保留在展开步骤中
    const retryingResult = deriveClubLiveAgentActivity({
      visibleTurnItems: [projected(fullReasoning, 0), projected(runningRetry, 3)],
      fallbackRunId: runId,
      fallbackRunStatus: "running",
      isRuntimeWorking: true,
    });
    expect(retryingResult.label).toBe("Retrying provider (2/5)");
    expect(retryingResult.activeRetry).toEqual({
      updatedAtMs: DateTime.toEpochMillis(runningRetry.updatedAt),
      retryDelayMs: 3_500,
    });
    expect(retryingResult.steps).toHaveLength(2);
    expect(retryingResult.steps[0]?.label).toBe("Removing invalid ingress");
    expect(retryingResult.steps[1]?.activeRetry).toEqual(retryingResult.activeRetry);

    const recoveredResult = deriveClubLiveAgentActivity({
      visibleTurnItems: [projected({ ...runningRetry, status: "completed" }, 3)],
      fallbackRunId: runId,
      fallbackRunStatus: "running",
      isRuntimeWorking: true,
    });
    expect(recoveredResult.activeRetry).toBeUndefined();
    expect(recoveredResult.steps[0]?.activeRetry).toBeUndefined();
  });
});

describe("mobile deferredWork work-toggle presentation", () => {
  const runId = RunId.make("run-mobile-deferred");
  const atIso = (seconds: number) => `2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`;
  const at = (seconds: number) => DateTime.makeUnsafe(atIso(seconds));
  const projected = (
    item: OrchestrationV2TurnItem,
    position: number,
  ): OrchestrationV2ProjectedTurnItem => ({
    position,
    visibility: "local",
    sourceThreadId: ThreadId.make("thread-1"),
    sourceItemId: item.id,
    item,
  });

  it("renders a lone deferredWork anchor as work-toggle with summary counts and keeps live running turns out of Earlier work", () => {
    const anchor: OrchestrationV2TurnItem = {
      id: TurnItemId.make("cmd-anchor"),
      threadId: ThreadId.make("thread-1"),
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at(2),
      completedAt: at(2),
      updatedAt: at(2),
      type: "command_execution",
      input: "echo one",
      output: "one",
      exitCode: 0,
      deferredWork: {
        cursor: "work-cur",
        itemCount: 7,
        lastOrdinal: 7,
        summary: {
          commandCount: 5,
          fileChangeCount: 2,
          searchCount: 0,
          reasoningCount: 0,
          otherActionCount: 0,
        },
      },
    };
    const settledFeed = buildThreadFeed([projected(anchor, 0)]);
    const collapsed = deriveThreadFeedPresentation(settledFeed, null, new Set([runId]));
    const toggle = collapsed.find((entry) => entry.type === "work-toggle");
    expect(toggle).toMatchObject({
      type: "work-toggle",
      hiddenCount: 7,
      deferredWorkItemIds: [anchor.id],
      summary: "Ran 5 commands and changed 2 files",
      expanded: false,
    });
    if (toggle?.type !== "work-toggle") throw new Error("Expected work-toggle");
    const expanded = deriveThreadFeedPresentation(
      settledFeed,
      null,
      new Set([runId]),
      new Set([toggle.groupId]),
    );
    expect(
      expanded.some(
        (entry) => entry.type === "activity-group" && entry.id.startsWith("work-details:"),
      ),
    ).toBe(false);

    const runningFeed = buildThreadFeed([
      projected(
        {
          id: TurnItemId.make("user-1"),
          threadId: ThreadId.make("thread-1"),
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: at(1),
          completedAt: at(1),
          updatedAt: at(1),
          type: "user_message",
          messageId: MessageId.make("user-1"),
          text: "Inspect",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          inputIntent: "turn_start",
        },
        0,
      ),
      projected(anchor, 1),
      projected(
        {
          ...anchor,
          id: TurnItemId.make("cmd-live"),
          ordinal: 8,
          status: "running",
          completedAt: null,
          startedAt: at(3),
          updatedAt: at(3),
          deferredWork: undefined,
        },
        2,
      ),
    ]);
    const liveRows = deriveThreadFeedPresentation(
      runningFeed,
      { runId, status: "running", startedAt: atIso(1), completedAt: null },
      new Set(),
      new Set(),
      atIso(1),
    );
    expect(
      liveRows.some((entry) => entry.type === "run-fold" && entry.label === "Earlier work"),
    ).toBe(false);
    expect(liveRows.find((entry) => entry.type === "work-toggle")).toMatchObject({
      type: "work-toggle",
      live: true,
      hiddenCount: 8,
      deferredWorkItemIds: [anchor.id],
    });
  });
});

it("marks compacted reasoning as expandable detail-fetch and preserves checkpoint changed-file counts", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const reasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning", at, 1),
    type: "reasoning",
    text: "Single-line reasoning preview…",
    textOmitted: true,
    streaming: false,
  };
  const checkpointMany: OrchestrationV2TurnItem = {
    ...base("compacted-checkpoint-many", at, 2),
    type: "checkpoint",
    checkpointId: CheckpointId.make("cp-many"),
    scopeId: CheckpointScopeId.make("scope-1"),
    files: [],
    filesTotal: { count: 40, additions: 210, deletions: 45 },
    filesOmitted: true,
  };
  const checkpointOne: OrchestrationV2TurnItem = {
    ...base("compacted-checkpoint-one", at, 3),
    type: "checkpoint",
    checkpointId: CheckpointId.make("cp-one"),
    scopeId: CheckpointScopeId.make("scope-1"),
    files: [],
    filesTotal: { count: 1, additions: 4, deletions: 1 },
    filesOmitted: true,
  };
  const checkpointSingleFile: OrchestrationV2TurnItem = {
    ...base("full-checkpoint-one", at, 4),
    type: "checkpoint",
    checkpointId: CheckpointId.make("cp-single"),
    scopeId: CheckpointScopeId.make("scope-1"),
    files: [{ path: "src/only.ts", kind: "modified", additions: 4, deletions: 1 }],
  };

  const fullReasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning", at, 1),
    type: "reasoning",
    text: "Full fetched reasoning text across multiple lines.\nSecond line.",
    streaming: false,
  };

  const feed = buildThreadFeed([projected(reasoning, 0)]);
  const reasoningRow = feed.flatMap((row) =>
    row.type === "activity-group" ? row.activities : [],
  )[0];
  expect(reasoningRow).toMatchObject({
    canExpand: true,
    fetchesDetail: true,
    detail: "Single-line reasoning preview…",
  });
  expect(formatItemCopyText(projected(reasoning, 0), fullReasoning)).toContain(fullReasoning.text);
  expect(formatItemCopyText(projected(checkpointMany, 1), checkpointMany)).toContain(
    "40 changed files",
  );
  expect(formatItemCopyText(projected(checkpointOne, 2), checkpointOne)).toContain(
    "1 changed file",
  );
  expect(formatItemCopyText(projected(checkpointSingleFile, 3), checkpointSingleFile)).toContain(
    "src/only.ts",
  );
});

it("fetches full detail on unexpanded long-press copy for compacted reasoning and subagent items and falls back cleanly on failure or abort", async () => {
  const at = "2026-06-20T00:00:02.000Z";
  const compactedReasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning-copy", at, 1),
    type: "reasoning",
    text: "Short reasoning preview…",
    textOmitted: true,
    streaming: false,
  };
  const fullReasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning-copy", at, 1),
    type: "reasoning",
    text: "Complete uncompacted reasoning body.\nWith every line preserved.",
    streaming: false,
  };
  const compactedSubagent: OrchestrationV2TurnItem = {
    ...base("compacted-subagent-copy", at, 2),
    type: "subagent",
    subagentId: NodeId.make("node:subagent-copy"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    title: "Audit cache",
    prompt: "",
    promptOmitted: true,
    result: "Preview result…",
    resultOmitted: true,
  };
  const {
    promptOmitted: _promptOmitted,
    resultOmitted: _resultOmitted,
    ...subagentBase
  } = compactedSubagent;
  const fullSubagent: OrchestrationV2TurnItem = {
    ...subagentBase,
    prompt: "Audit the full cache invalidation path across every worker.",
    result: "Full subagent report with every file and finding included.",
  };
  const plainReasoning: OrchestrationV2TurnItem = {
    ...base("plain-reasoning-copy", at, 3),
    type: "reasoning",
    text: "Short uncompacted thought.",
    streaming: false,
  };

  const rows = buildThreadFeed([
    projected(compactedReasoning, 0),
    projected(compactedSubagent, 1),
    projected(plainReasoning, 2),
  ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []));
  const [reasoningRow, subagentRow, plainRow] = rows;
  expect(reasoningRow?.fetchesDetail).toBe(true);
  expect(subagentRow?.fetchesDetail).toBe(true);
  expect(plainRow?.fetchesDetail).toBe(false);

  const fetchReasoning = vi.fn(async () => fullReasoning);
  const copiedReasoning = await resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: fetchReasoning,
  });
  expect(fetchReasoning).toHaveBeenCalledWith(
    {
      threadId: reasoningRow!.projectedItem.sourceThreadId,
      itemId: reasoningRow!.projectedItem.sourceItemId,
      revision: at,
    },
    expect.any(AbortSignal),
  );
  expect(copiedReasoning).toContain(fullReasoning.text);
  expect(copiedReasoning).not.toContain("Short reasoning preview…");

  const fetchSubagent = vi.fn(async () => fullSubagent);
  const copiedSubagent = await resolveWorkRowCopyText({
    row: subagentRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: fetchSubagent,
  });
  expect(fetchSubagent).toHaveBeenCalledWith(
    {
      threadId: subagentRow!.projectedItem.sourceThreadId,
      itemId: subagentRow!.projectedItem.sourceItemId,
      revision: at,
    },
    expect.any(AbortSignal),
  );
  expect(copiedSubagent).toContain(fullSubagent.prompt);
  expect(copiedSubagent).toContain(fullSubagent.result!);

  // Offline / unavailable fetch gracefully falls back to the preview text.
  const fallbackUnavailable = await resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: async () => null,
  });
  expect(fallbackUnavailable).toBe(reasoningRow!.getCopyText());

  const fallbackOfflineError = await resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: async () => {
      throw new Error("offline");
    },
  });
  expect(fallbackOfflineError).toBe(reasoningRow!.getCopyText());

  // Already-expanded or non-compacted rows never trigger a fetch.
  const unusedFetch = vi.fn(async () => fullReasoning);
  expect(
    await resolveWorkRowCopyText({
      row: reasoningRow!,
      fetchedItem: fullReasoning,
      isRead: false,
      fetchTurnItem: unusedFetch,
    }),
  ).toContain(fullReasoning.text);
  expect(
    await resolveWorkRowCopyText({
      row: plainRow!,
      fetchedItem: null,
      isRead: false,
      fetchTurnItem: unusedFetch,
    }),
  ).toBe(plainRow!.getCopyText());
  expect(unusedFetch).not.toHaveBeenCalled();

  // Aborting (unmount or superseded long-press) suppresses stale clipboard writes.
  const abortController = new AbortController();
  const pendingCopy = resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    signal: abortController.signal,
    fetchTurnItem: async (_request, signal) =>
      new Promise<OrchestrationV2TurnItem | null>((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }),
  });
  abortController.abort();
  expect(await pendingCopy).toBeNull();
});

describe("createWorkRowCopyCoordinator", () => {
  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function buildCopyRows() {
    const at = "2026-06-20T00:00:02.000Z";
    const compactedA: OrchestrationV2TurnItem = {
      ...base("compacted-row-a", at, 1),
      type: "reasoning",
      text: "Preview A…",
      textOmitted: true,
      streaming: false,
    };
    const fullA: OrchestrationV2TurnItem = {
      ...base("compacted-row-a", at, 1),
      type: "reasoning",
      text: "Full detail body for row A.",
      streaming: false,
    };
    const compactedB: OrchestrationV2TurnItem = {
      ...base("compacted-row-b", at, 2),
      type: "reasoning",
      text: "Preview B…",
      textOmitted: true,
      streaming: false,
    };
    const fullB: OrchestrationV2TurnItem = {
      ...base("compacted-row-b", at, 2),
      type: "reasoning",
      text: "Full detail body for row B.",
      streaming: false,
    };
    const plainB: OrchestrationV2TurnItem = {
      ...base("plain-row-b", at, 3),
      type: "reasoning",
      text: "Uncompacted row B text.",
      streaming: false,
    };
    const [rowA, rowBAsync, rowBSync] = buildThreadFeed([
      projected(compactedA, 0),
      projected(compactedB, 1),
      projected(plainB, 2),
    ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []));
    return { rowA: rowA!, rowBAsync: rowBAsync!, rowBSync: rowBSync!, fullA, fullB };
  }

  it("aborts row A and ignores its late resolution after a newer synchronous copy of row B completes", async () => {
    const { rowA, rowBSync, fullA } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();
    const deferredA = createDeferred<OrchestrationV2TurnItem | null>();
    let signalA: AbortSignal | undefined;

    let clipboard: string | null = null;
    let copiedRowId: string | null = null;
    const onCopy = vi.fn((rowId: string, value: string) => {
      copiedRowId = rowId;
      clipboard = value;
    });

    const copyA = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        signalA = signal;
        return deferredA.promise;
      },
    });
    expect(signalA?.aborted).toBe(false);
    expect(onCopy).not.toHaveBeenCalled();

    const copyB = coordinator.copy({
      row: rowBSync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: vi.fn(async () => null),
    });

    expect(signalA?.aborted).toBe(true);
    expect(copiedRowId).toBe(rowBSync.id);
    expect(clipboard).toBe(rowBSync.getCopyText());
    await copyB;

    // Even if row A's fetch ignores AbortSignal and resolves later, row B stays intact.
    deferredA.resolve(fullA);
    await copyA;

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBSync.id);
    expect(clipboard).toBe(rowBSync.getCopyText());
  });

  it("ignores a slow detail fetch for row A that resolves after a newer async copy of row B starts or completes", async () => {
    const { rowA, rowBAsync, fullA, fullB } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();
    const deferredA = createDeferred<OrchestrationV2TurnItem | null>();
    const deferredB = createDeferred<OrchestrationV2TurnItem | null>();
    let signalA: AbortSignal | undefined;
    let signalB: AbortSignal | undefined;

    let clipboard: string | null = null;
    let copiedRowId: string | null = null;
    const onCopy = vi.fn((rowId: string, value: string) => {
      copiedRowId = rowId;
      clipboard = value;
    });

    const copyA = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        signalA = signal;
        return deferredA.promise;
      },
    });
    const copyB = coordinator.copy({
      row: rowBAsync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        signalB = signal;
        return deferredB.promise;
      },
    });

    expect(signalA?.aborted).toBe(true);
    expect(signalB?.aborted).toBe(false);

    // Row B finishes first; then row A resolves late.
    deferredB.resolve(fullB);
    await copyB;
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);

    deferredA.resolve(fullA);
    await copyA;
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);

    // Also verify when superseded row A resolves while row B's fetch is still pending.
    const deferredA2 = createDeferred<OrchestrationV2TurnItem | null>();
    const deferredB2 = createDeferred<OrchestrationV2TurnItem | null>();
    const copyA2 = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async () => deferredA2.promise,
    });
    const copyB2 = coordinator.copy({
      row: rowBAsync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async () => deferredB2.promise,
    });

    deferredA2.resolve(fullA);
    await copyA2;
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);

    deferredB2.resolve(fullB);
    await copyB2;
    expect(onCopy).toHaveBeenCalledTimes(2);
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);
  });

  it("drops an already-resolved fetch for row A when row B starts before A's continuation runs, and cancels cleanly on feed teardown", async () => {
    const { rowA, rowBSync, fullA } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();
    const deferredA = createDeferred<OrchestrationV2TurnItem | null>();

    let clipboard: string | null = null;
    let copiedRowId: string | null = null;
    const onCopy = vi.fn((rowId: string, value: string) => {
      copiedRowId = rowId;
      clipboard = value;
    });

    const copyA = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: () => deferredA.promise,
    });

    // Let resolveWorkRowCopyText format A's text before B starts, while B still runs ahead of the
    // coordinator's clipboard continuation so the final generation/abort guard is exercised.
    deferredA.resolve(fullA);
    await Promise.resolve();
    const copyB = coordinator.copy({
      row: rowBSync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: vi.fn(async () => null),
    });

    await Promise.all([copyA, copyB]);
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBSync.id);
    expect(clipboard).toBe(rowBSync.getCopyText());

    // Cancel aborts in-flight requests and prevents late clipboard writes.
    const deferredAfterCancel = createDeferred<OrchestrationV2TurnItem | null>();
    let cancelSignal: AbortSignal | undefined;
    const copyC = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        cancelSignal = signal;
        return deferredAfterCancel.promise;
      },
    });
    coordinator.cancel();
    expect(cancelSignal?.aborted).toBe(true);
    deferredAfterCancel.resolve(fullA);
    await copyC;
    expect(onCopy).toHaveBeenCalledTimes(1);
  });

  it("prevents a slow work-row copy from overwriting a newer non-work-row clipboard action", async () => {
    const { rowA, fullA } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();

    let clipboard: string | null = null;
    const commitCopy = vi.fn((_rowId: string, value: string) => {
      // Simulates a shared clipboard-write observer cancelling pending work-row copies when writing.
      coordinator.cancel();
      clipboard = value;
    });
    const copyOtherClipboardAction = (value: string) => {
      coordinator.cancel();
      clipboard = value;
    };

    // Case 1: another clipboard action starts while the detail fetch is still in flight.
    const deferredInFlight = createDeferred<OrchestrationV2TurnItem | null>();
    let inFlightSignal: AbortSignal | undefined;
    const pendingInFlight = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy: commitCopy,
      fetchTurnItem: async (_request, signal) => {
        inFlightSignal = signal;
        return deferredInFlight.promise;
      },
    });
    expect(inFlightSignal?.aborted).toBe(false);

    copyOtherClipboardAction("$review-skill");
    expect(inFlightSignal?.aborted).toBe(true);

    // Even if the slow fetch ignores AbortSignal and resolves afterward, it must not overwrite the clipboard.
    deferredInFlight.resolve(fullA);
    await pendingInFlight;
    expect(commitCopy).not.toHaveBeenCalled();
    expect(clipboard).toBe("$review-skill");

    // Case 2: the detail fetch resolves, then another clipboard action cancels before the continuation runs.
    const deferredQueued = createDeferred<OrchestrationV2TurnItem | null>();
    const pendingQueued = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy: commitCopy,
      fetchTurnItem: () => deferredQueued.promise,
    });
    deferredQueued.resolve(fullA);
    await Promise.resolve();
    copyOtherClipboardAction("https://app.t3.codes/thread/123");
    await pendingQueued;
    expect(commitCopy).not.toHaveBeenCalled();
    expect(clipboard).toBe("https://app.t3.codes/thread/123");

    // Subsequent uninterrupted work-row copies still commit even when commitCopy triggers cancel().
    const deferredNext = createDeferred<OrchestrationV2TurnItem | null>();
    const pendingNext = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy: commitCopy,
      fetchTurnItem: async () => deferredNext.promise,
    });
    deferredNext.resolve(fullA);
    await pendingNext;
    expect(commitCopy).toHaveBeenCalledTimes(1);
    expect(clipboard).toContain(fullA.text);
  });

  it("cancels another screen's pending work-row copy via shared clipboard-start notifications without cancelling itself", async () => {
    const { rowA, rowBAsync, rowBSync, fullA, fullB } = buildCopyRows();
    const clipboardListeners = new Set<() => void>();
    const notifyClipboardWriteStart = () => {
      for (const listener of clipboardListeners) {
        listener();
      }
    };
    const subscribeClipboardWriteStart = (listener: () => void) => {
      clipboardListeners.add(listener);
      return () => {
        clipboardListeners.delete(listener);
      };
    };

    const coordinatorA = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
    const coordinatorB = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
    const unsubA = subscribeClipboardWriteStart(() => coordinatorA.cancel());
    const unsubB = subscribeClipboardWriteStart(() => coordinatorB.cancel());

    let clipboard: string | null = null;
    const onCopyA = vi.fn((_rowId: string, value: string) => {
      notifyClipboardWriteStart();
      clipboard = value;
    });
    const onCopyB = vi.fn((_rowId: string, value: string) => {
      notifyClipboardWriteStart();
      clipboard = value;
    });

    try {
      // Screen A starts an async fetch, then Screen B starts its own async fetch.
      const deferredA = createDeferred<OrchestrationV2TurnItem | null>();
      const deferredB = createDeferred<OrchestrationV2TurnItem | null>();
      let signalA: AbortSignal | undefined;
      let signalB: AbortSignal | undefined;

      const copyA = coordinatorA.copy({
        row: rowA,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyA,
        fetchTurnItem: async (_request, signal) => {
          signalA = signal;
          return deferredA.promise;
        },
      });
      expect(signalA?.aborted).toBe(false);

      const copyB = coordinatorB.copy({
        row: rowBAsync,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyB,
        fetchTurnItem: async (_request, signal) => {
          signalB = signal;
          return deferredB.promise;
        },
      });
      expect(signalA?.aborted).toBe(true);
      expect(signalB?.aborted).toBe(false);

      // Even if Screen A's older fetch resolves first, it must not write or cancel Screen B.
      deferredA.resolve(fullA);
      await copyA;
      expect(onCopyA).not.toHaveBeenCalled();
      expect(clipboard).toBeNull();
      expect(signalB?.aborted).toBe(false);

      deferredB.resolve(fullB);
      await copyB;
      expect(onCopyB).toHaveBeenCalledTimes(1);
      expect(clipboard).toContain(fullB.text);

      // Screen A's fetch already resolved before Screen B starts, ahead of A's continuation.
      const deferredA2 = createDeferred<OrchestrationV2TurnItem | null>();
      const deferredB2 = createDeferred<OrchestrationV2TurnItem | null>();
      let signalB2: AbortSignal | undefined;

      const copyA2 = coordinatorA.copy({
        row: rowA,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyA,
        fetchTurnItem: () => deferredA2.promise,
      });
      deferredA2.resolve(fullA);
      await Promise.resolve();

      const copyB2 = coordinatorB.copy({
        row: rowBAsync,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyB,
        fetchTurnItem: async (_request, signal) => {
          signalB2 = signal;
          return deferredB2.promise;
        },
      });

      await copyA2;
      expect(onCopyA).not.toHaveBeenCalled();
      expect(signalB2?.aborted).toBe(false);

      deferredB2.resolve(fullB);
      await copyB2;
      expect(onCopyB).toHaveBeenCalledTimes(2);
      expect(clipboard).toContain(fullB.text);

      // A synchronous copy on Screen B cancels Screen A's pending fetch before A resolves late.
      const deferredA3 = createDeferred<OrchestrationV2TurnItem | null>();
      let signalA3: AbortSignal | undefined;
      const copyA3 = coordinatorA.copy({
        row: rowA,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyA,
        fetchTurnItem: async (_request, signal) => {
          signalA3 = signal;
          return deferredA3.promise;
        },
      });
      const copyB3 = coordinatorB.copy({
        row: rowBSync,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyB,
        fetchTurnItem: vi.fn(async () => null),
      });
      expect(signalA3?.aborted).toBe(true);
      expect(clipboard).toBe(rowBSync.getCopyText());
      await copyB3;

      deferredA3.resolve(fullA);
      await copyA3;
      expect(onCopyA).not.toHaveBeenCalled();
      expect(onCopyB).toHaveBeenCalledTimes(3);
      expect(clipboard).toBe(rowBSync.getCopyText());
    } finally {
      unsubA();
      unsubB();
    }
  });
});

it.each(["hideAll", "hideSuccessful"] as const)(
  "keeps a deferredTurn run-fold reachable under %s without leaking the hidden tool row",
  (toolCallVisibility) => {
    const makeFeed = (deferredTurn: boolean) => {
      const cmd: OrchestrationV2TurnItem = {
        ...command(),
        id: TurnItemId.make("cmd-anchor"),
        ordinal: 2,
        deferredWork: {
          cursor: "cursor-v2",
          itemCount: 160,
          lastOrdinal: 161,
          ...(deferredTurn ? { deferredTurn: true as const } : {}),
        },
      };
      const answer: OrchestrationV2TurnItem = {
        ...assistantMessage(),
        ordinal: 162,
      };
      return buildThreadFeed([
        projected(userMessage(), 0),
        projected(cmd, 1),
        projected(answer, 2),
      ]);
    };

    const latestRun: ThreadFeedLatestRun = {
      runId,
      status: "completed",
      startedAt: "2026-06-20T00:00:00.000Z",
      completedAt: "2026-06-20T00:00:10.000Z",
    };

    const collapsed = deriveThreadFeedPresentation(
      makeFeed(true),
      latestRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(collapsed.find((row) => row.type === "run-fold")).toMatchObject({
      type: "run-fold",
      runId,
      expanded: false,
      deferredWorkItemIds: ["cmd-anchor"],
    });
    expect(
      collapsed.some((row) => row.type === "activity-group" || row.type === "work-toggle"),
    ).toBe(false);

    const expanded = deriveThreadFeedPresentation(
      makeFeed(true),
      latestRun,
      new Set([runId]),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(expanded.find((row) => row.type === "run-fold")).toMatchObject({
      type: "run-fold",
      runId,
      expanded: true,
      deferredWorkItemIds: ["cmd-anchor"],
    });
    expect(
      expanded.some((row) => row.type === "activity-group" || row.type === "work-toggle"),
    ).toBe(false);

    const legacyCollapsed = deriveThreadFeedPresentation(
      makeFeed(false),
      latestRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(legacyCollapsed.some((row) => row.type === "run-fold")).toBe(false);
  },
);

it("attaches checkpoint summaries using filesTotal when files exceed the 200-file wire cap", () => {
  const cache = createThreadFeedCache();
  const final = assistantMessage();
  const rows = [projected(userMessage(), 0), projected(final, 1)];
  const cappedFiles = Array.from({ length: 200 }, (_, index) => ({
    path: `src/file-${index}.ts`,
    kind: "modified" as const,
    additions: 1,
    deletions: 1,
  }));
  const [summary] = deriveThreadCheckpointSummaries({
    messages: [
      {
        id: final.messageId,
        threadId,
        runId,
        nodeId: final.nodeId,
        role: "assistant",
        text: final.text,
        attachments: [],
        streaming: false,
        createdAt: final.startedAt,
        updatedAt: final.updatedAt,
        createdBy: "agent",
        creationSource: "web",
      },
    ],
    checkpoints: [
      {
        id: CheckpointId.make("cp-large"),
        threadId,
        scopeId: CheckpointScopeId.make("scope"),
        runId,
        nodeId: NodeId.make("node"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("cp-large-ref"),
        status: "ready",
        capturedAt: final.updatedAt,
        files: cappedFiles,
        filesTotal: { count: 245, additions: 612, deletions: 188 },
      },
    ],
  });
  expect(summary).toBeDefined();
  if (!summary) return;
  expect(checkpointFileTotals(summary)).toEqual({ count: 245, additions: 612, deletions: 188 });

  const withCappedFiles = buildThreadFeed(rows, { checkpointSummaries: [summary], cache });
  expect(withCappedFiles[1]).toMatchObject({
    type: "message",
    message: {
      id: final.messageId,
      checkpointSummary: {
        filesTotal: { count: 245, additions: 612, deletions: 188 },
      },
    },
  });

  // Even when wire compaction omits the file list entirely (`files: []`) while preserving filesTotal,
  // buildThreadFeed still attaches the checkpoint summary and invalidates the cache on filesTotal change.
  const omittedFilesSummary = {
    ...summary,
    files: [],
    filesTotal: { count: 250, additions: 700, deletions: 200 },
  };
  const withOmittedFiles = buildThreadFeed(rows, {
    checkpointSummaries: [omittedFilesSummary],
    cache,
  });
  expect(withOmittedFiles[1]).toMatchObject({
    type: "message",
    message: {
      id: final.messageId,
      checkpointSummary: {
        filesTotal: { count: 250, additions: 700, deletions: 200 },
      },
    },
  });
});

it("retains deferredWorkItemIds on a deferredTurn run-fold across collapse and expand while keeping intermediate assistant text inline", () => {
  const cmd: OrchestrationV2TurnItem = {
    ...command(),
    id: TurnItemId.make("cmd-club-anchor"),
    ordinal: 2,
    deferredWork: {
      cursor: "cursor-club-v2",
      itemCount: 120,
      lastOrdinal: 122,
      deferredTurn: true,
    },
  };
  const midProgress: OrchestrationV2TurnItem = {
    ...assistantMessage(),
    id: TurnItemId.make("msg-item-mid"),
    messageId: MessageId.make("msg-mid-progress"),
    ordinal: 60,
    text: "Checked the first batch of modules, continuing with the rest.",
  };
  const finalAnswer: OrchestrationV2TurnItem = {
    ...assistantMessage(),
    id: TurnItemId.make("msg-item-final"),
    messageId: MessageId.make("msg-final-answer"),
    ordinal: 123,
    text: "All checks passed.",
  };
  const feed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(cmd, 1),
    projected(midProgress, 2),
    projected(finalAnswer, 3),
  ]);
  const latestRun: ThreadFeedLatestRun = {
    runId,
    status: "completed",
    startedAt: "2026-06-20T00:00:00.000Z",
    completedAt: "2026-06-20T00:00:10.000Z",
  };

  const collapsed = deriveThreadFeedPresentation(
    feed,
    latestRun,
    new Set(),
    new Set(),
    null,
    false,
    undefined,
    { toolCallVisibility: "showAll", revealedMessageId: null },
  );
  expect(collapsed.find((row) => row.type === "run-fold")).toMatchObject({
    type: "run-fold",
    runId,
    expanded: false,
    deferredWorkItemIds: ["cmd-club-anchor"],
  });
  expect(
    collapsed.some(
      (row) => row.type === "message" && row.message.id === MessageId.make("msg-mid-progress"),
    ),
  ).toBe(true);

  const expanded = deriveThreadFeedPresentation(
    feed,
    latestRun,
    new Set([runId]),
    new Set(),
    null,
    false,
    undefined,
    { toolCallVisibility: "showAll", revealedMessageId: null },
  );
  expect(expanded.find((row) => row.type === "run-fold")).toMatchObject({
    type: "run-fold",
    runId,
    expanded: true,
    deferredWorkItemIds: ["cmd-club-anchor"],
  });
  expect(
    expanded.some(
      (row) =>
        (row.type === "work-toggle" && row.deferredWorkItemIds?.includes("cmd-club-anchor")) ||
        (row.type === "activity-group" &&
          row.activities.some((activity) => activity.id === "cmd-club-anchor")),
    ),
  ).toBe(true);
});

it("attaches clubCrossAgentNotice right below the sender run's terminal assistant reply", () => {
  const senderThreadId = ThreadId.make("dm:boss");
  const runId = RunId.make("run:mobile-cross-agent");
  const userMessageId = MessageId.make("msg:mobile-user");
  const noticeMessageId = MessageId.make("msg:mobile-notice");
  const replyMessageId = MessageId.make("msg:mobile-reply");
  const feed: ThreadFeedEntry[] = [
    {
      type: "message",
      id: "row:user",
      createdAt: "2026-12-10T00:00:00.000Z",
      message: {
        id: userMessageId,
        role: "user",
        text: "去跟 Party 说一下",
        attachments: [],
        visibility: "local",
        sourceThreadId: senderThreadId,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        streaming: false,
        runId,
        createdBy: "user",
        creationSource: "mobile",
      },
    },
    {
      type: "message",
      id: "row:notice",
      createdAt: "2026-12-10T00:00:01.000Z",
      message: {
        id: noticeMessageId,
        role: "user",
        text: "已发消息给 Party",
        attachments: [],
        visibility: "local",
        sourceThreadId: senderThreadId,
        createdAt: "2026-12-10T00:00:01.000Z",
        updatedAt: "2026-12-10T00:00:01.000Z",
        streaming: false,
        runId: null,
        createdBy: "agent",
        creationSource: "mcp",
        context: {
          version: 1,
          records: [],
          clubCrossAgentNotice: {
            targetAgentId: "party",
            targetAgentName: "Party",
            targetThreadId: ThreadId.make("task:172"),
            targetThreadKind: "task",
            targetTaskNumber: 172,
            senderRunId: runId,
          },
        },
      },
    },
    {
      type: "message",
      id: "row:reply",
      createdAt: "2026-12-10T00:00:02.000Z",
      message: {
        id: replyMessageId,
        role: "assistant",
        text: "好，我已同步给 Party。",
        attachments: [],
        visibility: "local",
        sourceThreadId: senderThreadId,
        createdAt: "2026-12-10T00:00:02.000Z",
        updatedAt: "2026-12-10T00:00:02.000Z",
        streaming: false,
        runId,
        createdBy: "agent",
        creationSource: "provider",
      },
    },
  ];
  const presentation = deriveThreadFeedPresentation(
    feed,
    {
      id: runId,
      ordinal: 1,
      status: "completed",
      startedAt: "2026-12-10T00:00:00.000Z",
      completedAt: "2026-12-10T00:00:02.000Z",
    } as never,
    new Set(),
    new Set(),
    null,
    false,
    undefined,
    { toolCallVisibility: "hideSuccessful", revealedMessageId: null },
  );
  const messageIds = presentation
    .filter((row): row is Extract<ThreadFeedEntry, { type: "message" }> => row.type === "message")
    .map((row) => row.message.id);
  expect(messageIds).toEqual([userMessageId, replyMessageId, noticeMessageId]);
});
