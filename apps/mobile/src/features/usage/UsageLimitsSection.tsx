import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditOutcome,
  type ProviderConsumeResetCreditInput,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  type ResetCreditChoice,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  resetCountdown,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice, resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { type ReactNode, useContext, useRef, useState } from "react";
import { Atom } from "effect/reactivity";
import { Linking, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { m as resolveNow, type MessageResolver } from "../../i18n/messages";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNowMinuteMs } from "../../lib/clock";
import {
  environmentIdsKey,
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh";
import { buildResetCreditConfirmCopy } from "./usageQuotaPresentation";
import { usageProviderKind, useProviderColors } from "./usageProviders";

const PACE_LABEL = {
  ahead: msg("ahead of pace"),
  on: msg("on pace"),
  under: msg("under pace"),
} as const;

type Driver = ServerProvider["driver"];

function useBarColor(driver: Driver): string | null {
  const colors = useProviderColors();
  const kind = usageProviderKind(driver);
  return kind ? colors[kind] : null;
}

function WindowRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string | null;
  readonly now: number;
}) {
  const { window, now } = props;
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const pace = paceOf(window, now);
  const m = useMessages();
  const resetsIn = resetLabels(window, now, m)?.full;
  const [barWidth, setBarWidth] = useState(0);
  const tickX =
    timeLeft === null || barWidth < 6
      ? null
      : Math.min(Math.max((barWidth * timeLeft) / 100, 3), barWidth - 3);
  const bar = (
    <View
      className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle"
      style={barWidth > 0 ? { width: barWidth } : undefined}
    >
      <View
        className={
          remaining <= 10
            ? "h-full rounded-full bg-red-500"
            : remaining <= 30
              ? "h-full rounded-full bg-amber-500"
              : "h-full rounded-full bg-foreground"
        }
        style={[
          { flex: remaining },
          remaining > 30 && props.color ? { backgroundColor: props.color } : null,
        ]}
      />
      <View style={{ flex: 100 - remaining }} />
    </View>
  );
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="text-sm text-foreground">{window.label}</Text>
        <Text className="text-sm font-t3-medium tabular-nums text-foreground">
          <T>
            <Var>{remaining}</Var>% left
          </T>
        </Text>
      </View>
      <View
        className="h-3 justify-center"
        onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
      >
        {tickX === null ? (
          bar
        ) : (
          <View className="h-1.5">
            {/* Clip the same full-width bar so neither fill proportions nor corner radii change. */}
            {(
              [
                [0, tickX - 3],
                [tickX + 3, barWidth],
              ] as const
            ).map(([start, end]) => (
              <View
                key={start}
                className="absolute top-0 bottom-0 overflow-hidden"
                style={{ left: start, width: end - start }}
              >
                <View style={{ marginLeft: -start }}>{bar}</View>
              </View>
            ))}
          </View>
        )}
        {tickX !== null ? (
          <View
            className="absolute top-px bottom-px w-0.5 rounded-full bg-foreground"
            style={{ left: tickX - 1 }}
          />
        ) : null}
      </View>
      {pace || resetsIn ? (
        <View className="flex-row justify-between gap-3">
          <Text className="text-xs text-foreground-tertiary">
            {pace ? m(PACE_LABEL[pace]) : ""}
          </Text>
          <Text className="text-xs tabular-nums text-foreground-tertiary">{resetsIn ?? ""}</Text>
        </View>
      ) : null}
    </View>
  );
}

function AccountInstanceLabel({ value }: { readonly value: string }) {
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  if (!value.includes("@")) {
    return (
      <Text className="shrink text-xs text-foreground-tertiary" numberOfLines={1}>
        · {value}
      </Text>
    );
  }
  return (
    <Pressable
      className="shrink active:opacity-60"
      accessibilityRole="button"
      accessibilityLabel={revealed ? gt("Hide account label") : gt("Reveal account label")}
      onPress={() => setRevealed((current) => !current)}
    >
      <Text className="text-xs text-foreground-tertiary" numberOfLines={1}>
        · {revealed ? value : "••••••@••••••"}
      </Text>
    </Pressable>
  );
}

