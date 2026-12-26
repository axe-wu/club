import {
  hasPendingClubParticipantCard,
  isTopLevelClubTask,
  resolveClubTaskParticipants,
} from "@t3tools/client-runtime/club-task-state";
import {
  derivePendingSecretRequests,
  type PendingSecretRequestRow,
} from "@t3tools/client-runtime/secret-request";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/models";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  type ClubAgent,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
  type ThreadId,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface ClubParticipantUserInputEntry {
  readonly participant: EnvironmentThreadShell;
  readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
}

export interface ClubParticipantPendingCardEntry {
  readonly participant: EnvironmentThreadShell;
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly pendingConfirmItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly pendingSecrets: ReadonlyArray<PendingSecretRequestRow>;
  readonly hasSubagentApprovals: boolean;
}

const EMPTY_USER_INPUT_ENTRIES: ReadonlyArray<ClubParticipantUserInputEntry> = Object.freeze([]);
const EMPTY_PENDING_CARD_ENTRIES: ReadonlyArray<ClubParticipantPendingCardEntry> = Object.freeze(
  [],
);
const EMPTY_USER_INPUTS_ATOM =
  Atom.make<ReadonlyArray<ClubParticipantUserInputEntry>>(EMPTY_USER_INPUT_ENTRIES);
const EMPTY_PENDING_CARDS_ATOM = Atom.make<ReadonlyArray<ClubParticipantPendingCardEntry>>(
  EMPTY_PENDING_CARD_ENTRIES,
);

export function resolveClubParticipantDisplayName(
  participant: Pick<EnvironmentThreadShell, "club" | "title">,
  clubAgents: Readonly<Record<string, ClubAgent>> | undefined,
  resolve: MessageResolver,
): string {
  const agentId = participant.club?.agentId;
  if (agentId && clubAgents && Object.hasOwn(clubAgents, agentId)) {
    return clubAgents[agentId]!.name;
  }
  return participant.title || resolve(msg("Collaborating Agent"));
}

export function selectClubParticipantUserInput(
  entries: ReadonlyArray<ClubParticipantUserInputEntry>,
  focusedParticipantId?: ThreadId | null,
): ClubParticipantUserInputEntry | null {
  if (focusedParticipantId != null) {
    const focused = entries.find(
      (entry) => entry.participant.id === focusedParticipantId && entry.userInputs.length > 0,
    );
    if (focused) return focused;
  }
  return entries.find((entry) => entry.userInputs.length > 0) ?? null;
}

function findEligibleTaskThread(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): EnvironmentThreadShell | null {
  const taskThread = shells.find(
    (shell) => shell.environmentId === environmentId && shell.id === threadId,
  );
  if (!taskThread) return null;
  if (!isTopLevelClubTask(taskThread) || isProviderNativeSubagentThread(taskThread.source)) {
    return null;
  }
  return taskThread;
}

function sameUserInputEntries(
  previous: ReadonlyArray<ClubParticipantUserInputEntry>,
  next: ReadonlyArray<ClubParticipantUserInputEntry>,
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i += 1) {
    if (
      previous[i]?.participant !== next[i]?.participant ||
      previous[i]?.userInputs !== next[i]?.userInputs
    ) {
      return false;
    }
  }
  return true;
}

