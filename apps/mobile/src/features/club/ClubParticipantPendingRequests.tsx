import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ClubAgent,
  type EnvironmentId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View, type ColorValue } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type DerivedValue,
} from "react-native-reanimated";

import { AppText } from "../../components/ui/AppText";
import { ChildThreadApprovals } from "../threads/ChildThreadApprovals";
import {
  ClubConfirmRequestCard,
  type ClubConfirmRequestAnswerHandler,
} from "../threads/ClubRequestCards";
import { PendingApprovalCard } from "../threads/PendingApprovalCard";
import { SecretRequestCard } from "../threads/SecretRequestCard";
import { useEnvironmentScope } from "../../state/session";
import {
  clubTaskParticipantPendingCardsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  resolveClubParticipantDisplayName,
  type ClubParticipantPendingCardEntry,
} from "./clubParticipantPending";
import { ClubHubTaskCodePill } from "./ClubHubTaskCodePill";

function useThreadApprovalResponder(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const respondApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [respondingIds, setRespondingIds] = useState<RuntimeRequestId[]>([]);
  const [approvalError, setApprovalError] = useState<string | null>(null);

  const handleRespondApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    if (!canOperate || respondingIds.includes(requestId)) return;
    setRespondingIds((prev) => (prev.includes(requestId) ? prev : [...prev, requestId]));
    setApprovalError(null);
    const result = await respondApproval({
      environmentId: input.environmentId,
      input: { threadId: input.threadId, requestId, decision },
    }).finally(() => setRespondingIds((prev) => prev.filter((id) => id !== requestId)));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setApprovalError(
        failure instanceof Error
          ? failure.message
          : gt("Couldn't submit the approval decision. Try again."),
      );
    }
    return result;
  };

  return { canOperate, respondingIds, approvalError, handleRespondApproval };
}

function ClubParticipantPendingEntry(props: {
  readonly entry: ClubParticipantPendingCardEntry;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly maxHeight: DerivedValue<number>;
  readonly iconColor: ColorValue;
  readonly onAnswerClubConfirmRequest?: ClubConfirmRequestAnswerHandler | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
  readonly highlighted?: boolean | undefined;
  readonly showAgentHeader: boolean;
}) {
  const messages = useMessages();
  const { participant, approvals, pendingConfirmItems, pendingSecrets, hasSubagentApprovals } =
    props.entry;
  const participantRef = scopeThreadRef(participant.environmentId, participant.id);
  const { canOperate, respondingIds, approvalError, handleRespondApproval } =
    useThreadApprovalResponder({
      environmentId: participant.environmentId,
      threadId: participant.id,
    });

  const agentName = resolveClubParticipantDisplayName(participant, props.clubAgents, messages);

  return (
    <View
      className={
        props.highlighted
          ? "mx-3.5 my-1.5 gap-2 rounded-2xl border border-primary/50 p-1"
          : "mx-3.5 my-1.5 gap-2"
      }
    >
      {approvals.map((approval) => (
        <View key={approval.requestId} className="gap-1.5">
          {props.showAgentHeader ? (
            <AppText className="font-t3-bold text-sm text-foreground">{agentName}</AppText>
          ) : null}
          <PendingApprovalCard
            canOperateThread={canOperate}
            approval={approval}
            respondingApprovalId={
              respondingIds.includes(approval.requestId) ? approval.requestId : null
            }
            onRespond={handleRespondApproval}
          />
        </View>
      ))}
      {approvalError !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {approvalError}
        </AppText>
      ) : null}
      {pendingConfirmItems.map((projectedItem) => (
        <ClubConfirmRequestCard
          key={projectedItem.item.id}
          projectedItem={projectedItem}
          iconColor={props.iconColor}
          onAnswer={props.onAnswerClubConfirmRequest}
          onOpenThread={props.onOpenThread}
        />
      ))}
      {pendingSecrets.map((projectedItem) => (
        <View key={projectedItem.item.id} className="gap-1.5">
          {props.showAgentHeader ? (
            <AppText className="font-t3-bold text-sm text-foreground">{agentName}</AppText>
          ) : null}
          <SecretRequestCard
            environmentId={participant.environmentId}
            projectedItem={projectedItem}
            iconColor={props.iconColor}
            disabled={!canOperate}
          />
        </View>
      ))}
      {hasSubagentApprovals ? (
        <ChildThreadApprovals threadRef={participantRef} maxHeight={props.maxHeight} />
      ) : null}
    </View>
  );
}

