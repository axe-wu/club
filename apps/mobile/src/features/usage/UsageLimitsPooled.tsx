import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { formatClubUpcomingTime } from "@t3tools/shared/clubDisplayTime";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { useNowMinuteMs } from "../../lib/clock";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { ResetCredits, resetLabels } from "./UsageLimitsSection";
import {
  QUOTA_LED_SEGMENTS,
  accountRuntimeTitle,
  expandMultiAccountPools,
  formatCompactResetCountdown,
  litSegmentCount,
  resolveQuotaEmptyState,
  toneForRemaining,
  translateWindowLabel,
  type DisplayLimitPool,
  type UsageQuotaTone,
} from "./usageQuotaPresentation";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

const LED_SEGMENT_INDICES = Array.from({ length: QUOTA_LED_SEGMENTS }, (_, index) => index);

function useQuotaToneColors() {
  const isDark = useAppearancePreferences().themeAppearance === "dark";
  return {
    fill: {
      ok: isDark ? "#34d399" : "#10b981",
      warn: isDark ? "#fbbf24" : "#f59e0b",
      danger: isDark ? "#f87171" : "#ef4444",
    } as const satisfies Record<UsageQuotaTone, string>,
    percentText: {
      ok: undefined,
      warn: isDark ? "#fbbf24" : "#d97706",
      danger: isDark ? "#f87171" : "#dc2626",
    } as const satisfies Record<UsageQuotaTone, string | undefined>,
  };
}

function QuotaLedBar(props: {
  readonly remaining: number;
  readonly timeLeft: number | null;
  readonly tone: UsageQuotaTone;
}) {
  const { remaining, timeLeft, tone } = props;
  const colors = useQuotaToneColors();
  const [barWidth, setBarWidth] = useState(0);
  const litCount = litSegmentCount(remaining, QUOTA_LED_SEGMENTS);
  const fillColor = colors.fill[tone];
  const tickX =
    timeLeft === null || barWidth < 6
      ? null
      : Math.min(Math.max((barWidth * timeLeft) / 100, 2), barWidth - 2);

  return (
    <View
      className="h-4 justify-center"
      onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
    >
      <View className="flex-row items-center gap-[2.5px]">
        {LED_SEGMENT_INDICES.map((index) => {
          const lit = index < litCount;
          return (
            <View
              key={index}
              className={
                lit ? "h-2.5 flex-1 rounded-[3px]" : "h-2.5 flex-1 rounded-[3px] bg-subtle"
              }
              style={lit ? { backgroundColor: fillColor } : undefined}
            />
          );
        })}
      </View>
      {tickX !== null ? (
        <View
          pointerEvents="none"
          className="absolute top-0 bottom-0 w-[2px] rounded-full bg-foreground"
          style={{ left: tickX - 1 }}
        />
      ) : null}
    </View>
  );
}

function QuotaWindowRow(props: {
  readonly account: LimitAccount;
  readonly accountTitle: string;
  readonly poolWindow: LimitPoolWindow;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly label?: string | null;
  readonly description?: string;
  readonly divider: boolean;
}) {
  const { account, accountTitle, poolWindow, now, environmentIds, label, description, divider } =
    props;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const colors = useQuotaToneColors();
  const member = poolWindow.members[0];
  if (!member) return null;

  const { window } = member;
  const remaining = remainingPercent(window);
  const tone = toneForRemaining(remaining);
  const timeLeft = paceRemainingPercent(window, now);
  const pace = paceOf(window, now);
  const resetCompact = formatCompactResetCountdown(window, now);
  const resetFull = resetLabels(window, now, m)?.full;
  const displayLabel =
    label === null ? accountTitle : translateWindowLabel(label ?? poolWindow.label, m);
  const percentColor = colors.percentText[tone];

  const accessibilityParts = [
    gt("{label}: {percent}% left", { label: displayLabel, percent: remaining }),
    resetFull,
    timeLeft === null ? null : gt("{timeLeft}% of the window left", { timeLeft }),
  ].filter(Boolean);

  const openAccount = () =>
    navigation.navigate("SettingsUsageAccount", {
      accountKey: account.key,
      windowId: poolWindow.id,
      windowKind: poolWindow.kind,
      environmentIds,
      now,
    });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityParts.join(", ")}
      accessibilityHint={gt("Show account details")}
      onPress={openAccount}
      className={
        divider
          ? "gap-2 border-t border-border-subtle pt-3 active:opacity-75"
          : "gap-2 active:opacity-75"
      }
    >
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1 flex-row items-start gap-2">
          <View
            className="mt-[6px] size-2 shrink-0 rounded-full"
            style={{ backgroundColor: colors.fill[tone] }}
          />
          <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
            {displayLabel}
          </Text>
        </View>
        <Text
          className="shrink-0 text-base font-t3-bold tabular-nums text-foreground"
          style={percentColor ? { color: percentColor } : undefined}
        >
          {remaining}%
        </Text>
      </View>

      <QuotaLedBar remaining={remaining} timeLeft={timeLeft} tone={tone} />

      {resetCompact || pace || timeLeft !== null ? (
        <View className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <View className="flex-row flex-wrap items-center gap-x-2.5 gap-y-0.5">
            {resetCompact ? (
              <View className="flex-row items-center gap-1">
                <SymbolView
                  name="arrow.clockwise"
                  size={11}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text className="text-xs font-t3-medium tabular-nums text-foreground-muted">
                  {resetCompact}
                </Text>
              </View>
            ) : null}
            {pace ? (
              <Text className="text-xs text-foreground-tertiary">{m(PACE_LABEL[pace])}</Text>
            ) : null}
          </View>
          {timeLeft !== null ? (
            <Text className="text-xs tabular-nums text-foreground-tertiary">
              {gt("Even pace {percent}%", { percent: timeLeft })}
            </Text>
          ) : null}
        </View>
      ) : null}

      {description ? <Text className="text-xs text-foreground-tertiary">{description}</Text> : null}
    </Pressable>
  );
}

