import { useAtomValue } from "@effect/atom-react";
import {
  describeClubConfirmBatchItem,
  describeClubConfirmPending,
  formatClubConfirmSettledLabel,
  formatClubConfirmSourceLabel,
  type ClubConfirmRequestItem,
} from "@t3tools/client-runtime/club-request-cards";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ClockIcon,
  Loader2Icon,
  MinusIcon,
  XIcon,
} from "lucide-react";
import { T, useMessages } from "gt-react";
import { useState } from "react";

import { WorkLogRow } from "../components/chat/WorkLog";
import { Button } from "../components/ui/button";
import { clubLearnEnvironment } from "../state/clubLearn";
import { useAtomCommand } from "../state/use-atom-command";
import {
  ClubCustodyConfirmCard,
  ClubCustodyExecutedCard,
  ClubOutreachConfirmCard,
  ClubOutreachProgressCard,
} from "./ClubOutreach";

type BatchItem = NonNullable<ClubConfirmRequestItem["batchItems"]>[number];

const BATCH_TONE_CLASS = {
  done: "text-emerald-600 dark:text-emerald-400",
  failed: "text-destructive",
  muted: "text-muted-foreground",
} as const;

function BatchItemsList(props: {
  readonly items: ReadonlyArray<BatchItem>;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const resolve = useMessages();
  return (
    <div className="flex min-w-0 flex-col gap-1 border-l-2 border-border py-0.5 pl-3">
      {props.items.map((entry, index) => {
        const status = describeClubConfirmBatchItem(entry, resolve);
        const targetThreadId = entry.threadId;
        const canOpen = targetThreadId !== undefined && props.onOpenThread !== undefined;
        return (
          <div
            key={`${entry.threadId ?? entry.taskNumber ?? index}`}
            className="flex min-w-0 items-center justify-between gap-2 py-1 text-xs"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {entry.taskNumber !== undefined ? (
                <span className="shrink-0 font-mono text-2xs font-medium text-primary">
                  #{entry.taskNumber}
                </span>
              ) : null}
              {canOpen ? (
                <button
                  type="button"
                  onClick={() => props.onOpenThread?.(targetThreadId)}
                  className="min-w-0 truncate text-left font-medium text-foreground underline-offset-2 hover:underline"
                >
                  {entry.title}
                </button>
              ) : (
                <span className="min-w-0 truncate font-medium text-foreground">{entry.title}</span>
              )}
              {entry.agentName ? (
                <span className="shrink-0 text-2xs text-muted-foreground">· {entry.agentName}</span>
              ) : null}
            </div>
            <span className={`shrink-0 text-2xs font-medium ${BATCH_TONE_CLASS[status.tone]}`}>
              {status.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ClubConfirmRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ClubConfirmRequestItem;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { item, onOpenThread } = props;
  const resolve = useMessages();
  const custodyForm = item.custodyForm;
  if (custodyForm && item.confirmStatus === "pending") {
    return (
      <ClubCustodyConfirmCard environmentId={props.environmentId} item={item} form={custodyForm} />
    );
  }
  if (custodyForm && item.confirmStatus === "executed") {
    return <ClubCustodyExecutedCard item={item} form={custodyForm} />;
  }
  const outreachForm = item.outreachForm;
  if (outreachForm && item.confirmStatus === "pending") {
    return (
      <ClubOutreachConfirmCard
        environmentId={props.environmentId}
        item={item}
        form={outreachForm}
      />
    );
  }
  if (
    (outreachForm?.outreachId || outreachForm?.localThreadId) &&
    item.confirmStatus === "executed"
  ) {
    return <ClubOutreachProgressCard item={item} form={outreachForm} onOpenThread={onOpenThread} />;
  }
  if (item.confirmStatus === "executing") {
    return (
      <div
        data-v2-item-type={item.type}
        data-club-confirm-status={item.confirmStatus}
        className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/70 bg-card p-3.5"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Loader2Icon
            aria-hidden
            className="size-4 shrink-0 motion-safe:visible-animate-spin text-primary"
          />
          <span className="text-xs font-medium text-muted-foreground">
            <T>Running the confirmed action…</T>
          </span>
        </div>
        <p className="text-sm font-medium leading-snug text-foreground">{item.title}</p>
        {item.batchItems && item.batchItems.length > 0 ? (
          <BatchItemsList items={item.batchItems} onOpenThread={onOpenThread} />
        ) : null}
      </div>
    );
  }
  const pendingState = describeClubConfirmPending(item, resolve);
  if (item.confirmStatus !== "pending" && !pendingState.hasRecoveryActions) {
    const label = formatClubConfirmSettledLabel(item, resolve);
    if (pendingState.showDetailedBatch) {
      const isFailed = item.confirmStatus === "failed";
      const Icon = isFailed ? AlertCircleIcon : CheckIcon;
      return (
        <div
          data-v2-item-type={item.type}
          data-club-confirm-status={item.confirmStatus}
          className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/60 bg-card/60 p-3.5"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              aria-hidden
              className={`size-3.5 shrink-0 ${isFailed ? "text-destructive" : "text-icon-muted"}`}
            />
            <span className="min-w-0 truncate text-xs font-medium text-foreground">{label}</span>
          </div>
          <BatchItemsList items={item.batchItems!} onOpenThread={onOpenThread} />
        </div>
      );
    }
    const Icon =
      item.confirmStatus === "approved" || item.confirmStatus === "executed"
        ? CheckIcon
        : item.confirmStatus === "failed"
          ? AlertCircleIcon
          : item.confirmStatus === "declined"
            ? XIcon
            : item.confirmStatus === "expired"
              ? ClockIcon
              : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        data-club-confirm-status={item.confirmStatus}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={label}
      />
    );
  }
  return (
    <PendingConfirmRequest
      environmentId={props.environmentId}
      item={item}
      onOpenThread={onOpenThread}
    />
  );
}

function PendingConfirmRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ClubConfirmRequestItem;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { environmentId, item, onOpenThread } = props;
  const canAnswer = useAtomValue(
    clubLearnEnvironment.answerConfirmRequest.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(clubLearnEnvironment.answerConfirmRequest, {
    label: "club confirm answer",
    reportFailure: false,
    reportDefect: false,
  });
  const resolve = useMessages();
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sourceLabel = formatClubConfirmSourceLabel(item, resolve);
  const pending = describeClubConfirmPending(item, resolve);
  const customActions = item.actions && item.actions.length > 0 ? item.actions : null;

  const submit = async (decision: "approve" | "decline", actionId?: string) => {
    if (submitting !== null) return;
    setSubmitting(actionId ?? decision);
    setError(null);
    const result = await answer({
      environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        decision,
        ...(actionId === undefined ? {} : { actionId }),
      },
    }).finally(() => setSubmitting(null));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return (
    <div
      data-v2-item-type={item.type}
      data-club-confirm-card=""
      data-club-confirm-status={item.confirmStatus}
      className="flex min-w-0 flex-col gap-2.5 rounded-2xl border border-border/70 bg-card p-3.5"
    >
      {pending.hasRecoveryActions || sourceLabel !== null ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          {pending.hasRecoveryActions ? (
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircleIcon aria-hidden className="size-4 shrink-0 text-destructive" />
              <span className="text-xs font-medium text-muted-foreground">{pending.heading}</span>
            </div>
          ) : null}
          {sourceLabel !== null ? (
            item.sourceThreadId && onOpenThread ? (
              <button
                type="button"
                onClick={() => onOpenThread(item.sourceThreadId!)}
                className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <span className="truncate">{sourceLabel}</span>
                <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
              </button>
            ) : (
              <span className="truncate text-2xs text-muted-foreground">{sourceLabel}</span>
            )
          ) : null}
        </div>
      ) : null}
      <p className="text-sm font-medium leading-snug text-foreground">{item.title}</p>
      {item.batchItems && item.batchItems.length > 0 ? (
        <BatchItemsList items={item.batchItems} onOpenThread={onOpenThread} />
      ) : item.detail.trim() ? (
        <p className="border-l-2 border-border py-0.5 pl-3 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {item.detail}
        </p>
      ) : null}
      {pending.hasRecoveryActions && item.failure ? (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          {item.failure}
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {canAnswer ? (
        customActions !== null ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            {customActions.map((action) => (
              <Button
                key={action.id}
                type="button"
                size="xs"
                variant={
                  action.variant === "primary"
                    ? "default"
                    : action.variant === "secondary"
                      ? "outline"
                      : "ghost-muted"
                }
                disabled={submitting !== null}
                onClick={() => void submit("approve", action.id)}
              >
                {submitting === action.id ? pending.runningLabel : action.label}
              </Button>
            ))}
          </div>
        ) : (
          <div className="flex min-w-0 items-center justify-end gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={submitting !== null}
              onClick={() => void submit("decline")}
            >
              {pending.declineLabel}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={submitting !== null}
              onClick={() => void submit("approve")}
            >
              {submitting === "approve" ? pending.runningLabel : pending.approveLabel}
            </Button>
          </div>
        )
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>This connection is read-only. Handle it on desktop or mobile.</T>
        </p>
      )}
    </div>
  );
}
