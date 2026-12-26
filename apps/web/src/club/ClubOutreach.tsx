import { useOutreachProfile } from "./useOutreachProfile";
import { ClubAvatar } from "./ClubAvatar";
import { useAtomValue } from "@effect/atom-react";
import {
  CLUB_OUTREACH_HOUR_OPTIONS,
  CLUB_OUTREACH_MAX_TURNS,
  CLUB_OUTREACH_MINUTE_OPTIONS,
  canEditClubOutreach,
  canTargetEndClubOutreach,
  canTerminateClubOutreach,
  clubAgentDmOwnerLabel,
  clubCustodyRemainingLabel,
  clubOutreachColleagueBudgetLabel,
  clubOutreachDurationLabel,
  clubOutreachEndNote,
  clubOutreachOwnerBudgetLabel,
  clubOutreachRemainingTtlMinutes,
  clubOutreachStateLabel,
  clubOutreachThreadId,
  clubOutreachTone,
  collectOutreachDeliverables,
  combineClubOutreachTtlMinutes,
  isClubOutreachEnded,
  snapClubOutreachTtlMinutes,
  splitClubOutreachTtlMinutes,
  type ClubOutreachTone,
} from "@t3tools/client-runtime/club-hub-outreach";
import { localizeClubHubErrorMessage } from "@t3tools/client-runtime/club-hub-error-copy";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ThreadId,
  type EnvironmentId,
  type HubMessage,
  type HubOutreach,
  type HubRoom,
  type HubRoomAttachment,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BanIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ClockIcon,
  EllipsisIcon,
  Loader2Icon,
  MessageCircleOffIcon,
  MessagesSquareIcon,
  PaperclipIcon,
  PencilIcon,
  SendIcon,
  SquareIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { CLUB_HUB_USER_BASE_MARKDOWN_REMARK_PLUGINS } from "./clubHubMarkdown";
import { ExpandedImageDialog } from "../components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../components/chat/ExpandedImagePreview";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { toastManager } from "../components/ui/toast";
import { ensureLocalApi } from "../localApi";
import { cn } from "../lib/utils";
import { clubLearnEnvironment } from "../state/clubLearn";
import { useAtomCommand } from "../state/use-atom-command";
import { ClubAgentReply } from "./ClubCollaboration";
import { ClubRoomMessageAttachments } from "./ClubRoomAttachments";
import {
  clubHubOutreaches,
  clubHubSupportsOutreach,
  createClubHubRoom,
  endClubHubOutreach,
  hubMessageText,
  noteOnlyClubHubOutreach,
  setClubHubOutreachBlocked,
  stopClubHubCustody,
  terminateClubHubOutreach,
  updateClubHubOutreach,
  useClubHubCustody,
  useClubHubOutreach,
  useClubHubOutreachBlocked,
  useClubHubState,
} from "./clubHubStore";
import {
  clubOutreachDraftFromForm,
  clubOutreachEffortChoices,
  clubOutreachEffortForModel,
  clubOutreachTargetChoiceKey,
  clubOutreachTargetChoices,
  clubOutreachValuesFromDraft,
  type ClubOutreachDraft,
} from "@t3tools/client-runtime/club-outreach-form";
import { clubOutreachDraftProblem, mergeOutreachTranscript } from "./clubOutreach.logic";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";

type ConfirmRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "club_confirm_request" }
>;
type OutreachForm = NonNullable<ConfirmRequestItem["outreachForm"]>;
type CustodyForm = NonNullable<ConfirmRequestItem["custodyForm"]>;

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/** Ticks once a minute: budgets show whole hours or minutes. */
function useMinuteNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 外派进行中每分钟刷新剩余时长。
  useEffect(() => {
    if (!active) return;
    // The mount-time clock may be stale when the outreach starts running later.
    const first = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [active]);
  return now;
}

const TONE_CLASS: Record<ClubOutreachTone, string> = {
  running: "bg-info/10 text-info-foreground",
  done: "bg-success/10 text-success-foreground",
  warning: "bg-warning/12 text-warning-foreground",
  muted: "bg-muted text-muted-foreground",
};

function OutreachStateBadge({
  outreach,
}: {
  outreach: Pick<HubOutreach, "state" | "endReason" | "flagged">;
}) {
  const resolve = useMessages();
  const tone = clubOutreachTone(outreach);
  return (
    <span
      data-club-outreach-state={outreach.state}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium",
        TONE_CLASS[tone],
      )}
    >
      {tone === "running" ? (
        <Loader2Icon aria-hidden className="size-3 motion-safe:visible-animate-spin" />
      ) : null}
      {clubOutreachStateLabel(outreach, resolve)}
    </span>
  );
}

function FieldLabel({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="text-2xs font-medium text-muted-foreground">
      {children}
    </label>
  );
}

const WHEEL_ITEM_HEIGHT = 32;

