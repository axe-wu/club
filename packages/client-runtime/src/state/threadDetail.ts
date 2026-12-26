import {
  type OrchestrationV2ConversationMessage,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { sameDataIgnoring } from "./sameData.ts";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  type ThreadQueueWorkflowState,
} from "./threadWorkflows.ts";
import { deriveThreadTurnSubagents, type ThreadTurnSubagents } from "./threadSubagents.ts";
import {
  deriveUsageLimitNoticeRows,
  presentRunStop,
  withoutUsageLimitNoticeRows,
  type RunStopPresentation,
  type UsageLimitNoticeRows,
} from "./threadExecution.ts";
import {
  deriveThreadCheckpointSummaries,
  type ThreadCheckpointSummary,
} from "./threadCheckpoints.ts";
import type {
  EnvironmentThread,
  EnvironmentThreadStructure,
  ThreadStructure,
  ThreadStructureThread,
  ThreadStructureTurnItem,
  ThreadStructureVisibleTurnItem,
} from "./models.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import {
  createQuestionHistoryProjector,
  derivePendingThreadRequests,
  type PendingThreadRequests,
} from "./threadRequests.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import { getProjectionArrayReplacementIndex } from "./orchestrationV2Projection.ts";

const EMPTY_VISIBLE_TURN_ITEMS: OrchestrationV2ThreadProjection["visibleTurnItems"] = Object.freeze(
  [],
);
const EMPTY_THREAD_STRUCTURE_TURN_ITEMS: ReadonlyArray<ThreadStructureVisibleTurnItem> =
  Object.freeze([]);
const EMPTY_CHECKPOINT_SUMMARIES: ReadonlyArray<ThreadCheckpointSummary> = Object.freeze([]);

/**
 * Changes when the agent may have changed the workspace, so file views and host images refresh.
 * File tools are explicit; commands, MCP or dynamic tools and subagents are included because
 * they can mutate the workspace without reporting the paths they touched.
 */
export function deriveWorkspaceMutationId(
  visibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  latestCheckpointCompletedAt: string | null,
) {
  let itemId: string | null = null;
  for (let index = visibleTurnItems.length - 1; index >= 0; index -= 1) {
    const item = visibleTurnItems[index]?.item;
    if (!item) continue;
    if (
      item.type !== "command_execution" &&
      item.type !== "file_change" &&
      item.type !== "dynamic_tool" &&
      item.type !== "subagent"
    ) {
      continue;
    }
    if (item.status === "pending" || item.status === "running" || item.status === "waiting") {
      continue;
    }
    itemId = item.id;
    break;
  }
  return itemId === null && latestCheckpointCompletedAt === null
    ? null
    : JSON.stringify([itemId, latestCheckpointCompletedAt]);
}

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type VisibleTurnItem = OrchestrationV2ThreadProjection["visibleTurnItems"][number];
type AppThread = OrchestrationV2ThreadProjection["thread"];
type TodoListPlan = Extract<
  OrchestrationV2ThreadProjection["plans"][number],
  { readonly kind: "todo_list" }
>;
type TodoListTurnItem = Extract<TurnItem, { readonly type: "todo_list" }>;
type RetainedTodoProjection = {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "createdAt">;
  readonly runs: OrchestrationV2ThreadProjection["runs"];
  readonly nodes: OrchestrationV2ThreadProjection["nodes"];
  readonly plans: OrchestrationV2ThreadProjection["plans"];
};

function isActiveRunStatus(status: OrchestrationV2ThreadProjection["runs"][number]["status"]) {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

function selectRetainedTodoPlan<Row extends ThreadStructureVisibleTurnItem>(
  rows: ReadonlyArray<Row>,
  projection: RetainedTodoProjection,
): TodoListPlan | null {
  let activePlan: TodoListPlan | null = null;
  let activeOrdinal = -1;
  let latestVisiblePlan: TodoListPlan | null = null;
  let latestVisibleOrdinal = -1;
  let visibleRunIds: Set<string> | null = null;

  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded") continue;
    if (plan.runId === null || plan.steps.length === 0) continue;
    const run = projection.runs.find((candidate) => candidate.id === plan.runId);
    const ordinal = run?.ordinal ?? -1;
    if (run !== undefined && isActiveRunStatus(run.status)) {
      if (activePlan === null || ordinal >= activeOrdinal) {
        activePlan = plan;
        activeOrdinal = ordinal;
      }
      continue;
    }
    if (visibleRunIds === null) {
      visibleRunIds = new Set<string>();
      for (const row of rows) {
        if (row.item.runId !== null) visibleRunIds.add(row.item.runId);
      }
    }
    if (
      visibleRunIds.has(plan.runId) &&
      (latestVisiblePlan === null || ordinal >= latestVisibleOrdinal)
    ) {
      latestVisiblePlan = plan;
      latestVisibleOrdinal = ordinal;
    }
  }

  return activePlan ?? latestVisiblePlan;
}

