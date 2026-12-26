import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { AppState, Pressable, StyleSheet, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text } from "./ClubText";
import { CLUB_FONT_SIZE } from "./clubType";
import { useClubTabEdgeSwipeGestures } from "./ClubWorkspaceTabs";
import {
  createClubSwipeableController,
  type ClubSwipeableController,
} from "./clubSwipeableController";
import { useClubMobilePalette } from "./clubTheme";

export type { ClubSwipeableController } from "./clubSwipeableController";

export type ClubInboxSwipeActionTone = "pin" | "done" | "later" | "delete";

export interface ClubInboxSwipeAction {
  readonly accessibilityLabel: string;
  readonly label: string;
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly tone: ClubInboxSwipeActionTone;
  readonly onPress: () => void;
}

/**
 * 绑定页面可见性、导航失焦与 App 切后台生命周期的列表左滑控制器。
 * 返回值在组件生命周期内引用稳定，避免触发 memo 行组件重渲。
 */
export function useClubSwipeableGroup(options: {
  readonly visible: boolean;
}): ClubSwipeableController {
  const navigation = useNavigation();
  const [controller] = useState(() => createClubSwipeableController());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 切走底部 Tab 或页面不可见时自动收起已展开的左滑操作栏
  useEffect(() => {
    if (!options.visible) {
      controller.close();
    }
  }, [controller, options.visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 监听路由失焦、App 切后台及卸载，防止左滑操作栏残留敞开
  useEffect(() => {
    const unsubscribeBlur = navigation.addListener("blur", controller.close);
    const appStateSubscription = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") {
        controller.close();
      }
    });
    return () => {
      unsubscribeBlur();
      appStateSubscription.remove();
      controller.close();
    };
  }, [controller, navigation]);

  return controller;
}

export interface ClubInboxSwipeableProps {
  readonly enabled?: boolean;
  readonly variant?: "row" | "card";
  readonly surfaceColor?: string;
  readonly resetKey?: string;
  readonly leftAction?: ClubInboxSwipeAction | null;
  readonly rightActions?: ReadonlyArray<ClubInboxSwipeAction>;
  readonly swipeableGroup?: ClubSwipeableController;
  readonly children: ReactNode;
}

const FAIL_OFFSET_Y: [number, number] = [-10, 10];
const ACTION_TILE_WIDTH = 58;
const ACTION_ICON_SIZE = 16;
const SWIPE_SPRING = {
  damping: 26,
  mass: 0.72,
  overshootClamping: true,
  stiffness: 320,
};

function resolveActionTileColor(
  tone: ClubInboxSwipeActionTone,
  palette: ReturnType<typeof useClubMobilePalette>,
): string {
  switch (tone) {
    case "delete":
      return palette.statusFailed;
    case "done":
      return palette.statusDone;
    case "later":
      return palette.statusWaiting;
    case "pin":
      return palette.statusRunning;
  }
}