function DurationWheelColumn(props: {
  readonly label: string;
  readonly options: ReadonlyArray<number>;
  readonly value: number;
  readonly format: (option: number) => string;
  readonly disabledOption?: ((option: number) => boolean) | undefined;
  readonly onChange: (next: number) => void;
}) {
  const { label, options, value, format, disabledOption, onChange } = props;
  const listRef = useRef<HTMLDivElement | null>(null);
  const settleTimer = useRef<number | null>(null);
  const programmaticTimer = useRef<number | null>(null);
  const programmatic = useRef(false);
  const selfCommittedValue = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 将滚动容器的 DOM scrollTop 与当前选中项对齐，并在卸载时重置锁和清理定时器。
  useEffect(() => {
    const el = listRef.current;
    if (selfCommittedValue.current === value) {
      selfCommittedValue.current = null;
    } else if (el) {
      const index = options.indexOf(value);
      if (index >= 0) {
        const targetTop = index * WHEEL_ITEM_HEIGHT;
        if (Math.abs(el.scrollTop - targetTop) >= 2) {
          programmatic.current = true;
          if (programmaticTimer.current !== null) window.clearTimeout(programmaticTimer.current);
          el.scrollTo({ top: targetTop, behavior: "auto" });
          programmaticTimer.current = window.setTimeout(() => {
            programmatic.current = false;
            programmaticTimer.current = null;
          }, 60);
        }
      }
    }
    return () => {
      programmatic.current = false;
      if (programmaticTimer.current !== null) {
        window.clearTimeout(programmaticTimer.current);
        programmaticTimer.current = null;
      }
      if (settleTimer.current !== null) {
        window.clearTimeout(settleTimer.current);
        settleTimer.current = null;
      }
    };
  }, [options, value]);

  const scrollToIndex = (index: number, behavior: ScrollBehavior) => {
    const el = listRef.current;
    if (!el || index < 0) return;
    const targetTop = index * WHEEL_ITEM_HEIGHT;
    if (Math.abs(el.scrollTop - targetTop) < 2) return;
    programmatic.current = true;
    if (programmaticTimer.current !== null) window.clearTimeout(programmaticTimer.current);
    el.scrollTo({ top: targetTop, behavior });
    programmaticTimer.current = window.setTimeout(
      () => {
        programmatic.current = false;
        programmaticTimer.current = null;
      },
      behavior === "smooth" ? 260 : 60,
    );
  };

  const handleScroll = () => {
    if (programmatic.current) return;
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      const el = listRef.current;
      if (!el) return;
      const index = Math.min(
        options.length - 1,
        Math.max(0, Math.round(el.scrollTop / WHEEL_ITEM_HEIGHT)),
      );
      const next = options[index];
      if (next === undefined) return;
      if (disabledOption?.(next)) {
        // 若停在禁用项（如 0h 00m 或 72h 05m+），回弹到当前有效值避免视觉失步。
        scrollToIndex(options.indexOf(value), "smooth");
        return;
      }
      if (next !== value) {
        selfCommittedValue.current = next;
        onChange(next);
      }
    }, 90);
  };

  const stepSelection = (direction: 1 | -1, toEdge = false) => {
    const startIndex = toEdge
      ? direction === -1
        ? 0
        : options.length - 1
      : options.indexOf(value) + direction;
    const step = toEdge ? (direction === -1 ? 1 : -1) : direction;
    for (let i = startIndex; i >= 0 && i < options.length; i += step) {
      const candidate = options[i];
      if (candidate !== undefined && !disabledOption?.(candidate)) {
        if (candidate !== value) {
          selfCommittedValue.current = candidate;
          onChange(candidate);
        }
        scrollToIndex(i, "smooth");
        return;
      }
    }
  };

  return (
    <div className="flex flex-col items-center gap-1">
      <span className="text-2xs font-medium text-muted-foreground">{label}</span>
      <div className="relative h-32 w-20 overflow-hidden rounded-lg border border-border/60 bg-muted/25">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-1 top-12 h-8 rounded-md bg-primary/10 ring-1 ring-primary/20"
        />
        <div
          ref={listRef}
          role="listbox"
          aria-label={label}
          onScroll={handleScroll}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              stepSelection(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              stepSelection(-1);
            } else if (event.key === "Home") {
              event.preventDefault();
              stepSelection(-1, true);
            } else if (event.key === "End") {
              event.preventDefault();
              stepSelection(1, true);
            }
          }}
          className="h-full snap-y snap-mandatory overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <div className="h-12 shrink-0" aria-hidden />
          {options.map((option, index) => {
            const selected = option === value;
            const optionDisabled = disabledOption?.(option) === true;
            return (
              <button
                key={option}
                type="button"
                role="option"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                disabled={optionDisabled}
                onClick={() => {
                  if (optionDisabled || option === value) return;
                  selfCommittedValue.current = option;
                  onChange(option);
                  scrollToIndex(index, "smooth");
                }}
                className={cn(
                  "flex h-8 w-full snap-center items-center justify-center text-xs tabular-nums transition-colors",
                  selected
                    ? "font-semibold text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                  optionDisabled && "cursor-not-allowed opacity-30",
                )}
              >
                {format(option)}
              </button>
            );
          })}
          <div className="h-12 shrink-0" aria-hidden />
        </div>
      </div>
    </div>
  );
}

/** Compact trigger button that opens a dual-column hour + minute scroll-wheel popover. */
function OutreachDurationPicker(props: {
  readonly valueMinutes: number;
  readonly disabled?: boolean | undefined;
  readonly onChange: (nextMinutes: number) => void;
}) {
  const { valueMinutes, disabled, onChange } = props;
  const gt = useGT();
  const resolve = useMessages();
  const [open, setOpen] = useState(false);
  const { hours, minutes } = splitClubOutreachTtlMinutes(snapClubOutreachTtlMinutes(valueMinutes));
  const maxHours = CLUB_OUTREACH_HOUR_OPTIONS.at(-1) ?? 72;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled}
            data-club-outreach-duration-trigger=""
          />
        }
      >
        <ClockIcon aria-hidden className="size-3.5 text-muted-foreground" />
        <span className="tabular-nums">{clubOutreachDurationLabel(valueMinutes, resolve)}</span>
        <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="compact" className="w-auto">
        <div className="flex items-start gap-2.5 px-1 py-0.5" data-club-outreach-duration-wheel="">
          <DurationWheelColumn
            label={gt("Hours")}
            options={CLUB_OUTREACH_HOUR_OPTIONS}
            value={hours}
            format={(hour) => gt("{hour}h", { hour })}
            onChange={(nextHours) => onChange(combineClubOutreachTtlMinutes(nextHours, minutes))}
          />
          <DurationWheelColumn
            label={gt("Minutes")}
            options={CLUB_OUTREACH_MINUTE_OPTIONS}
            value={minutes}
            format={(minute) => gt("{minute}m", { minute: String(minute).padStart(2, "0") })}
            disabledOption={(minute) =>
              (hours === 0 && minute === 0) || (hours >= maxHours && minute > 0)
            }
            onChange={(nextMinutes) => onChange(combineClubOutreachTtlMinutes(hours, nextMinutes))}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** Compact deliverables section shown on progress cards and outreach task headers when files exist. */
