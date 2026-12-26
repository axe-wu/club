import {
  DEFAULT_RUNTIME_APPROVAL_OPTIONS,
  describeRuntimeApprovalTitle,
  formatRuntimeApprovalOptionLabel,
} from "@t3tools/client-runtime/club-request-cards";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  describeApprovalCommand,
  fullAccessOverrideExplanation,
  summarizeApprovalRequest,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import type { PendingApproval } from "../../lib/threadActivity";

export interface PendingApprovalCardProps {
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const options = props.approval.options ?? DEFAULT_RUNTIME_APPROVAL_OPTIONS;
  const warning = options.find((option) => option.warning)?.warning;
  const canRespond = props.approval.responseCapability === "live";
  const disabled = !canRespond || props.respondingApprovalId === props.approval.requestId;
  const [explanationOpen, setExplanationOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const command = props.approval.requestKind === "command" ? props.approval.detail : undefined;
  const context = props.approval.commandContext;
  const commandDescription = command
    ? describeApprovalCommand(command, m, { cwd: context?.cwd })
    : undefined;
  const target = context?.networkHost ?? context?.target;
  const title = describeRuntimeApprovalTitle(props.approval, m);
  const { headline: actionHeadline, subtext: actionSubtext } = summarizeApprovalRequest(
    props.approval,
    commandDescription,
  );
  return (
    <View className="shrink gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <ScrollView
        className="shrink grow-0"
        contentContainerClassName="gap-2"
        keyboardShouldPersistTaps="handled"
      >
        <View className="gap-1">
          {!actionHeadline ? (
            <Text className="font-t3-bold text-sm leading-5 text-foreground">
              {props.approval.appName ? `${title} · ${props.approval.appName}` : title}
            </Text>
          ) : null}
          {actionHeadline ? (
            <Text className="font-t3-bold text-sm leading-5 text-foreground" selectable>
              {actionHeadline}
            </Text>
          ) : null}
        </View>
        {actionSubtext ? (
          <Text className="text-xs leading-[18px] text-foreground-secondary" selectable>
            {actionSubtext}
          </Text>
        ) : null}
        {commandDescription?.targets?.length ? (
          <View className="gap-1">
            {commandDescription.targets.map((pathItem) => (
              <View key={pathItem} className="flex-row items-start gap-2">
                <View className="mt-2 h-1.5 w-1.5 rounded-full bg-foreground-muted" />
                <Text className="flex-1 font-mono text-xs leading-5 text-foreground" selectable>
                  {pathItem}
                </Text>
              </View>
            ))}
            {commandDescription.moreTargetsCount ? (
              <Text className="pl-3.5 text-xs leading-[18px] text-foreground-muted">
                {gt("{count} more paths", { count: commandDescription.moreTargetsCount })}
              </Text>
            ) : null}
          </View>
        ) : null}
        {target ? (
          <Text className="text-xs leading-[18px] text-foreground-secondary" selectable>
            {target}
          </Text>
        ) : null}
        {commandDescription?.sideEffects?.length ? (
          <View className="gap-1">
            {commandDescription.sideEffects.map((effect) => (
              <Text
                key={effect}
                className="text-xs leading-[18px] text-foreground-secondary"
                selectable
              >
                {effect}
              </Text>
            ))}
          </View>
        ) : null}
        {commandDescription?.source ? (
          <Text className="text-xs leading-[18px] text-foreground-secondary" selectable>
            {commandDescription.source}
          </Text>
        ) : null}
        {commandDescription?.effects ? (
          <Text className="text-xs leading-[18px] text-foreground-secondary">
            {commandDescription.effects}
          </Text>
        ) : null}
        {command ? (
          <View className="gap-2 pt-0.5">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: commandOpen }}
              onPress={() => setCommandOpen((open) => !open)}
            >
              <Text className="font-t3-bold text-xs leading-4 text-foreground-secondary underline">
                {gt("View command")}
              </Text>
            </Pressable>
            {commandOpen ? (
              <View className="gap-2">
                {context?.cwd ? (
                  <Text className="text-xs leading-4 text-foreground-muted" selectable>
                    {context.cwd}
                  </Text>
                ) : null}
                <ScrollView
                  className="max-h-32 rounded-lg bg-background px-2.5 py-2"
                  nestedScrollEnabled
                >
                  <Text className="font-mono text-xs leading-5 text-foreground" selectable>
                    {command}
                  </Text>
                </ScrollView>
                <Pressable accessibilityRole="button" onPress={() => copyTextWithHaptic(command)}>
                  <Text className="font-t3-bold text-xs leading-4 text-foreground-secondary underline">
                    <T>Copy command</T>
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : props.approval.detail ? (
          <Text className="text-sm leading-5 text-foreground-secondary">
            {props.approval.detail}
          </Text>
        ) : null}
        {props.approval.fullAccessOverride ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: explanationOpen }}
            onPress={() => setExplanationOpen((open) => !open)}
          >
            <Text className="font-t3-bold text-xs text-foreground-secondary underline">
              {m(FULL_ACCESS_OVERRIDE_QUESTION)}
            </Text>
            {explanationOpen ? (
              <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
                {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
              </Text>
            ) : null}
          </Pressable>
        ) : null}
        {!canRespond ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        ) : null}
        {warning ? (
          <Text className="font-sans text-xs leading-normal text-warning-foreground">
            {warning}
          </Text>
        ) : null}
      </ScrollView>
      <View
        className={
          options.length > 2
            ? "gap-2"
            : options[0]?.decision === "accept"
              ? "flex-row-reverse flex-wrap justify-start gap-2"
              : "flex-row flex-wrap justify-end gap-2"
        }
      >
        {options.map((option) => (
          <Button
            key={option.decision}
            label={formatRuntimeApprovalOptionLabel(option, m)}
            tone={
              option.decision === "accept"
                ? "primary"
                : option.decision === "decline"
                  ? "danger"
                  : "secondary"
            }
            disabled={disabled || !props.canOperateThread}
            onPress={() => void props.onRespond(props.approval.requestId, option.decision)}
            fullWidth={options.length > 2}
          />
        ))}
      </View>
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>This connection cannot respond to approvals.</T>
        </Text>
      ) : null}
    </View>
  );
}
