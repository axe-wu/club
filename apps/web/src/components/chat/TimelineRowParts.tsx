import { formatClubClock } from "@t3tools/shared/clubDisplayTime";
import { useMessages } from "gt-react";
import { type ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";

export const MESSAGE_HEADING_LEVEL = 3;

export function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="sr-only select-none">{children}</h3>;
}

function SeparatorTimestampText({
  createdAt,
  timestampFormat,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
}) {
  return formatDayAwareTimestamp(createdAt, timestampFormat, useNowMinuteMs());
}

export function TimelineRowTimestamp({
  createdAt,
  timestampFormat,
  className,
  alwaysVisible = false,
  clockOnly = false,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
  className?: string;
  alwaysVisible?: boolean;
  clockOnly?: boolean;
}) {
  const m = useMessages();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "text-muted-foreground text-xs tabular-nums",
              !alwaysVisible &&
                "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
              className,
            )}
          />
        }
      >
        {clockOnly ? (
          formatClubClock(createdAt)
        ) : (
          <SeparatorTimestampText createdAt={createdAt} timestampFormat={timestampFormat} />
        )}
      </TooltipTrigger>
      <TooltipPopup>{formatChatTimestampTooltip(createdAt, timestampFormat, m)}</TooltipPopup>
    </Tooltip>
  );
}

export function ActivityShimmerOverlay({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className={cn("live-activity-focus-aligned block text-foreground", className)}>
          {children}
        </span>
      </span>
    </span>
  );
}