function OutreachDeliverablesSection(props: {
  readonly roomId: string;
  readonly attachments: ReadonlyArray<HubRoomAttachment>;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const { roomId, attachments, onExpandImage } = props;
  const gt = useGT();
  if (attachments.length === 0) return null;
  return (
    <div
      data-club-outreach-deliverables=""
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2"
    >
      <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
        <PaperclipIcon aria-hidden className="size-3 shrink-0" />
        <span>{gt("Received files ({count})", { count: attachments.length })}</span>
      </div>
      <ClubRoomMessageAttachments
        roomId={roomId}
        attachments={attachments}
        hasText={false}
        onExpandImage={onExpandImage}
      />
    </div>
  );
}

/** Post-launch inline popover so the Owner can adjust goal, round cap or remaining time live. */
function OutreachEditPopover(props: {
  readonly outreach: HubOutreach;
  readonly now: number;
  readonly ariaLabel: string;
  readonly children: ReactNode;
}) {
  const { outreach, now, ariaLabel, children } = props;
  const gt = useGT();
  const resolve = useMessages();
  const [open, setOpen] = useState(false);
  const [goal, setGoal] = useState(outreach.goal);
  const [maxTurnsText, setMaxTurnsText] = useState(String(outreach.maxTurns));
  const [ttlMinutes, setTtlMinutes] = useState(() =>
    clubOutreachRemainingTtlMinutes(outreach.expiresAt, now),
  );
  const [ttlTouched, setTtlTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const minTurns = Math.min(CLUB_OUTREACH_MAX_TURNS, outreach.usedTurns + 1);
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setGoal(outreach.goal);
      setMaxTurnsText(
        String(Math.min(CLUB_OUTREACH_MAX_TURNS, Math.max(minTurns, outreach.maxTurns))),
      );
      setTtlMinutes(clubOutreachRemainingTtlMinutes(outreach.expiresAt, Date.now()));
      setTtlTouched(false);
      setError(null);
    }
    setOpen(nextOpen);
  };

  const trimmedGoal = goal.trim();
  const trimmedTurns = maxTurnsText.trim();
  const parsedTurns = /^\d+$/u.test(trimmedTurns) ? Number.parseInt(trimmedTurns, 10) : Number.NaN;
  const validTurns =
    Number.isInteger(parsedTurns) &&
    parsedTurns >= minTurns &&
    parsedTurns <= CLUB_OUTREACH_MAX_TURNS;
  const hasChanges =
    trimmedGoal !== outreach.goal ||
    (validTurns && parsedTurns !== outreach.maxTurns) ||
    ttlTouched;

  const save = async () => {
    if (saving || !trimmedGoal || !validTurns) return;
    if (!hasChanges) {
      setOpen(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateClubHubOutreach(outreach.id, {
        ...(trimmedGoal !== outreach.goal ? { goal: trimmedGoal } : {}),
        ...(parsedTurns !== outreach.maxTurns ? { maxTurns: parsedTurns } : {}),
        ...(ttlTouched ? { ttlMs: ttlMinutes * 60_000 } : {}),
      });
      setOpen(false);
      toastManager.add({
        type: "success",
        title: gt("Outreach settings updated"),
      });
    } catch (cause) {
      setError(
        localizeClubHubErrorMessage(errorText(cause, gt("Couldn't update settings")), resolve),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-club-outreach-edit-trigger=""
            aria-label={ariaLabel}
            className="group -mx-2 -my-1 flex min-w-0 flex-col gap-1 rounded-lg px-2 py-1 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {children}
      </PopoverTrigger>
      <PopoverPopup align="start" width="md" padding="compact">
        <div className="flex flex-col gap-3 p-1" data-club-outreach-edit-form="">
          <p className="text-xs font-medium text-foreground">
            <T>Adjust active outreach</T>
          </p>
          <div className="grid gap-1">
            <FieldLabel>
              <T>Goal</T>
            </FieldLabel>
            <Textarea
              size="sm"
              rows={2}
              value={goal}
              disabled={saving}
              onChange={(event) => setGoal(event.currentTarget.value)}
            />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="grid gap-1">
              <FieldLabel>
                {gt("Max rounds ({min}–{max})", { min: minTurns, max: CLUB_OUTREACH_MAX_TURNS })}
              </FieldLabel>
              <Input
                type="number"
                size="sm"
                min={minTurns}
                max={CLUB_OUTREACH_MAX_TURNS}
                value={maxTurnsText}
                disabled={saving}
                aria-invalid={!validTurns || undefined}
                className="w-24"
                onChange={(event) => setMaxTurnsText(event.currentTarget.value)}
              />
            </div>
            <div className="grid gap-1">
              <FieldLabel>
                <T>Remaining time</T>
              </FieldLabel>
              <OutreachDurationPicker
                valueMinutes={ttlMinutes}
                disabled={saving}
                onChange={(next) => {
                  setTtlMinutes(next);
                  setTtlTouched(true);
                }}
              />
            </div>
          </div>
          {!validTurns ? (
            <p role="alert" className="text-2xs text-destructive">
              {gt("Max rounds must be between {min} and {max}.", {
                min: minTurns,
                max: CLUB_OUTREACH_MAX_TURNS,
              })}
            </p>
          ) : null}
          {ttlTouched ? (
            <p className="text-2xs text-muted-foreground">
              <T>Countdown will reset from now when saved.</T>
            </p>
          ) : null}
          {error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              disabled={saving}
              onClick={() => setOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || !trimmedGoal || !validTurns || !hasChanges}
              onClick={() => void save()}
            >
              {saving ? gt("Saving…") : gt("Save")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** Pending outreach card: compact layout focused on target, goal, opening line and budget. */
export function ClubOutreachConfirmCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ConfirmRequestItem;
  readonly form: OutreachForm;
}) {
  const { environmentId, item, form } = props;
  const gt = useGT();
  const canAnswer = useAtomValue(
    clubLearnEnvironment.answerConfirmRequest.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(clubLearnEnvironment.answerConfirmRequest, {
    label: "club outreach confirm answer",
    reportFailure: false,
    reportDefect: false,
  });
  const [draft, setDraft] = useState<ClubOutreachDraft>(() => clubOutreachDraftFromForm(form));
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const targets = clubOutreachTargetChoices(form);
  const efforts = clubOutreachEffortChoices(form, draft.model);
  const problem = clubOutreachDraftProblem(draft);
  const update = (patch: Partial<ClubOutreachDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const idPrefix = `club-outreach-${item.id}`;

  const submit = async (decision: "approve" | "decline") => {
    if (submitting !== null) return;
    if (decision === "approve" && problem !== null) return;
    setSubmitting(decision);
    setError(null);
    const outreachValues =
      decision === "approve" ? clubOutreachValuesFromDraft(form, draft) : undefined;
    const result = await answer({
      environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        decision,
        ...(outreachValues && Object.keys(outreachValues).length > 0 ? { outreachValues } : {}),
      },
    }).finally(() => setSubmitting(null));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const targetSubLabel = (choice: (typeof targets)[number]): string | null => {
    if (choice.targetKind === "own_agent") return gt("My Agent");
    if (choice.targetKind === "other_agent") {
      return choice.ownerName
        ? gt("{owner}'s agent", { owner: choice.ownerName })
        : gt("Agent", { $context: "label for a colleague's agent in a DM" });
    }
    return choice.account ?? null;
  };
  const targetLabel = (choice: (typeof targets)[number]) => {
    const sub = targetSubLabel(choice);
    return sub ? gt("{name} ({account})", { name: choice.name, account: sub }) : choice.name;
  };
  const selectedTargetKey = clubOutreachTargetChoiceKey({
    targetKind: draft.targetKind,
    userId: draft.targetUserId,
    agentId: draft.targetAgentId,
  });
  const selectedTarget = targets.find((choice) => choice.key === selectedTargetKey) ?? targets[0]!;
  const selectedTargetSub = targetSubLabel(selectedTarget);
  const selectedModelLabel =
    form.models.find((choice) => choice.id === draft.model)?.label ?? draft.model;
  const selectedEffortLabel = efforts.find((effort) => effort.id === draft.effort)?.label;
  const disabled = !canAnswer || submitting !== null;

  return (
    <div
      data-v2-item-type={item.type}
      data-club-confirm-card=""
      data-club-outreach-confirm=""
      data-club-confirm-status={item.confirmStatus}
      className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/70 bg-card p-3.5"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <SendIcon aria-hidden className="size-4 shrink-0 text-primary" />
          <span className="truncate text-sm font-medium text-foreground">{item.title}</span>
        </div>
        {targets.length === 1 ? (
          <span
            id={`${idPrefix}-target`}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-2xs text-foreground"
          >
            <span className="font-medium">{selectedTarget.name}</span>
            {selectedTargetSub ? (
              <span className="text-muted-foreground">{selectedTargetSub}</span>
            ) : null}
          </span>
        ) : null}
      </div>

      {targets.length > 1 ? (
        <div className="grid min-w-0 gap-1">
          <FieldLabel htmlFor={`${idPrefix}-target`}>
            <T>Chat with</T>
          </FieldLabel>
          <Select
            value={selectedTargetKey}
            onValueChange={(value) => {
              if (typeof value !== "string" || !value) return;
              const picked = targets.find((choice) => choice.key === value);
              if (picked) {
                update({
                  targetKind: picked.targetKind,
                  targetUserId: picked.userId,
                  targetAgentId: picked.agentId,
                });
              }
            }}
            disabled={disabled}
          >
            <SelectTrigger id={`${idPrefix}-target`} size="sm">
              <SelectValue>{targetLabel(selectedTarget)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {targets.map((choice) => (
                <SelectItem key={choice.key} value={choice.key}>
                  {targetLabel(choice)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}

      <div className="grid min-w-0 gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <FieldLabel htmlFor={`${idPrefix}-goal`}>
            <T>Goal</T>
          </FieldLabel>
          <span className="text-2xs text-muted-foreground/80">
            <T>Private to you and your agent</T>
          </span>
        </div>
        <Textarea
          id={`${idPrefix}-goal`}
          size="sm"
          rows={2}
          value={draft.goal}
          disabled={disabled}
          aria-invalid={problem === "goal" || undefined}
          onChange={(event) => update({ goal: event.currentTarget.value })}
        />
      </div>

      <div className="grid min-w-0 gap-1">
        <FieldLabel htmlFor={`${idPrefix}-opening`}>
          <T>Opening line</T>
        </FieldLabel>
        <Textarea
          id={`${idPrefix}-opening`}
          size="sm"
          rows={2}
          value={draft.openingText}
          disabled={disabled}
          aria-invalid={problem === "opening" || undefined}
          onChange={(event) => update({ openingText: event.currentTarget.value })}
        />
      </div>

      <div className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2">
        <div className="grid gap-1">
          <FieldLabel>
            <T>Rounds</T>
          </FieldLabel>
          <ToggleGroup
            aria-label={gt("Rounds")}
            value={[String(draft.maxTurns)]}
            disabled={disabled}
            onValueChange={(value) => {
              const next = Number(value[0]);
              if (Number.isFinite(next) && next > 0) update({ maxTurns: next });
            }}
          >
            {form.maxTurnsOptions.map((option) => (
              <Toggle key={option} value={String(option)}>
                {gt("{count} rounds", { count: option })}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
        <div className="grid gap-1">
          <FieldLabel>
            <T>Time limit</T>
          </FieldLabel>
          <OutreachDurationPicker
            valueMinutes={draft.ttlMinutes}
            disabled={disabled}
            onChange={(ttlMinutes) => update({ ttlMinutes })}
          />
        </div>
      </div>

      {draft.targetKind !== "own_agent" ? (
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => setShowAdvanced((current) => !current)}
            className="inline-flex w-fit items-center gap-1 text-2xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <span>
              {selectedEffortLabel
                ? gt("Model: {model} · {effort}", {
                    model: selectedModelLabel,
                    effort: selectedEffortLabel,
                  })
                : gt("Model: {model}", { model: selectedModelLabel })}
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 transition-transform", showAdvanced && "rotate-180")}
            />
          </button>
          {showAdvanced ? (
            <div className="flex flex-col gap-2.5 rounded-lg border border-border/50 bg-muted/25 p-2.5">
              <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-2">
                <div className="grid min-w-44 flex-1 gap-1">
                  <FieldLabel htmlFor={`${idPrefix}-model`}>
                    <T>Model</T>
                  </FieldLabel>
                  <Select
                    value={draft.model}
                    onValueChange={(value) => {
                      if (typeof value !== "string" || !value) return;
                      update({
                        model: value,
                        effort: clubOutreachEffortForModel(form, value, draft.effort),
                      });
                    }}
                    disabled={disabled}
                  >
                    <SelectTrigger id={`${idPrefix}-model`} size="sm">
                      <SelectValue>{selectedModelLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {form.models.map((choice) => (
                        <SelectItem key={choice.id} value={choice.id}>
                          {choice.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                {efforts.length > 0 ? (
                  <div className="grid min-w-32 gap-1">
                    <FieldLabel htmlFor={`${idPrefix}-effort`}>
                      <T>Thinking depth</T>
                    </FieldLabel>
                    <Select
                      value={draft.effort ?? efforts[0]!.id}
                      onValueChange={(value) => {
                        if (typeof value === "string" && value) update({ effort: value });
                      }}
                      disabled={disabled}
                    >
                      <SelectTrigger id={`${idPrefix}-effort`} size="sm">
                        <SelectValue>{selectedEffortLabel ?? efforts[0]!.label}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {efforts.map((effort) => (
                          <SelectItem key={effort.id} value={effort.id}>
                            {effort.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {canAnswer ? (
        <div className="flex min-w-0 items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={submitting !== null}
            onClick={() => void submit("decline")}
          >
            {gt("Cancel", { $context: "outreach card" })}
          </Button>
          <Button
            type="button"
            size="xs"
            disabled={submitting !== null || problem !== null}
            onClick={() => void submit("approve")}
          >
            <SendIcon aria-hidden />
            {submitting === "approve"
              ? gt("Sending out…")
              : gt("Send out", { $context: "outreach card" })}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>This connection is read-only. Handle it on desktop or mobile.</T>
        </p>
      )}
    </div>
  );
}

function OutreachConclusion({ outreach }: { outreach: HubOutreach }) {
  const resolve = useMessages();
  const note = clubOutreachEndNote(outreach, resolve);
  const summary = outreach.summary?.trim();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {summary ? (
        <div
          data-club-outreach-summary=""
          className="rounded-lg bg-muted/45 px-2.5 py-2 text-xs leading-relaxed text-foreground"
        >
          <div className="mb-1 font-medium text-muted-foreground">
            <T>Conclusion:</T>
          </div>
          <ChatMarkdown text={summary} cwd={undefined} />
        </div>
      ) : null}
      {outreach.flagged ? (
        <p
          role="note"
          data-club-outreach-flagged=""
          className="flex items-start gap-1.5 rounded-lg bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning-foreground"
        >
          <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{outreach.flagged}</span>
        </p>
      ) : null}
      {note ? <p className="text-2xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

/** After "Send out": the outreach's live progress in the Owner's DM; opens the outreach or local collaboration task. */
export function ClubOutreachProgressCard(props: {
  readonly item: ConfirmRequestItem;
  readonly form: OutreachForm;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { item, form, onOpenThread } = props;
  const gt = useGT();
  const resolve = useMessages();
  // 同 Owner 本地协作走原生线程（localThreadId），绝不向 Hub 查询外派 ID。
  const hubOutreachId = form.localThreadId ? null : (form.outreachId ?? null);
  const outreach = useClubHubOutreach(hubOutreachId);
  const profile = useOutreachProfile(
    hubOutreachId &&
      (form.targetKind ?? "person") === "person" &&
      form.targetUserId === form.targetName
      ? form.targetUserId
      : undefined,
  );
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const running = outreach !== null && !isClubOutreachEnded(outreach.state);
  const now = useMinuteNow(running);
  const targetThreadId =
    form.localThreadId ??
    (hubOutreachId ? ThreadId.make(clubOutreachThreadId(hubOutreachId)) : null);
  const open = onOpenThread && targetThreadId ? () => onOpenThread(targetThreadId) : undefined;
  return (
    <div
      data-v2-item-type={item.type}
      data-club-outreach-progress={hubOutreachId ?? form.localThreadId ?? item.id}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-card p-3.5"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-primary" />
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {gt("Chat with {name}", { name: profile?.name || form.targetName })}
          </span>
        </div>
        {outreach ? <OutreachStateBadge outreach={outreach} /> : null}
      </div>
      <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
        {outreach?.goal ?? form.goal}
      </p>
      {outreach ? (
        <>
          <p className="text-xs tabular-nums text-foreground/80">
            {clubOutreachOwnerBudgetLabel(outreach, now, resolve)}
          </p>
          {outreach.attachments && outreach.attachments.length > 0 ? (
            <OutreachDeliverablesSection
              roomId={outreach.roomId}
              attachments={outreach.attachments}
              onExpandImage={setExpandedImage}
            />
          ) : null}
          {isClubOutreachEnded(outreach.state) ? <OutreachConclusion outreach={outreach} /> : null}
        </>
      ) : item.resultSummary ? (
        <p className="text-xs text-muted-foreground">{item.resultSummary}</p>
      ) : null}
      {open ? (
        <div className="flex items-center justify-end">
          <Button type="button" size="xs" variant="ghost-muted" onClick={open}>
            <T>View conversation</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        </div>
      ) : null}
      {expandedImage ? (
        <ExpandedImageDialog preview={expandedImage} onClose={() => setExpandedImage(null)} />
      ) : null}
    </div>
  );
}

function confirmTerminate(
  targetName: string,
  gt: ReturnType<typeof useGT>,
  isReceiverOwner = false,
) {
  return ensureLocalApi().dialogs.confirm(
    isReceiverOwner
      ? gt("End this conversation with {name} and revoke authorization?", { name: targetName })
      : gt(
          "End this conversation? Your agent will say goodbye to {name} and stop. You'll get its report afterwards.",
          { name: targetName },
        ),
  );
}

/**
 * The outreach task in the Owner's work record: the live transcript (read-only for the Owner),
 * budget, state and a terminate button.
 */
export function ClubOutreachTaskView(props: {
  readonly outreachId: string;
  readonly targetName: string;
  readonly targetUserId?: string;
  readonly agent: { readonly name: string; readonly avatarUrl?: string | undefined } | null;
}) {
  const { outreachId, agent } = props;
  const gt = useGT();
  const resolve = useMessages();
  const supported = clubHubSupportsOutreach();
  const outreach = useClubHubOutreach(outreachId);
  // 旧任务只存了目标 ID 和姓名，Agent 的目标 ID 可能是其 Owner。仅对 ID 占位名提前查询。
  const legacyUserId = props.targetUserId === props.targetName ? props.targetUserId : undefined;
  const profile = useOutreachProfile(
    outreach?.targetKind === "agent" ? undefined : (outreach?.targetUserId ?? legacyUserId),
  );
  const targetName = profile?.name || props.targetName;
  const [messages, setMessages] = useState<ReadonlyArray<HubMessage>>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [terminating, setTerminating] = useState(false);
  const terminatingRef = useRef(false);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const lastSeq = useRef(0);
  const running = outreach !== null && !isClubOutreachEnded(outreach.state);
  const now = useMinuteNow(running);
  const revision = outreach?.updatedAt ?? "";
  const hubState = useClubHubState();
  const connected = hubState.status === "connected";
  const currentUserId = hubState.userId;
  const isReceiverOwner =
    outreach !== null && currentUserId !== null && outreach.ownerUserId !== currentUserId;
  const deliverables = collectOutreachDeliverables(
    outreach?.attachments,
    messages,
    outreach?.agentId,
  );
  const transcriptRoomId = outreach?.roomId ?? messages[0]?.roomId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 外派记录随 outreach.updated（同事新消息、Agent 回复、状态变化）增量拉取，重连和窗口回到前台时补拉一次。
  useEffect(() => {
    if (!supported || !connected) return;
    let cancelled = false;
    const load = async () => {
      let hasMore = true;
      while (hasMore) {
        const page = await clubHubOutreaches.messages(
          outreachId,
          lastSeq.current > 0 ? lastSeq.current : undefined,
        );
        if (cancelled) return;
        const last = page.messages.at(-1);
        if (last) lastSeq.current = Math.max(lastSeq.current, last.seq);
        setMessages((current) => mergeOutreachTranscript(current, page.messages));
        hasMore = page.hasMore && page.messages.length > 0;
      }
      setLoadError(null);
    };
    const run = () =>
      void load().catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(
            localizeClubHubErrorMessage(
              errorText(error, gt("Couldn't load the conversation")),
              resolve,
            ),
          );
        }
      });
    run();
    if (!running) {
      return () => {
        cancelled = true;
      };
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [
    connected,
    gt,
    outreachId,
    resolve,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- revision is a trigger: an outreach.updated (state change or a colleague's new message) means the Hub has messages to fetch.
    revision,
    running,
    supported,
  ]);

  const terminate = async () => {
    if (!outreach || terminatingRef.current) return;
    terminatingRef.current = true;
    try {
      if (!(await confirmTerminate(targetName, gt, isReceiverOwner))) return;
      setTerminating(true);
      await terminateClubHubOutreach(outreach.id).catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt("Couldn't end the conversation"),
          description: localizeClubHubErrorMessage(
            errorText(error, gt("Please try again later")),
            resolve,
          ),
        });
      });
    } finally {
      terminatingRef.current = false;
      setTerminating(false);
    }
  };

  const agentName = agent?.name ?? gt("Agent", { $context: "fallback agent name" });

  return (
    <div data-club-outreach-task={outreachId} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-5 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-primary" />
          <h2 className="min-w-0 truncate text-sm font-medium">
            {gt("Outreach: chat with {name}", { name: targetName })}
          </h2>
          {outreach ? <OutreachStateBadge outreach={outreach} /> : null}
          {outreach && canTerminateClubOutreach(outreach) ? (
            <div className="ms-auto">
              <Button
                type="button"
                size="sm-pill"
                variant="secondary-destructive"
                disabled={terminating}
                onClick={() => void terminate()}
              >
                <SquareIcon aria-hidden />
                {terminating
                  ? gt("Ending…")
                  : outreach.mode === "custody"
                    ? gt("Take over")
                    : gt("End chat")}
              </Button>
            </div>
          ) : null}
        </div>
        {outreach ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            {canEditClubOutreach(outreach, currentUserId) ? (
              <OutreachEditPopover
                outreach={outreach}
                now={now}
                ariaLabel={gt("Adjust goal, rounds, or time limit")}
              >
                <p className="text-xs leading-relaxed text-muted-foreground">{outreach.goal}</p>
                <div className="flex items-center gap-1.5 text-xs tabular-nums text-foreground/80">
                  <span>{clubOutreachOwnerBudgetLabel(outreach, now, resolve)}</span>
                  <PencilIcon
                    aria-hidden
                    className="size-3 shrink-0 text-muted-foreground/70 transition-colors group-hover:text-foreground"
                  />
                </div>
              </OutreachEditPopover>
            ) : (
              <>
                {outreach.goal.trim() ? (
                  <p className="text-xs leading-relaxed text-muted-foreground">{outreach.goal}</p>
                ) : null}
                <p className="text-xs tabular-nums text-foreground/80">
                  {clubOutreachOwnerBudgetLabel(outreach, now, resolve)}
                </p>
              </>
            )}
            {transcriptRoomId && deliverables.length > 0 ? (
              <OutreachDeliverablesSection
                roomId={transcriptRoomId}
                attachments={deliverables}
                onExpandImage={setExpandedImage}
              />
            ) : null}
            {isClubOutreachEnded(outreach.state) ? (
              <OutreachConclusion outreach={outreach} />
            ) : null}
          </div>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {!supported ? (
          <p role="status" className="text-center text-sm text-muted-foreground">
            <T>This version can't show outreach conversations. Update Club.</T>
          </p>
        ) : loadError ? (
          <p role="alert" className="text-center text-sm text-destructive">
            {loadError}
          </p>
        ) : messages.length === 0 ? (
          <p role="status" className="text-center text-sm text-muted-foreground">
            <T>Loading the conversation…</T>
          </p>
        ) : (
          <ol className="flex flex-col gap-4" data-club-outreach-transcript="">
            {messages.map((message) => {
              const bodyText = hubMessageText(message.body);
              const messageAttachments =
                message.attachments && message.attachments.length > 0 ? (
                  <ClubRoomMessageAttachments
                    roomId={message.roomId}
                    attachments={message.attachments}
                    hasText={Boolean(bodyText.trim())}
                    onExpandImage={setExpandedImage}
                  />
                ) : null;
              const isInitiatorAgent =
                message.senderKind === "agent" &&
                (!outreach || message.senderId === outreach.agentId);
              const counterpartName =
                outreach?.targetAgentId === message.senderId
                  ? (outreach.targetAgentName ?? targetName)
                  : message.senderId;
              return (
                <li key={message.id} data-club-outreach-seq={message.seq}>
                  {isInitiatorAgent ? (
                    <ClubAgentReply
                      agent={{
                        name: agentName,
                        ...(agent?.avatarUrl ? { avatarUrl: agent.avatarUrl } : {}),
                      }}
                    >
                      {bodyText ? <ChatMarkdown text={bodyText} cwd={undefined} /> : null}
                      {messageAttachments}
                    </ClubAgentReply>
                  ) : message.senderKind === "agent" ? (
                    <ClubAgentReply agent={{ name: counterpartName }}>
                      {bodyText ? <ChatMarkdown text={bodyText} cwd={undefined} /> : null}
                      {messageAttachments}
                    </ClubAgentReply>
                  ) : message.senderKind === "system" ? (
                    <p className="text-center text-xs text-muted-foreground">{bodyText}</p>
                  ) : (
                    <OutreachUserMessage
                      senderId={message.senderId}
                      fallbackName={
                        message.senderId === (outreach?.targetUserId ?? props.targetUserId)
                          ? targetName
                          : message.senderId
                      }
                    >
                      {bodyText.trim() ? (
                        <ChatMarkdown
                          text={bodyText}
                          cwd={undefined}
                          lineBreaks
                          parseRawHtml={false}
                          extraRemarkPlugins={CLUB_HUB_USER_BASE_MARKDOWN_REMARK_PLUGINS}
                        />
                      ) : null}
                      {messageAttachments}
                    </OutreachUserMessage>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {expandedImage ? (
        <ExpandedImageDialog preview={expandedImage} onClose={() => setExpandedImage(null)} />
      ) : null}
      <OutreachTaskFooterNote outreach={outreach} targetName={targetName} />
    </div>
  );
}

function OutreachTaskFooterNote(props: {
  readonly outreach: HubOutreach | null;
  readonly targetName: string;
}) {
  const { outreach, targetName } = props;
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  if (outreach?.mode === "custody") {
    return (
      <div
        role="note"
        className="mx-3 mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <span>{gt("Excerpt from your direct chat with {name}", { name: targetName })}</span>
        {layout ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => layout.openGroup(outreach.roomId)}
          >
            <T>Open DM</T>
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <p
      role="note"
      className="mx-3 mb-3 flex shrink-0 items-center gap-2 rounded-lg border border-dashed border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
    >
      <MessageCircleOffIcon aria-hidden className="size-3.5 shrink-0" />
      <T>You can follow this conversation, but only your agent and the colleague can post in it.</T>
    </p>
  );
}

/**
 * The colleague's view of a `dm_agent` room: who the agent belongs to, its presence and a light
 * budget. No task terms, no model, nothing the Owner configured beyond the limits.
 */
export function ClubAgentDmStatusBar(props: {
  readonly room: Pick<HubRoom, "kind" | "outreach" | "ownerUserId">;
  readonly agentId: string | null;
  readonly agentOnline: boolean | null;
  readonly ownerName: string | null;
}) {
  const { room, agentId, agentOnline, ownerName } = props;
  const gt = useGT();
  const resolve = useMessages();
  const blocked = useClubHubOutreachBlocked(agentId);
  const open = canTargetEndClubOutreach(room.outreach);
  const now = useMinuteNow(open);
  const budget = room.outreach
    ? clubOutreachColleagueBudgetLabel(room.outreach, now, resolve)
    : null;
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const endConversation = async () => {
    const outreachId = room.outreach?.id;
    if (!outreachId || busyRef.current) return;
    busyRef.current = true;
    try {
      if (
        !(await ensureLocalApi().dialogs.confirm(
          gt(
            "End this conversation? This chat will close right away, and the agent can still contact you later if needed.",
          ),
        ))
      ) {
        return;
      }
      setBusy(true);
      await endClubHubOutreach(outreachId)
        .then(() => {
          toastManager.add({
            type: "success",
            title: gt("Conversation ended"),
          });
        })
        .catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: gt("Couldn't end the conversation"),
            description: localizeClubHubErrorMessage(
              errorText(error, gt("Please try again later")),
              resolve,
            ),
          });
        });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const toggleBlock = async (next: boolean) => {
    if (!agentId || busyRef.current) return;
    busyRef.current = true;
    try {
      if (
        next &&
        !(await ensureLocalApi().dialogs.confirm(
          gt(
            "Stop receiving messages from this agent? The current conversation ends and it can't message you again unless you allow it.",
          ),
        ))
      ) {
        return;
      }
      setBusy(true);
      await setClubHubOutreachBlocked(agentId, next)
        .then(() => {
          toastManager.add({
            type: "success",
            title: next
              ? gt("You won't receive messages from this agent")
              : gt("You can receive messages from this agent again"),
          });
        })
        .catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: gt("Couldn't change this setting"),
            description: localizeClubHubErrorMessage(
              errorText(error, gt("Please try again later")),
              resolve,
            ),
          });
        });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const isCustody = room.kind === "dm_human" && room.outreach?.mode === "custody";

  const switchToNoteOnly = async () => {
    const outreachId = room.outreach?.id;
    if (!outreachId || busyRef.current) return;
    busyRef.current = true;
    try {
      setBusy(true);
      await noteOnlyClubHubOutreach(outreachId)
        .then(() => {
          toastManager.add({
            type: "success",
            title: gt("Switched to note-only"),
          });
        })
        .catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: gt("Couldn't change this setting"),
            description: localizeClubHubErrorMessage(
              errorText(error, gt("Please try again later")),
              resolve,
            ),
          });
        });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (isCustody) {
    if (!open || !room.outreach) return null;
    const receptionist = room.outreach.agentName ?? gt("Assistant");
    return (
      <div
        data-club-custody-dm-bar=""
        className="mx-3 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
      >
        <span className="font-medium text-foreground/85">
          {ownerName
            ? gt("{owner} is away · {agent} is handling", { owner: ownerName, agent: receptionist })
            : gt("{agent} is handling", { agent: receptionist })}
        </span>
        {budget ? (
          <span data-club-agent-dm-budget="" className="tabular-nums">
            {budget}
          </span>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          className="ms-auto"
          disabled={busy}
          data-club-custody-note-only=""
          onClick={() => void switchToNoteOnly()}
        >
          <T>Leave note only</T>
        </Button>
      </div>
    );
  }

  return (
    <div
      data-club-agent-dm-bar=""
      className="mx-3 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
    >
      <span className="font-medium text-foreground/85">
        {clubAgentDmOwnerLabel(ownerName, resolve)}
      </span>
      {agentOnline !== null ? (
        <span className="inline-flex items-center gap-1">
          <span
            aria-hidden
            className={cn(
              "size-1.5 rounded-full",
              agentOnline ? "bg-success" : "bg-muted-foreground/50",
            )}
          />
          {agentOnline
            ? gt("Online", { $context: "presence status" })
            : gt("Offline", { $context: "presence status" })}
        </span>
      ) : null}
      {budget ? (
        <span data-club-agent-dm-budget="" className="tabular-nums">
          {budget}
        </span>
      ) : null}
      <div className="ms-auto flex items-center gap-1">
        {open && room.outreach ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            data-club-agent-dm-end=""
            onClick={() => void endConversation()}
          >
            <SquareIcon aria-hidden className="size-3" />
            <T>End chat</T>
          </Button>
        ) : null}
        {agentId ? (
          <Menu>
            <MenuTrigger
              disabled={busy}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("More conversation actions")}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end" width="content">
              {blocked ? (
                <MenuItem onClick={() => void toggleBlock(false)}>
                  <CheckCircle2Icon />
                  <T>Receive messages from this agent again</T>
                </MenuItem>
              ) : (
                <MenuItem variant="destructive" onClick={() => void toggleBlock(true)}>
                  <BanIcon />
                  <T>Stop receiving from this agent</T>
                </MenuItem>
              )}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
    </div>
  );
}

/** Replaces the composer once the agent's conversation has ended; points to the Owner directly. */
export function ClubAgentDmEndedNotice(props: {
  readonly ownerUserId: string;
  readonly ownerName: string | null;
}) {
  const { ownerUserId, ownerName } = props;
  const gt = useGT();
  const resolve = useMessages();
  const layout = useClubWorkspaceLayout();
  const [busy, setBusy] = useState(false);
  const openOwnerDm = () => {
    if (busy) return;
    setBusy(true);
    createClubHubRoom({ kind: "dm_human", peerUserId: ownerUserId })
      .then((room) => layout?.openGroup(room.id))
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt("Couldn't open the conversation"),
          description: localizeClubHubErrorMessage(
            errorText(error, gt("Please try again later")),
            resolve,
          ),
        });
      })
      .finally(() => setBusy(false));
  };
  return (
    <div
      role="status"
      data-club-agent-dm-ended=""
      className="mx-3 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
    >
      <span>
        {ownerName
          ? gt("This conversation has ended. To follow up, message {owner} directly.", {
              owner: ownerName,
            })
          : gt("This conversation has ended. To follow up, message the agent's owner directly.")}
      </span>
      {layout ? (
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={openOwnerDm}>
          {ownerName ? gt("Message {owner}", { owner: ownerName }) : gt("Message the owner")}
        </Button>
      ) : null}
    </div>
  );
}

/** Minimal custody confirmation card inside the Owner-Agent DM: duration + external note only. */
export function ClubCustodyConfirmCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ConfirmRequestItem;
  readonly form: CustodyForm;
}) {
  const { environmentId, item, form } = props;
  const gt = useGT();
  const canAnswer = useAtomValue(
    clubLearnEnvironment.answerConfirmRequest.permissionAtom(environmentId),
  );
  const answer = useAtomCommand(clubLearnEnvironment.answerConfirmRequest, {
    label: "club custody confirm answer",
    reportFailure: false,
    reportDefect: false,
  });
  const [durationMinutes, setDurationMinutes] = useState(form.durationMinutes);
  const [greeting, setGreeting] = useState(form.greeting);
  const [submitting, setSubmitting] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const disabled = !canAnswer || submitting !== null;
  const greetingEmpty = greeting.trim().length === 0;
  const durationOptions = form.durationOptions.length > 0 ? form.durationOptions : [60, 120, 0];

  const submit = async (decision: "approve" | "decline") => {
    if (submitting !== null) return;
    if (decision === "approve" && greetingEmpty) return;
    setSubmitting(decision);
    setError(null);
    const result = await answer({
      environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        decision,
        ...(decision === "approve"
          ? { custodyValues: { durationMinutes, greeting: greeting.trim() } }
          : {}),
      },
    }).finally(() => setSubmitting(null));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const durationLabel = (minutes: number) =>
    minutes === 0
      ? gt("Manual", { $context: "custody duration option" })
      : minutes >= 60 && minutes % 60 === 0
        ? gt("{hours}h", { hours: minutes / 60 })
        : gt("{minutes}m", { minutes });

  return (
    <div
      data-v2-item-type={item.type}
      data-club-confirm-card=""
      data-club-custody-confirm=""
      data-club-confirm-status={item.confirmStatus}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/70 bg-card p-3.5"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <FieldLabel>
          <T>Duration</T>
        </FieldLabel>
        <ToggleGroup
          aria-label={gt("Duration")}
          value={[String(durationMinutes)]}
          disabled={disabled}
          onValueChange={(value) => {
            const next = Number(value[0]);
            if (Number.isFinite(next) && next >= 0) setDurationMinutes(next);
          }}
        >
          {durationOptions.map((minutes) => (
            <Toggle key={minutes} value={String(minutes)}>
              {durationLabel(minutes)}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>

      <div className="grid min-w-0 gap-1">
        <FieldLabel htmlFor={`club-custody-${item.id}-greeting`}>
          <T>External note</T>
        </FieldLabel>
        <Input
          id={`club-custody-${item.id}-greeting`}
          size="sm"
          value={greeting}
          disabled={disabled}
          aria-invalid={greetingEmpty || undefined}
          onChange={(event) => setGreeting(event.currentTarget.value)}
        />
      </div>

      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {canAnswer ? (
        <div className="flex min-w-0 items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={submitting !== null}
            onClick={() => void submit("decline")}
          >
            {gt("Cancel", { $context: "custody card" })}
          </Button>
          <Button
            type="button"
            size="xs"
            disabled={submitting !== null || greetingEmpty}
            onClick={() => void submit("approve")}
          >
            {submitting === "approve"
              ? gt("Starting…")
              : gt("Start custody", { $context: "custody card" })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Compact live card in the Owner-Agent DM after custody starts. */
export function ClubCustodyExecutedCard(props: {
  readonly item: ConfirmRequestItem;
  readonly form: CustodyForm;
}) {
  const { item, form } = props;
  const gt = useGT();
  const resolve = useMessages();
  const custody = useClubHubCustody();
  const isCurrentActive = custody?.active === true && custody.agentId === form.agentId;
  const now = useMinuteNow(isCurrentActive);
  const [stopping, setStopping] = useState(false);

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    await stopClubHubCustody()
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt("Couldn't stop custody"),
          description: localizeClubHubErrorMessage(
            errorText(error, gt("Please try again later")),
            resolve,
          ),
        });
      })
      .finally(() => setStopping(false));
  };

  return (
    <div
      data-v2-item-type={item.type}
      data-club-custody-active-card={isCurrentActive ? "" : undefined}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-card p-3.5"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">
          <T>Custody mode</T>
        </span>
        {isCurrentActive && custody ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium tabular-nums text-warning-foreground">
            {gt("On duty · {remaining}", {
              remaining: clubCustodyRemainingLabel(custody.expiresAt, now, resolve),
            })}
          </span>
        ) : (
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
            <T>Ended</T>
          </span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{form.greeting}</p>
      {isCurrentActive ? (
        <div className="flex justify-end">
          <Button
            type="button"
            size="xs"
            variant="secondary-destructive"
            disabled={stopping}
            onClick={() => void stop()}
          >
            {stopping ? gt("Stopping…") : gt("End custody")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Global topbar pill next to the right-sidebar toggle so the Owner sees custody status anywhere. */
export function ClubCustodyTopbarPill() {
  const gt = useGT();
  const resolve = useMessages();
  const custody = useClubHubCustody();
  const active = custody?.active === true;
  const now = useMinuteNow(active);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);

  if (!active || !custody) return null;
  const remaining = clubCustodyRemainingLabel(custody.expiresAt, now, resolve);

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    await stopClubHubCustody()
      .then(() => setOpen(false))
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt("Couldn't stop custody"),
          description: localizeClubHubErrorMessage(
            errorText(error, gt("Please try again later")),
            resolve,
          ),
        });
      })
      .finally(() => setStopping(false));
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-club-custody-topbar-pill=""
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-warning/40 bg-warning/14 px-2.5 text-xs font-medium tabular-nums text-warning-foreground transition-colors hover:bg-warning/20"
          />
        }
      >
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-warning ring-2 ring-warning/30"
        />
        <span className="truncate max-w-44">
          {gt("{agent} on duty · {remaining}", { agent: custody.agentName, remaining })}
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-64">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-foreground">
              {gt("{agent} on duty", { agent: custody.agentName })}
            </span>
            <span className="tabular-nums text-muted-foreground">{remaining}</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{custody.greeting}</p>
          <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-2">
            <Button
              type="button"
              size="xs"
              variant="secondary-destructive"
              disabled={stopping}
              onClick={() => void stop()}
            >
              {stopping ? gt("Stopping…") : gt("End custody")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function OutreachUserMessage({
  senderId,
  fallbackName,
  children,
}: {
  senderId: string;
  fallbackName: string;
  children: ReactNode;
}) {
  const profile = useOutreachProfile(senderId);
  const targetName = profile?.name || fallbackName;
  return (
    <article className="flex max-w-[88%] items-start gap-2.5">
      <ClubAvatar
        avatarId={senderId}
        name={targetName}
        avatarUrl={profile?.avatarUrl ?? null}
        size={36}
        fontSize={12}
      />
      <div className="min-w-0">
        <div className="mb-1 text-(length:--club-font-size-small) font-semibold text-foreground">
          {targetName}
        </div>
        <div className="club-message-bubble-human inline-block max-w-full rounded-2xl px-3.5 py-2 align-top text-sm leading-relaxed break-words">
          {children}
        </div>
      </div>
    </article>
  );
}