// Long runs truncate their original todo_list turn item out of bounded visibleTurnItems, while
// plans still carry the latest steps; project it back in-memory without mutating paging cursors.
function createRetainedTodoListProjector<Row extends ThreadStructureVisibleTurnItem>() {
  let previousRows: ReadonlyArray<Row> | null = null;
  let previousPlan: TodoListPlan | null = null;
  let previousInsertIndex = -1;
  let previousRetainedRow: VisibleTurnItem | null = null;
  let previousResult: ReadonlyArray<Row> = [];

  return (rows: ReadonlyArray<Row>, projection: RetainedTodoProjection): ReadonlyArray<Row> => {
    const plan = selectRetainedTodoPlan(rows, projection);
    if (
      plan === null ||
      rows.some((row) => row.item.type === "todo_list" && row.item.planId === plan.id)
    ) {
      previousRows = rows;
      previousPlan = null;
      previousInsertIndex = -1;
      previousRetainedRow = null;
      previousResult = rows;
      return rows;
    }

    let insertIndex = rows.findIndex((row) => row.item.runId === plan.runId);
    if (insertIndex < 0) {
      insertIndex = rows.length;
    } else {
      while (
        insertIndex < rows.length &&
        rows[insertIndex]!.item.runId === plan.runId &&
        rows[insertIndex]!.item.type === "user_message"
      ) {
        insertIndex += 1;
      }
    }

    if (rows === previousRows && plan === previousPlan && insertIndex === previousInsertIndex) {
      return previousResult;
    }

    let retainedRow = previousRetainedRow;
    if (retainedRow === null || plan !== previousPlan || insertIndex !== previousInsertIndex) {
      const run = projection.runs.find((candidate) => candidate.id === plan.runId);
      const node = projection.nodes.find((candidate) => candidate.id === plan.nodeId);
      const startedAt =
        node?.startedAt ?? run?.startedAt ?? run?.requestedAt ?? projection.thread.createdAt;
      const completedAt =
        plan.status === "completed" ? (node?.completedAt ?? run?.completedAt ?? startedAt) : null;
      const itemId = TurnItemId.make(`retained-todo:${plan.id}`);
      const item: TodoListTurnItem = {
        id: itemId,
        threadId: plan.threadId,
        runId: plan.runId,
        nodeId: plan.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: plan.status === "completed" ? "completed" : "running",
        title: null,
        startedAt,
        completedAt,
        updatedAt: completedAt ?? startedAt,
        type: "todo_list",
        planId: plan.id,
        steps: plan.steps,
        ...(plan.explanation !== undefined ? { explanation: plan.explanation } : {}),
      };
      retainedRow = {
        position: insertIndex,
        visibility: "local",
        sourceThreadId: projection.thread.id,
        sourceItemId: itemId,
        item,
      };
    }

    const next: Row[] = new Array(rows.length + 1);
    for (let index = 0; index < insertIndex; index += 1) {
      next[index] = rows[index]!;
    }
    next[insertIndex] = retainedRow as Row;
    for (let index = insertIndex; index < rows.length; index += 1) {
      const row = rows[index]!;
      const position = index + 1;
      const prev = previousResult[position];
      next[position] =
        prev !== undefined &&
        prev.position === position &&
        prev.visibility === row.visibility &&
        prev.sourceThreadId === row.sourceThreadId &&
        prev.sourceItemId === row.sourceItemId &&
        prev.item === row.item
          ? prev
          : ({ ...row, position } as Row);
    }

    previousRows = rows;
    previousPlan = plan;
    previousInsertIndex = insertIndex;
    previousRetainedRow = retainedRow;
    previousResult = next;
    return next;
  };
}

