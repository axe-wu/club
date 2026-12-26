import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, GaugeIcon, Minimize2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageLimitsCompactList } from "./UsageLimitsPooled";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usagePagePreferences";
import {
  getProviderQuotaSummary,
  useUsageDisplayPreferences,
  type UsageQuotaTone,
} from "./usageDisplayPreferences";

function lowestAlertTone(presentations: LimitPresentations, now: number): UsageQuotaTone | null {
  let lowest: number | null = null;
  for (const presentation of presentations.values()) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (!provider.enabled || !provider.installed) continue;
      const summary = getProviderQuotaSummary(provider, undefined, now);
      if (!summary) continue;
      if (lowest === null || summary.remaining < lowest) {
        lowest = summary.remaining;
      }
    }
  }
  if (lowest === null || lowest >= 20) return null;
  return lowest < 10 ? "danger" : "warn";
}

export interface ComposerUsageDrawerState {
  readonly enabled: boolean;
  readonly open: boolean;
  readonly limitsNow: number;
  readonly refreshing: boolean;
  readonly alertTone: UsageQuotaTone | null;
  readonly presentations: LimitPresentations;
  readonly toggle: () => void;
  readonly close: () => void;
  readonly refresh: () => void;
}

/**
 * 管理吸附在输入框顶部的配额抽屉状态：点击外部区域、按 Esc 或点击收起按钮均自动关闭。
 */
export function useComposerUsageDrawer(): ComposerUsageDrawerState {
  const { showComposerUsageButton } = useUsageDisplayPreferences();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const [open, setOpen] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);

  const runRefresh = (automatic: boolean) => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    if (!automatic) setRefreshing(true);
    void settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () => refreshProviders({ environmentId, input: {} }),
              automatic,
            );
          }
          return undefined;
        }),
      ),
    ).finally(() => {
      setLimitsNow(Date.now());
      refreshingRef.current = false;
      setRefreshing(false);
    });
  };

  const close = () => setOpen(false);
  const toggle = () => {
    setOpen((current) => {
      const next = !current;
      if (next) {
        setLimitsNow(Date.now());
        runRefresh(true);
      }
      return next;
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 抽屉展开时监听外部点击与 Esc 键以自动收起
  useEffect(() => {
    if (!open || !showComposerUsageButton) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest("[data-club-composer-usage-drawer]") ||
        target.closest("[data-club-composer-usage]") ||
        target.closest('[data-slot="popover-popup"]') ||
        target.closest('[role="dialog"]') ||
        target.closest('[role="alertdialog"]')
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="alertdialog"], [role="dialog"]')) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, showComposerUsageButton]);

  const effectiveOpen = showComposerUsageButton && open;

  return {
    enabled: showComposerUsageButton,
    open: effectiveOpen,
    limitsNow,
    refreshing,
    alertTone: showComposerUsageButton
      ? lowestAlertTone(presentationsWithProviders, limitsNow)
      : null,
    presentations: presentationsWithProviders,
    toggle,
    close,
    refresh: () => runRefresh(false),
  };
}

export function ComposerUsageTrigger({
  drawer,
  className,
}: {
  readonly drawer: ComposerUsageDrawerState;
  readonly className?: string;
}) {
  const gt = useGT();
  if (!drawer.enabled) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant={drawer.open ? "secondary" : "ghost-muted"}
            data-club-composer-usage=""
            aria-label={gt("Usage and quota")}
            aria-expanded={drawer.open}
            className={cn("relative shrink-0", className)}
            onClick={drawer.toggle}
          />
        }
      >
        <GaugeIcon className="size-4" aria-hidden="true" />
        {drawer.alertTone ? (
          <span
            aria-hidden="true"
            className={cn(
              "absolute top-1 right-1 size-1.5 rounded-full ring-2 ring-background",
              drawer.alertTone === "danger" ? "bg-destructive" : "bg-warning",
            )}
          />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {drawer.open ? gt("Collapse quota") : gt("Usage and quota")}
      </TooltipPopup>
    </Tooltip>
  );
}

export function ComposerUsageDrawer({ drawer }: { readonly drawer: ComposerUsageDrawerState }) {
  const gt = useGT();
  const navigate = useNavigate();
  if (!drawer.open) return null;

  return (
    <ComposerBanner.Attachment
      data-club-composer-usage-drawer="true"
      className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none"
    >
      <ComposerBanner.Root variant="info">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <GaugeIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="text-sm font-medium text-foreground">
              <T>Quota</T>
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Refresh quota")}
              aria-busy={drawer.refreshing}
              disabled={drawer.refreshing}
              onClick={drawer.refresh}
            >
              <RefreshIcon size="xs" refreshing={drawer.refreshing} />
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                saveUsagePagePreferences({
                  ...readUsagePagePreferences(),
                  metric: "cost",
                });
                drawer.close();
                void navigate({ to: "/usage" });
              }}
            >
              <span>
                <T>Cost and stats</T>
              </span>
              <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
            </Button>
            <ComposerBanner.Dismiss aria-label={gt("Collapse quota")} onClick={drawer.close}>
              <Minimize2Icon className="size-3.5" />
            </ComposerBanner.Dismiss>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <ComposerBanner.Scroll>
          <div className="min-w-0 px-2.5">
            <UsageLimitsCompactList presentations={drawer.presentations} now={drawer.limitsNow} />
          </div>
        </ComposerBanner.Scroll>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
