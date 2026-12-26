import type { ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { usePaneRole } from "../../components/ui/Pane";
import { ClubNativeText as Text } from "./ClubText";
import type { useClubMobilePalette } from "./clubTheme";
import { CLUB_FONT_SIZE } from "./clubType";

type ClubPalette = ReturnType<typeof useClubMobilePalette>;

/** 没有原生顶栏时（Android 根导航、iOS 分栏左栏），四个 Club 一级 Tab 页在树内渲染的轻量顶栏。 */
export function ClubCompactTabHeader(props: {
  readonly title: string;
  readonly statusLabel?: string | null;
  readonly palette: ClubPalette;
  readonly right?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  // The iOS split sidebar is outside any screen, so it has no native bar to title it.
  const inSidebar = usePaneRole() === "sidebar";
  if (Platform.OS !== "android" && !inSidebar) return null;
  return (
    <View
      style={[
        styles.androidTabHeader,
        {
          paddingTop: Math.max(insets.top, inSidebar ? 12 : 0),
          backgroundColor: props.palette.canvas,
        },
      ]}
    >
      <View style={styles.androidTabHeaderRow}>
        <View style={styles.titleGroup}>
          <Text
            allowFontScaling={false}
            numberOfLines={1}
            style={[styles.androidTabHeaderTitle, { color: props.palette.ink }]}
          >
            {props.title}
          </Text>
          {props.statusLabel ? (
            <Text
              allowFontScaling={false}
              numberOfLines={1}
              style={[styles.statusLabel, { color: props.palette.muted }]}
            >
              {props.statusLabel}
            </Text>
          ) : null}
        </View>
        {props.right ? <View style={styles.androidTabHeaderRight}>{props.right}</View> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  androidTabHeader: {
    paddingHorizontal: 16,
  },
  androidTabHeaderRow: {
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  titleGroup: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  androidTabHeaderTitle: {
    flexShrink: 0,
    fontSize: CLUB_FONT_SIZE.largeTitle,
    fontWeight: "700",
  },
  statusLabel: {
    flexShrink: 1,
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "500",
  },
  androidTabHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
  },
});
