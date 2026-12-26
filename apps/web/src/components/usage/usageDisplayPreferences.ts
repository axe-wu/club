import type { ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";
import { remainingPercent, type LimitPoolWindow } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { m, type MessageResolver } from "../../i18n/messages";

export type UsageCardStyle = "led" | "bar";
export type UsageCurrency = "CNY" | "USD";
export type UsageQuotaTone = "ok" | "warn" | "danger";

const DISPLAY_PREFS_KEY = "club:usage-display-preferences:v1";
const FX_RATE_KEY = "t3code:quota-ui-fx-rate";
const CHANGE_EVENT = "club:usage-display-preferences-change";
const DEFAULT_FX_RATE = 7.25;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const UsageDisplayPreferencesSchema = Schema.Struct({
  cardStyle: Schema.Literals(["led", "bar"]),
  currency: Schema.Literals(["CNY", "USD"]),
  showComposerUsageButton: Schema.Boolean,
  showModelPickerQuotaBadges: Schema.Boolean,
});

export type UsageDisplayPreferences = typeof UsageDisplayPreferencesSchema.Type;

const DEFAULT_USAGE_DISPLAY_PREFERENCES: UsageDisplayPreferences = {
  cardStyle: "led",
  currency: "CNY",
  showComposerUsageButton: true,
  showModelPickerQuotaBadges: true,
};

let cachedPreferences: UsageDisplayPreferences | null = null;

function readFromStorage(): UsageDisplayPreferences {
  if (typeof window === "undefined") return DEFAULT_USAGE_DISPLAY_PREFERENCES;
  try {
    return (
      getLocalStorageItem(DISPLAY_PREFS_KEY, UsageDisplayPreferencesSchema) ??
      DEFAULT_USAGE_DISPLAY_PREFERENCES
    );
  } catch {
    return DEFAULT_USAGE_DISPLAY_PREFERENCES;
  }
}

function readUsageDisplayPreferences(): UsageDisplayPreferences {
  if (cachedPreferences === null) {
    cachedPreferences = readFromStorage();
  }
  return cachedPreferences;
}

export function updateUsageDisplayPreferences(
  patch: Partial<UsageDisplayPreferences>,
): UsageDisplayPreferences {
  const next: UsageDisplayPreferences = {
    ...readUsageDisplayPreferences(),
    ...patch,
  };
  cachedPreferences = next;
  if (typeof window !== "undefined") {
    try {
      setLocalStorageItem(DISPLAY_PREFS_KEY, next, UsageDisplayPreferencesSchema);
    } catch {
      // 忽略私有模式或配额受限导致的本地存储写入失败
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
  return next;
}

function subscribeUsageDisplayPreferences(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onChange = () => {
    cachedPreferences = readFromStorage();
    listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DISPLAY_PREFS_KEY || event.key === FX_RATE_KEY) {
      onChange();
    }
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useUsageDisplayPreferences(): UsageDisplayPreferences {
  return useSyncExternalStore(
    subscribeUsageDisplayPreferences,
    readUsageDisplayPreferences,
    () => DEFAULT_USAGE_DISPLAY_PREFERENCES,
  );
}

export function readUsageFxRate(): number {
  if (typeof window === "undefined") return DEFAULT_FX_RATE;
  try {
    const raw = window.localStorage.getItem(FX_RATE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // 忽略本地存储读取异常
  }
  return DEFAULT_FX_RATE;
}

const USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const CNY_FORMATTER = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "CNY",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatUsageMoney(
  usdValue: number,
  currency: UsageCurrency,
  fxRate = readUsageFxRate(),
): string {
  const safe = Number.isFinite(usdValue) ? usdValue : 0;
  if (currency === "CNY") {
    return CNY_FORMATTER.format(safe * fxRate);
  }
  return USD_FORMATTER.format(safe);
}

function formatDurationCompact(ms: number): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return `${days}D${hours}H`;
  if (hours > 0) return `${hours}H${minutes}M`;
  return `${Math.max(1, minutes)}M`;
}

function formatDurationShort(ms: number): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return `${days}D`;
  if (hours > 0) return `${hours}H`;
  return `${Math.max(1, minutes)}M`;
}

export function formatResetsInZh(window: ServerProviderUsageWindow, now: number): string | null {
  if (!window.resetsAt) return null;
  const resetsAt = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAt)) return null;
  if (resetsAt <= now) return "0M";
  if (resetsAt - now < MINUTE) return "<1M";
  return formatDurationCompact(resetsAt - now);
}

export function formatResetChipZh(window: ServerProviderUsageWindow, now: number): string | null {
  const duration = formatResetsInZh(window, now);
  return duration ? `↻ ${duration}` : null;
}

const WINDOW_LABEL_EXACT_ZH: Readonly<Record<string, string>> = {
  "5-hour": msg("5-hour window"),
  "5-hour limit": msg("5-hour window"),
  "5h": msg("5-hour window"),
  Session: msg("5-hour window"),
  "Session limit": msg("5-hour window"),
  Weekly: msg("Weekly quota"),
  "Weekly limit": msg("Weekly quota"),
  "7-day": msg("Weekly quota"),
  "7-day limit": msg("Weekly quota"),
  Monthly: msg("Monthly quota"),
  "Monthly limit": msg("Monthly quota"),
  Overall: msg("Overall quota"),
  "Cursor Models": msg("Cursor models"),
  "Other Models": msg("Third-party models"),
  "All models": msg("All models"),
  "Sonnet only": msg("Sonnet only"),
  "Opus only": msg("Opus only"),
  Sonnet: "Sonnet",
  Opus: "Opus",
  "Extra usage": msg("Extra usage"),
};

/** Provider window labels arrive in English; this maps them to the UI language. */
export function translateWindowLabelZh(label: string, resolve: MessageResolver = m): string {
  const trimmed = label.trim();
  const exact = WINDOW_LABEL_EXACT_ZH[trimmed];
  if (exact) return resolve(exact);
  return trimmed
    .replace(/\b5-hour\b/gi, resolve(msg("5-hour", { $context: "usage window length prefix" })))
    .replace(/\bWeekly\b/gi, resolve(msg("Weekly", { $context: "usage window prefix" })))
    .replace(/\bMonthly\b/gi, resolve(msg("Monthly", { $context: "usage window prefix" })))
    .replace(/\bSession\b/gi, resolve(msg("Session", { $context: "usage window prefix" })))
    .replace(/\bAll models\b/gi, resolve(msg("All models")));
}

export function toneForRemaining(remaining: number): UsageQuotaTone {
  if (remaining >= 50) return "ok";
  if (remaining >= 20) return "warn";
  return "danger";
}

function inferWindowDurationMs(
  window: {
    readonly windowDurationMins?: number | undefined;
    readonly kind?: ServerProviderUsageWindow["kind"] | undefined;
    readonly label?: string | undefined;
  },
  remainingMs: number,
): number {
  if (
    typeof window.windowDurationMins === "number" &&
    Number.isFinite(window.windowDurationMins) &&
    window.windowDurationMins > 0
  ) {
    return window.windowDurationMins * MINUTE;
  }
  const label = (window.label ?? "").toLowerCase();
  if (window.kind === "session" || /5h|5-hour|5小时|session/.test(label)) return 5 * HOUR;
  if (window.kind === "weekly" || /7d|7-day|week|每周/.test(label)) return 7 * DAY;
  if (window.kind === "monthly" || /30d|month|每月/.test(label)) return 30 * DAY;
  if (Number.isFinite(remainingMs) && remainingMs > 0) {
    if (remainingMs <= 5 * HOUR) return 5 * HOUR;
    if (remainingMs <= 7 * DAY) return 7 * DAY;
    if (remainingMs <= 30 * DAY) return 30 * DAY;
  }
  return 0;
}

export interface BurnForecast {
  readonly tone: UsageQuotaTone;
  readonly text: string;
  readonly title: string;
}

function computeBurnForecast(
  poolOrWindow:
    | Pick<LimitPoolWindow, "remainingPercent" | "kind" | "label" | "columns">
    | ServerProviderUsageWindow,
  now: number,
  resolve: MessageResolver = m,
): BurnForecast | null {
  const firstWindow =
    "columns" in poolOrWindow
      ? (poolOrWindow.columns.find((column) => column.window !== null)?.window ?? null)
      : poolOrWindow;
  const rawRemaining =
    "remainingPercent" in poolOrWindow
      ? poolOrWindow.remainingPercent
      : remainingPercent(poolOrWindow);
  if (!Number.isFinite(rawRemaining)) return null;

  const remaining = Math.max(0, Math.min(100, Math.round(rawRemaining)));
  const used = 100 - remaining;

  if (firstWindow?.id === "custom_api") return null;
  if (remaining >= 99) {
    return {
      tone: "ok",
      text: resolve(msg("Quota barely used")),
      title: resolve(msg("Quota barely used")),
    };
  }
  if (remaining <= 0) {
    return {
      tone: "danger",
      text: resolve(msg("Quota used up, waiting for reset")),
      title: resolve(msg("This window's quota is used up")),
    };
  }

  const resetsAtMs = firstWindow?.resetsAt ? Date.parse(firstWindow.resetsAt) : Number.NaN;
  const remainingMs = Number.isFinite(resetsAtMs) ? resetsAtMs - now : Number.NaN;
  const durationMs = inferWindowDurationMs(
    {
      windowDurationMins: firstWindow?.windowDurationMins,
      kind: poolOrWindow.kind ?? firstWindow?.kind,
      label: poolOrWindow.label ?? firstWindow?.label,
    },
    remainingMs,
  );

  if (
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0 ||
    durationMs <= 0 ||
    durationMs <= remainingMs
  ) {
    const tone = toneForRemaining(remaining);
    return {
      tone,
      text:
        tone === "ok"
          ? resolve(msg("Plenty of quota left"))
          : tone === "warn"
            ? resolve(msg("Keep an eye on remaining quota"))
            : resolve(msg("Remaining quota is low")),
      title: "",
    };
  }

  const elapsedMs = durationMs - remainingMs;
  if (elapsedMs < 2 * MINUTE) {
    return {
      tone: "ok",
      text: resolve(msg("Quota just reset")),
      title: resolve(msg("Quota just reset, so usage can't be estimated yet.")),
    };
  }

  const ratePerMs = used / elapsedMs;
  const timeToCapMs = ratePerMs > 0 ? remaining / ratePerMs : Number.POSITIVE_INFINITY;
  if (timeToCapMs < remainingMs * 0.92) {
    const dur = formatDurationCompact(timeToCapMs);
    const tone: UsageQuotaTone =
      timeToCapMs < remainingMs * 0.5 || remaining <= 20 ? "danger" : "warn";
    return {
      tone,
      text: resolve(msg("Runs out in about {duration}", { duration: dur })),
      title: resolve(
        msg("At the current pace, the quota runs out in about {duration}.", { duration: dur }),
      ),
    };
  }

  const projectedLeft = Math.max(0, Math.min(100, Math.round(remaining - ratePerMs * remainingMs)));
  return {
    tone: "ok",
    text: resolve(msg("About {percent}% left at reset", { percent: projectedLeft })),
    title: resolve(
      msg("At the current pace, about {percent}% will be left at reset.", {
        percent: projectedLeft,
      }),
    ),
  };
}

export interface ProviderQuotaSummary {
  readonly remaining: number;
  readonly tone: UsageQuotaTone;
  readonly resetShort: string | null;
  readonly tooltipLines: readonly string[];
}

function matchWindowsForModel(
  driver: ServerProvider["driver"],
  windows: readonly ServerProviderUsageWindow[],
  modelSlug?: string,
): readonly ServerProviderUsageWindow[] {
  if (!modelSlug || windows.length === 0) return windows;
  const slugLower = modelSlug.toLowerCase();

  const direct = windows.filter(
    (window) =>
      Array.isArray(window.modelIds) &&
      window.modelIds.some((id) => {
        const lower = id.toLowerCase();
        return lower === slugLower || slugLower.includes(lower);
      }),
  );
  if (direct.length > 0) return direct;

  if (driver === "antigravity") {
    const family = slugLower.match(/^(gemini|claude|gpt)-/)?.[1];
    if (family) {
      const matched = windows.filter((window) => {
        const pool = window.id.toLowerCase().match(/^(gemini|claude|gpt|3p)-/)?.[1];
        return (
          pool === undefined ||
          pool === family ||
          (pool === "3p" && (family === "claude" || family === "gpt"))
        );
      });
      if (matched.length > 0) return matched;
    }
  }

  if (driver === "cursor") {
    const api = windows.filter((window) => window.id === "apiPercentUsed");
    const auto = windows.filter((window) => window.id === "autoPercentUsed");
    if (/^(auto|default|grok|composer)/.test(slugLower) && auto.length > 0) return auto;
    if (api.length > 0) return api;
  }

  return windows;
}

export function getProviderQuotaSummary(
  provider: Pick<ServerProvider, "driver" | "displayName" | "usageLimits"> | undefined,
  modelSlug?: string,
  now = Date.now(),
  resolve: MessageResolver = m,
): ProviderQuotaSummary | null {
  const limits = provider?.usageLimits;
  if (!provider || !limits || limits.unavailable || limits.windows.length === 0) return null;
  const activeWindows = limits.windows.filter(
    (window) => window.id !== "custom_api" && Number.isFinite(window.usedPercent),
  );
  if (activeWindows.length === 0) return null;

  const matched = matchWindowsForModel(provider.driver, activeWindows, modelSlug);
  const bottleneck = matched.reduce((worst, current) =>
    current.usedPercent > worst.usedPercent ? current : worst,
  );
  const remaining = remainingPercent(bottleneck);
  const resetMs = bottleneck.resetsAt ? Date.parse(bottleneck.resetsAt) - now : Number.NaN;
  const resetShort = Number.isFinite(resetMs) && resetMs > 0 ? formatDurationShort(resetMs) : null;

  const tooltipLines = matched.map((window) => {
    const left = remainingPercent(window);
    const reset = formatResetChipZh(window, now);
    const forecast = computeBurnForecast(window, now, resolve);
    const summary = resolve(
      msg("{label}: {percent}% left", {
        label: translateWindowLabelZh(window.label, resolve),
        percent: left,
      }),
    );
    return `${summary}${reset ? ` · ${reset}` : ""}${forecast ? ` (${forecast.text})` : ""}`;
  });

  return {
    remaining,
    tone: toneForRemaining(remaining),
    resetShort,
    tooltipLines,
  };
}
