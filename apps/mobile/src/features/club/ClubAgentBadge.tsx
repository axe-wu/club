import { useGT } from "gt-react-native";
import { StyleSheet, Text, View } from "react-native";

import { useClubMobilePalette } from "./clubTheme";

/** 收件箱与通讯录复用聊天作者行的同一款标记，避免各处出现 BOT 等不同叫法。 */
export function ClubAgentBadge() {
  const palette = useClubMobilePalette();
  const gt = useGT();
  return (
    <View pointerEvents="none" style={[styles.badge, { backgroundColor: palette.surfaceRaised }]}>
      <Text allowFontScaling={false} style={[styles.label, { color: palette.muted }]}>
        {gt("Agent", { $context: "badge marking an AI agent author" })}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: "center",
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 2,
    flexShrink: 0,
  },
  label: { fontFamily: "System", fontSize: 11, lineHeight: 15, fontWeight: "600" },
});
