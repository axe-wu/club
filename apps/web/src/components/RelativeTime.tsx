import { formatClubDisplayTime, type ClubDisplayTimeStyle } from "@t3tools/shared/clubDisplayTime";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useRelativeTimeState } from "../hooks/useRelativeTimeState";
import { formatRelativeTime } from "../timestampFormat";

// Use a live clock because the compiler caches inline formatting on the timestamp.
export function RelativeTime(props: { timestamp: string }) {
  const relative = useRelativeTimeState(props.timestamp);
  if (relative.status !== "relative") return null;
  return relative.label;
}

export function CompactRelativeTime({ timestamp }: { timestamp: string | null }) {
  const nowMs = useNowMinuteMs();
  if (timestamp === null) return null;
  const relative = formatRelativeTime(timestamp, nowMs);
  return relative?.value === "just now" ? "now" : (relative?.value ?? null);
}

export function ClubTime({
  timestamp,
  format = "stamp",
}: {
  timestamp: string | null;
  format?: ClubDisplayTimeStyle;
}) {
  const nowMs = useNowMinuteMs();
  if (timestamp === null) return null;
  return formatClubDisplayTime(timestamp, nowMs, format);
}

export function ClubChatTimeDivider({ timestamp }: { timestamp: string }) {
  const nowMs = useNowMinuteMs();
  const label = formatClubDisplayTime(timestamp, nowMs, "separator");
  if (!label) return null;
  return (
    <div className="club-chat-time-divider" data-club-time-divider="">
      <time dateTime={timestamp}>{label}</time>
    </div>
  );
}
