import { clubOutreachThreadId } from "@t3tools/client-runtime/club-hub-outreach";
import {
  describeClubConfirmBatchItem,
  describeClubConfirmPending,
  describeClubMemoryCardCopy,
  describeClubMemoryScope,
  formatClubConfirmSettledLabel,
  formatClubConfirmSourceLabel,
  formatClubMemorySettledLabel,
  isClubMemoryRemoval,
  validateClubMemoryDecision,
  type ClubConfirmRequestItem,
  type ClubMemoryRequestStatus,
  type ClubMemoryRequestTarget,
} from "@t3tools/client-runtime/club-request-cards";
import type {
  ClubConfirmRequestAnswerInput,
  ClubLearnRequestAnswerInput,
  ClubMemoryScope,
  OrchestrationV2ClubConfirmRequestBatchItem,
  OrchestrationV2ProjectedTurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ClubCustodyExecuted, ClubOutreachProgress } from "../club/ClubOutreachProgress";
import {
  ClubCustodyConfirmForm,
  ClubOutreachConfirmForm,
  ClubOutreachProgressCard,
} from "./ClubOutreachCards";

export type ClubConfirmRequestAnswerHandler = (
  input: ClubConfirmRequestAnswerInput,
) => Promise<string | null>;

export interface ClubLearnRequestAnswerMeta {
  readonly scope?: ClubMemoryScope | undefined;
  readonly scopeId?: string | undefined;
}

export type ClubLearnRequestAnswerHandler = (
  input: ClubLearnRequestAnswerInput,
  meta?: ClubLearnRequestAnswerMeta,
) => Promise<string | null>;

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/** Single mobile memory request card shared by Agent DM/task threads and Hub group chats. */
export function ClubMemoryRequestCard(props: {
  readonly status: ClubMemoryRequestStatus;
  readonly summary: string;
  readonly scope?: ClubMemoryScope | undefined;
  readonly target?: ClubMemoryRequestTarget | undefined;
  readonly targetPath?: string | undefined;
  readonly oldContent?: string | undefined;
  readonly initialContent: string;
  readonly failure?: string | undefined;
  readonly iconColor: ColorValue;
  readonly leadingAccessory?: ReactNode | undefined;
  readonly readOnlyNotice?: string | undefined;
  readonly className?: string | undefined;
  readonly onSubmit?:
    | ((decision: "confirm" | "decline", editedContent?: string) => Promise<string | null>)
    | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(props.initialContent);
  const [submitting, setSubmitting] = useState<"confirm" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);

  if (props.status !== "pending") {
    return (
      <SettledRow
        icon={
          props.status === "saved" ? "checkmark" : props.status === "failed" ? "xmark" : "minus"
        }
        iconColor={props.iconColor}
        leadingAccessory={props.leadingAccessory}
        className={props.className}
        label={formatClubMemorySettledLabel(
          {
            ...props,
            status: props.status,
            isRemoval: isClubMemoryRemoval(props.oldContent, props.initialContent),
          },
          m,
        )}
      />
    );
  }

  const scopeInfo = describeClubMemoryScope(props, m);
  const copy = describeClubMemoryCardCopy(
    {
      editing,
      submittingConfirm: submitting === "confirm",
      isRemoval: isClubMemoryRemoval(props.oldContent, draft),
    },
    m,
  );

  const submit = async (decision: "confirm" | "decline") => {
    if (inFlight.current || props.onSubmit === undefined) return;
    const validation = validateClubMemoryDecision(
      { decision, oldContent: props.oldContent, initialContent: props.initialContent, draft },
      m,
    );
    if (!validation.ok) return setError(validation.error);
    inFlight.current = true;
    setSubmitting(decision);
    setError(null);
    const failure = await props.onSubmit(decision, validation.editedContent).finally(() => {
      inFlight.current = false;
      setSubmitting(null);
    });
    setError(failure);
  };

  return (
    <View
      className={`gap-3 rounded-[20px] border border-border bg-card-alt p-4 ${props.className ?? "mb-3"}`}
    >
      <View className="flex-row items-center gap-2">
        {props.leadingAccessory ?? (
          <SymbolView name="brain" size={14} tintColor={props.iconColor} type="monochrome" />
        )}
        <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={2}>
          {scopeInfo.heading}
        </Text>
        <View className="rounded-full border border-border px-2 py-0.5">
          <Text className="font-sans text-[11px] font-medium text-foreground-muted">
            {scopeInfo.badgeLabel}
          </Text>
        </View>
      </View>
      <Text className="font-t3-bold text-base text-foreground">{props.summary}</Text>
      {props.oldContent !== undefined ? (
        <View className="gap-2 border-t border-border pt-2">
          <Text
            className="font-sans text-xs leading-5 text-foreground-muted line-through"
            selectable
          >
            {props.oldContent}
          </Text>
          {editing ? (
            <TextInput
              multiline
              accessibilityLabel={copy.replaceAriaLabel}
              value={draft}
              onChangeText={setDraft}
              placeholder={copy.replacePlaceholder}
              textAlignVertical="top"
              editable={submitting === null}
              className="min-h-20 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm leading-5"
            />
          ) : draft.trim().length > 0 ? (
            <Text className="font-sans text-sm leading-5 text-foreground" selectable>
              {draft}
            </Text>
          ) : (
            <Text className="font-sans text-xs text-danger-foreground">{copy.removalNotice}</Text>
          )}
        </View>
      ) : editing ? (
        <TextInput
          multiline
          accessibilityLabel={copy.addAriaLabel}
          value={draft}
          onChangeText={setDraft}
          textAlignVertical="top"
          editable={submitting === null}
          className="min-h-20 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm leading-5"
        />
      ) : draft.trim() !== props.summary.trim() ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
          {draft}
        </Text>
      ) : null}
      {error !== null ? (
        <Text className="font-sans text-sm text-danger-foreground">{error}</Text>
      ) : null}
      {props.onSubmit !== undefined ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <Button
            label={copy.editToggle}
            tone="text"
            size="compact"
            disabled={submitting !== null}
            onPress={() => setEditing((v) => !v)}
          />
          <View className="ml-auto flex-row flex-wrap items-center justify-end gap-2">
            <Button
              label={copy.decline}
              tone="text"
              size="compact"
              disabled={submitting !== null}
              onPress={() => void submit("decline")}
            />
            <Button
              label={copy.confirmIdle}
              tone="primary"
              size="compact"
              loading={submitting === "confirm"}
              disabled={submitting === "decline"}
              onPress={() => void submit("confirm")}
            />
          </View>
        </View>
      ) : (
        <Text className="font-sans text-xs text-foreground-muted">
          {props.readOnlyNotice ??
            gt("This connection is read-only. Handle this on your own device.")}
        </Text>
      )}
    </View>
  );
}

function SettledRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly iconColor: ColorValue;
  readonly leadingAccessory?: ReactNode | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <View className={`min-h-9 flex-row items-center gap-2 px-1 ${props.className ?? "mb-3"}`}>
      {props.leadingAccessory}
      <SymbolView name={props.icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {props.label}
      </Text>
    </View>
  );
}

function ConfirmBatchList(props: {
  readonly items: ReadonlyArray<OrchestrationV2ClubConfirmRequestBatchItem>;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const m = useMessages();
  return (
    <View className="gap-1.5 rounded-xl bg-card px-3 py-2">
      {props.items.map((entry, index) => {
        const status = describeClubConfirmBatchItem(entry, m);
        const targetId = entry.threadId;
        const rowContent = (
          <View className="flex-row items-center justify-between gap-2 py-0.5">
            <View className="flex-1 flex-row items-center gap-1.5">
              {entry.taskNumber !== undefined ? (
                <Text className="font-mono text-xs font-semibold text-foreground">
                  #{entry.taskNumber}
                </Text>
              ) : null}
              <Text className="flex-1 font-sans text-sm text-foreground" numberOfLines={1}>
                {entry.title}
                {entry.agentName ? ` · ${entry.agentName}` : ""}
              </Text>
            </View>
            <Text
              className={
                status.tone === "failed"
                  ? "font-sans text-xs text-danger-foreground"
                  : status.tone === "done"
                    ? "font-sans text-xs text-foreground"
                    : "font-sans text-xs text-foreground-muted"
              }
            >
              {status.label}
            </Text>
          </View>
        );
        const key = `${entry.threadId ?? entry.taskNumber ?? index}`;
        return targetId !== undefined && props.onOpenThread !== undefined ? (
          <Pressable
            key={key}
            accessibilityRole="button"
            onPress={() => props.onOpenThread?.(targetId)}
          >
            {rowContent}
          </Pressable>
        ) : (
          <View key={key}>{rowContent}</View>
        );
      })}
    </View>
  );
}

function PendingConfirmCard(props: {
  readonly item: ClubConfirmRequestItem;
  readonly iconColor: ColorValue;
  readonly onAnswer?: ClubConfirmRequestAnswerHandler | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { item } = props;
  const gt = useGT();
  const m = useMessages();
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const pending = describeClubConfirmPending(item, m);
  const sourceLabel = formatClubConfirmSourceLabel(item, m);
  const customActions = item.actions && item.actions.length > 0 ? item.actions : null;

  const answer = async (approve: boolean, actionId?: string) => {
    if (inFlight.current || props.onAnswer === undefined) return;
    inFlight.current = true;
    setSubmittingKey(actionId ?? (approve ? "approve" : "decline"));
    setError(null);
    const failure = await props
      .onAnswer({
        threadId: item.threadId,
        turnItemId: item.id,
        decision: approve ? "approve" : "decline",
        ...(actionId === undefined ? {} : { actionId }),
      })
      .finally(() => {
        inFlight.current = false;
        setSubmittingKey(null);
      });
    setError(failure);
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="flex-row items-center gap-1.5">
          <SymbolView name={LOCK_SYMBOL} size={13} tintColor={props.iconColor} type="monochrome" />
          <Text className="font-sans text-xs text-foreground-muted">{pending.heading}</Text>
        </View>
        {sourceLabel ? (
          item.sourceThreadId && props.onOpenThread ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => props.onOpenThread?.(item.sourceThreadId!)}
            >
              <Text className="font-sans text-xs text-foreground-muted underline" numberOfLines={1}>
                {sourceLabel}
              </Text>
            </Pressable>
          ) : (
            <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
              {sourceLabel}
            </Text>
          )
        ) : null}
      </View>
      <Text className="font-t3-bold text-base text-foreground">{item.title}</Text>
      {item.batchItems && item.batchItems.length > 0 ? (
        <ConfirmBatchList items={item.batchItems} onOpenThread={props.onOpenThread} />
      ) : item.detail.trim() ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
          {item.detail}
        </Text>
      ) : null}
      {pending.hasRecoveryActions && item.failure ? (
        <Text className="font-sans text-sm text-danger-foreground" selectable>
          {item.failure}
        </Text>
      ) : null}
      {error !== null ? (
        <Text className="font-sans text-sm text-danger-foreground">{error}</Text>
      ) : null}
      {props.onAnswer !== undefined ? (
        customActions !== null ? (
          <View className="flex-row flex-wrap items-center justify-end gap-2">
            {customActions.map((action) => (
              <Button
                key={action.id}
                label={action.label}
                tone={
                  action.variant === "primary"
                    ? "primary"
                    : action.variant === "secondary"
                      ? "secondary"
                      : "text"
                }
                size="compact"
                loading={submittingKey === action.id}
                disabled={submittingKey !== null && submittingKey !== action.id}
                onPress={() => void answer(true, action.id)}
              />
            ))}
          </View>
        ) : (
          <View className="flex-row items-center justify-end gap-2">
            <Button
              label={pending.declineLabel}
              tone="text"
              size="compact"
              disabled={submittingKey !== null}
              onPress={() => void answer(false)}
            />
            <Button
              label={pending.approveLabel}
              tone="primary"
              size="compact"
              loading={submittingKey === "approve"}
              disabled={submittingKey !== null && submittingKey !== "approve"}
              onPress={() => void answer(true)}
            />
          </View>
        )
      ) : (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt("This connection is read-only. Handle this on your own device.")}
        </Text>
      )}
    </View>
  );
}

