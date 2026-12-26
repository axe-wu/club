import {
  formatNativeChildStepLabel,
  splitNativeChildWorkSteps,
  summarizeNativeChildStep,
} from "@t3tools/client-runtime/work-log/native-child-work";
import type {
  EnvironmentId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

const ACTIVE_POLL_INTERVAL_MS = 3_000;

/**
 * Inline read-only view of a provider-native subagent's on-demand transcript
 * (e.g. Antigravity), rendered directly inside the thread feed below the launch prompt.
 */
export function NativeChildWorkInline(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly active?: boolean | undefined;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery<OrchestrationV2GetNativeChildWorkResult, unknown>(
    orchestrationEnvironment.nativeChildWork({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const refresh = query.refresh;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls on-demand native subagent transcript while the parent reports this child active
  useEffect(() => {
    if (!props.active) return;
    const timer = setInterval(() => {
      refresh();
    }, ACTIVE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [props.active, refresh]);

  const children = query.data?.children;

  return (
    <View className="mt-2 mb-4 gap-3">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-t3-bold text-xs text-foreground-secondary">
          {gt("Subagent work")}
        </Text>
        <Button
          label={gt("Refresh")}
          tone="secondary"
          disabled={query.isPending}
          onPress={query.refresh}
        />
      </View>
      {query.error !== null ? (
        <Text selectable className="font-sans text-sm text-danger-foreground">
          {query.error}
        </Text>
      ) : children === undefined ? (
        <Text className="font-sans text-sm text-foreground-secondary">
          <T>Loading…</T>
        </Text>
      ) : children.length === 0 ? (
        <Text className="font-sans text-sm text-foreground-secondary">
          <T>The provider has no record of which subagents this call started.</T>
        </Text>
      ) : (
        children.map((child) => (
          <NativeChildSection
            key={child.conversationId}
            child={child}
            showHeader={children.length > 1}
          />
        ))
      )}
    </View>
  );
}

function NativeChildSection(props: {
  readonly child: OrchestrationV2NativeChildWork;
  readonly showHeader: boolean;
}) {
  const gt = useGT();
  const { child } = props;
  const split = child.steps === null ? null : splitNativeChildWorkSteps(child.steps);

  return (
    <View className="gap-2.5">
      {props.showHeader ? (
        <View className="gap-1">
          <Text className="font-t3-bold text-sm text-foreground">
            {child.role || gt("Subagent")}
          </Text>
          {child.prompt.trim().length > 0 ? (
            <Text selectable className="font-sans text-xs text-foreground-secondary">
              {child.prompt}
            </Text>
          ) : null}
        </View>
      ) : null}
      {child.truncated ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Earlier steps are not shown.</T>
        </Text>
      ) : null}
      {split === null ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>No transcript yet.</T>
        </Text>
      ) : (
        <>
          {split.processSteps.length > 0 ? (
            <View className="gap-1.5 border-l border-border ps-3">
              {split.processSteps.map((step) => (
                <NativeChildStepRow key={step.index} step={step} />
              ))}
            </View>
          ) : null}
          {split.finalReplyText !== null ? (
            <Text selectable className="pt-1 font-sans text-sm leading-6 text-foreground">
              {split.finalReplyText}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}

function NativeChildStepRow(props: { readonly step: OrchestrationV2NativeChildStep }) {
  const { step } = props;
  const [expanded, setExpanded] = useState(false);
  const label = formatNativeChildStepLabel(step.type);
  const statusSuffix =
    step.status !== null && step.status !== "DONE"
      ? ` · ${formatNativeChildStepLabel(step.status)}`
      : "";
  const summary = summarizeNativeChildStep(step);
  const hasDetails =
    step.toolCalls.length > 0 || (step.text !== null && step.text.trim().length > 0);

  if (!hasDetails) {
    return (
      <Text className="font-t3-bold text-xs text-foreground-secondary">
        {label}
        {statusSuffix}
      </Text>
    );
  }

  return (
    <View className="rounded-lg bg-card-alt px-2.5 py-1.5">
      <Pressable
        onPress={() => setExpanded((value) => !value)}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
      >
        <View className="flex-row items-center gap-1.5">
          <Text className="font-t3-bold text-xs text-foreground-secondary">
            {label}
            {statusSuffix}
          </Text>
          <Text numberOfLines={1} className="min-w-0 flex-1 font-mono text-xs text-foreground">
            {summary}
          </Text>
        </View>
      </Pressable>
      {expanded ? (
        <View className="mt-2 gap-1.5">
          {step.toolCalls.length === 0 ? null : (
            <Text selectable className="font-mono text-xs text-foreground">
              {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
            </Text>
          )}
          {step.text === null || step.text.trim().length === 0 ? null : (
            <Text selectable className="font-mono text-xs text-foreground">
              {step.text}
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