// Items are stripped once each: unchanged items keep their identity across
// structure changes, which the incremental timeline relies on.
const structureTurnItems = new WeakMap<TurnItem, ThreadStructureTurnItem>();
const structureVisibleTurnItems = new WeakMap<VisibleTurnItem, ThreadStructureVisibleTurnItem>();

// Queued text, attachments and attribution all come from the message, so its identity covers them.
function queueWorkflowStatesEqual(
  left: ThreadQueueWorkflowState,
  right: ThreadQueueWorkflowState,
): boolean {
  return (
    left.activeRun === right.activeRun &&
    left.isHeld === right.isHeld &&
    left.canSendNow === right.canSendNow &&
    left.canPromoteToSteer === right.canPromoteToSteer &&
    left.promoteSkipsCompaction === right.promoteSkipsCompaction &&
    left.queuedRuns.length === right.queuedRuns.length &&
    left.queuedRuns.every(
      (queued, index) =>
        queued.run === right.queuedRuns[index]!.run &&
        queued.message === right.queuedRuns[index]!.message,
    )
  );
}

function toThreadStructureTurnItem(item: TurnItem): ThreadStructureTurnItem {
  if (item.type !== "assistant_message" && item.type !== "reasoning") return item;
  let structure = structureTurnItems.get(item);
  if (structure === undefined) {
    const { text: _text, updatedAt: _updatedAt, ...rest } = item;
    structure = rest;
    structureTurnItems.set(item, structure);
  }
  return structure;
}

function toThreadStructureVisibleTurnItem(
  visibleItem: VisibleTurnItem,
): ThreadStructureVisibleTurnItem {
  const item = toThreadStructureTurnItem(visibleItem.item);
  if (item === visibleItem.item) return visibleItem;
  let structure = structureVisibleTurnItems.get(visibleItem);
  if (structure === undefined) {
    structure = { ...visibleItem, item };
    structureVisibleTurnItems.set(visibleItem, structure);
  }
  return structure;
}

/** Whether the structure kept every field of this row: true for all but streamed items. */
export function isCompleteTurnItemRow(row: ThreadStructureVisibleTurnItem): row is VisibleTurnItem {
  return row.item.type !== "assistant_message" && row.item.type !== "reasoning";
}

// The open thread is marked visited several times while a reply streams. Visit
// state is read from the shell, or from lastVisitedAtAtom while the thread is
// not in the shell index yet, so a mark is not structure. Showing the thread
// also records an open, which only ranks search and is read from the shell.
function toThreadStructureThread(thread: AppThread): ThreadStructureThread {
  const {
    updatedAt: _updatedAt,
    lastVisitedAt: _lastVisitedAt,
    opens: _opens,
    ...structure
  } = thread;
  return structure;
}

function toThreadStructure(projection: OrchestrationV2ThreadProjection): ThreadStructure {
  const { updatedAt: _updatedAt, ...structure } = projection;
  return {
    ...structure,
    thread: toThreadStructureThread(projection.thread),
    turnItems: projection.turnItems.map(toThreadStructureTurnItem),
    visibleTurnItems: projection.visibleTurnItems.map(toThreadStructureVisibleTurnItem),
  };
}

const STREAMED_TEXT_IGNORED_KEYS: ReadonlySet<string> = new Set(["text", "updatedAt"]);
const THREAD_STRUCTURE_IGNORED_KEYS: ReadonlySet<string> = new Set([
  "updatedAt",
  "lastVisitedAt",
  "opens",
]);

function isBlankText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (code < 128 || !/\s/.test(text[index]!)) return false;
  }
  return true;
}

function sameTurnItemStructure(previous: TurnItem, next: TurnItem): boolean {
  if (previous === next) return true;
  if (
    previous.id !== next.id ||
    previous.type !== next.type ||
    (previous.type !== "assistant_message" && previous.type !== "reasoning")
  ) {
    return false;
  }
  return sameDataIgnoring(previous, next, STREAMED_TEXT_IGNORED_KEYS);
}

