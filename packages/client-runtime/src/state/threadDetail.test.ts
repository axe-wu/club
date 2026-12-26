import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  RunId,
  TurnItemId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
} from "./orchestrationV2Projection.ts";
import type { ThreadStructureVisibleTurnItem } from "./models.ts";
import {
  createEnvironmentThreadDetailAtoms,
  deriveWorkspaceMutationId,
  sameThreadStructure,
} from "./threadDetail.ts";
import { mergeOlderHistoryIntoProjection } from "./threadHistoryMerge.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");

const assistant: OrchestrationV2TurnItem = {
  id: TurnItemId.make("item-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "assistant_message",
  messageId: MessageId.make("message-assistant"),
  text: "Hel",
  streaming: true,
};

const assistantMessage: OrchestrationV2ConversationMessage = {
  createdBy: "agent",
  creationSource: "provider",
  id: MessageId.make("message-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  role: "assistant",
  text: "Hel",
  attachments: [],
  streaming: true,
  createdAt: v2Now,
  updatedAt: v2Now,
};

function withItem(
  item: OrchestrationV2TurnItem,
  updatedAt = v2Now,
  message: OrchestrationV2ConversationMessage = assistantMessage,
) {
  return {
    ...v2Projection,
    messages: [message],
    turnItems: [item],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      },
    ],
    updatedAt,
  };
}

function withOpens(
  projection: OrchestrationV2ThreadProjection,
  opens: NonNullable<OrchestrationV2ThreadProjection["thread"]["opens"]>,
): OrchestrationV2ThreadProjection {
  return { ...projection, thread: { ...projection.thread, opens } };
}

describe("sameThreadStructure", () => {
  const before = withItem(assistant);

  it("holds through streamed text", () => {
    const next = withItem({ ...assistant, text: "Hello", updatedAt: later }, later, {
      ...assistantMessage,
      text: "Hello",
      updatedAt: later,
    });
    expect(sameThreadStructure(before, next)).toBe(true);
  });

  it("sees the item finish streaming", () => {
    const next = withItem({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(sameThreadStructure(before, next)).toBe(false);
    const message = { ...assistantMessage, text: "Hello", streaming: false };
    expect(sameThreadStructure(before, withItem(assistant, v2Now, message))).toBe(false);
  });

  it("sees a new item", () => {
    const next = { ...before, turnItems: [assistant, { ...assistant, id: TurnItemId.make("b") }] };
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("sees other fields change on a streaming item", () => {
    const next = withItem({ ...assistant, text: "Hello", title: "Answer" });
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("holds through a visit mark", () => {
    const thread = { ...before.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(true);
  });

  it("holds through a recorded open", () => {
    const opened = withOpens(before, { openedAt: 1_000, score: 1, picks: [] });
    const reopened = withOpens(before, {
      openedAt: 2_000,
      score: 1.9,
      picks: [{ query: "bench", at: 2_000 }],
    });
    expect(sameThreadStructure(opened, reopened)).toBe(true);
    // The server answers an open with its visit mark in the same update.
    const thread = { ...reopened.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(opened, { ...reopened, thread })).toBe(true);
  });

  it("sees other thread changes", () => {
    const thread = { ...before.thread, title: "Renamed" };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(false);
  });

  it("sees changes outside the turn items", () => {
    expect(sameThreadStructure(before, { ...before, runs: [] })).toBe(false);
  });
});

describe("lastVisitedAtAtom", () => {
  it("follows a visit mark the quiet thread holds through", () => {
    const projection = withItem(assistant);
    const state = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => state);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId };
    const registry = AtomRegistry.make();
    const unmountQuiet = registry.mount(details.quietThreadAtom(ref));
    const unmountVisit = registry.mount(details.lastVisitedAtAtom(ref));
    const quietBefore = registry.get(details.quietThreadAtom(ref));

    const visited = { ...projection, thread: { ...projection.thread, lastVisitedAt: later } };
    registry.set(
      state,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(visited) }),
    );

    expect(registry.get(details.quietThreadAtom(ref))).toBe(quietBefore);
    expect(registry.get(details.lastVisitedAtAtom(ref))).toBe(later);
    unmountQuiet();
    unmountVisit();
    registry.dispose();
  });
});

describe("quietThreadAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  function setup(initial: OrchestrationV2ThreadProjection) {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const quietAtom = createEnvironmentThreadDetailAtoms(() => stateAtom).quietThreadAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    return {
      read: () => registry.get(quietAtom),
      [Symbol.dispose]: () => registry.dispose(),
      push: (projection: OrchestrationV2ThreadProjection | null) =>
        registry.set(
          stateAtom,
          AsyncResult.success({
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            data: Option.fromNullishOr(projection),
          }),
        ),
    };
  }

  it("keeps the same value through streamed text", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello there", updatedAt: later }, later));
    expect(thread.read()).toBe(first);
  });

  it("passes a structure change on", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello", status: "completed", streaming: false }));
    const next = thread.read();
    expect(next).not.toBe(first);
    expect(next?.projection.turnItems[0]).toMatchObject({ status: "completed", streaming: false });
  });

  it("discards structure held before the thread resets", () => {
    const initial = withItem(assistant);
    using thread = setup(initial);
    const first = thread.read();
    thread.push(replaceItem(initial, { ...assistant, text: "Hello" }));
    expect(thread.read()).toBe(first);
    thread.push(null);
    expect(thread.read()).toBeNull();
    const reset = withItem({ ...assistant, title: "Restored", text: "New snapshot" });
    thread.push(reset);
    expect(thread.read()).not.toBe(first);
    expect(thread.read()?.projection.turnItems[0]).toMatchObject({ title: "Restored" });
    thread.push(replaceItem(reset, { ...assistant, title: "Restored", text: "More text" }));
    expect(thread.read()?.projection.turnItems[0]).toMatchObject({ title: "Restored" });
  });

  it("leaves out the fields that streaming moves", () => {
    const thread = setup(withItem(assistant));
    const projection = thread.read()?.projection;
    expect(projection).not.toHaveProperty("updatedAt");
    expect(projection?.thread).not.toHaveProperty("updatedAt");
    expect(projection?.thread).not.toHaveProperty("lastVisitedAt");
    expect(projection?.turnItems[0]).not.toHaveProperty("text");
    expect(projection?.turnItems[0]).not.toHaveProperty("updatedAt");
    expect(projection?.visibleTurnItems[0]?.item).not.toHaveProperty("text");
    expect(projection?.visibleTurnItems[0]?.item).toMatchObject({
      messageId: assistant.messageId,
      streaming: true,
    });
  });
});

describe("timelineVisibleTurnItemsAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  it("holds through streamed assistant text while the message reads its own text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem(assistant)),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    registry.mount(textAtom);
    const push = (item: OrchestrationV2TurnItem) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem(item, later)),
        }),
      );
    const first = registry.get(timelineAtom);

    push({ ...assistant, text: "Hello", updatedAt: later });
    expect(registry.get(timelineAtom)).toBe(first);
    expect(registry.get(textAtom)).toBe("Hello");

    push({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "Hello", streaming: false });
    registry.dispose();
  });

  it("emits when a blank streaming assistant message receives its first non-whitespace text", () => {
    const blankAssistant: OrchestrationV2TurnItem = { ...assistant, text: "\n\n" };
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem(blankAssistant)),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    const push = (item: OrchestrationV2TurnItem) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem(item, later)),
        }),
      );

    const initial = registry.get(timelineAtom);
    // 仍为空白时不触发时间线重建
    push({ ...assistant, text: " \t\n\u00a0\ufeff", updatedAt: later });
    expect(registry.get(timelineAtom)).toBe(initial);

    // 首次出现可见正文时必须通知时间线，避免空消息被过滤后整条流式回复一直隐身
    push({ ...assistant, text: "核心结论", updatedAt: later });
    const visible = registry.get(timelineAtom);
    expect(visible).not.toBe(initial);
    expect(visible[0]?.item).toMatchObject({ text: "核心结论", streaming: true });

    // 后续同为非空白的流式增量继续保持引用稳定
    push({ ...assistant, text: "核心结论如下", updatedAt: later });
    expect(registry.get(timelineAtom)).toBe(visible);
    registry.dispose();
  });

  it.each(["\0", "\b", "\x1b"])(
    "treats ASCII control character %j as non-blank like String.prototype.trim",
    (control) => {
      const stateAtom = Atom.make(
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: "" })),
        }),
      );
      const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
      const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
      const registry = AtomRegistry.make();
      registry.mount(timelineAtom);
      const blank = registry.get(timelineAtom);

      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem({ ...assistant, text: control, updatedAt: later }, later)),
        }),
      );
      expect(registry.get(timelineAtom)).not.toBe(blank);
      expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: control });
      registry.dispose();
    },
  );

  it("holds quiet and timeline atoms steady across text-delta chunks until done", () => {
    const initial = withItem(assistant);
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(initial),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const quietAtom = details.quietThreadAtom(ref);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    registry.mount(timelineAtom);
    registry.mount(textAtom);

    const firstQuiet = registry.get(quietAtom);
    const firstTimeline = registry.get(timelineAtom);
    const mid = applyOrchestrationV2ThreadTextDelta(initial, {
      kind: "text-delta",
      sequence: 2,
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset: 3,
      chunk: "lo world",
      occurredAt: later,
    });
    expect(mid).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(mid!) }),
    );
    expect(registry.get(quietAtom)).toBe(firstQuiet);
    expect(registry.get(timelineAtom)).toBe(firstTimeline);
    expect(registry.get(textAtom)).toBe("Hello world");

    const done = applyOrchestrationV2ThreadTextDelta(mid, {
      kind: "text-delta",
      sequence: 3,
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset: 11,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
    expect(done).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(done!) }),
    );
    expect(registry.get(quietAtom)).not.toBe(firstQuiet);
    expect(registry.get(timelineAtom)).not.toBe(firstTimeline);
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({
      text: "Hello world!",
      streaming: false,
      status: "completed",
    });
    registry.dispose();
  });
});

