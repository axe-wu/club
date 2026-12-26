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
import { T, useGT } from "gt-react";
import { ChevronRightIcon, ListTreeIcon, RefreshCwIcon } from "lucide-react";
import { useEffect } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { MESSAGE_HEADING_LEVEL } from "./TimelineRowParts";

const ACTIVE_POLL_INTERVAL_MS = 3_000;

/**
 * Inline read-only process view for provider-native subagents (e.g. Antigravity)
 * whose child sessions are read on demand from disk instead of streamed over ACP.
 */
export function NativeChildWorkInline(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly active?: boolean | undefined;
  readonly cwd?: string | undefined;
}) {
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
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        refresh();
      }
    }, ACTIVE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [props.active, refresh]);

  const children = query.data?.children;

  return (
    <section data-native-child-work-inline="" className="mt-1 mb-4 flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <ListTreeIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            <T>Subagent work</T>
          </span>
        </div>
        <Button size="xs" variant="ghost-muted" disabled={query.isPending} onClick={query.refresh}>
          <RefreshCwIcon
            className={query.isPending ? "size-3 animate-spin" : "size-3"}
            aria-hidden="true"
          />
          <T>Refresh</T>
        </Button>
      </div>
      {query.error !== null ? (
        <p className="text-sm text-destructive-foreground">{query.error}</p>
      ) : children === undefined ? (
        <p className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : children.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>The provider has no record of which subagents this call started.</T>
        </p>
      ) : (
        children.map((child) => (
          <NativeChildSection
            key={child.conversationId}
            child={child}
            showHeader={children.length > 1}
            cwd={props.cwd}
          />
        ))
      )}
    </section>
  );
}

function NativeChildSection(props: {
  readonly child: OrchestrationV2NativeChildWork;
  readonly showHeader: boolean;
  readonly cwd: string | undefined;
}) {
  const { child } = props;
  const gt = useGT();
  const role = child.role || gt("Subagent");
  const split = child.steps === null ? null : splitNativeChildWorkSteps(child.steps);

  return (
    <div aria-label={role} className="flex min-w-0 flex-col gap-3">
      {props.showHeader ? (
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-medium text-foreground">{role}</h3>
          {child.prompt.trim().length > 0 ? (
            <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
              {child.prompt}
            </p>
          ) : null}
        </div>
      ) : null}
      {child.truncated ? (
        <p className="text-xs text-muted-foreground">
          <T>Earlier steps are not shown.</T>
        </p>
      ) : null}
      {split === null ? (
        <p className="text-xs text-muted-foreground">
          <T>No transcript yet.</T>
        </p>
      ) : (
        <>
          {split.processSteps.length > 0 ? (
            <ol className="m-0 flex list-none flex-col gap-1.5 border-s border-border/70 ps-3">
              {split.processSteps.map((step) => (
                <NativeChildStepRow key={step.index} step={step} />
              ))}
            </ol>
          ) : null}
          {split.finalReplyText !== null ? (
            <div data-native-child-final-reply="" className="min-w-0 pt-1">
              <ChatMarkdown
                text={split.finalReplyText}
                cwd={props.cwd}
                headingLevelOffset={MESSAGE_HEADING_LEVEL}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function NativeChildStepRow(props: { readonly step: OrchestrationV2NativeChildStep }) {
  const { step } = props;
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
      <li className="flex min-w-0 items-center gap-1.5 py-0.5 text-xs text-muted-foreground">
        <span className="font-medium">
          {label}
          {statusSuffix}
        </span>
      </li>
    );
  }

  return (
    <li className="min-w-0">
      <details className="group rounded-lg bg-muted/30 px-2.5 py-1.5">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            className="size-3 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90"
            aria-hidden="true"
          />
          <span className="shrink-0 font-medium text-muted-foreground">
            {label}
            {statusSuffix}
          </span>
          <span className="min-w-0 truncate font-mono text-foreground/85">{summary}</span>
        </summary>
        <div className="mt-2 flex min-w-0 flex-col gap-1.5 ps-4.5">
          {step.toolCalls.length === 0 ? null : (
            <code className="block max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground">
              {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
            </code>
          )}
          {step.text === null || step.text.trim().length === 0 ? null : (
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">
              {step.text}
            </pre>
          )}
        </div>
      </details>
    </li>
  );
}