/** 移动端任务详情页内嵌的协作者待审批/待确认区，与桌面端 ClubParticipantPendingRequests 对齐。 */
export function ClubParticipantPendingRequests(props: {
  readonly environmentId: EnvironmentId;
  readonly taskThread: EnvironmentThreadShell;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly maxHeight: DerivedValue<number>;
  readonly iconColor: ColorValue;
  readonly onAnswerClubConfirmRequest?: ClubConfirmRequestAnswerHandler | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
  readonly focusedParticipantId?: ThreadId | null | undefined;
  readonly onClearFocus?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [collapsed, setCollapsed] = useState(false);

  // 协作者的普通提问直接并入主线程底部 PendingUserInputCard 浮层；此处按实际详情保留审批、确认与密钥卡。
  const pendingEntries = useAtomValue(
    clubTaskParticipantPendingCardsAtom(scopeThreadRef(props.environmentId, props.taskThread.id)),
  );
  const heightStyle = useAnimatedStyle(() => ({
    maxHeight: Math.min(420, props.maxHeight.value * 0.6),
  }));

  if (pendingEntries.length === 0) return null;

  const isExpanded = !collapsed || props.focusedParticipantId != null;

  // 被用户点选的协作者置顶展示。
  const orderedEntries =
    props.focusedParticipantId != null
      ? [
          ...pendingEntries.filter((entry) => entry.participant.id === props.focusedParticipantId),
          ...pendingEntries.filter((entry) => entry.participant.id !== props.focusedParticipantId),
        ]
      : pendingEntries;

  if (!isExpanded) {
    const firstAgentName = resolveClubParticipantDisplayName(
      orderedEntries[0]!.participant,
      props.clubAgents,
      messages,
    );
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Expand collaborators' pending requests")}
        onPress={() => setCollapsed(false)}
        className="mx-3.5 my-1.5 flex-row items-center justify-between rounded-2xl border border-border bg-card-alt px-3.5 py-2.5"
      >
        <AppText className="font-t3-bold text-sm text-foreground">
          {orderedEntries.length === 1
            ? gt("{name} has pending approvals or confirmations", { name: firstAgentName })
            : gt(
                "{count, plural, one {{count} collaborator has pending approvals or confirmations} other {{count} collaborators have pending approvals or confirmations}}",
                { count: orderedEntries.length },
              )}
        </AppText>
        <AppText className="font-sans text-xs text-foreground-muted">
          <T>Expand to handle</T>
        </AppText>
      </Pressable>
    );
  }

  const singleEntry = orderedEntries.length === 1 ? orderedEntries[0]! : null;

  return (
    <Animated.View
      style={heightStyle}
      className="overflow-hidden border-t border-border/60 bg-thread-canvas pt-2"
    >
      <View className="mx-3.5 mb-0.5 flex-row items-center justify-between">
        {singleEntry ? (
          <AppText className="font-t3-bold text-sm text-foreground">
            {resolveClubParticipantDisplayName(singleEntry.participant, props.clubAgents, messages)}
          </AppText>
        ) : (
          <AppText className="font-sans text-xs text-foreground-muted">
            {gt("Collaborators pending approval / confirmation ({count})", {
              count: orderedEntries.length,
            })}
          </AppText>
        )}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            props.onClearFocus?.();
            setCollapsed(true);
          }}
        >
          <AppText className="font-sans text-xs text-foreground-muted">
            <T>Show less</T>
          </AppText>
        </Pressable>
      </View>
      <ScrollView
        bounces={false}
        contentContainerClassName="pb-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        style={{ flexShrink: 1 }}
      >
        {orderedEntries.map((entry) => (
          <ClubParticipantPendingEntry
            key={entry.participant.id}
            entry={entry}
            clubAgents={props.clubAgents}
            maxHeight={props.maxHeight}
            iconColor={props.iconColor}
            onAnswerClubConfirmRequest={props.onAnswerClubConfirmRequest}
            onOpenThread={props.onOpenThread}
            highlighted={props.focusedParticipantId === entry.participant.id}
            showAgentHeader={singleEntry === null}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}

export interface ClubMobileApprovalTaskContext {
  readonly code?: string | null | undefined;
  readonly title?: string | null | undefined;
}

/**
 * 移动端群聊/群任务底部直接内联渲染 Owner 本机线程的运行时权限审批卡（含子代理审批与重登提示），
 * 直接复用个人任务的 PendingApprovalCard 与 ChildThreadApprovals。
 */
export function ClubLocalRuntimeApprovalItem(props: {
  readonly thread: EnvironmentThreadShell;
  readonly agentName: string;
  readonly taskContext?: ClubMobileApprovalTaskContext | undefined;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(props.thread.environmentId, props.thread.id);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const { canOperate, respondingIds, approvalError, handleRespondApproval } =
    useThreadApprovalResponder({
      environmentId: props.thread.environmentId,
      threadId: props.thread.id,
    });
  const childMaxHeight = useSharedValue(640);

  const approvals = pendingRequests?.approvals ?? [];
  const hasSubagentApprovals = props.thread.pendingSubagentRequest === "approval";
  const isAuthRefresh = props.thread.source.pendingRuntimeRequest?.kind === "auth_refresh";
  const taskCode = props.taskContext?.code?.trim() || null;
  const taskTitle = props.taskContext?.title?.trim() || null;

  if (approvals.length === 0 && !hasSubagentApprovals && !isAuthRefresh) {
    return null;
  }

  return (
    <View className="mx-3 my-1 gap-2">
      {approvals.map((approval) => (
        <View key={approval.requestId} className="gap-1.5">
          <View className="gap-0.5 px-0.5">
            <View className="flex-row items-center gap-1.5">
              <AppText
                className="min-w-0 shrink font-t3-bold text-xs text-foreground"
                numberOfLines={1}
              >
                {props.agentName}
              </AppText>
              {taskCode !== null ? <ClubHubTaskCodePill code={taskCode} /> : null}
              <Pressable
                accessibilityRole="button"
                hitSlop={6}
                onPress={props.onOpenThread}
                style={{ marginLeft: "auto", flexShrink: 0 }}
              >
                <AppText className="font-sans text-xs text-foreground-secondary">
                  <T>View process</T>
                </AppText>
              </Pressable>
            </View>
            {taskTitle !== null ? (
              <AppText
                className="font-sans text-xs leading-4 text-foreground-muted"
                numberOfLines={2}
              >
                {taskTitle}
              </AppText>
            ) : null}
          </View>
          <PendingApprovalCard
            canOperateThread={canOperate}
            approval={approval}
            respondingApprovalId={
              respondingIds.includes(approval.requestId) ? approval.requestId : null
            }
            onRespond={handleRespondApproval}
          />
        </View>
      ))}
      {approvalError !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-xs text-danger-foreground"
        >
          {approvalError}
        </AppText>
      ) : null}
      {hasSubagentApprovals ? (
        <ChildThreadApprovals
          threadRef={ref}
          maxHeight={childMaxHeight}
          taskContext={props.taskContext}
          onOpenSession={props.onOpenThread}
        />
      ) : null}
      {isAuthRefresh ? (
        <Pressable
          accessibilityRole="button"
          onPress={props.onOpenThread}
          className="gap-1 rounded-2xl border border-border bg-card-alt px-3.5 py-2.5"
        >
          <View className="flex-row items-center justify-between gap-2">
            <View className="flex-1 flex-row flex-wrap items-center gap-1.5">
              <AppText
                className="min-w-0 shrink font-t3-bold text-xs text-foreground"
                numberOfLines={1}
              >
                {props.agentName}
              </AppText>
              {taskCode !== null ? <ClubHubTaskCodePill code={taskCode} /> : null}
              <AppText className="font-sans text-xs text-foreground-secondary" numberOfLines={2}>
                {gt("needs you to sign in again to continue")}
              </AppText>
            </View>
            <AppText className="shrink-0 font-t3-bold text-xs text-foreground-secondary">
              <T>Review</T>
            </AppText>
          </View>
          {taskTitle !== null ? (
            <AppText
              className="font-sans text-xs leading-4 text-foreground-muted"
              numberOfLines={2}
            >
              {taskTitle}
            </AppText>
          ) : null}
        </Pressable>
      ) : null}
    </View>
  );
}
