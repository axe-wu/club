import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { Pressable, ScrollView, View } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";
import { AppText } from "../../components/ui/AppText";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ClubHubTaskCodePill } from "../club/ClubHubTaskCodePill";
import { PendingApprovalCard } from "./PendingApprovalCard";

export interface ChildApprovalTaskContext {
  readonly code?: string | null | undefined;
  readonly title?: string | null | undefined;
}

function ChildApproval({
  entry,
  taskContext,
  onOpenSession,
}: {
  entry: ChildThreadApproval;
  taskContext?: ChildApprovalTaskContext | undefined;
  onOpenSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taskCode = taskContext?.code?.trim() || null;
  const taskTitle = taskContext?.title?.trim() || null;
  return (
    <View className="mx-3.5 my-2 gap-2">
      <View className="gap-0.5">
        <View className="flex-row items-center gap-1.5">
          <AppText
            className="min-w-0 shrink font-t3-bold text-sm text-foreground"
            numberOfLines={1}
          >
            <T>
              Approval from <Var>{entry.title}</Var>
            </T>
          </AppText>
          {taskCode !== null ? <ClubHubTaskCodePill code={taskCode} /> : null}
          {onOpenSession ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={6}
              onPress={onOpenSession}
              style={{ marginLeft: "auto", flexShrink: 0 }}
            >
              <AppText className="font-sans text-xs text-foreground-secondary">
                <T>View process</T>
              </AppText>
            </Pressable>
          ) : null}
        </View>
        {taskTitle !== null ? (
          <AppText className="font-sans text-xs leading-4 text-foreground-muted" numberOfLines={2}>
            {taskTitle}
          </AppText>
        ) : null}
      </View>
      <PendingApprovalCard
        canOperateThread={canRespond}
        approval={entry.approval}
        respondingApprovalId={responding ? entry.approval.requestId : null}
        onRespond={async (requestId, decision) => {
          if (!canRespond || responding) return;
          setResponding(true);
          setError(null);
          const result = await respond({
            environmentId: entry.thread.environmentId,
            input: { threadId: entry.thread.threadId, requestId, decision },
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const failure = squashAtomCommandFailure(result);
            setError(
              failure instanceof Error
                ? failure.message
                : gt("Failed to submit approval decision."),
            );
          }
          setResponding(false);
          return result;
        }}
      />
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

export function ChildThreadApprovals({
  threadRef,
  maxHeight,
  taskContext,
  onOpenSession,
}: {
  threadRef: ScopedThreadRef | null;
  maxHeight: DerivedValue<number>;
  taskContext?: ChildApprovalTaskContext | undefined;
  onOpenSession?: (() => void) | undefined;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: Math.min(320, maxHeight.value / 2) }));
  if (approvals.length === 0) return null;
  return (
    <Animated.View style={heightStyle} className="overflow-hidden">
      <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={{ flexShrink: 1 }}>
        {approvals.map((entry) => (
          <ChildApproval
            key={JSON.stringify([
              entry.thread.environmentId,
              entry.thread.threadId,
              entry.approval.requestId,
            ])}
            entry={entry}
            taskContext={taskContext}
            onOpenSession={onOpenSession}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}