it("only compares replaced entries in a streamed reducer delta", () => {
  const size = 100;
  let slotReads = 0;
  const countReads = <T>(items: ReadonlyArray<T>): ReadonlyArray<T> =>
    new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) slotReads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const items = Array.from({ length: size }, (_, index) => ({
    ...assistant,
    id: TurnItemId.make(`item-${index}`),
    ordinal: index,
  }));
  const before = {
    ...v2Projection,
    turnItems: countReads(items),
    visibleTurnItems: countReads(
      items.map((item, position) => ({
        item,
        position,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
      })),
    ),
  };
  const next = applyOrchestrationV2ProjectionEvent(before, {
    id: EventId.make("text-delta"),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { ...items.at(-1)!, text: "Hello", updatedAt: later },
  });
  slotReads = 0;

  expect(sameThreadStructure(before, next!)).toBe(true);
  expect(slotReads).toBeLessThanOrEqual(2);
});

describe("derived thread state through a streamed message", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const runId = RunId.make("run-1");
  const streamed: OrchestrationV2ConversationMessage = {
    id: MessageId.make("message-assistant"),
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "Hel",
    attachments: [],
    streaming: true,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const queuedMessage: OrchestrationV2ConversationMessage = {
    ...streamed,
    id: MessageId.make("message-queued"),
    runId: RunId.make("run-2"),
    role: "user",
    text: "Then run the tests",
    streaming: false,
    createdBy: "user",
    creationSource: "mobile",
  };
  const queuedRun: OrchestrationV2Run = {
    id: RunId.make("run-2"),
    threadId: v2ThreadId,
    ordinal: 2,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: queuedMessage.id,
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued",
    requestedAt: v2Now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const checkpoint = (ordinal: number): OrchestrationV2Checkpoint => ({
    id: CheckpointId.make(`checkpoint-${ordinal}`),
    threadId: v2ThreadId,
    scopeId: CheckpointScopeId.make("scope"),
    runId,
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: ordinal,
    appRunOrdinal: ordinal,
    ref: CheckpointRef.make(`refs/t3/checkpoint-${ordinal}`),
    status: "ready",
    files: [],
    capturedAt: v2Now,
  });
  const initial: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [queuedRun],
    messages: [streamed, queuedMessage],
    checkpoints: [checkpoint(1)],
  };

  function setup() {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const queue = details.queueWorkflowAtom(ref);
    const checkpoints = details.checkpointSummariesAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(queue);
    registry.mount(checkpoints);
    let projection = initial;
    return {
      queue: () => registry.get(queue),
      checkpoints: () => registry.get(checkpoints),
      apply: (event: Parameters<typeof applyOrchestrationV2ProjectionEvent>[1]) => {
        projection = applyOrchestrationV2ProjectionEvent(projection, event)!;
        registry.set(
          stateAtom,
          AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
        );
      },
      [Symbol.dispose]: () => registry.dispose(),
    };
  }

  const messageUpdated = (message: OrchestrationV2ConversationMessage) => ({
    id: EventId.make(`event-${message.id}-${message.text.length}`),
    type: "message.updated" as const,
    threadId: v2ThreadId,
    occurredAt: later,
    payload: message,
  });

  it("keeps the queue workflow through streamed text and follows a queued message edit", () => {
    using thread = setup();
    const first = thread.queue();
    thread.apply(messageUpdated({ ...streamed, text: "Hello", updatedAt: later }));
    thread.apply(messageUpdated({ ...streamed, text: "Hello there", updatedAt: later }));
    expect(thread.queue()).toBe(first);

    thread.apply(messageUpdated({ ...queuedMessage, text: "Then run lint", updatedAt: later }));
    expect(thread.queue()?.queuedRuns.map((queued) => queued.text)).toEqual(["Then run lint"]);
  });

  it("keeps checkpoint summaries through streamed text and follows new assistant messages and checkpoints", () => {
    using thread = setup();
    const first = thread.checkpoints();
    thread.apply(messageUpdated({ ...streamed, text: "Hello", updatedAt: later }));
    thread.apply(messageUpdated({ ...streamed, text: "Hello there", updatedAt: later }));
    expect(thread.checkpoints()).toBe(first);

    const followUp = { ...streamed, id: MessageId.make("message-follow-up"), text: "Done" };
    thread.apply(messageUpdated(followUp));
    expect(thread.checkpoints().map((summary) => summary.assistantMessageId)).toEqual([
      followUp.id,
    ]);

    thread.apply({
      id: EventId.make("checkpoint-2"),
      type: "checkpoint.captured",
      threadId: v2ThreadId,
      occurredAt: later,
      payload: checkpoint(2),
    });
    expect(thread.checkpoints().map((summary) => summary.checkpointTurnCount)).toEqual([1, 2]);
  });
});

