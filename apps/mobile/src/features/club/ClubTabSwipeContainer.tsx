import { useCallback, useLayoutEffect, type ReactNode } from "react";
import { StyleSheet } from "react-native";
import { GestureDetector, useExclusiveGestures, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";

import { useHomeRouteVisible } from "../home/home-route-visibility";
import { ClubTabEdgeSwipeGesturesContext, type ClubWorkspaceTab } from "./ClubWorkspaceTabs";
import {
  adjacentClubWorkspaceTab,
  CLUB_TAB_EDGE_ZONE_PX,
  dampClubTabDragOffset,
  resolveClubTabSwipeTarget,
  type ClubTabSwipeDirection,
} from "./clubTabSwipe";

const RESET_SPRING = {
  damping: 26,
  mass: 0.7,
  stiffness: 340,
  overshootClamping: true,
};

const DISABLED_OFFSET = 10_000;

export function ClubTabSwipeContainer(props: {
  readonly tab: ClubWorkspaceTab;
  readonly hidden: boolean;
  readonly onSelectTab: (nextTab: ClubWorkspaceTab) => void;
  readonly children: ReactNode;
}) {
  const { children, hidden, onSelectTab, tab } = props;
  const homeVisible = useHomeRouteVisible();
  const enabled = !hidden && homeVisible;
  const hasPrev = adjacentClubWorkspaceTab(tab, "prev") !== null;
  const hasNext = adjacentClubWorkspaceTab(tab, "next") !== null;
  const dragX = useSharedValue(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 离开或切走顶层 Tab 时复位位移动画，避免残留偏移
  useLayoutEffect(() => {
    if (!enabled) {
      cancelAnimation(dragX);
      dragX.set(0);
    }
    return () => {
      cancelAnimation(dragX);
    };
  }, [dragX, enabled]);

  const commitTabSwitch = useCallback(
    (nextTab: ClubWorkspaceTab) => {
      onSelectTab(nextTab);
    },
    [onSelectTab],
  );

  const finishPan = (
    event: {
      readonly canceled?: boolean;
      readonly translationX: number;
      readonly translationY: number;
      readonly velocityX: number;
    },
    allowedDirection?: ClubTabSwipeDirection,
  ) => {
    "worklet";
    const nextTab = event.canceled
      ? null
      : resolveClubTabSwipeTarget({
          currentTab: tab,
          translationX: event.translationX,
          translationY: event.translationY,
          velocityX: event.velocityX,
          ...(allowedDirection === undefined ? {} : { allowedDirection }),
        });
    dragX.set(withSpring(0, RESET_SPRING));
    if (nextTab !== null) {
      runOnJS(commitTabSwitch)(nextTab);
    }
  };

  const leftEdgePan = usePanGesture({
    enabled: enabled && hasPrev,
    hitSlop: { left: 0, width: CLUB_TAB_EDGE_ZONE_PX },
    activeOffsetX: [-DISABLED_OFFSET, 14],
    failOffsetX: [-12, DISABLED_OFFSET],
    failOffsetY: [-10, 10],
    onUpdate: (event) => {
      dragX.set(dampClubTabDragOffset(event.translationX, hasPrev, false));
    },
    onDeactivate: (event) => {
      finishPan(event, "prev");
    },
  });

  const rightEdgePan = usePanGesture({
    enabled: enabled && hasNext,
    hitSlop: { right: 0, width: CLUB_TAB_EDGE_ZONE_PX },
    activeOffsetX: [-14, DISABLED_OFFSET],
    failOffsetX: [-DISABLED_OFFSET, 12],
    failOffsetY: [-10, 10],
    onUpdate: (event) => {
      dragX.set(dampClubTabDragOffset(event.translationX, false, hasNext));
    },
    onDeactivate: (event) => {
      finishPan(event, "next");
    },
  });

  const contentPan = usePanGesture({
    enabled: enabled && (hasPrev || hasNext),
    activeOffsetX: [hasNext ? -24 : -DISABLED_OFFSET, hasPrev ? 24 : DISABLED_OFFSET],
    failOffsetY: [-10, 10],
    onUpdate: (event) => {
      dragX.set(dampClubTabDragOffset(event.translationX, hasPrev, hasNext));
    },
    onDeactivate: (event) => {
      finishPan(event);
    },
  });

  const composedGesture = useExclusiveGestures(leftEdgePan, rightEdgePan, contentPan);
  const edgeGestures = [leftEdgePan, rightEdgePan];

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragX.value }],
  }));

  return (
    <ClubTabEdgeSwipeGesturesContext value={edgeGestures}>
      <GestureDetector gesture={composedGesture}>
        <Animated.View collapsable={false} style={[styles.container, animatedStyle]}>
          {children}
        </Animated.View>
      </GestureDetector>
    </ClubTabEdgeSwipeGesturesContext>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
