import { formatClubDisplayTime, formatClubDurationMs } from "@t3tools/shared/clubDisplayTime";
import { useGT, useLocale } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useNowSecond } from "../hooks/useNowSecond";
import { parseTimestampDate } from "../timestampFormat";

interface WorkTimeLabelProps {
  start: Date | null;
  end: Date | null;
  running: boolean;
  showElapsed: boolean;
}

function WorkTimeLabel({
  start,
  end,
  now,
  running,
  showElapsed,
}: WorkTimeLabelProps & { now: number }) {
  const gt = useGT();
  const fullDateLabel = new Intl.DateTimeFormat(useLocale(), {
    dateStyle: "medium",
    timeStyle: "medium",
    hourCycle: "h23",
  });
  const through = end?.getTime() ?? (running ? now : undefined);
  const duration =
    start === null || through === undefined
      ? null
      : formatClubDurationMs(through - start.getTime());
  const activity = duration
    ? end
      ? gt("Ended {time} · Took {duration}", { time: fullDateLabel.format(end), duration })
      : gt("Elapsed {duration}", { duration })
    : null;
  const detail = start
    ? [gt("Started {time}", { time: fullDateLabel.format(start) }), activity]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <span className="club-profile-work-meta">
      {start ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <time dateTime={start.toISOString()} aria-label={detail} data-club-work-time="" />
            }
          >
            {formatClubDisplayTime(start, now, "separator")}
          </TooltipTrigger>
          <TooltipPopup side="top">{detail}</TooltipPopup>
        </Tooltip>
      ) : (
        <span>{end === null ? gt("Not started") : gt("No time recorded")}</span>
      )}
      {showElapsed && duration ? (
        <span aria-hidden="true" data-club-work-duration="">
          {duration}
        </span>
      ) : null}
    </span>
  );
}

function RunningWorkTime(props: WorkTimeLabelProps) {
  return <WorkTimeLabel {...props} now={useNowSecond()} />;
}

function RecordedWorkTime(props: WorkTimeLabelProps) {
  return <WorkTimeLabel {...props} now={useNowMinuteMs()} />;
}

export function ClubWorkTime({
  startedAt,
  completedAt,
  running = false,
  showElapsed = false,
}: {
  startedAt: string | null;
  completedAt: string | null;
  running?: boolean;
  showElapsed?: boolean;
}) {
  const start = startedAt === null ? null : parseTimestampDate(startedAt);
  const end = completedAt === null ? null : parseTimestampDate(completedAt);
  const props = { start, end, running, showElapsed };
  return start && running && end === null && showElapsed ? (
    <RunningWorkTime {...props} />
  ) : (
    <RecordedWorkTime {...props} />
  );
}
