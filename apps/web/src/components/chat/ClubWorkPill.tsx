import type { ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { cn } from "~/lib/utils";

export function ClubWorkPill(props: {
  readonly kind?: string;
  readonly label: ReactNode;
  readonly labelIsInteractive?: boolean;
  readonly accessibilityLabel?: string | undefined;
  readonly icon?: ReactNode;
  readonly trailing?: ReactNode;
  readonly tone?: "working" | "error" | "warning" | undefined;
  readonly expanded?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly onClick?: (() => void) | undefined;
}) {
  const onPillClick = props.labelIsInteractive ? undefined : props.onClick;
  const actionClass =
    "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
  const className = cn(
    "inline-flex min-h-6 max-w-full min-w-0 items-center text-left text-xs transition-colors",
    props.kind === "working" ? "gap-2 tabular-nums" : "gap-1.5",
    onPillClick && actionClass,
    props.tone === "error"
      ? "rounded-md border px-2 py-0.5 font-medium club-tool-pill-error"
      : props.tone === "working"
        ? "rounded-md px-1.5 py-0.5 font-medium club-status-pill-working"
        : props.tone === "warning"
          ? "rounded-md border border-warning/35 bg-warning/10 px-2 py-0.5 font-medium text-warning"
          : "-ms-1.5 rounded-md px-1.5 py-0.5 font-normal text-muted-foreground hover:bg-muted/50 hover:text-foreground",
  );
  const Chevron = props.expanded ? ChevronDownIcon : ChevronRightIcon;
  const chevron = props.onClick ? (
    <Chevron aria-hidden="true" className="size-3 shrink-0 opacity-75" />
  ) : null;
  const content = (
    <>
      {props.tone === "working" ? (
        <span aria-hidden="true" className="club-dot-working size-1.5 shrink-0 rounded-full" />
      ) : (
        props.icon
      )}
      <span className="min-w-0 truncate">{props.label}</span>
      {props.trailing}
      {props.labelIsInteractive && props.onClick ? (
        <button
          type="button"
          aria-label={props.accessibilityLabel}
          aria-expanded={props.expanded}
          aria-busy={props.busy}
          onClick={props.onClick}
          className={cn(
            "-my-0.5 -me-1.5 flex shrink-0 items-center self-stretch rounded-e-md px-1.5",
            actionClass,
          )}
        >
          {chevron}
        </button>
      ) : (
        chevron
      )}
    </>
  );
  return onPillClick ? (
    <button
      type="button"
      data-club-tool-pill={props.kind}
      aria-label={props.accessibilityLabel}
      aria-expanded={props.expanded}
      aria-busy={props.busy}
      onClick={onPillClick}
      className={className}
    >
      {content}
    </button>
  ) : (
    <span data-club-tool-pill={props.kind} className={className}>
      {content}
    </span>
  );
}