function samePendingCardEntries(
  previous: ReadonlyArray<ClubParticipantPendingCardEntry>,
  next: ReadonlyArray<ClubParticipantPendingCardEntry>,
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i += 1) {
    const left = previous[i];
    const right = next[i];
    if (
      !left ||
      !right ||
      left.participant !== right.participant ||
      left.approvals !== right.approvals ||
      left.hasSubagentApprovals !== right.hasSubagentApprovals ||
      left.pendingConfirmItems.length !== right.pendingConfirmItems.length ||
      left.pendingSecrets.length !== right.pendingSecrets.length ||
      left.pendingConfirmItems.some((item, idx) => item !== right.pendingConfirmItems[idx]) ||
      left.pendingSecrets.some((row, idx) => row.item !== right.pendingSecrets[idx]?.item)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 订阅任务下所有标记为 `hasPendingUserInput` 的协作者，按实际详情筛出真正有
 * `user_input_request` 的协作者，避免密钥/确认请求（服务端同样标记 `kind: "user_input"`）
 * 占坑挡住其他协作者的普通提问。
 */
export function createClubTaskParticipantUserInputsAtom(input: {
  readonly visibleThreadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  const family = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    let previous: ReadonlyArray<ClubParticipantUserInputEntry> = EMPTY_USER_INPUT_ENTRIES;
    return Atom.make((get) => {
      const shells = get(input.visibleThreadShellsAtom);
      const taskThread = findEligibleTaskThread(shells, environmentId, threadId);
      if (taskThread === null) {
        previous = EMPTY_USER_INPUT_ENTRIES;
        return previous;
      }
      const next: ClubParticipantUserInputEntry[] = [];
      for (const participant of resolveClubTaskParticipants(taskThread, shells)) {
        if (!participant.hasPendingUserInput) continue;
        const pending = get(
          input.pendingRequestsAtom({
            environmentId: participant.environmentId,
            threadId: participant.id,
          }),
        );
        if (pending && pending.userInputs.length > 0) {
          next.push({ participant, userInputs: pending.userInputs });
        }
      }
      if (next.length === 0) {
        previous = EMPTY_USER_INPUT_ENTRIES;
        return previous;
      }
      if (!sameUserInputEntries(previous, next)) {
        previous = next;
      }
      return previous;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`club-participant-user-inputs:${environmentId}:${threadId}`),
    );
  });
  return (taskRef: ScopedThreadRef | null) =>
    taskRef === null ? EMPTY_USER_INPUTS_ATOM : family(threadKey(taskRef));
}

/**
 * 订阅任务下所有有待处理标记的协作者，仅保留非普通提问卡片（审批、确认卡、密钥卡、子代理审批）；
 * 仅剩普通提问的协作者交由共享 `PendingUserInputCard` 浮层展示，避免此处露出空抽屉。
 */
export function createClubTaskParticipantPendingCardsAtom(input: {
  readonly visibleThreadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly quietThreadAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStructure | null>;
}) {
  const family = Atom.family((key: string) => {
    const taskRef = parseThreadKey(key);
    const { environmentId, threadId } = taskRef;
    let previous: ReadonlyArray<ClubParticipantPendingCardEntry> = EMPTY_PENDING_CARD_ENTRIES;
    return Atom.make((get) => {
      const shells = get(input.visibleThreadShellsAtom);
      const taskThread = findEligibleTaskThread(shells, environmentId, threadId);
      if (taskThread === null) {
        previous = EMPTY_PENDING_CARD_ENTRIES;
        return previous;
      }
      const candidates = resolveClubTaskParticipants(taskThread, shells).filter(
        hasPendingClubParticipantCard,
      );
      if (candidates.length === 0) {
        previous = EMPTY_PENDING_CARD_ENTRIES;
        return previous;
      }
      const parentQuiet = get(input.quietThreadAtom(taskRef));
      const parentConfirmIds = new Set<string>();
      for (const row of parentQuiet?.projection.visibleTurnItems ?? []) {
        if (row.item.type === "club_confirm_request" && row.item.confirmId !== undefined) {
          parentConfirmIds.add(row.item.confirmId);
        }
      }
      const next: ClubParticipantPendingCardEntry[] = [];
      for (const participant of candidates) {
        const participantRef: ScopedThreadRef = {
          environmentId: participant.environmentId,
          threadId: participant.id,
        };
        const pending = get(input.pendingRequestsAtom(participantRef));
        const quiet = get(input.quietThreadAtom(participantRef));
        const approvals = pending?.approvals ?? [];
        const pendingConfirmItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = (
          quiet?.projection.visibleTurnItems ?? []
        ).filter(
          (row): row is OrchestrationV2ProjectedTurnItem =>
            row.item.type === "club_confirm_request" &&
            row.item.confirmStatus === "pending" &&
            (row.item.confirmId === undefined || !parentConfirmIds.has(row.item.confirmId)),
        );
        const pendingSecrets = derivePendingSecretRequests(quiet?.projection);
        const hasSubagentApprovals = participant.pendingSubagentRequest === "approval";
        if (
          approvals.length > 0 ||
          pendingConfirmItems.length > 0 ||
          pendingSecrets.length > 0 ||
          hasSubagentApprovals
        ) {
          next.push({
            participant,
            approvals,
            pendingConfirmItems,
            pendingSecrets,
            hasSubagentApprovals,
          });
        }
      }
      if (next.length === 0) {
        previous = EMPTY_PENDING_CARD_ENTRIES;
        return previous;
      }
      if (!samePendingCardEntries(previous, next)) {
        previous = next;
      }
      return previous;
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`club-participant-pending-cards:${environmentId}:${threadId}`),
    );
  });
  return (taskRef: ScopedThreadRef | null) =>
    taskRef === null ? EMPTY_PENDING_CARDS_ATOM : family(threadKey(taskRef));
}
