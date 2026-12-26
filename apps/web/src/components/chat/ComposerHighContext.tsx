import type { HighContextUsageAlert } from "@t3tools/client-runtime/state/context-window";
import { T, Var, msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function highContextBannerItem(
  input: {
    readonly alert: HighContextUsageAlert;
    readonly canCompact: boolean;
    readonly compactDisabled: boolean;
    readonly onCompact: () => void;
    readonly onFreshSession: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem {
  const danger = input.alert.severity === "danger";
  const accentClass = danger ? "text-destructive" : "text-warning";
  return {
    id: "high-context",
    variant: danger ? "error" : "warning",
    icon: <ComposerBanner.Dot className={accentClass} />,
    title: (
      <span>
        <T>
          Context used{" "}
          <span className={`${accentClass} tabular-nums`}>
            <Var>{input.alert.usedPercent}</Var>%
          </span>
        </T>
      </span>
    ),
    actions: (
      <span className="inline-grid auto-cols-fr grid-flow-col items-center gap-1.5">
        {input.canCompact ? (
          <Button
            size="xs-pill"
            variant="default"
            disabled={input.compactDisabled}
            onClick={input.onCompact}
          >
            <T>Compact</T>
          </Button>
        ) : null}
        <Button
          size="xs-pill"
          variant={input.canCompact ? "surface" : "default"}
          onClick={input.onFreshSession}
        >
          <T>New conversation</T>
        </Button>
      </span>
    ),
    dismissLabel: resolve(msg("Dismiss notice")),
    onDismiss: input.onDismiss,
  };
}
