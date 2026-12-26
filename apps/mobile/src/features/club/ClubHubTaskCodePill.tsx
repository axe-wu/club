import { StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

export function ClubHubTaskCodePill(props: {
  readonly code: string;
  readonly inlineInText?: boolean | undefined;
}) {
  const palette = useClubMobilePalette();
  return (
    <View
      style={[
        styles.pill,
        props.inlineInText ? styles.inlineOffset : undefined,
        {
          backgroundColor: palette.hubTaskBadgeBg,
          borderColor: palette.hubTaskBadgeBorder,
        },
      ]}
    >
      <SymbolView name="person.2" size={10} tintColor={palette.muted} />
      <AppText style={[styles.text, { color: palette.hubTaskBadgeInk }]}>{props.code}</AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
  },
  inlineOffset: {
    transform: [{ translateY: 2 }],
  },
  text: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
});