export function AccountLimits(props: {
  readonly driver: Driver;
  readonly accentColor?: string | undefined;
  readonly label: string;
  readonly instanceLabel: string;
  readonly detail: string | undefined;
  readonly limits: ServerProvider["usageLimits"];
  readonly now: number;
  readonly first: boolean;
  readonly dense?: boolean;
  readonly trailing?: ReactNode;
  readonly footer?: ReactNode;
}) {
  const { limits, now, dense = false } = props;
  const providerColor = useBarColor(props.driver);
  const color = normalizeProviderAccentColor(props.accentColor) ?? providerColor;
  const m = useMessages();
  if (!limits) return null;
  const notice = limitsNotice(limits, m);
  const externalUsage = limits.externalUsage;
  const padding = dense ? "px-4 py-3" : "p-4";
  return (
    <View
      className={
        props.first ? `gap-3 ${padding}` : `gap-3 border-t border-border-subtle ${padding}`
      }
    >
      <View className="flex-row items-center gap-2">
        <ProviderIcon provider={props.driver} size={16} />
        <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
          <Text className="text-base font-t3-medium text-foreground">{props.label}</Text>
          {props.instanceLabel !== props.label ? (
            <AccountInstanceLabel key={props.instanceLabel} value={props.instanceLabel} />
          ) : null}
          {props.detail ? (
            <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
              · {props.detail}
            </Text>
          ) : null}
        </View>
        {props.trailing}
      </View>
      {notice ? (
        <Text className="text-sm text-foreground-muted">{notice}</Text>
      ) : (
        <View className="gap-3">
          {limits.windows.map((window) => (
            <WindowRow key={window.id} window={window} color={color} now={now} />
          ))}
        </View>
      )}
      {externalUsage ? (
        <Pressable
          accessibilityRole="link"
          className="min-h-11 justify-center"
          onPress={() => void Linking.openURL(externalUsage.url).catch(() => undefined)}
        >
          <Text className="text-sm font-t3-medium text-primary">
            <T>Manage usage</T>
          </Text>
        </Pressable>
      ) : null}
      {props.footer}
    </View>
  );
}

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