function SwipeActionButton(props: {
  readonly action: ClubInboxSwipeAction;
  readonly direction: "left" | "right";
  readonly variant: "row" | "card";
  readonly translation: SharedValue<number>;
  readonly onTrigger: () => void;
}) {
  const palette = useClubMobilePalette();
  const tileColor = resolveActionTileColor(props.action.tone, palette);
  const { direction, translation, variant } = props;

  const animatedStyle = useAnimatedStyle(() => {
    const reveal =
      direction === "right" ? Math.max(-translation.value, 0) : Math.max(translation.value, 0);
    const progress = interpolate(reveal, [8, ACTION_TILE_WIDTH * 0.9], [0, 1], Extrapolation.CLAMP);
    const shift =
      direction === "right"
        ? interpolate(progress, [0, 1], [10, 0])
        : interpolate(progress, [0, 1], [-10, 0]);
    return {
      opacity: progress,
      transform: [{ translateX: shift }, { scale: interpolate(progress, [0, 1], [0.88, 1]) }],
    };
  });

  return (
    <Animated.View
      style={[
        styles.actionSlot,
        variant === "card" ? styles.cardActionSlot : undefined,
        animatedStyle,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.action.accessibilityLabel}
        onPress={props.onTrigger}
        style={({ pressed }) => [
          styles.actionTile,
          variant === "card" ? styles.cardActionTile : styles.rowActionTile,
          {
            borderRadius: 14,
            backgroundColor: tileColor,
            opacity: pressed ? 0.78 : 1,
          },
        ]}
      >
        <SymbolView name={props.action.icon} size={ACTION_ICON_SIZE} tintColor={palette.onStatus} />
        <Text numberOfLines={1} style={[styles.actionLabel, { color: palette.onStatus }]}>
          {props.action.label}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

function SwipeRowSurface(props: {
  readonly activeTranslation: SharedValue<number>;
  readonly variant: "row" | "card";
  readonly surfaceColor: string;
  readonly borderColor: string;
  readonly shadowColor: string;
  readonly children: ReactNode;
}) {
  const { activeTranslation, borderColor, surfaceColor, variant } = props;

  const outerStyle = useAnimatedStyle(() => {
    const distance = Math.abs(activeTranslation.value);
    const progress = interpolate(distance, [0, 20], [0, 1], Extrapolation.CLAMP);
    if (variant === "card") {
      return {
        borderRadius: 16,
        shadowOpacity: progress * 0.09,
        shadowRadius: progress * 10,
      };
    }
    const radius = progress * 14;
    return {
      borderRadius: radius,
      shadowOpacity: progress * 0.08,
      shadowRadius: progress * 10,
      borderColor: progress > 0.05 ? borderColor : "transparent",
      backgroundColor: surfaceColor,
      marginVertical: progress * 2,
    };
  });

  const innerStyle = useAnimatedStyle(() => {
    if (variant === "card") {
      return { borderRadius: 16 };
    }
    const distance = Math.abs(activeTranslation.value);
    const progress = interpolate(distance, [0, 20], [0, 1], Extrapolation.CLAMP);
    return { borderRadius: progress * 14 };
  });

  return (
    <Animated.View
      style={[
        variant === "card" ? styles.cardSurfaceOuter : styles.rowSurfaceOuter,
        { shadowColor: props.shadowColor },
        outerStyle,
      ]}
    >
      <Animated.View style={[styles.surfaceInner, innerStyle]}>{props.children}</Animated.View>
    </Animated.View>
  );
}

function SwipeTrayMirror(props: {
  readonly translation: SharedValue<number>;
  readonly mirror: SharedValue<number>;
  readonly syncMirror: boolean;
  readonly side: "left" | "right";
  readonly variant: "row" | "card";
  readonly canvasColor: string;
  readonly children: ReactNode;
}) {
  const { mirror, syncMirror, translation } = props;
  // 使用 useAnimatedReaction 在 UI 线程同步实时位移，避免在 useAnimatedStyle 内写 SharedValue 导致 Release 包动画失效。
  useAnimatedReaction(
    () => (syncMirror ? translation.value : null),
    (value) => {
      if (value !== null) {
        mirror.set(value);
      }
    },
    [mirror, syncMirror, translation],
  );

  const trayInsetStyle =
    props.variant === "card"
      ? props.side === "left"
        ? styles.cardActionsLeft
        : styles.cardActionsRight
      : props.side === "left"
        ? styles.rowActionsLeft
        : styles.rowActionsRight;

  return (
    <View style={[styles.actionsRow, trayInsetStyle, { backgroundColor: props.canvasColor }]}>
      {props.children}
    </View>
  );
}

/**
 * Club 列表专用双向滑动容器（同心圆角卡片 + 等高圆角矩形操作块）：
 * - 收件箱（variant="row"）：右滑置顶/取消置顶，左滑删除
 * - 任务列表（variant="card"）：右滑验收通过/重新打开/移回关注，左滑稍后/废弃任务
 */
export function ClubInboxSwipeable(props: ClubInboxSwipeableProps) {
  const palette = useClubMobilePalette();
  const tabEdgeSwipeGestures = useClubTabEdgeSwipeGestures();
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const mirrorTranslation = useSharedValue(0);
  const {
    enabled = true,
    leftAction = null,
    resetKey,
    rightActions,
    surfaceColor,
    swipeableGroup,
    variant = "row",
  } = props;

  const attachSwipeableRef = useCallback(
    (node: SwipeableMethods | null) => {
      const previous = swipeableRef.current;
      if (previous !== null && previous !== node) {
        swipeableGroup?.onClose(previous);
      }
      swipeableRef.current = node;
    },
    [swipeableGroup],
  );

  const close = useCallback(() => {
    if (swipeableRef.current) {
      swipeableGroup?.onWillClose(swipeableRef.current);
      swipeableRef.current.close();
    }
  }, [swipeableGroup]);

  const prevResetKeyRef = useRef(resetKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 列表项被 LegendList 复用时复位打开状态与位移共享值
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    if (swipeableRef.current) {
      swipeableGroup?.onClose(swipeableRef.current);
      swipeableRef.current.close();
    }
    mirrorTranslation.set(0);
  }, [mirrorTranslation, resetKey, swipeableGroup]);

  const resolvedRightActions = useMemo(() => rightActions ?? [], [rightActions]);
  const hasLeft = leftAction != null;
  const hasRight = resolvedRightActions.length > 0;
  const hasAnyAction = hasLeft || hasRight;

  const containerStyle = useMemo(
    () => [
      { backgroundColor: palette.canvas },
      variant === "card" ? styles.cardContainer : undefined,
    ],
    [palette.canvas, variant],
  );

  const handleOpenStartDrag = useCallback(() => {
    if (swipeableRef.current) {
      swipeableGroup?.onOpenStartDrag(swipeableRef.current);
    }
  }, [swipeableGroup]);

  const handleWillOpen = useCallback(() => {
    if (swipeableRef.current) {
      swipeableGroup?.onWillOpen(swipeableRef.current);
    }
  }, [swipeableGroup]);

  const handleWillClose = useCallback(() => {
    if (swipeableRef.current) {
      swipeableGroup?.onWillClose(swipeableRef.current);
    }
  }, [swipeableGroup]);

  const handleClose = useCallback(() => {
    mirrorTranslation.set(0);
    if (swipeableRef.current) {
      swipeableGroup?.onClose(swipeableRef.current);
    }
  }, [mirrorTranslation, swipeableGroup]);

  const handleRowTouchStart = useCallback(() => {
    swipeableGroup?.markTouchInsideRow(swipeableRef.current);
  }, [swipeableGroup]);

  const renderLeftActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      if (!leftAction) return null;
      return (
        <SwipeTrayMirror
          translation={translation}
          mirror={mirrorTranslation}
          syncMirror={!hasRight}
          side="left"
          variant={variant}
          canvasColor={palette.canvas}
        >
          <SwipeActionButton
            action={leftAction}
            direction="left"
            variant={variant}
            translation={translation}
            onTrigger={() => {
              void Haptics.selectionAsync();
              close();
              leftAction.onPress();
            }}
          />
        </SwipeTrayMirror>
      );
    },
    [close, hasRight, leftAction, mirrorTranslation, palette.canvas, variant],
  );

  const renderRightActions = useCallback(
    (_progress: SharedValue<number>, translation: SharedValue<number>) => {
      if (resolvedRightActions.length === 0) return null;
      return (
        <SwipeTrayMirror
          translation={translation}
          mirror={mirrorTranslation}
          syncMirror
          side="right"
          variant={variant}
          canvasColor={palette.canvas}
        >
          {resolvedRightActions.map((action) => (
            <SwipeActionButton
              key={action.accessibilityLabel}
              action={action}
              direction="right"
              variant={variant}
              translation={translation}
              onTrigger={() => {
                void Haptics.impactAsync(
                  action.tone === "delete"
                    ? Haptics.ImpactFeedbackStyle.Medium
                    : Haptics.ImpactFeedbackStyle.Light,
                );
                close();
                action.onPress();
              }}
            />
          ))}
        </SwipeTrayMirror>
      );
    },
    [close, mirrorTranslation, palette.canvas, resolvedRightActions, variant],
  );

  if (!hasAnyAction) {
    return variant === "card" ? (
      <View style={styles.cardContainer}>{props.children}</View>
    ) : (
      <>{props.children}</>
    );
  }

  return (
    <View onTouchStart={handleRowTouchStart}>
      <ReanimatedSwipeable
        ref={attachSwipeableRef}
        enabled={enabled}
        animationOptions={SWIPE_SPRING}
        dragOffsetFromLeft={8}
        dragOffsetFromRight={-8}
        friction={1.2}
        overshootLeft={false}
        overshootRight={false}
        leftThreshold={ACTION_TILE_WIDTH * 0.5}
        rightThreshold={ACTION_TILE_WIDTH * 0.5}
        failOffsetY={FAIL_OFFSET_Y}
        requireToFail={tabEdgeSwipeGestures ?? undefined}
        enableTrackpadTwoFingerGesture
        containerStyle={containerStyle}
        childrenContainerStyle={styles.transparentChildren}
        onSwipeableOpenStartDrag={handleOpenStartDrag}
        onSwipeableWillOpen={handleWillOpen}
        onSwipeableWillClose={handleWillClose}
        onSwipeableClose={handleClose}
        renderLeftActions={hasLeft ? renderLeftActions : undefined}
        renderRightActions={hasRight ? renderRightActions : undefined}
      >
        <SwipeRowSurface
          activeTranslation={mirrorTranslation}
          variant={variant}
          surfaceColor={surfaceColor ?? palette.canvas}
          borderColor={palette.hair}
          shadowColor={palette.shadow}
        >
          {props.children}
        </SwipeRowSurface>
      </ReanimatedSwipeable>
    </View>
  );
}