// A streaming reply's text also lands on its message; readers of that text read the live thread.
function sameMessageStructure(
  previous: OrchestrationV2ConversationMessage,
  next: OrchestrationV2ConversationMessage,
): boolean {
  if (previous === next) return true;
  if (!previous.streaming || !next.streaming || previous.id !== next.id) return false;
  return sameDataIgnoring(previous, next, STREAMED_TEXT_IGNORED_KEYS);
}

function sameProjectionArray<T>(
  previous: ReadonlyArray<T>,
  next: ReadonlyArray<T>,
  same: (previous: T, next: T) => boolean,
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  const replacedIndex = getProjectionArrayReplacementIndex(previous, next);
  if (replacedIndex !== undefined) return same(previous[replacedIndex]!, next[replacedIndex]!);
  for (let index = 0; index < previous.length; index += 1) {
    if (!same(previous[index]!, next[index]!)) return false;
  }
  return true;
}

function sameVisibleTurnItemStructure(before: VisibleTurnItem, after: VisibleTurnItem): boolean {
  return (
    before === after ||
    (before.position === after.position &&
      before.visibility === after.visibility &&
      before.sourceThreadId === after.sourceThreadId &&
      before.sourceItemId === after.sourceItemId &&
      sameTurnItemStructure(before.item, after.item))
  );
}

function isStreamingAssistantMessage(
  visibleItem: VisibleTurnItem,
): visibleItem is VisibleTurnItem & {
  readonly item: Extract<VisibleTurnItem["item"], { readonly type: "assistant_message" }>;
} {
  return visibleItem.item.type === "assistant_message" && visibleItem.item.streaming;
}

/** Whether `next` only streams more text into assistant messages that were already streaming. */
function sameApartFromStreamedAssistantText(
  previous: OrchestrationV2ThreadProjection["visibleTurnItems"],
  next: OrchestrationV2ThreadProjection["visibleTurnItems"],
): boolean {
  return sameProjectionArray(
    previous,
    next,
    (before, after) =>
      before === after ||
      (isStreamingAssistantMessage(before) &&
        isStreamingAssistantMessage(after) &&
        // 空白流式消息在时间线里会被 isEmptyMessage 过滤；首次出现可见正文时必须放行更新，
        // 否则整条流式回复会一直隐身直到 streaming 结束。
        isBlankText(before.item.text) === isBlankText(after.item.text) &&
        sameVisibleTurnItemStructure(before, after)),
  );
}

/**
 * Whether `previous` and `next` have the same ThreadStructure: they differ
 * only by text streamed into existing assistant and reasoning items, by a
 * visit mark or by a recorded open. The same items exist, with the same
 * status, and every other field is unchanged.
 */
export function sameThreadStructure(
  previous: OrchestrationV2ThreadProjection,
  next: OrchestrationV2ThreadProjection,
): boolean {
  if (previous === next) return true;
  for (const key in next) {
    if (
      key === "thread" ||
      key === "messages" ||
      key === "turnItems" ||
      key === "visibleTurnItems" ||
      key === "updatedAt"
    ) {
      continue;
    }
    if (
      previous[key as keyof OrchestrationV2ThreadProjection] !==
      next[key as keyof OrchestrationV2ThreadProjection]
    ) {
      return false;
    }
  }
  if (
    previous.thread !== next.thread &&
    !sameDataIgnoring(previous.thread, next.thread, THREAD_STRUCTURE_IGNORED_KEYS)
  ) {
    return false;
  }
  return (
    sameProjectionArray(previous.messages, next.messages, sameMessageStructure) &&
    sameProjectionArray(previous.turnItems, next.turnItems, sameTurnItemStructure) &&
    sameProjectionArray(
      previous.visibleTurnItems,
      next.visibleTurnItems,
      sameVisibleTurnItemStructure,
    )
  );
}

