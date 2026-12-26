import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import type { ClubTaskDisplayStatus } from "./clubTaskPresentation";

const SPIN_DURATION_MS = 2400;

const CLUB_TASK_STATUS_SYMBOL: Partial<Record<ClubTaskDisplayStatus["key"], AppSymbolName>> = {
  preparing: "circle.dashed",
  working: "circle.dashed",
  waiting: "circle.dashed.inset.filled",
  approval: "exclamationmark.circle",
  replied: "checkmark.circle",
  done: "checkmark.circle.fill",
  closed: "slash.circle",
};

function SpinningDashedCircle(props: {
  readonly color: string;
  readonly size: number;
  readonly active: boolean;
}) {
  const reducedMotion = useReducedMotion();
  const shouldSpin = props.active && !reducedMotion;
  const rotation = useSharedValue(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives UI-thread GPU rotation on the running dashed-circle icon and cancels it when hidden or reduced-motion is enabled
  useEffect(() => {
    if (!shouldSpin) {
      cancelAnimation(rotation);
      rotation.set(0);
      return;
    }
    rotation.set(0);
    rotation.set(
      withRepeat(
        withTiming(360, {
          duration: SPIN_DURATION_MS,
          easing: Easing.linear,
          reduceMotion: ReduceMotion.System,
        }),
        -1,
        false,
      ),
    );
    return () => {
      cancelAnimation(rotation);
    };
  }, [rotation, shouldSpin]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[
        { width: props.size, height: props.size, alignItems: "center", justifyContent: "center" },
        animatedStyle,
      ]}
    >
      <SymbolView
        name="circle.dashed"
        size={props.size}
        tintColor={props.color}
        type="monochrome"
      />
    </Animated.View>
  );
}

export function ClubTaskStatusIcon(props: {
  readonly statusKey: ClubTaskDisplayStatus["key"];
  readonly color: string;
  readonly size?: number;
  readonly active?: boolean;
}) {
  const size = props.size ?? 13;
  if (props.statusKey === "preparing" || props.statusKey === "working") {
    return <SpinningDashedCircle color={props.color} size={size} active={props.active ?? true} />;
  }
  const symbol = CLUB_TASK_STATUS_SYMBOL[props.statusKey];
  if (!symbol) {
    return (
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: props.color }}
      />
    );
  }
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
    >
      <SymbolView name={symbol} size={size} tintColor={props.color} type="monochrome" />
    </View>
  );
}