function replaceItem(projection: OrchestrationV2ThreadProjection, item: OrchestrationV2TurnItem) {
  return applyOrchestrationV2ProjectionEvent(projection, {
    id: EventId.make(`event-${item.id}`),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: item.updatedAt,
    payload: item,
  })!;
}

it("matches full structure comparisons across streamed, batched, and reordered updates", () => {
  const message = { ...assistant, ordinal: 2 };
  const reasoning = {
    ...assistant,
    id: TurnItemId.make("reasoning"),
    type: "reasoning" as const,
    ordinal: 1,
  };
  const initial = mergeOlderHistoryIntoProjection(withItem(message), [
    withItem(reasoning).visibleTurnItems[0]!,
  ]);
  const updates = [
    { ...message, text: "Hello", updatedAt: later },
    { ...reasoning, text: "Thinking", updatedAt: later },
    { ...reasoning, text: "Done", status: "completed" as const, streaming: false },
    { ...message, text: "Hello there", updatedAt: later },
    { ...message, text: "Hello there", ordinal: 0 },
    { ...message, text: "More text", ordinal: 0 },
    { ...message, text: "More text", ordinal: 2 },
    { ...message, text: "More text", runId: RunId.make("another-run") },
  ];
  const projections = [initial];
  const withoutHints = (projection: OrchestrationV2ThreadProjection) => ({
    ...projection,
    turnItems: projection.turnItems.slice(),
    visibleTurnItems: projection.visibleTurnItems.slice(),
  });
  const consecutive: boolean[] = [];
  for (const item of updates) {
    const previous = projections.at(-1)!;
    const next = replaceItem(previous, item);
    consecutive.push(sameThreadStructure(previous, next));
    // All earlier snapshots include readers that skip one or several updates in a batch.
    for (const before of projections) {
      expect(sameThreadStructure(before, next)).toBe(
        sameThreadStructure(withoutHints(before), withoutHints(next)),
      );
    }
    projections.push(next);
  }

  // A resumed snapshot can reuse item ids while changing a different row.
  const snapshot = withoutHints(projections[1]!);
  const resumed = replaceItem(snapshot, { ...reasoning, title: "Restored reasoning" });
  const sibling = replaceItem(initial, { ...message, text: "Another stream" });
  const reconnected = replaceItem(resumed, { ...message, text: "Resumed stream" });
  for (const before of [initial, sibling, projections[1]!, resumed]) {
    expect(sameThreadStructure(before, reconnected)).toBe(
      sameThreadStructure(withoutHints(before), withoutHints(reconnected)),
    );
  }
  expect(sameThreadStructure(sibling, reconnected)).toBe(false);
  expect(sameThreadStructure(resumed, reconnected)).toBe(true);

  expect(consecutive).toEqual([true, true, false, true, false, true, false, false]);
  expect(sameThreadStructure(initial, projections[4]!)).toBe(false);
  expect(projections[5]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [assistant.id, 0],
    [reasoning.id, 1],
  ]);
  expect(projections[7]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [reasoning.id, 0],
    [assistant.id, 1],
  ]);
});