export function createEnvironmentThreadDetailAtoms<E>(
  threadStateAtom: (
    environmentId: ScopedThreadRef["environmentId"],
    threadId: ScopedThreadRef["threadId"],
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>,
) {
  const threadStateValueAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      AsyncResult.getOrElse(
        get(threadStateAtom(ref.environmentId, ref.threadId)),
        () => EMPTY_ENVIRONMENT_THREAD_STATE,
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state-value:${key}`));
  });

  const threadAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previousProjection: OrchestrationV2ThreadProjection | null = null;
    let previousValue: EnvironmentThread | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === previousProjection) return previousValue;
      previousProjection = projection;
      previousValue = projection === null ? null : { environmentId: ref.environmentId, projection };
      return previousValue;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread:${key}`));
  });

  // Streamed assistant and reasoning text replaces an item several times a
  // second. Readers of the thread's structure (runs, requests, which items
  // exist and their status) keep the previous value through those updates.
  const quietThreadAtomFamily = Atom.family((key: string) => {
    let previousProjection: OrchestrationV2ThreadProjection | null = null;
    let previous: EnvironmentThreadStructure | null = null;
    return Atom.make((get) => {
      const next = get(threadAtomFamily(key));
      if (next === null) {
        previousProjection = null;
        previous = null;
      } else if (
        previousProjection === null ||
        !sameThreadStructure(previousProjection, next.projection)
      ) {
        previous = {
          environmentId: next.environmentId,
          projection: toThreadStructure(next.projection),
        };
      }
      // Comparing the latest projection lets consecutive replacements bypass history scans.
      previousProjection = next?.projection ?? null;
      return previous;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-quiet-thread:${key}`));
  });

  // Read from the structure so streamed text does not rescan runs and turn items.
  const usageLimitNoticeRowsAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadStructure | null = null;
    let value: UsageLimitNoticeRows | null = null;
    return Atom.make((get) => {
      const thread = get(quietThreadAtomFamily(key));
      if (thread !== previous) {
        previous = thread;
        value = thread === null ? null : deriveUsageLimitNoticeRows(thread.projection);
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-usage-limit-notice:${key}`));
  });

  // Presentation only: the projection keeps every row for other readers.
  const visibleTurnItemsAtomFamily = Atom.family((key: string) => {
    const projectQuestionHistory = createQuestionHistoryProjector();
    const projectRetainedTodoList = createRetainedTodoListProjector<VisibleTurnItem>();
    let previousRows: OrchestrationV2ThreadProjection["visibleTurnItems"] | null = null;
    let previousNotice: UsageLimitNoticeRows | null = null;
    let previous = EMPTY_VISIBLE_TURN_ITEMS;
    return Atom.make((get): OrchestrationV2ThreadProjection["visibleTurnItems"] => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) return EMPTY_VISIBLE_TURN_ITEMS;
      const rows = projectRetainedTodoList(projectQuestionHistory(projection), projection);
      const notice = get(usageLimitNoticeRowsAtomFamily(key));
      if (rows !== previousRows || notice !== previousNotice) {
        previousRows = rows;
        previousNotice = notice;
        previous = withoutUsageLimitNoticeRows(rows, notice);
      }
      return previous;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-visible-turn-items:${key}`));
  });

  const quietVisibleTurnItemsAtomFamily = Atom.family((key: string) => {
    const projectQuestionHistory = createQuestionHistoryProjector<ThreadStructureVisibleTurnItem>();
    const projectRetainedTodoList =
      createRetainedTodoListProjector<ThreadStructureVisibleTurnItem>();
    return Atom.make((get) => {
      const thread = get(quietThreadAtomFamily(key));
      return thread === null
        ? EMPTY_THREAD_STRUCTURE_TURN_ITEMS
        : projectRetainedTodoList(projectQuestionHistory(thread.projection), thread.projection);
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-quiet-thread-visible-turn-items:${key}`),
    );
  });

  // Holds while only streamed assistant text moves, so the timeline re-renders on structure;
  // each streaming message reads its text through assistantMessageTextAtom.
  const timelineVisibleTurnItemsAtomFamily = Atom.family((key: string) => {
    let previous = EMPTY_VISIBLE_TURN_ITEMS;
    return Atom.make((get) => {
      const next = get(visibleTurnItemsAtomFamily(key));
      if (!sameApartFromStreamedAssistantText(previous, next)) previous = next;
      return previous;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-timeline-visible-turn-items:${key}`),
    );
  });

  const assistantMessageTextAtomFamily = Atom.family((key: string) => {
    const separator = key.lastIndexOf("\u0000");
    const thread = key.slice(0, separator);
    const itemId = key.slice(separator + 1);
    return Atom.make((get) => {
      const item = get(visibleTurnItemsAtomFamily(thread)).find(
        (visibleItem) => visibleItem.item.id === itemId,
      )?.item;
      return item?.type === "assistant_message" ? item.text : null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-assistant-message-text:${key}`));
  });

  const queueWorkflowAtomFamily = Atom.family((key: string) => {
    let previous: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "providerThreads" | "providerSessions" | "providerTurns"
    > | null = null;
    let value: ThreadQueueWorkflowState | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        value = null;
      } else if (
        previous === null ||
        projection.thread !== previous.thread ||
        projection.runs !== previous.runs ||
        projection.messages !== previous.messages ||
        projection.providerThreads !== previous.providerThreads ||
        projection.providerSessions !== previous.providerSessions ||
        projection.providerTurns !== previous.providerTurns
      ) {
        const next = deriveThreadQueueWorkflowState(projection);
        if (value === null || !queueWorkflowStatesEqual(value, next)) value = next;
        const { thread, runs, messages, providerThreads, providerSessions, providerTurns } =
          projection;
        previous = { thread, runs, messages, providerThreads, providerSessions, providerTurns };
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue:${key}`));
  });
  const runStopAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems"> | null = null;
    let stop: RunStopPresentation | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        stop = null;
      } else if (
        projection.runs !== previous?.runs ||
        projection.turnItems !== previous?.turnItems
      ) {
        const { runs, turnItems } = projection;
        previous = { runs, turnItems };
        const next = presentRunStop(previous);
        if (
          next?.state !== stop?.state ||
          next?.runId !== stop?.runId ||
          next?.requestedAt !== stop?.requestedAt ||
          next?.background !== stop?.background
        )
          stop = next;
      }
      return stop;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-run-stop:${key}`));
  });
  const queuedCountAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null = null;
    let count = 0;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        count = 0;
      } else if (projection.runs !== previous?.runs || projection.messages !== previous?.messages) {
        const { runs, messages } = projection;
        previous = { runs, messages };
        count = getUserQueuedThreadRuns(previous).length;
      }
      return count;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-queue-count:${key}`));
  });

  const turnSubagentsAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null = null;
    let value: ThreadTurnSubagents | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        value = null;
      } else if (
        projection.runs !== previous?.runs ||
        projection.subagents !== previous?.subagents
      ) {
        const { runs, subagents } = projection;
        previous = { runs, subagents };
        value = deriveThreadTurnSubagents(previous);
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-turn-subagents:${key}`));
  });

  const checkpointSummariesAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "messages"> | null = null;
    let value = EMPTY_CHECKPOINT_SUMMARIES;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        value = EMPTY_CHECKPOINT_SUMMARIES;
      } else if (
        projection.checkpoints !== previous?.checkpoints ||
        projection.messages !== previous?.messages
      ) {
        const { checkpoints, messages } = projection;
        const next = deriveThreadCheckpointSummaries({ checkpoints, messages });
        // The same checkpoints give the same summaries; messages only pick each assistant message.
        if (
          checkpoints !== previous?.checkpoints ||
          next.some(
            (summary, index) => summary.assistantMessageId !== value[index]?.assistantMessageId,
          )
        )
          value = next;
        previous = { checkpoints, messages };
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-checkpoint-summaries:${key}`));
  });

  const lastVisitedAtAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) =>
        Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.thread.lastVisitedAt ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-last-visited:${key}`)),
  );
  const updatedAtAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) => Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.updatedAt ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-updated-at:${key}`)),
  );
  const worktreePathAtomFamily = Atom.family((key: string) =>
    Atom.make(
      (get) =>
        Option.getOrNull(get(threadStateValueAtomFamily(key)).data)?.thread.worktreePath ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-worktree:${key}`)),
  );
  const pendingRequestsAtomFamily = Atom.family((key: string) => {
    let previous: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> | null =
      null;
    let value: PendingThreadRequests | null = null;
    return Atom.make((get) => {
      const projection = Option.getOrNull(get(threadStateValueAtomFamily(key)).data);
      if (projection === null) {
        previous = null;
        value = null;
        return value;
      }
      const runtimeRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const ids = new Set(runtimeRequests.map((request) => request.id));
      const relevantIndices = new Set<number>();
      if (ids.size > 0) {
        for (let index = 0; index < projection.turnItems.length; index += 1) {
          const item = projection.turnItems[index]!;
          if (
            (item.type !== "approval_request" && item.type !== "user_input_request") ||
            !ids.has(item.requestId)
          ) {
            continue;
          }
          relevantIndices.add(index);
          if (item.type === "approval_request") {
            for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
              const candidate = projection.turnItems[cursor]!;
              if (candidate.runId !== item.runId || candidate.type === "user_message") break;
              if (candidate.type === "assistant_message" && candidate.text.trim()) {
                relevantIndices.add(cursor);
                break;
              }
            }
          }
        }
      }
      const turnItems =
        relevantIndices.size === 0
          ? []
          : projection.turnItems.filter((_item, index) => relevantIndices.has(index));
      if (
        previous === null ||
        !arrayElementsEqual(previous.runtimeRequests, runtimeRequests) ||
        !arrayElementsEqual(previous.turnItems, turnItems)
      ) {
        previous = { runtimeRequests, turnItems };
        value = derivePendingThreadRequests(previous);
      }
      return value;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-pending-requests:${key}`));
  });

  const statusAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).status).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-status:${key}`),
    ),
  );
  const sequenceAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).sequence).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-sequence:${key}`),
    ),
  );
  const errorAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => Option.getOrNull(get(threadStateValueAtomFamily(key)).error)).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-error:${key}`),
    ),
  );
  const historyAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => get(threadStateValueAtomFamily(key)).history).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-history:${key}`),
    ),
  );

  const workspaceMutationIdAtomFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      deriveWorkspaceMutationId(
        get(quietVisibleTurnItemsAtomFamily(key)),
        get(checkpointSummariesAtomFamily(key)).at(-1)?.completedAt ?? null,
      ),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-workspace-mutation-id:${key}`)),
  );

  return {
    worktreePathAtom: (ref: ScopedThreadRef) => worktreePathAtomFamily(threadKey(ref)),
    workspaceMutationIdAtom: (ref: ScopedThreadRef) =>
      workspaceMutationIdAtomFamily(threadKey(ref)),
    updatedAtAtom: (ref: ScopedThreadRef) => updatedAtAtomFamily(threadKey(ref)),
    lastVisitedAtAtom: (ref: ScopedThreadRef) => lastVisitedAtAtomFamily(threadKey(ref)),
    pendingRequestsAtom: (ref: ScopedThreadRef) => pendingRequestsAtomFamily(threadKey(ref)),
    queueWorkflowAtom: (ref: ScopedThreadRef) => queueWorkflowAtomFamily(threadKey(ref)),
    queuedCountAtom: (ref: ScopedThreadRef) => queuedCountAtomFamily(threadKey(ref)),
    runStopAtom: (ref: ScopedThreadRef) => runStopAtomFamily(threadKey(ref)),
    turnSubagentsAtom: (ref: ScopedThreadRef) => turnSubagentsAtomFamily(threadKey(ref)),
    checkpointSummariesAtom: (ref: ScopedThreadRef) =>
      checkpointSummariesAtomFamily(threadKey(ref)),
    stateAtom: (ref: ScopedThreadRef) => threadStateValueAtomFamily(threadKey(ref)),
    threadAtom: (ref: ScopedThreadRef) => threadAtomFamily(threadKey(ref)),
    quietThreadAtom: (ref: ScopedThreadRef) => quietThreadAtomFamily(threadKey(ref)),
    visibleTurnItemsAtom: (ref: ScopedThreadRef) => visibleTurnItemsAtomFamily(threadKey(ref)),
    quietVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      quietVisibleTurnItemsAtomFamily(threadKey(ref)),
    timelineVisibleTurnItemsAtom: (ref: ScopedThreadRef) =>
      timelineVisibleTurnItemsAtomFamily(threadKey(ref)),
    assistantMessageTextAtom: (ref: ScopedThreadRef, itemId: string) =>
      assistantMessageTextAtomFamily(`${threadKey(ref)}\u0000${itemId}`),
    statusAtom: (ref: ScopedThreadRef) => statusAtomFamily(threadKey(ref)),
    sequenceAtom: (ref: ScopedThreadRef) => sequenceAtomFamily(threadKey(ref)),
    errorAtom: (ref: ScopedThreadRef) => errorAtomFamily(threadKey(ref)),
    historyAtom: (ref: ScopedThreadRef) => historyAtomFamily(threadKey(ref)),
  };
}
