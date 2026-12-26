import {
  CHATGPT_USAGE_URL,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { msg, T, useGT, useMessages } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { AlertTriangleIcon, ExternalLinkIcon, RotateCcwIcon, TicketIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import {
  formatResetChipZh,
  formatResetsInZh,
  toneForRemaining,
  translateWindowLabelZh,
  useUsageDisplayPreferences,
  type UsageCardStyle,
} from "./usageDisplayPreferences";

function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountChip({ email }: { readonly email: string }) {
  const gt = useGT();
  const hue = accountHue(email);
  return (
    <span
      role="img"
      aria-label={gt("Account {initials}", { initials: accountInitials(email) })}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const m = useMessages();
  const gt = useGT();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsInZh(window, now);
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt("Toggle account email display")}
            revealTooltip={gt("Show email")}
            hideTooltip={gt("Hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt("Plan", { $context: "subscription plan" })}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt("Environment", { $context: "where an account is signed in" })
                : gt("Source", { $context: "where an account comes from" })
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt("Remaining quota")}>{remaining}%</Row>
        {window.resetsAt ? (
          <Row label={gt("Reset time")}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt("Even-pace reference")}>
            {gt("{percent}% left at an even pace", { percent: timeLeft })}
          </Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt("Restored after reset")}>+{reset.restoresPercent}%</Row>
        ) : null}
      </div>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy
                    ? gt("Using…", { $context: "redeeming a reset credit" })
                    : gt("Use reset credit")}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const gt = useGT();
  const redeem = useResetCredit(redeemAt.environmentId);
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTriggers({
  account,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
  showAccountName,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [segmentRef, paceMark] = usePaceMark(timeLeft);
  const resetChip = formatResetChipZh(window, now);
  const resetsIn = formatResetsInZh(window, now);
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const segmentLabel = [
    gt("{name}: {remaining}% left", {
      name:
        account.displayName ?? (account.email ? accountInitials(account.email) : account.driver),
      remaining,
    }),
    resetsIn,
    timeLeft === null ? null : gt("{timeLeft}% of the window left", { timeLeft }),
    credits
      ? gt(
          "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
          { count: credits },
        )
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            ref={segmentRef}
            type="button"
            style={{ gridColumn: index, gridRow: 1, ...paceMark?.gappedTrack }}
            aria-label={segmentLabel}
            className="relative h-6 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @md/pool:h-7"
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          <div className="absolute inset-0" style={paceMark?.gap}>
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-md opacity-35"
              style={{ width: `${remaining}%`, backgroundColor: color }}
            />
            {remaining < 100 && reset && refillPercent > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-20"
                style={{
                  width: `${Math.min(100 - remaining, refillPercent)}%`,
                  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
                  backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
                  backgroundSize: "7px 7px",
                }}
              />
            ) : null}
          </div>
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0.5 z-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
        <div className="relative z-2 flex h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-2xs">
          {showAccountName ? (
            <>
              <AccountName
                account={account}
                className="min-w-0 truncate font-medium text-foreground"
              />
              <span className="shrink-0 font-semibold text-foreground tabular-nums">
                {remaining}%
              </span>
            </>
          ) : null}
          {resetChip || credits ? (
            <span className="ms-auto flex min-w-0 items-center gap-1 overflow-hidden rounded-sm bg-background/90 px-1.5 py-0.5 text-3xs whitespace-nowrap text-foreground tabular-nums">
              {resetChip ?? ""}
              {credits ? (
                <>
                  {resetChip ? (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  ) : null}
                  <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </PopoverTrigger>
      {showAccountName ? (
        <LegendRow payload={payload} color={color} now={now} index={index} />
      ) : null}
    </>
  );
}

function LegendRow({
  payload,
  color,
  now,
  index,
}: {
  readonly payload: SegmentPayload;
  readonly color: string;
  readonly now: number;
  readonly index: number;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { account, window } = payload;
  const remaining = remainingPercent(window);
  const resetChip = formatResetChipZh(window, now);
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      style={{ gridColumn: "1 / -1", gridRow: index + 1 }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @md/pool:hidden"
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt("Segment")} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">{remaining}%</span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        {resetChip ?? ""}
        {credits ? (
          <>
            {resetChip ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {gt(
                "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
                { count: credits },
              )}
            </span>
          </>
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              window={member.window}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              index={position + 1}
              showAccountName={pool.columns.length > 1}
            />
          ) : null,
        )}
      </div>
    </div>
  );
}

function LedFuelMatrixBar({
  pool,
  now,
  member,
  reset,
}: {
  readonly pool: LimitPoolWindow;
  readonly now: number;
  readonly member: LimitPoolMember;
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
}) {
  return member.account.redeem ? (
    <RedeemableLedFuelMatrix
      pool={pool}
      now={now}
      member={member}
      reset={reset}
      redeemAt={member.account.redeem}
    />
  ) : (
    <LedFuelMatrixTrigger pool={pool} now={now} member={member} reset={reset} redeem={null} />
  );
}

function RedeemableLedFuelMatrix({
  redeemAt,
  ...props
}: Omit<Parameters<typeof LedFuelMatrixTrigger>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const gt = useGT();
  const redeem = useResetCredit(redeemAt.environmentId);
  return (
    <>
      <LedFuelMatrixTrigger {...props} redeem={redeem} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {redeem.busy || redeem.status ? (
        <span role="status" className="text-2xs text-muted-foreground">
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function LedFuelMatrixTrigger({
  pool,
  now,
  member,
  reset,
  redeem,
}: {
  readonly pool: LimitPoolWindow;
  readonly now: number;
  readonly member: LimitPoolMember;
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = {
    account: member.account,
    window: member.window,
    reset,
    redeem,
  };
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = pool.remainingPercent;
  const tone = toneForRemaining(remaining);
  const litCount = Math.max(0, Math.min(20, Math.round(remaining / 5)));
  const timeLeft = paceRemainingPercent(member.window, now);
  const resetChip = formatResetChipZh(member.window, now);
  const resetsAt = member.window.resetsAt
    ? formatUpcomingTimestamp(member.window.resetsAt, timestampFormat, now, undefined, m)
    : null;
  const credits = member.account.limits.resetCredits?.availableCount ?? 0;

  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover
      render={
        <button
          type="button"
          aria-label={`${gt("{label}: {percent}% left", {
            label: translateWindowLabelZh(pool.label, m),
            percent: remaining,
          })}${resetChip ? `, ${resetChip}` : ""}`}
          className="group flex w-full cursor-pointer flex-col gap-1.5 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <div className="relative pb-1">
        <div className="grid grid-cols-20 gap-0.5" aria-hidden="true">
          {Array.from({ length: 20 }, (_, index) => {
            const lit = index < litCount;
            return (
              <span
                key={index}
                className={cn(
                  "h-2.5 rounded-xs transition-colors",
                  !lit && "bg-muted",
                  lit && tone === "ok" && "bg-success",
                  lit && tone === "warn" && "bg-warning",
                  lit && tone === "danger" && "bg-destructive",
                )}
              />
            );
          })}
        </div>
        {timeLeft !== null ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground/80"
            style={{ left: `clamp(2px, ${timeLeft}%, calc(100% - 2px))` }}
          />
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
        <span className="truncate">
          {resetChip ?? gt("Current window")}
          {resetsAt ? ` · ${resetsAt}` : ""}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {timeLeft !== null ? (
            <span>{gt("Even pace {percent}%", { percent: timeLeft })}</span>
          ) : null}
          {credits > 0 ? (
            <span className="inline-flex items-center gap-0.5 font-semibold text-foreground">
              <TicketIcon className="size-3.5" aria-hidden />
              {gt("Reset credits {count}", { count: credits })}
            </span>
          ) : null}
        </span>
      </div>
    </PopoverTrigger>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
  cardStyle,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
  readonly cardStyle: UsageCardStyle;
}) {
  const m = useMessages();
  const nextRefill = pool.resets.find((reset) => reset.restoresPercent > 0);
  const displayLabel = label === null ? null : translateWindowLabelZh(label ?? pool.label, m);
  const firstMember = pool.members[0];

  if (cardStyle === "led" && firstMember && pool.columns.length === 1) {
    const tone = toneForRemaining(pool.remainingPercent);
    const reset = pool.resets.find((entry) => entry.member.account.key === firstMember.account.key);
    return (
      <div
        data-usage-card-style="led"
        className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-card/40 px-3 py-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn(
                "size-2 shrink-0 rounded-full",
                tone === "ok" && "bg-success",
                tone === "warn" && "bg-warning",
                tone === "danger" && "bg-destructive",
              )}
            />
            {displayLabel ? (
              <span className="truncate text-sm font-medium text-foreground">{displayLabel}</span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
            <span className="text-lg font-semibold text-foreground tabular-nums">
              {pool.remainingPercent}%
            </span>
          </div>
        </div>
        <LedFuelMatrixBar pool={pool} now={now} member={firstMember} reset={reset} />
        {description ? <p className="text-2xs text-muted-foreground">{description}</p> : null}
      </div>
    );
  }

  return (
    <div
      data-usage-card-style="bar"
      className="grid grid-cols-[7.75rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 rounded-lg border border-border/60 bg-card/40 px-3 py-2"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {displayLabel ? (
          <span className="truncate text-xs font-medium text-foreground">{displayLabel}</span>
        ) : null}
        <span className="flex items-baseline gap-1.5">
          <span className="text-xl font-semibold text-foreground tabular-nums">
            {pool.remainingPercent}%
          </span>
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <span>
              <T>Remaining</T>
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-2xs font-medium text-foreground tabular-nums">
            ↻ +{nextRefill.restoresPercent}%
          </span>
        ) : null}
      </div>
      <PoolBar pool={pool} color={color} now={now} />
      {description ? (
        <p className="col-span-full text-2xs text-muted-foreground">{description}</p>
      ) : null}
    </div>
  );
}

interface DisplayLimitPool extends LimitPool {
  readonly poolKey: string;
  readonly splitAccount?: LimitAccount;
  readonly splitIndex?: number;
  readonly splitTotal?: number;
  readonly splitTitle?: string;
}

function resolveSplitAccountTitle(
  account: LimitAccount,
  baseLabel: string,
  splitIndex: number,
  splitTotal: number,
  duplicateNames: ReadonlySet<string>,
): string {
  const rawName = account.displayName?.trim() || "";
  if (rawName && !duplicateNames.has(rawName.toLowerCase())) {
    return rawName;
  }
  if (splitTotal <= 1) return rawName || baseLabel;
  const prefix = rawName || baseLabel;
  const separator = prefix.includes(" ") ? " " : "";
  return splitIndex === 1 ? prefix : `${prefix}${separator}${splitIndex}`;
}

function expandMultiAccountPools(
  pools: readonly LimitPool[],
  now: number,
): readonly DisplayLimitPool[] {
  return pools.flatMap((pool): readonly DisplayLimitPool[] => {
    if (pool.accounts.length <= 1) {
      return [{ ...pool, poolKey: pool.driver }];
    }
    const baseLabel = providerClients.get(pool.driver)?.label ?? String(pool.driver);
    const ordered = [...pool.accounts].sort((left, right) =>
      (left.displayName ?? left.email ?? left.key).localeCompare(
        right.displayName ?? right.email ?? right.key,
        undefined,
        { numeric: true },
      ),
    );
    const nameCounts = new Map<string, number>();
    for (const account of ordered) {
      const normalized = account.displayName?.trim().toLowerCase();
      if (!normalized) continue;
      nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1);
    }
    const duplicateNames = new Set(
      [...nameCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name),
    );
    return ordered.flatMap((account, index): readonly DisplayLimitPool[] => {
      const singlePool = collectLimitPools([account], now)[0];
      if (!singlePool) return [];
      const splitIndex = index + 1;
      const splitTotal = ordered.length;
      return [
        {
          ...singlePool,
          poolKey: `${pool.driver}:${account.key}`,
          splitAccount: account,
          splitIndex,
          splitTotal,
          splitTitle: resolveSplitAccountTitle(
            account,
            baseLabel,
            splitIndex,
            splitTotal,
            duplicateNames,
          ),
        },
      ];
    });
  });
}

function PoolSection({
  pool,
  now,
  cardStyle,
  compact,
}: {
  readonly pool: DisplayLimitPool;
  readonly now: number;
  readonly cardStyle: UsageCardStyle;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const baseLabel = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const label =
    pool.splitTitle ??
    (pool.splitAccount
      ? (pool.splitAccount.displayName ??
        (pool.splitTotal && pool.splitTotal > 1 ? `${baseLabel} #${pool.splitIndex}` : baseLabel))
      : baseLabel);
  const accountEmail = pool.splitAccount?.email?.trim() || undefined;
  const color =
    normalizeProviderAccentColor(pool.splitAccount?.accentColor) ?? barColor(pool.driver);
  const windows = displayLimitWindows(pool);
  const singleColumnSection = Boolean(pool.splitAccount) || windows.length <= 1;

  return (
    <section
      className={cn(
        "flex min-w-0 flex-col gap-1.5",
        singleColumnSection ? "md:col-span-1" : "md:col-span-2",
      )}
    >
      <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={label}
          accentColor={pool.splitAccount?.accentColor}
          showBadge={Boolean(pool.splitAccount)}
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        <span className="truncate">{label}</span>
        {accountEmail ? (
          <RedactedSensitiveText
            value={accountEmail}
            ariaLabel={gt("Toggle account email display")}
            revealTooltip={gt("Show email")}
            hideTooltip={gt("Hide email")}
            className="min-w-0 truncate font-normal"
          />
        ) : null}
        {pool.accounts.some((account) => account.limits.zeroSpendCap) ? (
          <span className="shrink-0 text-xs font-normal text-muted-foreground">
            {m(msg("$0 monthly cap"))}
          </span>
        ) : null}
      </h2>
      <div
        className={cn(
          "grid grid-cols-1 gap-2",
          !singleColumnSection && !compact && "md:grid-cols-2",
          !singleColumnSection && compact && "sm:grid-cols-2",
        )}
      >
        {windows.map((window) => {
          const details =
            pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
          return (
            <PoolWindowCard
              key={`${window.kind}:${window.id}`}
              pool={window}
              color={color}
              now={now}
              label={details?.label}
              description={details?.description}
              cardStyle={cardStyle}
            />
          );
        })}
      </div>
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
  compact = false,
  cardStyle: cardStyleOverride,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly compact?: boolean;
  readonly cardStyle?: UsageCardStyle;
}) {
  const m = useMessages();
  const { cardStyle: preferredStyle } = useUsageDisplayPreferences();
  const cardStyle = cardStyleOverride ?? preferredStyle;
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const rawPools = collectLimitPools(collectLimitAccounts(presentations), now);
  const displayPools = expandMultiAccountPools(rawPools, now);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);

  return (
    <div
      className={cn(
        "grid grid-cols-1 items-start gap-x-3 gap-y-3.5 md:grid-cols-2 md:[grid-auto-flow:row_dense]",
        compact && "gap-y-2.5",
      )}
    >
      {displayPools.length === 0 && notices.length === 0 && externalLinks.length === 0 ? (
        <p className="col-span-full text-xs text-muted-foreground">
          <T>No quota data for the selected environments.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {displayPools.map((pool) => (
          <Fragment key={pool.poolKey}>
            <PoolSection pool={pool} now={now} cardStyle={cardStyle} compact={compact} />
          </Fragment>
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={displayPools}
              now={now}
            />
          ) : null
        }
      </Popover>
      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="col-span-full flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 px-3.5 py-2.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-0.5">
              <h2 className="text-xs font-medium">{link.label}</h2>
              <p className="text-2xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-2xs text-muted-foreground">
                  <T>View usage in ChatGPT with your connected account.</T>
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-2xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            <T>Manage usage</T>
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function CompactRowMeter({
  pool,
  now,
  member,
  reset,
  color,
  cardStyle,
}: {
  readonly pool: LimitPoolWindow;
  readonly now: number;
  readonly member: LimitPoolMember;
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly color: string;
  readonly cardStyle: UsageCardStyle;
}) {
  return member.account.redeem ? (
    <RedeemableCompactRowMeter
      pool={pool}
      now={now}
      member={member}
      reset={reset}
      color={color}
      cardStyle={cardStyle}
      redeemAt={member.account.redeem}
    />
  ) : (
    <CompactRowMeterTrigger
      pool={pool}
      now={now}
      member={member}
      reset={reset}
      color={color}
      cardStyle={cardStyle}
      redeem={null}
    />
  );
}

function RedeemableCompactRowMeter({
  redeemAt,
  ...props
}: Omit<Parameters<typeof CompactRowMeterTrigger>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  return (
    <>
      <CompactRowMeterTrigger {...props} redeem={redeem} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
    </>
  );
}

function CompactRowMeterTrigger({
  pool,
  now,
  member,
  reset,
  color,
  cardStyle,
  redeem,
}: {
  readonly pool: LimitPoolWindow;
  readonly now: number;
  readonly member: LimitPoolMember;
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly color: string;
  readonly cardStyle: UsageCardStyle;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = {
    account: member.account,
    window: member.window,
    reset,
    redeem,
  };
  const remaining = pool.remainingPercent;
  const tone = toneForRemaining(remaining);
  const litCount = Math.max(0, Math.min(20, Math.round(remaining / 5)));
  const timeLeft = paceRemainingPercent(member.window, now);
  const resetsIn = formatResetsInZh(member.window, now);
  const gt = useGT();
  const m = useMessages();
  const meterLabel = `${gt("{label}: {percent}% left", {
    label: translateWindowLabelZh(pool.label, m),
    percent: remaining,
  })}${resetsIn ? `, ${resetsIn}` : ""}`;

  if (cardStyle === "led") {
    return (
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            type="button"
            data-usage-card-style="led"
            aria-label={meterLabel}
            className="relative flex h-5 w-full min-w-0 cursor-pointer items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <div className="grid w-full grid-cols-20 gap-0.5" aria-hidden="true">
          {Array.from({ length: 20 }, (_, index) => {
            const lit = index < litCount;
            return (
              <span
                key={index}
                className={cn(
                  "h-2 rounded-xs",
                  !lit && "bg-muted",
                  lit && tone === "ok" && "bg-success",
                  lit && tone === "warn" && "bg-warning",
                  lit && tone === "danger" && "bg-destructive",
                )}
              />
            );
          })}
        </div>
        {timeLeft !== null ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground/85"
            style={{ left: `clamp(2px, ${timeLeft}%, calc(100% - 2px))` }}
          />
        ) : null}
      </PopoverTrigger>
    );
  }

  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover
      render={
        <button
          type="button"
          data-usage-card-style="bar"
          aria-label={meterLabel}
          className="relative flex h-5 w-full min-w-0 cursor-pointer items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
        {remaining > 0 ? (
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${remaining}%`, backgroundColor: color }}
          />
        ) : null}
      </div>
      {timeLeft !== null ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground/85"
          style={{ left: `clamp(2px, ${timeLeft}%, calc(100% - 2px))` }}
        />
      ) : null}
    </PopoverTrigger>
  );
}

/** 超紧凑单行配额列表，专用于吸附在输入框上方的配额抽屉。 */
export function UsageLimitsCompactList({
  presentations,
  now,
  cardStyle: cardStyleOverride,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly cardStyle?: UsageCardStyle;
}) {
  const gt = useGT();
  const m = useMessages();
  const { cardStyle: preferredStyle } = useUsageDisplayPreferences();
  const cardStyle = cardStyleOverride ?? preferredStyle;
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const rawPools = collectLimitPools(collectLimitAccounts(presentations), now);
  const displayPools = expandMultiAccountPools(rawPools, now);
  const notices = collectLimitNotices(presentations, m);
  const hasAnyCredits = displayPools.some((pool) =>
    pool.accounts.some((account) => (account.limits.resetCredits?.availableCount ?? 0) > 0),
  );

  return (
    <div className="flex flex-col gap-1.5 pt-0.5 pb-1">
      {displayPools.length === 0 && notices.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No quota data yet.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {displayPools.map((pool) => {
          const baseLabel = providerClients.get(pool.driver)?.label ?? String(pool.driver);
          const accountTitle =
            pool.splitTitle ??
            (pool.splitAccount
              ? (pool.splitAccount.displayName ??
                (pool.splitTotal && pool.splitTotal > 1
                  ? `${baseLabel} #${pool.splitIndex}`
                  : baseLabel))
              : baseLabel);
          const accountEmail = pool.splitAccount?.email?.trim() || undefined;
          const color =
            normalizeProviderAccentColor(pool.splitAccount?.accentColor) ?? barColor(pool.driver);
          const windows = displayLimitWindows(pool);

          return (
            <div key={pool.poolKey} className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
                <ProviderInstanceIcon
                  driverKind={pool.driver}
                  displayName={accountTitle}
                  accentColor={pool.splitAccount?.accentColor}
                  showBadge={Boolean(pool.splitAccount)}
                  indicatorBackground="var(--card)"
                  className="size-4"
                  iconClassName="size-3.5 text-foreground/80"
                />
                <span className="truncate">{accountTitle}</span>
                {accountEmail ? (
                  <RedactedSensitiveText
                    value={accountEmail}
                    ariaLabel={gt("Toggle account email display")}
                    revealTooltip={gt("Show email")}
                    hideTooltip={gt("Hide email")}
                    className="min-w-0 truncate font-normal"
                  />
                ) : null}
                {pool.accounts.some((account) => account.limits.zeroSpendCap) ? (
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">
                    {m(msg("$0 monthly cap"))}
                  </span>
                ) : null}
              </div>
              <div
                className={cn(
                  "flex flex-col gap-1 @[24rem]:grid @[24rem]:items-center @[24rem]:gap-x-3 @[24rem]:gap-y-1",
                  hasAnyCredits
                    ? "@[24rem]:grid-cols-[8rem_minmax(5rem,1fr)_6.25rem]"
                    : "@[24rem]:grid-cols-[8rem_minmax(5rem,1fr)_4.5rem]",
                )}
              >
                {windows.map((window) => {
                  const firstMember = window.members[0];
                  if (!firstMember) return null;
                  const details =
                    pool.driver === "cursor"
                      ? cursorUsageWindowDetails(window.id, pool, m)
                      : undefined;
                  const displayLabel =
                    details?.label === null
                      ? accountTitle
                      : translateWindowLabelZh(details?.label ?? window.label, m);
                  const resetCompact = formatResetsInZh(firstMember.window, now);
                  const reset = window.resets.find(
                    (entry) => entry.member.account.key === firstMember.account.key,
                  );
                  const credits = firstMember.account.limits.resetCredits?.availableCount ?? 0;

                  return (
                    <Fragment key={`${window.kind}:${window.id}`}>
                      <span className="flex min-w-0 items-center gap-2 text-sm">
                        <span className="truncate ps-5.5 text-xs text-muted-foreground">
                          {displayLabel}
                        </span>
                        <span className="shrink-0 font-semibold text-foreground tabular-nums @[24rem]:ms-auto">
                          {window.remainingPercent}%
                        </span>
                        <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground tabular-nums @[24rem]:hidden">
                          {resetCompact ? (
                            <span className="inline-flex items-center gap-1">
                              <RotateCcwIcon className="size-3 shrink-0" aria-hidden="true" />
                              <span>{resetCompact}</span>
                            </span>
                          ) : null}
                          {credits > 0 ? (
                            <span className="inline-flex items-center gap-0.5 font-medium text-foreground">
                              <TicketIcon className="size-3.5" aria-hidden />
                              {credits}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <CompactRowMeter
                        pool={window}
                        now={now}
                        member={firstMember}
                        reset={reset}
                        color={color}
                        cardStyle={cardStyle}
                      />
                      <span className="hidden items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground tabular-nums @[24rem]:flex">
                        {resetCompact ? (
                          <span className="inline-flex items-center gap-1">
                            <RotateCcwIcon className="size-3 shrink-0" aria-hidden="true" />
                            <span>{resetCompact}</span>
                          </span>
                        ) : null}
                        {credits > 0 ? (
                          <span className="ms-auto inline-flex items-center gap-0.5 font-medium text-foreground">
                            <TicketIcon className="size-3.5" aria-hidden />
                            {credits}
                          </span>
                        ) : null}
                      </span>
                    </Fragment>
                  );
                })}
              </div>
            </div>
          );
        })}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={displayPools}
              now={now}
            />
          ) : null
        }
      </Popover>
      {notices.map((notice) => (
        <span key={notice} className="text-2xs text-muted-foreground">
          {notice}
        </span>
      ))}
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line" className="col-span-full">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
