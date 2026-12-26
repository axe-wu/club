import type { ReactNode } from "react";
import { View, type ViewStyle } from "react-native";

import { GlassSurface } from "../../components/ui/GlassSurface";
import { useClubMobilePalette } from "./clubTheme";

/** 私聊与群聊共用的输入框玻璃材质：系统 Glass 底 + 调用方给的圆角描边。 */
export function ClubComposerSurface(props: {
  readonly children: ReactNode;
  readonly style: ViewStyle;
  readonly animateLayout?: boolean;
}) {
  const palette = useClubMobilePalette();
  const shape = { borderRadius: props.style.borderRadius, borderCurve: props.style.borderCurve };
  return (
    <View style={{ overflow: "hidden", ...shape }}>
      <GlassSurface
        chrome="none"
        fallbackColor={palette.surface}
        glassEffectStyle="regular"
        pointerEvents="none"
        tintColor="transparent"
        style={{ position: "absolute", inset: 0, ...shape }}
      >
        {null}
      </GlassSurface>
      <View collapsable={false} style={props.style}>
        {props.children}
      </View>
    </View>
  );
}