export function ResetCredits(props: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
  readonly dense?: boolean;
  readonly runtimeLabel?: string | undefined;
  readonly onRedeemed?: () => void;
}) {
  const { environmentId, input, credits, now, dense = false, runtimeLabel, onRedeemed } = props;
  const registry = useContext(RegistryContext);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, {
    reportFailure: false,
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [feedback, setFeedback] = useState<{
    readonly kind: "success" | "error";
    readonly text: string;
  } | null>(null);
  const gt = useGT();
  const m = useMessages();
  const busy = busyKey !== null;
  if (dense && credits.availableCount === 0 && feedback === null) return null;

  const redeem = async (choice: ResetCreditChoice) => {
    if (busyRef.current || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    busyRef.current = true;
    setBusyKey(choice.key);
    setFeedback(null);
    const result = await consume({ environmentId, input: choice.input });
    busyRef.current = false;
    setBusyKey(null);
    if (result._tag === "Success") {
      const isPositive = result.value.outcome === "reset" && !result.value.warning;
      setFeedback({
        kind: isPositive ? "success" : "error",
        text: result.value.warning ?? resolveNow(OUTCOME_TEXT[result.value.outcome]),
      });
      void refreshEnvironmentLimits(registry, environmentId);
      onRedeemed?.();
      return;
    }
    setFeedback({
      kind: "error",
      text:
        "error" in result.cause && result.cause.error instanceof Error
          ? (errorDisplayMessage(result.cause.error, resolveNow) ?? result.cause.error.message)
          : resolveNow(msg("Could not use the reset credit.")),
    });
  };

  const confirm = (choice: ResetCreditChoice) => {
    if (busyRef.current || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    const dialog = buildResetCreditConfirmCopy({
      runtimeLabel,
      choice,
      resolve: resolveNow,
    });
    Dialog.confirm({
      title: dialog.title,
      message: dialog.message,
      confirmText: dialog.confirmText,
      cancelText: dialog.cancelText,
      onConfirm: () => void redeem(choice),
    });
  };

  const choices = resetCreditChoices(credits, input, now, false, m);

  return (
    <View className="gap-2">
      {choices.map((choice) => {
        const isChoiceBusy = busyKey === choice.key;
        return (
          <View key={choice.key} className="flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView
                name="ticket"
                size={dense ? 14 : 15}
                tintColorClassName={
                  choice.availableCount > 0 ? "accent-foreground" : "accent-foreground-muted"
                }
              />
              <Text
                className={
                  dense
                    ? "min-w-0 flex-1 text-xs tabular-nums text-foreground-muted"
                    : "min-w-0 flex-1 text-sm tabular-nums text-foreground-secondary"
                }
              >
                {choice.summary}
              </Text>
            </View>
            {choice.availableCount > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  runtimeLabel
                    ? gt("Use reset credit for {runtime}", { runtime: runtimeLabel })
                    : choice.actionLabel
                }
                accessibilityState={{ disabled: busy || !canManageProviders, busy: isChoiceBusy }}
                disabled={busy || !canManageProviders}
                hitSlop={6}
                onPress={() => confirm(choice)}
                className={
                  dense
                    ? "shrink-0 flex-row items-center gap-1.5 rounded-full bg-subtle-strong px-3 py-1.5 active:opacity-70 disabled:opacity-[0.45]"
                    : "min-h-[36px] shrink-0 flex-row items-center justify-center gap-1.5 rounded-full bg-subtle-strong px-3.5 py-1.5 active:opacity-70 disabled:opacity-[0.45]"
                }
              >
                {isChoiceBusy ? (
                  <AppActivityIndicator size="small" colorClassName="accent-foreground" />
                ) : null}
                <Text
                  className={
                    dense
                      ? "text-xs font-t3-semibold text-foreground"
                      : "text-sm font-t3-semibold text-foreground"
                  }
                >
                  {isChoiceBusy
                    ? gt("Using…", { $context: "reset credit is being used" })
                    : choice.actionLabel}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {!canManageProviders ? (
        <Text className="text-xs text-foreground-tertiary">
          <T>This connection cannot manage provider accounts.</T>
        </Text>
      ) : null}
      {feedback ? (
        <View
          accessibilityLiveRegion="polite"
          className={
            feedback.kind === "error"
              ? "rounded-xl border border-danger-border bg-danger px-3 py-2"
              : "rounded-xl bg-subtle px-3 py-2"
          }
        >
          <Text
            className={
              feedback.kind === "error"
                ? "text-xs font-t3-medium text-danger-foreground"
                : "text-xs font-t3-medium text-foreground"
            }
          >
            {feedback.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const IDLE_ATOM = Atom.make(undefined);

export function useRefreshLimits(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  active = false,
) {
  const registry = useContext(RegistryContext);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const now = useNowMinuteMs();
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const selected = [...presentations].filter(
    ([environmentId]) =>
      selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId),
  );
  const connectedIds = selected
    .filter(([, presentation]) => presentation.connection.phase === "connected")
    .map(([environmentId]) => environmentId);
  const connectedKey = environmentIdsKey(connectedIds);
  useAtomMount(active && connectedKey !== "" ? limitsAutoRefreshSetAtom(connectedKey) : IDLE_ATOM);
  const failedIds = new Set(
    useAtomValue(limitsRefreshFailuresAtom(environmentIdsKey(selected.map(([id]) => id)))),
  );
  const failedLabels = selected
    .filter(([environmentId]) => failedIds.has(environmentId))
    .map(([, presentation]) => presentation.entry.target.label);

  const refresh = () =>
    Promise.all(
      connectedIds.map((environmentId) => refreshEnvironmentLimits(registry, environmentId)),
    );
  // Android RefreshControl needs a true-to-false cycle to stop, even with nothing to probe.
  const refreshManually = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    await refresh().finally(() => {
      refreshingRef.current = false;
      setRefreshing(false);
    });
  };
  return {
    now,
    refreshing,
    failedLabels,
    refresh: refreshManually,
  };
}

export function resetLabels(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MessageResolver,
): { readonly full: string; readonly compact: string } | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    const full = resolve(msg("resets now", { $context: "usage limit" }));
    return { full, compact: full };
  }
  if (countdown.kind === "momentarily") {
    const momentarily = resolve(msg("Resets momentarily"));
    return { full: momentarily, compact: momentarily };
  }
  const duration = formatDuration(countdown.ms, resolve);
  return { full: resolve(msg("resets in {duration}", { duration })), compact: duration };
}
