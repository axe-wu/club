import {
  CLUB_OUTREACH_HOUR_OPTIONS,
  CLUB_OUTREACH_MINUTE_OPTIONS,
  clubCustodyRemainingLabel,
  clubOutreachDurationLabel,
  clubOutreachEndNote,
  clubOutreachOwnerBudgetLabel,
  clubOutreachStateLabel,
  clubOutreachTone,
  combineClubOutreachTtlMinutes,
  isClubOutreachEnded,
  snapClubOutreachTtlMinutes,
  splitClubOutreachTtlMinutes,
} from "@t3tools/client-runtime/club-hub-outreach";
import type {
  ClubConfirmCustodyValues,
  ClubConfirmOutreachValues,
  HubCustodyConfig,
  HubOutreach,
  HubRoomAttachment,
  OrchestrationV2ClubCustodyForm,
  OrchestrationV2ClubOutreachForm,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Pressable, ScrollView, View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  clubOutreachDraftFromForm,
  clubOutreachEffortChoices,
  clubOutreachTargetChoiceKey,
  clubOutreachTargetChoices,
  type ClubOutreachDraft,
} from "@t3tools/client-runtime/club-outreach-form";
import {
  clubOutreachDraftProblem,
  clubOutreachValuesFromDraft,
  selectClubOutreachModel,
} from "../club/clubOutreachForm";

const SEND_SYMBOL: AppSymbolName = "bubble.left.and.bubble.right";
const WHEEL_ITEM_HEIGHT = 36;