const styles = StyleSheet.create({
  cardContainer: {
    marginBottom: 9,
  },
  transparentChildren: {
    backgroundColor: "transparent",
  },
  rowSurfaceOuter: {
    borderWidth: StyleSheet.hairlineWidth,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  cardSurfaceOuter: {
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  surfaceInner: {
    overflow: "hidden",
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 6,
  },
  rowActionsLeft: {
    paddingVertical: 2,
    paddingLeft: 12,
    paddingRight: 8,
  },
  rowActionsRight: {
    paddingVertical: 2,
    paddingLeft: 8,
    paddingRight: 12,
  },
  cardActionsLeft: {
    paddingVertical: 0,
    paddingLeft: 0,
    paddingRight: 8,
  },
  cardActionsRight: {
    paddingVertical: 0,
    paddingLeft: 8,
    paddingRight: 0,
  },
  actionSlot: {
    width: ACTION_TILE_WIDTH,
  },
  cardActionSlot: {
    justifyContent: "center",
  },
  actionTile: {
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 4,
  },
  rowActionTile: {
    flex: 1,
  },
  cardActionTile: {
    height: 76,
  },
  actionLabel: {
    fontFamily: "System",
    fontSize: CLUB_FONT_SIZE.micro,
    lineHeight: 13,
    fontWeight: "600",
  },
});
