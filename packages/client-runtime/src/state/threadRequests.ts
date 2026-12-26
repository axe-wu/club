import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import type {
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  CommandApprovalContext,
  ProviderApprovalDecision,
  ProviderRequestKind,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { parseThreadKey, threadKey } from "./entities.ts";
import { getProjectionArrayReplacementIndex } from "./orchestrationV2Projection.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import * as DateTime from "effect/DateTime";
import type { AtomCommandResult } from "./runtime.ts";
import type { ThreadStructure, ThreadStructureVisibleTurnItem } from "./models.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { analyzeApprovalCommand } from "../work-log/commandLabel.ts";

export type ApprovalResponder = (
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) => Promise<AtomCommandResult<unknown, unknown> | undefined>;

/** Feedback belongs to the displayed request, which may be a native child's tool call. */
export async function sendApprovalFeedback(
  approval: ThreadPendingApproval,
  feedback: string,
  respond: ApprovalResponder,
): Promise<boolean> {
  if (!approval.supportsFeedback || approval.responseCapability !== "live" || !feedback.trim())
    return false;
  return (await respond(approval.requestId, "decline", feedback.trim()))?._tag === "Success";
}

/** Declines every approval a redirect replaces; any one still pending would block the agent. */
export async function declinePendingApprovals(
  approvals: ReadonlyArray<ThreadPendingApproval>,
  respond: ApprovalResponder,
): Promise<boolean> {
  for (const approval of approvals) {
    // A request the provider can no longer answer has nothing to decline.
    if (approval.responseCapability !== "live") continue;
    const decision =
      approval.options?.some(({ decision }) => decision === "decline") === false &&
      approval.options.some(({ decision }) => decision === "cancel")
        ? "cancel"
        : "decline";
    if ((await respond(approval.requestId, decision))?._tag !== "Success") return false;
  }
  return true;
}

export interface ThreadPendingApproval {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly createdAt: string;
  readonly detail?: string;
  readonly commandContext?: CommandApprovalContext;
  readonly reason?: string;
  readonly contextNote?: string;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride;
  readonly appName?: string;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
  readonly responseCapability: "live" | "not_resumable";
  readonly supportsFeedback?: boolean;
}

export interface ApprovalCommandDescription {
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly whyPrompted?: string | undefined;
  readonly targets?: ReadonlyArray<string> | undefined;
  readonly moreTargetsCount?: number | undefined;
  readonly sideEffects?: ReadonlyArray<string> | undefined;
  readonly source?: string | undefined;
  readonly effects?: string | undefined;
}

const MAX_DISPLAY_TARGETS = 4;

function formatRmCommandLabel(deletions: ReturnType<typeof analyzeApprovalCommand>["deletions"]) {
  const hasRecursive = deletions.some((entry) => entry.recursive);
  const hasForced = deletions.some((entry) => entry.forced);
  if (hasRecursive && hasForced) return "rm -rf";
  if (hasRecursive) return "rm -r";
  if (hasForced) return "rm -f";
  return "rm";
}

export function describeApprovalCommand(
  command: string,
  resolve: MFunctionType,
  options?: { readonly cwd?: string | undefined },
): ApprovalCommandDescription {
  const analysis = analyzeApprovalCommand(command, options);
  const { facts, deletions, worktreeRemovals, simctlUninstalls, stoppedPorts, gitDestructive } =
    analysis;
  const hasDeletions = deletions.length > 0;
  const hasExternalDeletion = deletions.some((entry) => entry.outsideWorkspace);
  const hasUnresolvedDeletion = deletions.some((entry) => entry.unresolvedVariable);
  const allTempDeletions = hasDeletions && deletions.every((entry) => entry.isTempPath);
  const rmLabel = formatRmCommandLabel(deletions);

  let title: string | undefined;
  if (analysis.sudoUsed) {
    title = resolve(msg("Run command with administrator privileges"));
  } else if (simctlUninstalls.length > 0 && hasDeletions) {
    title = resolve(msg("Uninstall simulator app and clean up files"));
  } else if (worktreeRemovals.length > 0 && hasDeletions) {
    title = resolve(msg("Remove Git worktree and clean up files"));
  } else if (analysis.stopsLocalProcess && hasDeletions) {
    title = resolve(msg("Stop local process and clean up files"));
  } else if (gitDestructive.includes("push-force")) {
    title = resolve(msg("Force push Git branch"));
  } else if (gitDestructive.includes("reset-hard")) {
    title = resolve(msg("Hard reset Git working tree"));
  } else if (gitDestructive.includes("clean")) {
    title = resolve(msg("Clean untracked Git files"));
  } else if (hasUnresolvedDeletion) {
    title = resolve(msg("Delete files using a dynamic path"));
  } else if (hasExternalDeletion) {
    title = resolve(msg("Delete files outside workspace"));
  } else if (allTempDeletions) {
    title = resolve(msg("Clean up temporary files"));
  } else if (hasDeletions) {
    title = resolve(msg("Delete files or directories"));
  } else if (simctlUninstalls.length > 0) {
    title = resolve(msg("Uninstall simulator app"));
  } else if (worktreeRemovals.length > 0) {
    title = resolve(msg("Remove Git worktree"));
  } else if (analysis.stopsLocalProcess) {
    title = resolve(msg("Stop local process"));
  }

  let whyPrompted: string | undefined;
  if (analysis.sudoUsed) {
    whyPrompted = resolve(msg("Runs with sudo administrator privileges."));
  } else if (hasUnresolvedDeletion) {
    whyPrompted = resolve(
      msg("Runs {command} with a variable path whose final target cannot be verified:", {
        command: rmLabel,
      }),
    );
  } else if (hasExternalDeletion) {
    whyPrompted = resolve(
      msg("Runs {command} on paths outside the current workspace:", {
        command: rmLabel,
      }),
    );
  } else if (hasDeletions) {
    whyPrompted = resolve(
      msg("Runs {command} to remove the following paths:", {
        command: rmLabel,
      }),
    );
  } else if (gitDestructive.length > 0) {
    whyPrompted = resolve(
      msg("Runs a destructive Git operation that can overwrite or discard changes."),
    );
  }

  const prioritizedDeletions = [
    ...deletions.filter((entry) => entry.unresolvedVariable || entry.outsideWorkspace),
    ...deletions.filter((entry) => !entry.unresolvedVariable && !entry.outsideWorkspace),
  ];
  const visibleTargets = prioritizedDeletions
    .slice(0, MAX_DISPLAY_TARGETS)
    .map((entry) => entry.displayPath);
  const moreTargetsCount = Math.max(0, prioritizedDeletions.length - visibleTargets.length);

  const sideEffects: string[] = [];
  if (worktreeRemovals.length > 0) {
    sideEffects.push(
      resolve(
        msg("Removes Git worktree: {paths}", {
          paths: worktreeRemovals.join(", "),
        }),
      ),
    );
  }
  if (simctlUninstalls.length > 0) {
    sideEffects.push(
      resolve(
        msg("Uninstalls iOS simulator app: {apps}", {
          apps: simctlUninstalls.join(", "),
        }),
      ),
    );
  }
  if (analysis.stopsLocalProcess) {
    sideEffects.push(
      stoppedPorts.length > 0
        ? resolve(
            msg("Stops processes listening on ports: {ports}", {
              ports: stoppedPorts.join(", "),
            }),
          )
        : resolve(msg("Stops a local process")),
    );
  }
  if (facts.sources.length > 0) {
    sideEffects.push(resolve(msg("Download source: {hosts}", { hosts: facts.sources.join(", ") })));
  }

  return {
    title,
    whyPrompted,
    ...(visibleTargets.length > 0 ? { targets: visibleTargets } : {}),
    ...(moreTargetsCount > 0 ? { moreTargetsCount } : {}),
    ...(sideEffects.length > 0 ? { sideEffects } : {}),
  };
}

/** 站在用户审批视角收敛唯一主说明与可选补充说明，PC 与移动端审批卡共用，避免重述或堆叠。 */
export function summarizeApprovalRequest(
  approval: Pick<ThreadPendingApproval, "detail" | "reason" | "contextNote">,
  commandDescription?: ApprovalCommandDescription,
): {
  readonly headline: string | undefined;
  readonly subtext: string | undefined;
} {
  const distinctReason =
    approval.reason && approval.reason !== approval.detail ? approval.reason : undefined;
  const headline =
    commandDescription?.title ??
    distinctReason ??
    commandDescription?.summary ??
    approval.contextNote ??
    undefined;
  const rawSubtext = commandDescription?.title
    ? (distinctReason ?? commandDescription.whyPrompted ?? commandDescription.summary)
    : commandDescription?.whyPrompted;
  const subtext = rawSubtext && rawSubtext !== headline ? rawSubtext : undefined;
  return { headline, subtext };
}

export const FULL_ACCESS_OVERRIDE_QUESTION = msg("Why am I being asked this?");

export function fullAccessOverrideExplanation(
  override: ProviderApprovalFullAccessOverride,
  resolve: MFunctionType = mFallback,
): string {
  return override === "ask_rule"
    ? resolve(
        msg(
          "Full access skips approvals, but an ask rule in the agent's own settings matches this action, so it still asks. Remove or narrow that rule to stop these prompts.",
        ),
      )
    : resolve(
        msg(
          "Full access skips approvals, but the agent still stops for a few safety checks of its own that no setting can skip, such as a delete whose path it can't verify. Club can't turn these off, so check the request and approve it if it's what you expect.",
        ),
      );
}

export interface ThreadUserInputQuestion extends Omit<
  OrchestrationV2UserInputQuestion,
  "multiSelect"
> {
  readonly multiSelect: boolean;
}

export interface ThreadPendingUserInput {
  readonly requestId: RuntimeRequestId;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<ThreadUserInputQuestion>;
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"]["type"];
  readonly responseMode?: "message";
  readonly dismissible: boolean;
}

export interface PendingThreadRequests {
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
}

export function seedUserInputDraftAnswers<Draft extends { readonly customAnswer?: string }>(
  questions: ReadonlyArray<
    Pick<OrchestrationV2UserInputQuestion, "id" | "allowCustomAnswer" | "initialAnswer">
  >,
  drafts: Record<string, Draft>,
): Record<string, Draft | { customAnswer: string }> {
  // Entries, not assignment, so an id such as `__proto__` becomes an own draft.
  const seeds = questions.flatMap((question) =>
    question.initialAnswer === undefined ||
    question.allowCustomAnswer === false ||
    Object.hasOwn(drafts, question.id)
      ? []
      : [[question.id, { customAnswer: question.initialAnswer }] as const],
  );
  return seeds.length === 0 ? drafts : { ...drafts, ...Object.fromEntries(seeds) };
}

/** Keys a user-input draft by thread so a thread's resolved requests can be pruned together. */
export function userInputDraftKey(
  environmentId: string,
  threadId: string | null,
  requestId: string | undefined,
): string {
  return JSON.stringify([environmentId, threadId, requestId]);
}

/**
 * Drops the thread's drafts for requests outside `pendingRequestIds`, leaving
 * other threads alone. Returns the input itself when nothing is dropped.
 */
export function pruneResolvedUserInputDrafts<T>(
  draftsByRequestKey: Record<string, T>,
  environmentId: string,
  threadId: string,
  pendingRequestIds: ReadonlyArray<string>,
): Record<string, T> {
  const threadPrefix = JSON.stringify([environmentId, threadId]).slice(0, -1);
  const pendingKeys = new Set(
    pendingRequestIds.map((requestId) => userInputDraftKey(environmentId, threadId, requestId)),
  );
  const retained = Object.entries(draftsByRequestKey).filter(
    ([key]) => !key.startsWith(threadPrefix) || pendingKeys.has(key),
  );
  return retained.length === Object.keys(draftsByRequestKey).length
    ? draftsByRequestKey
    : Object.fromEntries(retained);
}

/** Custom answers typed for `unansweredRequestIds`, which a Stop or expiry closed unsent. */
export function unsentCustomAnswers(
  draftsByRequestKey: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  environmentId: string,
  threadId: string,
  unansweredRequestIds: ReadonlyArray<string>,
): string[] {
  return unansweredRequestIds.flatMap((requestId) =>
    Object.values(draftsByRequestKey[userInputDraftKey(environmentId, threadId, requestId)] ?? {})
      .map((draft) => draft.customAnswer?.trim() ?? "")
      .filter((answer) => answer.length > 0),
  );
}

/** The composer text with unsent answers after it, each in its own paragraph. */
export function appendUnsentAnswers(draftText: string, answers: ReadonlyArray<string>): string {
  const text = draftText.trimEnd();
  return [...(text ? [text] : []), ...answers].join("\n\n");
}

/**
 * Question attachment drafts are keyed `<thread prefix><encoded [requestId, questionId]>`.
 * Returns the keys under `threadPrefix` whose request is outside `pendingRequestIds`.
 */
export function resolvedQuestionDraftKeys(
  keys: Iterable<string>,
  threadPrefix: string,
  pendingRequestIds: ReadonlyArray<string>,
): string[] {
  // encodeURIComponent is per character, so an encoded JSON prefix prefixes the encoded key.
  const pendingPrefixes = pendingRequestIds.map(
    (requestId) =>
      `${threadPrefix}${encodeURIComponent(`${JSON.stringify([requestId]).slice(0, -1)},`)}`,
  );
  const resolved: string[] = [];
  for (const key of keys) {
    if (key.startsWith(threadPrefix) && !pendingPrefixes.some((prefix) => key.startsWith(prefix)))
      resolved.push(key);
  }
  return resolved;
}

export interface ThreadRequestsResolved {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Every request the thread still waits on; drafts for any other request are stale. */
  readonly pendingRequestIds: ReadonlyArray<RuntimeRequestId>;
  /** Requests that closed without an answer (cancelled or expired), so typed drafts were never sent. */
  readonly unansweredRequestIds: ReadonlyArray<RuntimeRequestId>;
}

const threadRequestsResolvedListeners = new Set<(event: ThreadRequestsResolved) => void>();

/**
 * Clients register draft pruners once at module level. Thread state announces
 * when its synchronized projection first lands and whenever a request leaves
 * pending, wherever the resolution came from (another device, interrupt, turn end).
 */
export function onThreadRequestsResolved(
  listener: (event: ThreadRequestsResolved) => void,
): () => void {
  threadRequestsResolvedListeners.add(listener);
  return () => threadRequestsResolvedListeners.delete(listener);
}

function notifyThreadRequestsResolved(event: ThreadRequestsResolved): void {
  for (const listener of threadRequestsResolvedListeners) {
    try {
      listener(event);
    } catch (error) {
      // A failing pruner must neither stop the others nor break thread sync.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

/**
 * Tracks one thread's announced pending requests. Feed it the runtime requests
 * of each authoritative projection; it notifies on the first one and whenever an
 * announced request is no longer pending. New requests alone stay quiet.
 */
export function makeThreadRequestsResolvedAnnouncer(
  environmentId: EnvironmentId,
  threadId: ThreadId,
) {
  let announced: ReadonlySet<RuntimeRequestId> | null = null;
  let lastRuntimeRequests: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "id" | "status">
  > | null = null;
  return (
    runtimeRequests: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["runtimeRequests"][number], "id" | "status">
    >,
  ) => {
    if (announced !== null && runtimeRequests === lastRuntimeRequests) return;
    lastRuntimeRequests = runtimeRequests;
    const pendingRequestIds = runtimeRequests.flatMap((request) =>
      request.status === "pending" ? [request.id] : [],
    );
    const pending = new Set(pendingRequestIds);
    const resolvedSome = announced === null || [...announced].some((id) => !pending.has(id));
    announced = pending;
    if (!resolvedSome) return;
    const unansweredRequestIds = runtimeRequests.flatMap((request) =>
      request.status === "cancelled" || request.status === "expired" ? [request.id] : [],
    );
    notifyThreadRequestsResolved({
      environmentId,
      threadId,
      pendingRequestIds,
      unansweredRequestIds,
    });
  };
}

const MAX_APPROVAL_CONTEXT_NOTE_LENGTH = 140;

function sanitizeApprovalContextNote(raw: string): string | undefined {
  const withoutCodeBlocks = raw.replace(/```[\s\S]*?```/gu, " ");
  const plain = withoutCodeBlocks
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/^#+\s+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!plain) return undefined;
  if (plain.length <= MAX_APPROVAL_CONTEXT_NOTE_LENGTH) return plain;
  const clipped = plain.slice(0, MAX_APPROVAL_CONTEXT_NOTE_LENGTH);
  const sentenceBreak = Math.max(
    clipped.lastIndexOf("。"),
    clipped.lastIndexOf("！"),
    clipped.lastIndexOf("？"),
    clipped.lastIndexOf(". "),
  );
  if (sentenceBreak >= 36) {
    return clipped.slice(0, sentenceBreak + 1).trim();
  }
  return `${clipped.trimEnd()}…`;
}

function findPrecedingApprovalContextNote(
  turnItems: OrchestrationV2ThreadProjection["turnItems"] | ThreadStructure["turnItems"],
  approvalIndex: number,
): string | undefined {
  if (approvalIndex <= 0) return undefined;
  const approvalItem = turnItems[approvalIndex];
  if (!approvalItem) return undefined;
  for (let index = approvalIndex - 1; index >= 0; index -= 1) {
    const candidate = turnItems[index]!;
    if (candidate.runId !== approvalItem.runId) break;
    if (candidate.type === "user_message") break;
    if (
      candidate.type === "assistant_message" &&
      "text" in candidate &&
      typeof candidate.text === "string" &&
      candidate.text.trim()
    ) {
      return sanitizeApprovalContextNote(candidate.text);
    }
  }
  return undefined;
}

export function derivePendingThreadRequests(
  projection:
    | Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems">
    | Pick<ThreadStructure, "runtimeRequests" | "turnItems">,
): PendingThreadRequests {
  const approvals: ThreadPendingApproval[] = [];
  const userInputs: ThreadPendingUserInput[] = [];

  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    const responseCapability = request.responseCapability.type;
    if (request.kind === "user_input") {
      const item = projection.turnItems.findLast(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      if (item === undefined || item.type !== "user_input_request") continue;
      userInputs.push({
        requestId: request.id,
        createdAt: DateTime.formatIso(request.createdAt),
        questions: item.questions.map((question) => ({
          ...question,
          multiSelect: question.multiSelect ?? false,
        })),
        responseCapability,
        dismissible: item.responseMode === "message" || responseCapability === "message",
        ...(item.responseMode === "message" || responseCapability === "message"
          ? { responseMode: "message" as const }
          : {}),
      });
      continue;
    }

    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") continue;
    const itemIndex = projection.turnItems.findLastIndex(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
    );
    const item = itemIndex >= 0 ? projection.turnItems[itemIndex] : undefined;
    const contextNote = findPrecedingApprovalContextNote(projection.turnItems, itemIndex);
    approvals.push({
      requestId: request.id,
      requestKind: request.kind,
      createdAt: DateTime.formatIso(request.createdAt),
      ...(item?.type === "approval_request" && item.prompt ? { detail: item.prompt } : {}),
      ...(item?.type === "approval_request" && item.commandContext
        ? { commandContext: item.commandContext }
        : {}),
      ...(item?.type === "approval_request" && item.reason ? { reason: item.reason } : {}),
      ...(contextNote ? { contextNote } : {}),
      ...(item?.type === "approval_request" && item.fullAccessOverride
        ? { fullAccessOverride: item.fullAccessOverride }
        : {}),
      ...(item?.type === "approval_request" && item.appName ? { appName: item.appName } : {}),
      ...(item?.type === "approval_request" && item.options !== undefined
        ? { options: item.options }
        : {}),
      responseCapability: responseCapability === "live" ? "live" : "not_resumable",
      ...(request.responseCapability.type === "live" && request.responseCapability.supportsFeedback
        ? { supportsFeedback: true }
        : {}),
    });
  }

  return { approvals, userInputs };
}

export function createQuestionHistoryProjector<
  Row extends ThreadStructureVisibleTurnItem =
    OrchestrationV2ThreadProjection["visibleTurnItems"][number],
>() {
  type Rows = ReadonlyArray<Row>;
  type Requests = OrchestrationV2ThreadProjection["runtimeRequests"];
  let previousRows: Rows | undefined;
  let previousRequests: Requests | undefined;
  let previousResult: Rows | undefined;
  let byId = new Map<RuntimeRequestId, Requests[number]>();
  const cache = new WeakMap<Row, { request: Requests[number]; row: Row }>();
  const projectRow = (row: Row): Row => {
    const item = row.item;
    if (item.type !== "user_input_request" || item.questionAnswer) return row;
    const request = byId.get(item.requestId);
    if (request?.status !== "resolved" || request.answers === undefined) return row;
    const cached = cache.get(row);
    const next: Row =
      cached?.request === request
        ? cached.row
        : {
            ...row,
            item: {
              ...item,
              questionAnswer: {
                requestId: request.id,
                answers: request.answers,
                attachmentsByQuestionId: {},
                questionTextById: Object.fromEntries(
                  item.questions.map((question) => [question.id, question.question]),
                ),
              },
            },
          };
    cache.set(row, { request, row: next });
    return next;
  };
  const projectRows = (rows: Rows): Rows => {
    let result: Row[] | undefined;
    for (const [index, row] of rows.entries()) {
      const next = projectRow(row);
      if (next !== row) result ??= rows.slice(0, index);
      result?.push(next);
    }
    return result ?? rows;
  };
  return (projection: {
    readonly visibleTurnItems: Rows;
    readonly runtimeRequests: Requests;
  }): Rows => {
    const { visibleTurnItems: rows, runtimeRequests: requests } = projection;
    const sameRequests = requests === previousRequests;
    if (rows === previousRows && sameRequests && previousResult) return previousResult;
    if (!sameRequests) byId = new Map(requests.map((request) => [request.id, request]));
    // Nothing was overlaid and requests are unchanged, so only an exactly replaced row can differ.
    const replacedIndex =
      sameRequests && previousRows !== undefined && previousResult === previousRows
        ? getProjectionArrayReplacementIndex(previousRows, rows)
        : undefined;
    const unchanged =
      replacedIndex !== undefined && projectRow(rows[replacedIndex]!) === rows[replacedIndex];
    previousRows = rows;
    previousRequests = requests;
    previousResult = unchanged ? rows : projectRows(rows);
    return previousResult;
  };
}

export interface ChildThreadApproval {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly approval: ThreadPendingApproval;
}

export function createChildThreadApprovalsAtom(input: {
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  const family = Atom.family((key: string) => {
    let previous: ReadonlyArray<ChildThreadApproval> = [];
    return Atom.make((get) => {
      const next = get(input.childThreadInputsAtom(parseThreadKey(key))).flatMap((child) => {
        if (!child.hasPendingApprovals) return [];
        const thread = { environmentId: child.environmentId, threadId: child.id };
        // Only children asking for approval need a detail subscription.
        return (get(input.pendingRequestsAtom(thread))?.approvals ?? []).map((approval) => ({
          thread,
          title: child.title,
          approval,
        }));
      });
      if (
        next.length === previous.length &&
        next.every((entry, index) => {
          const old = previous[index]!;
          return (
            old.approval === entry.approval &&
            old.title === entry.title &&
            threadKey(old.thread) === threadKey(entry.thread)
          );
        })
      )
        return previous;
      previous = next;
      return next;
    });
  });
  const empty = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);
  return (ref: ScopedThreadRef | null) => (ref === null ? empty : family(threadKey(ref)));
}
