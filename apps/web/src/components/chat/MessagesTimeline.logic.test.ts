import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import {
  deriveMessagesTimelineRows,
  timelineEntryStartsResponse,
  workEntryIsVisibleInGroup,
} from "./MessagesTimeline.logic";

it("keeps compacted reasoning entries visible in work groups when textOmitted is set", () => {
  const threadId = ThreadId.make("thread-reasoning-visible");
  const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
  const item: OrchestrationV2TurnItem = {
    id: TurnItemId.make("reasoning-omitted"),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "reasoning",
    text: "",
    textOmitted: true,
    streaming: false,
  };
  const projected: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  };
  expect(
    workEntryIsVisibleInGroup({
      id: String(item.id),
      createdAt: "2026-06-20T00:00:00.000Z",
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      projectedItem: projected,
    }),
  ).toBe(true);
});

it("keeps live reasoning in the group and expands it once without changing settled reasoning", () => {
  const createdAt = "2026-06-20T00:00:00.000Z";
  const deriveRows = (isWorking: boolean) =>
    deriveMessagesTimelineRows({
      timelineEntries: [
        {
          kind: "work",
          id: "thought",
          createdAt,
          entry: {
            id: "thought",
            createdAt,
            label: "Thinking",
            detail: "Reviewing the change.",
            tone: "thinking",
            itemType: "reasoning",
            toolLifecycleStatus: isWorking ? "inProgress" : "completed",
          },
        },
      ],
      compactClubWork: true,
      isWorking,
      runlessWorkActive: isWorking,
      expandedWorkGroupIds: new Set(["work-group:thought"]),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

  const liveRows = deriveRows(true);
  expect(liveRows.filter((row) => row.kind === "work-live")).toMatchObject([
    { expanded: true, thought: { id: "thought" } },
  ]);
  expect(liveRows.filter((row) => row.kind === "work")).toMatchObject([
    { isExpandedToolGroup: true, groupedEntries: [{ id: "thought" }] },
  ]);
  expect(deriveRows(false).filter((row) => row.kind === "work")).toMatchObject([
    { isExpandedToolGroup: false, groupedEntries: [{ id: "thought" }] },
  ]);
});

describe("deferredTurn anchors under toolCallVisibility", () => {
  const threadId = ThreadId.make("thread-deferred-turn-vis");
  const run1 = RunId.make("run-deferred-turn-vis");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-09T10:00:${String(second).padStart(2, "0")}Z`);
  const makeEntries = (deferredTurn: boolean) => {
    const items: OrchestrationV2TurnItem[] = [
      {
        id: TurnItemId.make("prompt-1"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(0),
        completedAt: at(0),
        updatedAt: at(0),
        type: "user_message",
        messageId: MessageId.make("prompt-1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Refactor the module",
        attachments: [],
      },
      {
        id: TurnItemId.make("cmd-anchor"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "Run checks",
        startedAt: at(1),
        completedAt: at(2),
        updatedAt: at(2),
        type: "command_execution",
        input: "vp test run",
        exitCode: 0,
        deferredWork: {
          cursor: "cursor-v2",
          itemCount: 160,
          lastOrdinal: 161,
          ...(deferredTurn ? { deferredTurn: true as const } : {}),
        },
      },
      {
        id: TurnItemId.make("answer-1"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 162,
        status: "completed",
        title: null,
        startedAt: at(10),
        completedAt: at(10),
        updatedAt: at(10),
        type: "assistant_message",
        messageId: MessageId.make("answer-1"),
        text: "Done refactoring.",
        streaming: false,
      },
    ];
    return deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
      optimisticMessages: [],
    });
  };

  it.each(["hideAll", "hideSuccessful"] as const)(
    "keeps a deferredTurn fold reachable under %s without leaking the hidden tool row",
    (toolCallVisibility) => {
      const timelineEntries = makeEntries(true);
      const collapsed = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: {
          runId: run1,
          status: "completed",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(10)),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });
      const fold = collapsed.find((row) => row.kind === "turn-fold");
      expect(fold).toMatchObject({
        kind: "turn-fold",
        runId: run1,
        expanded: false,
        deferredWorkItemIds: ["cmd-anchor"],
      });
      expect(collapsed.some((row) => row.kind === "work" || row.kind === "work-toggle")).toBe(
        false,
      );

      // While expanded before view=work clears deferredWork, the hidden tool row still stays hidden.
      const expanded = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: {
          runId: run1,
          status: "completed",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(10)),
        },
        expandedRunIds: new Set([run1]),
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });
      expect(expanded.find((row) => row.kind === "turn-fold")).toMatchObject({
        kind: "turn-fold",
        runId: run1,
        expanded: true,
        deferredWorkItemIds: ["cmd-anchor"],
      });
      expect(expanded.some((row) => row.kind === "work" || row.kind === "work-toggle")).toBe(false);

      // Legacy tool-only deferredWork without deferredTurn remains hidden under hideAll/hideSuccessful.
      const legacyCollapsed = deriveMessagesTimelineRows({
        timelineEntries: makeEntries(false),
        latestRun: {
          runId: run1,
          status: "completed",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(10)),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });
      expect(legacyCollapsed.some((row) => row.kind === "turn-fold")).toBe(false);
    },
  );

  it("attaches clubCrossAgentNotice below the sender run's terminal assistant reply without starting a new turn", () => {
    const run1 = RunId.make("run:sender-1");
    const noticeId = MessageId.make("msg:cross-agent-notice-1");
    const replyId = MessageId.make("msg:sender-reply-1");
    const noticeMsg = {
      id: noticeId,
      role: "user" as const,
      text: "已发消息给 阿妍",
      createdAt: DateTime.formatIso(at(2)),
      updatedAt: DateTime.formatIso(at(2)),
      streaming: false,
      runId: null,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      context: {
        version: 1 as const,
        records: [],
        clubCrossAgentNotice: {
          targetAgentId: "agent-ayan",
          targetAgentName: "阿妍",
          targetThreadId: ThreadId.make("dm:ayan"),
          targetThreadKind: "dm" as const,
          senderRunId: run1,
        },
      },
    };
    const entries: TimelineEntry[] = [
      {
        kind: "message",
        id: "user-1",
        createdAt: DateTime.formatIso(at(0)),
        message: {
          id: MessageId.make("msg:user-1"),
          role: "user",
          text: "请帮我通知阿妍",
          createdAt: DateTime.formatIso(at(0)),
          updatedAt: DateTime.formatIso(at(0)),
          streaming: false,
          runId: run1,
          createdBy: "user",
          creationSource: "web",
        },
      },
      {
        kind: "message",
        id: "notice-1",
        createdAt: DateTime.formatIso(at(2)),
        message: noticeMsg,
      },
      {
        kind: "message",
        id: "reply-1",
        createdAt: DateTime.formatIso(at(5)),
        message: {
          id: replyId,
          role: "assistant",
          text: "好，我去请阿妍处理。",
          createdAt: DateTime.formatIso(at(5)),
          updatedAt: DateTime.formatIso(at(5)),
          streaming: false,
          runId: run1,
          createdBy: "agent",
          creationSource: "provider",
        },
      },
    ];
    expect(timelineEntryStartsResponse(entries[1]!)).toBe(false);
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId: run1,
        status: "completed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(5)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      toolCallVisibility: "hideSuccessful",
    });
    const messageIds = rows
      .filter((row): row is Extract<typeof row, { kind: "message" }> => row.kind === "message")
      .map((row) => row.message.id);
    expect(messageIds).toEqual([MessageId.make("msg:user-1"), replyId, noticeId]);
  });
});

it("keeps two sender tool calls on either side of a mid-turn user message", () => {
  const threadId = ThreadId.make("sender-dm");
  const runId = RunId.make("sender-run");
  const at = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
  const base = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    ordinal,
    nodeId: null,
    parentItemId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    title: null,
    updatedAt: at,
    startedAt: at,
  });
  const tool = (id: string, ordinal: number, running: boolean): OrchestrationV2TurnItem => ({
    ...base(id, ordinal),
    type: "dynamic_tool",
    toolName: "club_send_message",
    input: { target: "person", text: id },
    output: running ? null : { ok: true },
    status: running ? "running" : "completed",
    completedAt: running ? null : at,
  });
  const user: OrchestrationV2TurnItem = {
    ...base("user-steer", 3),
    type: "user_message",
    messageId: MessageId.make("user-steer"),
    inputIntent: "steer",
    createdBy: "user",
    creationSource: "web",
    text: "Keep going",
    attachments: [],
    status: "completed",
    completedAt: at,
  };
  const progress: OrchestrationV2TurnItem = {
    ...base("progress", 2),
    type: "assistant_message",
    messageId: MessageId.make("progress"),
    text: "One update sent",
    streaming: false,
    status: "completed",
    completedAt: at,
  };
  const deriveRows = (isWorking: boolean, addCall = false) => {
    const items = [tool("first-send", 1, false), progress, user, tool("second-send", 4, isWorking)];
    if (addCall) items.push(tool("third-send", 5, true));
    return deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item, position) => ({
          item,
          position,
          sourceThreadId: threadId,
          sourceItemId: item.id,
          visibility: "local",
        })),
        optimisticMessages: [],
      }),
      compactClubWork: true,
      isWorking,
      runningRunId: isWorking ? runId : null,
      latestRun: {
        runId,
        status: isWorking ? "running" : "completed",
        startedAt: DateTime.formatIso(at),
        completedAt: isWorking ? null : DateTime.formatIso(at),
      },
      expandedWorkGroupIds: new Set(["work-group:second-send"]),
      expandedRunIds: new Set([runId, RunId.make("sender-run:steer:user-steer")]),
      activeTurnStartedAt: DateTime.formatIso(at),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
  };
  for (const isWorking of [true, false]) {
    const rows = deriveRows(isWorking);
    expect(
      rows.flatMap<string | undefined>((row) => {
        if (row.kind === "message") return [row.message.id];
        if (row.kind === "work" || row.kind === "work-live") {
          return row.groupedEntries.map((entry) => entry.projectedItem?.sourceItemId);
        }
        return [];
      }),
    ).toEqual(["first-send", "progress", "user-steer", "second-send"]);
    if (isWorking) {
      expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
        expanded: true,
        inlineDetails: true,
      });
      expect(rows.some((row) => row.kind === "work" && row.isExpandedToolGroup)).toBe(false);
    }
  }
  const grownGroup = deriveRows(true, true);
  expect(grownGroup.find((row) => row.kind === "work-live")).toMatchObject({
    groupId: "work-group:second-send",
    expanded: true,
  });
  expect(grownGroup.find((row) => row.kind === "work" && row.isExpandedToolGroup)).toMatchObject({
    groupedEntries: [
      { projectedItem: { sourceItemId: "second-send" } },
      { projectedItem: { sourceItemId: "third-send" } },
    ],
  });
});
