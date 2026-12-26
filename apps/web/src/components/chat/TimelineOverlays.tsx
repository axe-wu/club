import { m } from "~/i18n/messages";
import { msg, T } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PaperclipIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import type { UnreadJumpDirection, UnreadJumpKind } from "@t3tools/client-runtime/unread-jump";

export interface TimelineJumpPill {
  readonly kind: UnreadJumpKind;
  readonly count: number;
  readonly direction: UnreadJumpDirection;
  readonly label: string;
  readonly onClick: () => void;
}

export function WorkspaceFileDropOverlay() {
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
        <T>Drop files to attach</T>
      </div>
    </div>
  );
}

/**
 * Sits `bottom` pixels up, clear of the composer and its attached banners. Optional parallel jump
 * pills (pending approvals / unread @ mentions) appear to the left of the scroll-to-end pill and
 * remain visible even when already at the bottom.
 */
export function ScrollToEndButton(props: {
  readonly bottom: number;
  readonly label?: string;
  readonly summary: string | null;
  readonly onScrollToEnd: () => void;
  readonly showScrollToEnd?: boolean;
  readonly jumpPills?: ReadonlyArray<TimelineJumpPill>;
}) {
  const showScrollToEnd = props.showScrollToEnd !== false;
  const jumpPills = props.jumpPills ?? [];
  if (!showScrollToEnd && jumpPills.length === 0) return null;

  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex flex-wrap items-center justify-center gap-2 py-1.5"
      style={{ bottom: props.bottom }}
    >
      {jumpPills.map((pill) => {
        const Arrow = pill.direction === "down" ? ChevronDownIcon : ChevronUpIcon;
        const isApproval = pill.kind === "approval";
        return (
          <button
            key={pill.kind}
            type="button"
            data-unread-jump-pill={pill.kind}
            onPointerDown={(event) => event.preventDefault()}
            onClick={pill.onClick}
            className={cn(
              "pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border bg-card/90 px-2.5 text-xs font-medium shadow-sm backdrop-blur-md transition-colors",
              isApproval
                ? "border-warning/45 text-warning-foreground hover:bg-warning/10"
                : "border-primary/40 text-primary hover:bg-primary/10",
            )}
          >
            <Arrow aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{pill.label}</span>
            <span
              className={cn(
                "inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-3xs font-semibold tabular-nums",
                isApproval ? "bg-warning/15" : "bg-primary/15",
              )}
            >
              {pill.count}
            </span>
          </button>
        );
      })}
      {showScrollToEnd ? (
        <Button
          data-scroll-to-end="true"
          onPointerDown={(event) => event.preventDefault()}
          onClick={props.onScrollToEnd}
          className="pointer-events-auto"
          size="xs"
          variant="glass"
        >
          <ChevronDownIcon className="size-3.5" />
          {props.label ?? m(msg("Scroll to end"))}
          {props.summary === null ? null : (
            <span className="text-muted-foreground">
              <span aria-hidden>· </span>
              {props.summary}
            </span>
          )}
        </Button>
      ) : null}
    </div>
  );
}