describe("deriveWorkspaceMutationId", () => {
  const item = (id: string, type: string, status: string) =>
    ({
      item: { id: TurnItemId.make(id), type, status },
    }) as unknown as ThreadStructureVisibleTurnItem;

  it("keys on the latest finished command or file change and the latest checkpoint", () => {
    expect(
      deriveWorkspaceMutationId(
        [
          item("edit", "file_change", "completed"),
          item("reply", "assistant_message", "completed"),
          item("command", "command_execution", "running"),
        ],
        "2026-01-01T00:00:00.000Z",
      ),
    ).toBe(JSON.stringify(["edit", "2026-01-01T00:00:00.000Z"]));
    expect(
      deriveWorkspaceMutationId(
        [item("edit", "file_change", "completed"), item("mcp", "dynamic_tool", "completed")],
        null,
      ),
    ).toBe(JSON.stringify(["mcp", null]));
  });

  it("is null before anything could have touched the workspace", () => {
    expect(deriveWorkspaceMutationId([item("reply", "assistant_message", "completed")], null)).toBe(
      null,
    );
  });
});

describe("retained todo_list projection", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const runId = RunId.make("run-long");
  const nodeId = NodeId.make("node-long");
  const planId = PlanId.make("plan-long");

  const makeRun = (
    id: RunId,
    ordinal: number,
    status: OrchestrationV2Run["status"],
  ): OrchestrationV2Run => ({
    id,
    threadId: v2ThreadId,
    ordinal,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: v2Now,
    startedAt: v2Now,
    completedAt: status === "completed" ? later : null,
    checkpointId: null,
    contextHandoffId: null,
  });

  const makeWorkItem = (
    id: string,
    targetRunId: RunId,
    ordinal: number,
  ): OrchestrationV2TurnItem => ({
    id: TurnItemId.make(id),
    threadId: v2ThreadId,
    runId: targetRunId,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
    type: "reasoning",
    text: "checked",
    streaming: false,
  });

  it("retains a truncated active todo_list, follows plan.updated, and deduplicates once history loads", () => {
    const workItem = makeWorkItem("work-76", runId, 76);
    const streamingReply: OrchestrationV2TurnItem = {
      ...assistant,
      runId,
      ordinal: 77,
    };
    const initialPlan = {
      id: planId,
      threadId: v2ThreadId,
      runId,
      nodeId,
      kind: "todo_list" as const,
      status: "active" as const,
      steps: [
        { id: "s1", text: "Inspect logs", status: "completed" as const },
        { id: "s2", text: "Apply fix", status: "running" as const },
      ],
    };
    const initial: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [makeRun(runId, 1, "running")],
      plans: [initialPlan],
      turnItems: [workItem, streamingReply],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: workItem.id,
          item: workItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: streamingReply.id,
          item: streamingReply,
        },
      ],
    };

    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    const visibleAtom = details.visibleTurnItemsAtom(ref);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const quietAtom = details.quietVisibleTurnItemsAtom(ref);
    const unmountVisible = registry.mount(visibleAtom);
    const unmountTimeline = registry.mount(timelineAtom);
    const unmountQuiet = registry.mount(quietAtom);

    const firstVisible = registry.get(visibleAtom);
    const firstTimeline = registry.get(timelineAtom);
    expect(firstVisible.map((row) => [row.position, row.item.type])).toEqual([
      [0, "todo_list"],
      [1, "reasoning"],
      [2, "assistant_message"],
    ]);
    expect(registry.get(quietAtom).map((row) => row.item.type)).toEqual([
      "todo_list",
      "reasoning",
      "assistant_message",
    ]);
    const retainedId = firstVisible[0]!.item.id;

    // Streamed assistant text must not churn timelineVisibleTurnItemsAtom.
    const streamed = replaceItem(initial, {
      ...streamingReply,
      text: "Hello world",
      updatedAt: later,
    });
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(streamed) }),
    );
    expect(registry.get(timelineAtom)).toBe(firstTimeline);

    // Live plan.updated updates the retained card in place with the same item id.
    const updatedProjection = applyOrchestrationV2ProjectionEvent(streamed, {
      id: EventId.make("evt-plan-2"),
      threadId: v2ThreadId,
      occurredAt: later,
      type: "plan.updated",
      payload: {
        ...initialPlan,
        steps: [
          { id: "s1", text: "Inspect logs", status: "completed" },
          { id: "s2", text: "Apply fix", status: "completed" },
        ],
      },
    })!;
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some(updatedProjection),
      }),
    );
    const afterPlanUpdate = registry.get(visibleAtom);
    expect(afterPlanUpdate[0]!.item.id).toBe(retainedId);
    expect(afterPlanUpdate[0]!.item.type === "todo_list" && afterPlanUpdate[0]!.item.steps).toEqual(
      [
        { id: "s1", text: "Inspect logs", status: "completed" },
        { id: "s2", text: "Apply fix", status: "completed" },
      ],
    );

    // Loading the real todo_list row from older history removes the synthetic row without duplicates.
    const realTodo: OrchestrationV2TurnItem = {
      id: TurnItemId.make("real-todo-item"),
      threadId: v2ThreadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      startedAt: v2Now,
      completedAt: later,
      updatedAt: later,
      type: "todo_list",
      planId,
      steps: [
        { id: "s1", text: "Inspect logs", status: "completed" },
        { id: "s2", text: "Apply fix", status: "completed" },
      ],
    };
    const merged = mergeOlderHistoryIntoProjection(updatedProjection, [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: realTodo.id,
        item: realTodo,
      },
    ]);
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(merged) }),
    );
    const afterMerge = registry.get(visibleAtom);
    expect(
      afterMerge.filter((row) => row.item.type === "todo_list").map((row) => row.item.id),
    ).toEqual([realTodo.id]);

    unmountVisible();
    unmountTimeline();
    unmountQuiet();
    registry.dispose();
  });

  it("retains a completed run's todo_list only when that run still appears in visibleTurnItems", () => {
    const olderRunId = RunId.make("run-old");
    const recentRunId = RunId.make("run-recent");
    const recentWork = makeWorkItem("work-recent", recentRunId, 20);
    const olderPlan = {
      id: PlanId.make("plan-old"),
      threadId: v2ThreadId,
      runId: olderRunId,
      nodeId,
      kind: "todo_list" as const,
      status: "completed" as const,
      steps: [{ id: "old-1", text: "Old step", status: "completed" as const }],
    };
    const projectionWithoutOldRun: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [makeRun(olderRunId, 1, "completed"), makeRun(recentRunId, 2, "completed")],
      plans: [olderPlan],
      turnItems: [recentWork],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: recentWork.id,
          item: recentWork,
        },
      ],
    };

    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some(projectionWithoutOldRun),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    const visibleAtom = details.visibleTurnItemsAtom(ref);
    const unmount = registry.mount(visibleAtom);

    expect(registry.get(visibleAtom).map((row) => row.item.type)).toEqual(["reasoning"]);

    const projectionWithCompletedRecentPlan: OrchestrationV2ThreadProjection = {
      ...projectionWithoutOldRun,
      plans: [
        olderPlan,
        {
          id: PlanId.make("plan-recent"),
          threadId: v2ThreadId,
          runId: recentRunId,
          nodeId,
          kind: "todo_list",
          status: "completed",
          steps: [{ id: "r1", text: "Recent step", status: "completed" }],
        },
      ],
    };
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some(projectionWithCompletedRecentPlan),
      }),
    );
    expect(registry.get(visibleAtom).map((row) => row.item.type)).toEqual([
      "todo_list",
      "reasoning",
    ]);

    // A newer completed plan whose run has no visible rows must not shadow a visible run's plan.
    const invisibleNewerRunId = RunId.make("run-rolled-back");
    const projectionWithInvisibleNewerPlan: OrchestrationV2ThreadProjection = {
      ...projectionWithCompletedRecentPlan,
      runs: [
        ...projectionWithCompletedRecentPlan.runs,
        makeRun(invisibleNewerRunId, 3, "completed"),
      ],
      plans: [
        ...projectionWithCompletedRecentPlan.plans,
        {
          id: PlanId.make("plan-rolled-back"),
          threadId: v2ThreadId,
          runId: invisibleNewerRunId,
          nodeId,
          kind: "todo_list",
          status: "completed",
          steps: [{ id: "rb-1", text: "Rolled back step", status: "completed" }],
        },
      ],
    };
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some(projectionWithInvisibleNewerPlan),
      }),
    );
    const afterInvisibleNewer = registry.get(visibleAtom);
    expect(afterInvisibleNewer.map((row) => row.item.type)).toEqual(["todo_list", "reasoning"]);
    expect(
      afterInvisibleNewer[0]!.item.type === "todo_list" && afterInvisibleNewer[0]!.item.planId,
    ).toBe(PlanId.make("plan-recent"));

    unmount();
    registry.dispose();
  });
});