export function ClubConfirmRequestCard(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
  readonly onAnswer?: ClubConfirmRequestAnswerHandler | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props.projectedItem;
  if (item.type !== "club_confirm_request") return null;
  if (item.confirmStatus === "executing") {
    return (
      <View className="mb-3 gap-2 rounded-[20px] border border-border bg-card-alt p-4">
        <Text className="font-sans text-xs text-foreground-muted">
          {gt("Running the confirmed action…")}
        </Text>
        <Text className="font-t3-bold text-base text-foreground">{item.title}</Text>
        {item.batchItems && item.batchItems.length > 0 ? (
          <ConfirmBatchList items={item.batchItems} onOpenThread={props.onOpenThread} />
        ) : null}
      </View>
    );
  }
  const { custodyForm, outreachForm } = item;
  if (custodyForm !== undefined && item.confirmStatus === "pending") {
    return (
      <ClubCustodyConfirmForm
        form={custodyForm}
        canAnswer={props.onAnswer !== undefined}
        onAnswer={async (approve, values) =>
          (await props.onAnswer?.({
            threadId: item.threadId,
            turnItemId: item.id,
            decision: approve ? "approve" : "decline",
            ...(values === undefined ? {} : { custodyValues: values }),
          })) ?? null
        }
      />
    );
  }
  if (custodyForm !== undefined && item.confirmStatus === "executed") {
    return <ClubCustodyExecuted form={custodyForm} />;
  }
  if (outreachForm?.localThreadId !== undefined && item.confirmStatus === "executed") {
    const localThreadId = outreachForm.localThreadId;
    return (
      <ClubOutreachProgressCard
        form={outreachForm}
        outreach={null}
        fallbackSummary={item.resultSummary}
        nowMs={0}
        iconColor={props.iconColor}
        onOpen={props.onOpenThread ? () => props.onOpenThread?.(localThreadId) : undefined}
      />
    );
  }
  if (outreachForm?.outreachId !== undefined && item.confirmStatus === "executed") {
    const outreachId = outreachForm.outreachId;
    return (
      <ClubOutreachProgress
        outreachId={outreachId}
        form={outreachForm}
        fallbackSummary={item.resultSummary}
        iconColor={props.iconColor}
        onOpen={
          props.onOpenThread
            ? () => props.onOpenThread?.(clubOutreachThreadId(outreachId) as ThreadId)
            : undefined
        }
      />
    );
  }
  if (outreachForm !== undefined && item.confirmStatus === "pending") {
    return (
      <ClubOutreachConfirmForm
        title={item.title}
        form={outreachForm}
        iconColor={props.iconColor}
        canAnswer={props.onAnswer !== undefined}
        onAnswer={async (approve, values) =>
          (await props.onAnswer?.({
            threadId: item.threadId,
            turnItemId: item.id,
            decision: approve ? "approve" : "decline",
            ...(values === undefined ? {} : { outreachValues: values }),
          })) ?? null
        }
      />
    );
  }
  const pending = describeClubConfirmPending(item, m);
  if (item.confirmStatus !== "pending" && !pending.hasRecoveryActions) {
    const label = formatClubConfirmSettledLabel(item, m);
    if (pending.showDetailedBatch) {
      return (
        <View className="mb-3 gap-2 rounded-[18px] border border-border bg-card-alt p-3.5">
          <Text className="font-sans text-sm text-foreground-muted">{label}</Text>
          <ConfirmBatchList items={item.batchItems!} onOpenThread={props.onOpenThread} />
        </View>
      );
    }
    return (
      <SettledRow
        icon={
          item.confirmStatus === "approved" || item.confirmStatus === "executed"
            ? "checkmark"
            : item.confirmStatus === "declined" || item.confirmStatus === "failed"
              ? "xmark"
              : "minus"
        }
        iconColor={props.iconColor}
        label={label}
      />
    );
  }
  return (
    <PendingConfirmCard
      item={item}
      iconColor={props.iconColor}
      onAnswer={props.onAnswer}
      onOpenThread={props.onOpenThread}
    />
  );
}

export function ClubLearnRequestCard(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
  readonly onAnswer?: ClubLearnRequestAnswerHandler | undefined;
}) {
  const { item } = props.projectedItem;
  if (item.type !== "learn_request") return null;
  return (
    <ClubMemoryRequestCard
      status={item.learnStatus}
      summary={item.summary}
      scope={item.scope}
      target={item.target}
      targetPath={item.targetPath}
      oldContent={item.oldContent}
      initialContent={item.newContent ?? item.content}
      failure={item.failure}
      iconColor={props.iconColor}
      onSubmit={
        props.onAnswer
          ? (decision, editedContent) =>
              props.onAnswer!(
                {
                  threadId: item.threadId,
                  turnItemId: item.id,
                  decision,
                  ...(editedContent !== undefined ? { editedContent } : {}),
                },
                { scope: item.scope, scopeId: item.scopeId },
              )
          : undefined
      }
    />
  );
}