function MobileDurationWheelColumn(props: {
  readonly label: string;
  readonly options: ReadonlyArray<number>;
  readonly value: number;
  readonly format: (option: number) => string;
  readonly disabledOption?: ((option: number) => boolean) | undefined;
  readonly onChange: (next: number) => void;
}) {
  const { label, options, value, format, disabledOption, onChange } = props;
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const momentumActiveRef = useRef(false);
  const selfCommittedRef = useRef<number | null>(null);

  const alignToValue = (animated: boolean) => {
    const index = options.indexOf(value);
    if (index >= 0) {
      scrollRef.current?.scrollTo({ y: index * WHEEL_ITEM_HEIGHT, animated });
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 外部值变更时将原生 ScrollView 滚动位置对齐到当前选项；来自本滚轮滑动/点击的变更不打断惯性或平滑动画。
  useEffect(() => {
    if (selfCommittedRef.current === value) {
      selfCommittedRef.current = null;
      return;
    }
    const index = options.indexOf(value);
    if (index >= 0) {
      scrollRef.current?.scrollTo({ y: index * WHEEL_ITEM_HEIGHT, animated: false });
    }
  }, [options, value]);

  const commitOffset = (y: number) => {
    const index = Math.min(options.length - 1, Math.max(0, Math.round(y / WHEEL_ITEM_HEIGHT)));
    const next = options[index];
    if (next === undefined) return;
    if (disabledOption?.(next)) {
      alignToValue(true);
      return;
    }
    if (next !== value) {
      selfCommittedRef.current = next;
      onChange(next);
    }
  };

  return (
    <View className="flex-1 items-center gap-1">
      <Text className="font-sans text-xs text-foreground-muted">{label}</Text>
      <View className="h-[108px] w-full overflow-hidden rounded-xl border border-border bg-card">
        <View
          pointerEvents="none"
          className="absolute inset-x-1 top-[36px] h-[36px] rounded-lg bg-foreground/5"
        />
        <ScrollView
          ref={scrollRef}
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
          snapToInterval={WHEEL_ITEM_HEIGHT}
          decelerationRate="fast"
          contentContainerStyle={{ paddingVertical: WHEEL_ITEM_HEIGHT }}
          onLayout={() => alignToValue(false)}
          onScrollBeginDrag={() => {
            momentumActiveRef.current = false;
          }}
          onMomentumScrollBegin={() => {
            momentumActiveRef.current = true;
          }}
          onMomentumScrollEnd={(event) => {
            momentumActiveRef.current = false;
            commitOffset(event.nativeEvent.contentOffset.y);
          }}
          onScrollEndDrag={(event) => {
            const velocityY = event.nativeEvent.velocity?.y ?? 0;
            if (!momentumActiveRef.current && Math.abs(velocityY) < 0.05) {
              commitOffset(event.nativeEvent.contentOffset.y);
            }
          }}
        >
          {options.map((option, index) => {
            const selected = option === value;
            const optionDisabled = disabledOption?.(option) === true;
            return (
              <Pressable
                key={option}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: optionDisabled }}
                disabled={optionDisabled}
                onPress={() => {
                  if (optionDisabled || option === value) return;
                  selfCommittedRef.current = option;
                  onChange(option);
                  scrollRef.current?.scrollTo({ y: index * WHEEL_ITEM_HEIGHT, animated: true });
                }}
                style={{ height: WHEEL_ITEM_HEIGHT, opacity: optionDisabled ? 0.3 : 1 }}
                className="items-center justify-center"
              >
                <Text
                  className={
                    selected
                      ? "font-t3-bold text-sm text-foreground"
                      : "font-sans text-xs text-foreground-muted"
                  }
                >
                  {format(option)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    </View>
  );
}

/** Compact trigger chip that expands a dual-column hour + minute scroll wheel on mobile. */
export function MobileOutreachDurationPicker(props: {
  readonly valueMinutes: number;
  readonly label?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly onChange: (nextMinutes: number) => void;
}) {
  const { valueMinutes, label, disabled, onChange } = props;
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { hours, minutes } = splitClubOutreachTtlMinutes(snapClubOutreachTtlMinutes(valueMinutes));
  const maxHours = CLUB_OUTREACH_HOUR_OPTIONS.at(-1) ?? 72;

  return (
    <View className="gap-2">
      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        onPress={() => setExpanded((current) => !current)}
        className="self-start rounded-full border border-border bg-card px-3 py-1.5"
      >
        <Text className="font-t3-bold text-xs text-foreground">
          {label ??
            gt("Time limit: {duration}", {
              duration: clubOutreachDurationLabel(valueMinutes, m),
            })}
        </Text>
      </Pressable>
      {expanded && !disabled ? (
        <View className="flex-row gap-3">
          <MobileDurationWheelColumn
            label={gt("Hours")}
            options={CLUB_OUTREACH_HOUR_OPTIONS}
            value={hours}
            format={(hour) => gt("{hour}h", { hour })}
            onChange={(nextHours) => onChange(combineClubOutreachTtlMinutes(nextHours, minutes))}
          />
          <MobileDurationWheelColumn
            label={gt("Minutes")}
            options={CLUB_OUTREACH_MINUTE_OPTIONS}
            value={minutes}
            format={(minute) => gt("{minute}m", { minute: String(minute).padStart(2, "0") })}
            disabledOption={(minute) =>
              (hours === 0 && minute === 0) || (hours >= maxHours && minute > 0)
            }
            onChange={(nextMinutes) => onChange(combineClubOutreachTtlMinutes(hours, nextMinutes))}
          />
        </View>
      ) : null}
    </View>
  );
}

function Chip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.selected
          ? "rounded-full border border-foreground bg-card px-3 py-1.5"
          : "rounded-full border border-border bg-card px-3 py-1.5"
      }
    >
      <Text
        className={
          props.selected
            ? "font-t3-bold text-xs text-foreground"
            : "font-sans text-xs text-foreground"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function FieldLabel(props: { readonly children: string }) {
  return <Text className="font-sans text-xs text-foreground-muted">{props.children}</Text>;
}

/** The Owner's editable outreach card: who, why, the opening line, budget and model, then send. */
export function ClubOutreachConfirmForm(props: {
  readonly title: string;
  readonly form: OrchestrationV2ClubOutreachForm;
  readonly iconColor: ColorValue;
  readonly canAnswer: boolean;
  readonly onAnswer: (
    approve: boolean,
    values?: ClubConfirmOutreachValues,
  ) => Promise<string | null>;
}) {
  const { form } = props;
  const gt = useGT();
  const [draft, setDraft] = useState<ClubOutreachDraft>(() => clubOutreachDraftFromForm(form));
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const targets = clubOutreachTargetChoices(form);
  const efforts = clubOutreachEffortChoices(form, draft.model);
  const selectedModelLabel =
    form.models.find((choice) => choice.id === draft.model)?.label ?? draft.model;
  const selectedEffortLabel = efforts.find((effort) => effort.id === draft.effort)?.label;
  const busy = submitting !== null;
  const editable = props.canAnswer && !busy;

  const answer = async (approve: boolean) => {
    if (inFlight.current) return;
    if (approve) {
      const problem = clubOutreachDraftProblem(draft);
      if (problem !== null) {
        setError(
          problem === "goal" ? gt("Fill in the goal first") : gt("Fill in the opening line first"),
        );
        return;
      }
    }
    inFlight.current = true;
    setSubmitting(approve ? "approve" : "decline");
    setError(null);
    const failure = await props
      .onAnswer(approve, approve ? clubOutreachValuesFromDraft(form, draft) : undefined)
      .finally(() => {
        inFlight.current = false;
        setSubmitting(null);
      });
    setError(failure);
  };

  const targetChipLabel = (target: (typeof targets)[number]) => {
    if (target.targetKind === "own_agent") return `${target.name} · ${gt("My Agent")}`;
    if (target.targetKind === "other_agent") {
      const sub = target.ownerName
        ? gt("{owner}'s agent", { owner: target.ownerName })
        : gt("Agent", { $context: "label for a colleague's agent in a DM" });
      return `${target.name} · ${sub}`;
    }
    return target.account ? `${target.name} · ${target.account}` : target.name;
  };
  const selectedKey = clubOutreachTargetChoiceKey({
    targetKind: draft.targetKind,
    userId: draft.targetUserId,
    agentId: draft.targetAgentId,
  });

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row items-center gap-1.5">
          <SymbolView name={SEND_SYMBOL} size={13} tintColor={props.iconColor} type="monochrome" />
          <Text className="flex-1 font-t3-bold text-base text-foreground" numberOfLines={1}>
            {props.title}
          </Text>
        </View>
        {targets.length === 1 ? (
          <View className="rounded-full bg-card px-2.5 py-0.5">
            <Text className="font-sans text-xs text-foreground">
              {targetChipLabel(targets[0]!)}
            </Text>
          </View>
        ) : null}
      </View>

      {targets.length > 1 ? (
        <View className="gap-1.5">
          <FieldLabel>{gt("Colleague")}</FieldLabel>
          <View className="flex-row flex-wrap gap-2">
            {targets.map((target) => (
              <Chip
                key={target.key}
                label={targetChipLabel(target)}
                selected={selectedKey === target.key}
                disabled={!editable}
                onPress={() =>
                  setDraft({
                    ...draft,
                    targetKind: target.targetKind,
                    targetUserId: target.userId,
                    targetAgentId: target.agentId,
                  })
                }
              />
            ))}
          </View>
        </View>
      ) : null}

      <View className="gap-1.5">
        <FieldLabel>
          {gt("Goal", { $context: "what the agent should achieve in the chat" })}
        </FieldLabel>
        <TextInput
          multiline
          accessibilityLabel={gt("Outreach goal")}
          value={draft.goal}
          onChangeText={(goal) => setDraft({ ...draft, goal })}
          editable={editable}
          textAlignVertical="top"
          className="min-h-14 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm leading-5"
        />
      </View>

      <View className="gap-1.5">
        <FieldLabel>{gt("Opening line")}</FieldLabel>
        <TextInput
          multiline
          accessibilityLabel={gt("Opening line")}
          value={draft.openingText}
          onChangeText={(openingText) => setDraft({ ...draft, openingText })}
          editable={editable}
          textAlignVertical="top"
          className="min-h-14 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm leading-5"
        />
      </View>

      <View className="gap-2">
        <FieldLabel>{gt("Budget")}</FieldLabel>
        <View className="flex-row flex-wrap gap-2">
          {form.maxTurnsOptions.map((turns) => (
            <Chip
              key={`turns-${turns}`}
              label={gt("{count, plural, one {{count} round} other {{count} rounds}}", {
                count: turns,
              })}
              selected={draft.maxTurns === turns}
              disabled={!editable}
              onPress={() => setDraft({ ...draft, maxTurns: turns })}
            />
          ))}
        </View>
        <MobileOutreachDurationPicker
          valueMinutes={draft.ttlMinutes}
          disabled={!editable}
          onChange={(ttlMinutes) => setDraft({ ...draft, ttlMinutes })}
        />
      </View>

      {draft.targetKind !== "own_agent" ? (
        <View className="gap-2">
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowAdvanced((current) => !current)}
            className="self-start"
          >
            <Text className="font-sans text-xs text-foreground-muted">
              {selectedEffortLabel
                ? gt("Model: {model} · {effort}", {
                    model: selectedModelLabel,
                    effort: selectedEffortLabel,
                  })
                : gt("Model: {model}", { model: selectedModelLabel })}
            </Text>
          </Pressable>
          {showAdvanced ? (
            <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
              <FieldLabel>{gt("Model")}</FieldLabel>
              <View className="flex-row flex-wrap gap-2">
                {form.models.map((model) => (
                  <Chip
                    key={model.id}
                    label={model.label}
                    selected={draft.model === model.id}
                    disabled={!editable || form.models.length < 2}
                    onPress={() => setDraft(selectClubOutreachModel(form, draft, model.id))}
                  />
                ))}
              </View>
              {efforts.length > 0 ? (
                <>
                  <FieldLabel>{gt("Thinking depth")}</FieldLabel>
                  <View className="flex-row flex-wrap gap-2">
                    {efforts.map((effort) => (
                      <Chip
                        key={effort.id}
                        label={effort.label}
                        selected={draft.effort === effort.id}
                        disabled={!editable}
                        onPress={() => setDraft({ ...draft, effort: effort.id })}
                      />
                    ))}
                  </View>
                </>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {error !== null ? (
        <Text className="font-sans text-sm text-danger-foreground">{error}</Text>
      ) : null}
      {props.canAnswer ? (
        <View className="flex-row items-center justify-end gap-2">
          <Button
            label={gt("Cancel")}
            tone="text"
            size="compact"
            disabled={busy}
            onPress={() => void answer(false)}
          />
          <Button
            label={gt("Send out", { $context: "send an agent out to chat with a colleague" })}
            tone="primary"
            size="compact"
            loading={submitting === "approve"}
            disabled={submitting === "decline"}
            onPress={() => void answer(true)}
          />
        </View>
      ) : (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt("This connection is read-only. Handle this on your own device.")}
        </Text>
      )}
    </View>
  );
}

/** Progress of a sent-out agent in the Owner's DM; tapping opens the outreach task. */
export function ClubOutreachProgressCard(props: {
  readonly form: OrchestrationV2ClubOutreachForm;
  readonly outreach: HubOutreach | null;
  readonly fallbackSummary?: string | undefined;
  readonly nowMs: number;
  readonly iconColor: ColorValue;
  readonly onOpen?: (() => void) | undefined;
  readonly renderAttachments?:
    | ((roomId: string, attachments: ReadonlyArray<HubRoomAttachment>) => ReactNode)
    | undefined;
}) {
  const { form, outreach } = props;
  const gt = useGT();
  const m = useMessages();
  const tone = outreach ? clubOutreachTone(outreach) : "running";
  const ended = outreach ? isClubOutreachEnded(outreach.state) : false;
  const endNote = outreach ? clubOutreachEndNote(outreach, m) : null;
  const summary = outreach?.summary?.trim();
  const receivedFiles = outreach?.attachments ?? [];
  const summaryHeader = (
    <View className="gap-2">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row items-center gap-1.5">
          <SymbolView name={SEND_SYMBOL} size={13} tintColor={props.iconColor} type="monochrome" />
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {gt("Outreach · {name}", { name: form.targetName })}
          </Text>
        </View>
        {outreach ? (
          <Text
            className={
              outreach.state === "pending_approval"
                ? "font-sans text-xs font-semibold text-foreground-muted"
                : tone === "warning"
                  ? "font-sans text-xs font-semibold text-danger-foreground"
                  : tone === "running"
                    ? "font-sans text-xs font-semibold text-foreground"
                    : "font-sans text-xs text-foreground-muted"
            }
          >
            {clubOutreachStateLabel(outreach, m)}
          </Text>
        ) : null}
      </View>
      <Text className="font-t3-bold text-base text-foreground" numberOfLines={2}>
        {outreach?.goal ?? form.goal}
      </Text>
      {outreach ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {clubOutreachOwnerBudgetLabel(outreach, props.nowMs, m)}
        </Text>
      ) : props.fallbackSummary ? (
        <Text className="font-sans text-sm text-foreground-muted">{props.fallbackSummary}</Text>
      ) : null}
    </View>
  );
  return (
    <View
      className={
        tone === "warning" && outreach?.state !== "pending_approval"
          ? "mb-3 gap-2 rounded-[20px] border border-danger-border bg-card-alt p-4"
          : "mb-3 gap-2 rounded-[20px] border border-border bg-card-alt p-4"
      }
    >
      {props.onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityHint={gt("Opens the outreach task")}
          onPress={props.onOpen}
        >
          {summaryHeader}
        </Pressable>
      ) : (
        summaryHeader
      )}
      {outreach && receivedFiles.length > 0 ? (
        <View className="gap-1.5 rounded-xl bg-card px-3 py-2">
          <Text className="font-sans text-xs text-foreground-muted">
            {gt("Received files ({count})", { count: receivedFiles.length })}
          </Text>
          {props.renderAttachments ? (
            props.renderAttachments(outreach.roomId, receivedFiles)
          ) : (
            <View className="gap-1">
              {receivedFiles.map((file) => (
                <Text key={file.id} className="font-sans text-xs text-foreground" numberOfLines={1}>
                  {file.name}
                </Text>
              ))}
            </View>
          )}
        </View>
      ) : null}
      {ended ? (
        <View className="gap-1 rounded-xl bg-card px-3 py-2">
          <Text className="font-sans text-xs text-foreground-muted">{gt("Conclusion")}</Text>
          <Text className="font-sans text-sm leading-5 text-foreground" selectable>
            {summary || endNote || gt("No conclusion was generated.")}
          </Text>
          {summary && endNote ? (
            <Text className="font-sans text-xs text-foreground-muted">{endNote}</Text>
          ) : null}
          {outreach?.flagged ? (
            <Text className="font-sans text-xs text-danger-foreground" selectable>
              {gt("Flagged: {reason}", { reason: outreach.flagged })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Minimal custody confirmation card inside the Owner-Agent DM: duration + external note only. */
export function ClubCustodyConfirmForm(props: {
  readonly form: OrchestrationV2ClubCustodyForm;
  readonly canAnswer: boolean;
  readonly onAnswer: (
    approve: boolean,
    values?: ClubConfirmCustodyValues,
  ) => Promise<string | null>;
}) {
  const { form } = props;
  const gt = useGT();
  const [durationMinutes, setDurationMinutes] = useState(form.durationMinutes);
  const [greeting, setGreeting] = useState(form.greeting);
  const [submitting, setSubmitting] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const durationOptions = form.durationOptions.length > 0 ? form.durationOptions : [60, 120, 0];
  const editable = props.canAnswer && submitting === null;

  const durationLabel = (minutes: number) =>
    minutes === 0
      ? gt("Manual", { $context: "custody duration option" })
      : minutes >= 60 && minutes % 60 === 0
        ? gt("{hours}h", { hours: minutes / 60 })
        : gt("{minutes}m", { minutes });

  const answer = async (approve: boolean) => {
    if (inFlight.current) return;
    const trimmed = greeting.trim();
    if (approve && trimmed.length === 0) {
      setError(gt("Fill in the external note first"));
      return;
    }
    inFlight.current = true;
    setSubmitting(approve ? "approve" : "decline");
    setError(null);
    const failure = await props
      .onAnswer(approve, approve ? { durationMinutes, greeting: trimmed } : undefined)
      .finally(() => {
        inFlight.current = false;
        setSubmitting(null);
      });
    setError(failure);
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1.5">
        <FieldLabel>{gt("Duration")}</FieldLabel>
        <View className="flex-row flex-wrap gap-2">
          {durationOptions.map((minutes) => (
            <Chip
              key={minutes}
              label={durationLabel(minutes)}
              selected={durationMinutes === minutes}
              disabled={!editable}
              onPress={() => setDurationMinutes(minutes)}
            />
          ))}
        </View>
      </View>

      <View className="gap-1.5">
        <FieldLabel>{gt("External note")}</FieldLabel>
        <TextInput
          value={greeting}
          editable={editable}
          onChangeText={setGreeting}
          multiline
          className="min-h-14 rounded-xl border border-border bg-card px-3 py-2 font-sans text-sm text-foreground"
        />
      </View>

      {error ? <Text className="font-sans text-xs text-danger-foreground">{error}</Text> : null}

      {props.canAnswer ? (
        <View className="flex-row justify-end gap-2">
          <Button
            label={gt("Cancel", { $context: "custody card" })}
            tone="secondary"
            size="compact"
            disabled={submitting !== null}
            onPress={() => void answer(false)}
          />
          <Button
            label={
              submitting === "approve"
                ? gt("Starting…")
                : gt("Start custody", { $context: "custody card" })
            }
            size="compact"
            disabled={submitting !== null || greeting.trim().length === 0}
            onPress={() => void answer(true)}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Compact live custody card in the Owner-Agent DM after custody starts. */
export function ClubCustodyExecutedCard(props: {
  readonly form: OrchestrationV2ClubCustodyForm;
  readonly custody: HubCustodyConfig | null;
  readonly nowMs: number;
  readonly onStop: () => Promise<void>;
}) {
  const { form, custody } = props;
  const gt = useGT();
  const m = useMessages();
  const [stopping, setStopping] = useState(false);
  const isCurrentActive = custody?.active === true && custody.agentId === form.agentId;

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    await props.onStop().finally(() => setStopping(false));
  };

  return (
    <View className="mb-3 gap-2 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-t3-bold text-base text-foreground">{gt("Custody mode")}</Text>
        <Text
          className={
            isCurrentActive
              ? "font-sans text-xs font-medium text-warning-foreground"
              : "font-sans text-xs text-foreground-muted"
          }
        >
          {isCurrentActive && custody
            ? gt("On duty · {remaining}", {
                remaining: clubCustodyRemainingLabel(custody.expiresAt, props.nowMs, m),
              })
            : gt("Ended")}
        </Text>
      </View>
      <Text className="font-sans text-sm text-foreground-muted">{form.greeting}</Text>
      {isCurrentActive ? (
        <View className="flex-row justify-end">
          <Button
            label={stopping ? gt("Stopping…") : gt("End custody")}
            tone="danger"
            size="compact"
            disabled={stopping}
            onPress={() => void handleStop()}
          />
        </View>
      ) : null}
    </View>
  );
}
