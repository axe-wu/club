import { Image } from "expo-image";
import { View } from "react-native";

import { AppText as Text } from "./ui/AppText";

const CLUB_BRAND_MARK_SOURCE = require("../../assets/club-ios-icon.png");

export function BrandMark(props: { readonly compact?: boolean; readonly stageLabel?: string }) {
  const compact = props.compact ?? false;
  const iconSize = compact ? 32 : 44;

  return (
    <View className="flex-row items-center gap-3">
      <Image
        source={CLUB_BRAND_MARK_SOURCE}
        accessibilityIgnoresInvertColors
        style={{
          width: iconSize,
          height: iconSize,
          borderRadius: compact ? 10 : 14,
        }}
      />
      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Club is the product name. */}
      <Text className="text-lg font-t3-bold tracking-[-0.4px] text-foreground">Club</Text>
    </View>
  );
}
