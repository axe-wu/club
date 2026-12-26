import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { useNowMinuteMs } from "../../lib/clock";
import { formatClubDisplayTime } from "../threads/messageTimestamp";
import { useClubMobilePalette } from "./clubTheme";

/** 私聊与群聊共用的时间分隔：13px 等宽数字、上下各留 20。 */
export function ClubChatTimeSeparator({ timestamp }: { readonly timestamp: string }) {
  const now = useNowMinuteMs();
  const palette = useClubMobilePalette();
  return (
    <Text
      style={{
        color: palette.muted,
        fontFamily: "System",
        fontSize: CLUB_FONT_SIZE.label,
        lineHeight: 18,
        fontVariant: ["tabular-nums"],
        textAlign: "center",
        paddingVertical: 20,
      }}
    >
      {formatClubDisplayTime(timestamp, now, "separator")}
    </Text>
  );
}