function RuntimeQuotaCard(props: {
  readonly pool: DisplayLimitPool;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly showMachineNames: boolean;
}) {
  const { pool, now, environmentIds, showMachineNames } = props;
  const m = useMessages();
  const { account, accountTitle } = pool;
  const windows = displayLimitWindows(pool);
  const credits = account.limits.resetCredits;
  const hasAvailableCredits =
    credits !== undefined &&
    (credits.availableCount > 0 ||
      (credits.options?.some((option) => option.availableCount > 0) ?? false));

  const locationCaption =
    account.environments.length > 0
      ? showMachineNames
        ? account.environments.map((environment) => environment.label).join(" · ")
        : null
      : account.sourceLabel;
  const subtitleParts = [account.plan, locationCaption].filter(Boolean);
  const subtitle = subtitleParts.length > 0 ? subtitleParts.join(" · ") : null;

  return (
    <View className="gap-3.5 rounded-[20px] border-continuous bg-grouped-card p-4">
      <View className="flex-row items-center gap-2.5">
        {account.accentColor ? (
          <ProviderInstanceIcon
            provider={pool.driver}
            displayName={accountTitle}
            accentColor={account.accentColor}
            showBadge
            size={20}
          />
        ) : (
          <ProviderIcon provider={pool.driver} size={20} />
        )}
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
            <Text className="text-base font-t3-semibold text-foreground">{accountTitle}</Text>
            {account.limits.zeroSpendCap ? (
              <Text className="text-xs text-foreground-muted">{m(msg("$0 monthly cap"))}</Text>
            ) : null}
          </View>
          {subtitle ? <Text className="text-xs text-foreground-muted">{subtitle}</Text> : null}
        </View>
      </View>

      <View className="gap-3">
        {windows.map((window, index) => {
          const details =
            pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
          return (
            <QuotaWindowRow
              key={`${window.kind}:${window.id}`}
              account={account}
              accountTitle={accountTitle}
              poolWindow={window}
              now={now}
              environmentIds={environmentIds}
              label={details?.label}
              description={details?.description}
              divider={index > 0}
            />
          );
        })}
      </View>

      {credits && hasAvailableCredits ? (
        <View className="border-t border-border-subtle pt-3">
          {account.redeem ? (
            <ResetCredits
              key={account.key}
              environmentId={account.redeem.environmentId}
              input={account.redeem.input}
              credits={credits}
              now={now}
              runtimeLabel={accountTitle}
            />
          ) : (
            <View className="gap-1">
              {resetCreditChoices(
                credits,
                { instanceId: ProviderInstanceId.make(String(account.driver)) },
                now,
                false,
                m,
              ).map((choice) => (
                <View key={choice.key} className="flex-row items-center gap-2">
                  <SymbolView
                    name="ticket"
                    size={15}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text className="min-w-0 flex-1 text-sm tabular-nums text-foreground-muted">
                    {choice.summary}
                  </Text>
                </View>
              ))}
              <Text className="text-xs text-foreground-tertiary">
                <T>Reset credit redemption is unavailable for this source.</T>
              </Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function UsageLimitsSection({
  now,
  refreshing = false,
  failedLabels,
  selectedEnvironmentIds,
  linkedEnvironmentCount,
  onRetryRefresh,
  onOpenEnvironments,
}: {
  readonly now: number;
  readonly refreshing?: boolean;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly linkedEnvironmentCount?: number;
  readonly wide?: boolean;
  readonly onRetryRefresh?: () => void;
  readonly onOpenEnvironments?: () => void;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const rawPools = collectLimitPools(collectLimitAccounts(selected), now);
  const displayPools = expandMultiAccountPools(rawPools, now);
  const m = useMessages();
  const notices = collectLimitNotices(selected, m);
  const externalLinks = collectExternalUsageLinks(selected, m);
  const gt = useGT();

  const selectedEntries = [...selected.values()];
  const connectedSelectedCount = selectedEntries.filter(
    (entry) => entry.connection.phase === "connected",
  ).length;
  const connectingSelectedCount = selectedEntries.filter(
    (entry) => entry.connection.phase === "connecting" || entry.connection.phase === "reconnecting",
  ).length;
  const offlineSelectedLabels = selectedEntries
    .filter((entry) => entry.connection.phase !== "connected")
    .map((entry) => entry.entry.target.label);

  const hasQuotaContent =
    displayPools.length > 0 ||
    notices.length > 0 ||
    failedLabels.length > 0 ||
    externalLinks.length > 0;
  const totalEnvironmentCount = Math.max(presentations.size, linkedEnvironmentCount ?? 0);
  const selectedEnvironmentCount =
    selectedEnvironmentIds === null ? totalEnvironmentCount : selectedEnvironmentIds.size;
  const emptyState = resolveQuotaEmptyState({
    totalEnvironmentCount,
    selectedEnvironmentCount,
    connectedSelectedCount,
    connectingSelectedCount,
    hasQuotaContent,
    refreshing,
  });
  const environmentIds = selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds];
  const showMachineNames = presentations.size > 1;

  return (
    <View className="gap-4">
      {emptyState !== "ready" ? (
        <View className="items-center gap-3 rounded-[20px] border-continuous bg-grouped-card px-5 py-8">
          {emptyState === "loading" || emptyState === "connecting" ? (
            <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
          ) : (
            <SymbolView
              name={
                emptyState === "no-environments" || emptyState === "all-offline"
                  ? "desktopcomputer"
                  : "chart.bar.xaxis"
              }
              size={24}
              tintColorClassName="accent-foreground-muted"
            />
          )}
          <View className="items-center gap-1">
            <Text className="text-center text-base font-t3-semibold text-foreground">
              {emptyState === "no-environments"
                ? gt("No machines linked")
                : emptyState === "none-selected"
                  ? gt("No machine selected")
                  : emptyState === "connecting"
                    ? gt("Connecting to machines…")
                    : emptyState === "all-offline"
                      ? gt("Machines offline")
                      : emptyState === "loading"
                        ? gt("Refreshing quota…")
                        : gt("No quota limits reported")}
            </Text>
            <Text className="text-center text-sm text-foreground-muted">
              {emptyState === "no-environments"
                ? gt("Link a machine to inspect runtime quota and use reset credits.")
                : emptyState === "none-selected"
                  ? gt("Select at least one machine above to view quota.")
                  : emptyState === "connecting"
                    ? gt("Quota will appear once a machine finishes connecting.")
                    : emptyState === "all-offline"
                      ? gt("Connect a machine to load the latest runtime quota.")
                      : emptyState === "loading"
                        ? gt("Fetching the latest remaining quota from connected machines.")
                        : gt(
                            "None of the active runtimes on the selected machines report subscription quota.",
                          )}
            </Text>
          </View>
          {(emptyState === "no-environments" || emptyState === "all-offline") &&
          onOpenEnvironments ? (
            <View className="mt-1">
              <Button
                label={
                  emptyState === "no-environments" ? gt("Link a machine") : gt("Manage machines")
                }
                tone="secondary"
                onPress={onOpenEnvironments}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {hasQuotaContent && offlineSelectedLabels.length > 0 ? (
        <View className="flex-row items-center gap-2 rounded-2xl border border-border-subtle bg-grouped-card px-3.5 py-2.5">
          <SymbolView name="wifi.slash" size={14} tintColorClassName="accent-foreground-muted" />
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
            <T>
              Offline: <Var>{offlineSelectedLabels.join(", ")}</Var>. Showing last known quota.
            </T>
          </Text>
        </View>
      ) : null}

      {displayPools.map((pool) => (
        <RuntimeQuotaCard
          key={pool.poolKey}
          pool={pool}
          now={now}
          environmentIds={environmentIds}
          showMachineNames={showMachineNames}
        />
      ))}

      {externalLinks.map((link) => (
        <View
          key={link.url}
          className="gap-2.5 rounded-[20px] border-continuous bg-grouped-card p-4"
        >
          <Text className="text-base font-t3-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">{link.message}</Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() => void Linking.openURL(link.url).catch(() => undefined)}
          >
            <Text className="text-sm font-t3-medium text-primary">
              <T>Manage usage</T>
            </Text>
          </Pressable>
        </View>
      ))}

      {notices.length > 0 || failedLabels.length > 0 ? (
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="gap-2.5 rounded-2xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <View className="flex-row items-start gap-2">
            <SymbolView
              name="exclamationmark.triangle"
              size={16}
              tintColorClassName="accent-warning-foreground"
            />
            <View className="min-w-0 flex-1 gap-1">
              {notices.map((notice) => (
                <Text key={notice} className="text-sm font-t3-medium text-warning-foreground">
                  {notice}
                </Text>
              ))}
              {failedLabels.length > 0 ? (
                <Text className="text-sm font-t3-medium text-warning-foreground">
                  <T>
                    <Var>{failedLabels.join(", ")}</Var> could not refresh limits. Showing the last
                    known values.
                  </T>
                </Text>
              ) : null}
            </View>
          </View>
          {failedLabels.length > 0 && onRetryRefresh ? (
            <View className="flex-row justify-end">
              <Pressable
                accessibilityRole="button"
                disabled={refreshing}
                onPress={onRetryRefresh}
                className="rounded-full bg-grouped-card/85 px-3 py-1.5 active:opacity-70 disabled:opacity-50"
              >
                <Text className="text-xs font-t3-semibold text-foreground">
                  {refreshing ? gt("Refreshing…") : gt("Retry")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
  now: number;
}>;

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const nowMs = useNowMinuteMs();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, windowId, windowKind, environmentIds, now } = route.params;
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const pool = collectLimitPools(accounts, now)
    .find((candidate) => candidate.driver === account?.driver)
    ?.windows.find((candidate) => candidate.id === windowId && candidate.kind === windowKind);
  const window = pool?.members.find((member) => member.account.key === accountKey)?.window;
  const evenPace = window ? paceRemainingPercent(window, now) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const runtimeLabel = account ? accountRuntimeTitle(account) : undefined;
  return (
    <SettingsScreen title={gt("Account", { $context: "screen title" })}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !window ? (
          <Text className="text-base text-foreground-muted">
            <T>This account is no longer reporting limits on the selected environments.</T>
          </Text>
        ) : (
          <>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} size={24} />
                <Text className="flex-1 text-xl font-t3-bold text-foreground">
                  {account.displayName ??
                    providerClients.get(account.driver)?.label ??
                    account.driver}
                </Text>
              </View>
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    revealed ? gt("Hide account email") : gt("Reveal account email")
                  }
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[44px] justify-center"
                >
                  <Text className="text-sm text-foreground-muted">
                    {revealed ? account.email : "••••••@••••••"}
                  </Text>
                </Pressable>
              ) : null}
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
            </View>
            <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">
                {translateWindowLabel(window.label, m)}
              </Text>
              <Text className="text-3xl font-t3-bold tabular-nums text-foreground">
                <T>
                  <Var>{remainingPercent(window)}</Var>% left
                </T>
              </Text>
              <QuotaLedBar
                remaining={remainingPercent(window)}
                timeLeft={evenPace}
                tone={toneForRemaining(remainingPercent(window))}
              />
              {window.resetsAt ? (
                <Text selectable className="text-sm text-foreground-muted">
                  <T>
                    Resets <Var>{formatClubUpcomingTime(window.resetsAt, nowMs)}</Var>
                  </T>
                </Text>
              ) : null}
              {evenPace !== null ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Even pace: <Var>{evenPace}</Var>% left by now
                  </T>
                </Text>
              ) : null}
              {reset && reset.restoresPercent > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Restores <Var>{reset.restoresPercent}</Var>% of the pool
                  </T>
                </Text>
              ) : null}
            </View>
            <View className="gap-2 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">
                {account.environments.length
                  ? gt("Signed in", {
                      $context: "heading for environments signed in to the account",
                    })
                  : gt("Source", { $context: "heading for where account limits come from" })}
              </Text>
              {account.environments.length ? (
                account.environments.map((environment) => (
                  <Text key={environment.environmentId} className="text-sm text-foreground-muted">
                    {environment.label}
                  </Text>
                ))
              ) : (
                <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">
                  <T>Reset credits</T>
                </Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                  runtimeLabel={runtimeLabel}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
