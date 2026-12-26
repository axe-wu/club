import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";

export function openCodeGoUsageWindows(
  meters: Readonly<
    Record<
      "rolling" | "weekly" | "monthly",
      {
        readonly percent: number;
        readonly limited?: boolean;
        readonly resetsAt: string;
      }
    >
  >,
): ServerProviderUsageWindow[] {
  return (
    [
      ["rolling", "session", "Session", 300],
      ["weekly", "weekly", "Weekly", 10080],
      ["monthly", "monthly", "Monthly", undefined],
    ] as const
  ).map(([key, kind, label, duration]) => {
    const meter = meters[key];
    return {
      id: `go_${key}`,
      kind,
      label: `Go · ${label}`,
      usedPercent: meter.limited ? 100 : clampPercent(meter.percent),
      resetsAt: meter.resetsAt,
      ...(duration === undefined ? {} : { windowDurationMins: duration }),
    };
  });
}
