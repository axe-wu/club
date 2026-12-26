import { use, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { ClubNativeText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";

import type { AppNativeStackNavigationOptions } from "../../native/StackHeader";
import { HeaderItemsWidthContext } from "../../native/header-items-width";
import type { useClubMobilePalette } from "./clubTheme";
import { useClubPaneWidth } from "./useClubPaneWidth";

type ClubPalette = ReturnType<typeof useClubMobilePalette>;

export function clubCompactTabHeaderOptions(input: {
  readonly identifier: string;
  readonly title: string;
  readonly statusLabel?: string | null;
  readonly palette: ClubPalette;
  readonly rightItems?: () => ReadonlyArray<unknown>;
}): AppNativeStackNavigationOptions {
  return {
    title: input.title,
    headerShown: true,
    headerTransparent: true,
    headerTitle: "",
    headerLargeTitle: false,
    headerTintColor: input.palette.ink,
    headerShadowVisible: false,
    headerSearchBarOptions: undefined,
    unstable_headerLeftItems: () => [
      {
        type: "custom",
        identifier: input.identifier,
        hidesSharedBackground: true,
        element: (
          <View style={headerStyles.tabTitleRow}>
            <Text
              allowFontScaling={false}
              style={{
                fontSize: CLUB_FONT_SIZE.largeTitle,
                fontWeight: "700",
                color: input.palette.ink,
                paddingHorizontal: 4,
              }}
            >
              {input.title}
            </Text>
            {input.statusLabel ? (
              <Text
                allowFontScaling={false}
                numberOfLines={1}
                style={[headerStyles.tabStatus, { color: input.palette.muted }]}
              >
                {input.statusLabel}
              </Text>
            ) : null}
          </View>
        ),
      },
    ],
    unstable_headerRightItems: input.rightItems ?? (() => []),
    contentStyle: { backgroundColor: input.palette.canvas },
  };
}

/** 私聊与任务详情顶栏共用的原生标题可用宽度计算。 */
export function useClubDetailHeaderMaxWidth(options?: {
  readonly fallbackItemsWidth?: number;
  readonly maxWidth?: number;
  readonly minWidth?: number;
}): number {
  const width = useClubPaneWidth();
  const itemsWidth = use(HeaderItemsWidthContext) ?? options?.fallbackItemsWidth ?? 132;
  return Math.min(options?.maxWidth ?? 240, Math.max(options?.minWidth ?? 108, width - itemsWidth));
}

export function ClubDetailHeaderTitleContainer(props: {
  readonly accessibilityLabel: string;
  readonly testID: string;
  readonly fallbackItemsWidth?: number;
  readonly maxWidth?: number;
  readonly minWidth?: number;
  readonly leading?: ReactNode;
  readonly children: ReactNode;
}) {
  const maxWidth = useClubDetailHeaderMaxWidth({
    fallbackItemsWidth: props.fallbackItemsWidth,
    maxWidth: props.maxWidth,
    minWidth: props.minWidth,
  });

  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      style={[
        headerStyles.detailContainer,
        props.leading ? headerStyles.detailContainerWithLeading : null,
        { maxWidth },
      ]}
    >
      {props.leading}
      <View style={headerStyles.detailLines}>{props.children}</View>
    </View>
  );
}

const headerStyles = StyleSheet.create({
  tabTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  tabStatus: {
    fontSize: CLUB_FONT_SIZE.caption,
    fontWeight: "500",
    flexShrink: 1,
  },
  detailContainer: {
    height: 36,
    justifyContent: "center",
  },
  detailContainerWithLeading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  detailLines: {
    flexShrink: 1,
    height: 36,
    justifyContent: "center",
  },
});
