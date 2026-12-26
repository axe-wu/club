import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useId, useState } from "react";
import {
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { FormSheet, ScreenStack } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { deriveLayout } from "../../lib/layout";
import { nativeHeaderScrollEdgeEffects } from "../../native/StackHeader";
import { formSheetDetents } from "../../native/sheet-surface";
import { NativeHeader, NativeScreen } from "../../native/ThemedScreenStack";
import { BottomSheetContext } from "./BottomSheetContext";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { SheetHeader } from "./SheetHeader";
import { SHEET_CORNER_RADIUS, shouldDismissSheetSwipe, type SheetProps } from "./Sheet.types";

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

function createSheetDismissPan(
  enabled: boolean,
  translateY: SharedValue<number>,
  backdropOpacity: SharedValue<number>,
  windowHeight: number,
  onDismiss: () => void,
) {
  const fadeRange = Math.max(windowHeight * 0.5, 240);
  return Gesture.Pan()
    .enabled(enabled)
    .activeOffsetY(8)
    .failOffsetX([-24, 24])
    .onUpdate((event) => {
      const nextY = Math.max(0, event.translationY);
      translateY.set(nextY);
      backdropOpacity.set(1 - Math.min(1, nextY / fadeRange));
    })
    .onEnd((event) => {
      if (shouldDismissSheetSwipe(event.translationY, event.velocityY)) {
        backdropOpacity.set(withTiming(0, { duration: 180 }));
        translateY.set(
          withTiming(windowHeight, { duration: 180 }, (finished) => {
            if (finished) {
              runOnJS(onDismiss)();
            }
          }),
        );
        return;
      }
      backdropOpacity.set(withTiming(1, { duration: 180 }));
      translateY.set(withSpring(0, { damping: 24, stiffness: 280 }));
    })
    .onFinalize((_, success) => {
      if (!success && translateY.get() > 0 && translateY.get() < windowHeight) {
        backdropOpacity.set(withTiming(1, { duration: 180 }));
        translateY.set(withSpring(0, { damping: 24, stiffness: 280 }));
      }
    });
}

export type { SheetProps } from "./Sheet.types";

/** Native presentation on wide screens / native headers; edge-to-edge flush bottom sheet on phones. */
export function Sheet(props: SheetProps) {
  const gt = useGT();
  const containerStyle = useResolveClassNames("bg-sheet");
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const { usesSplitView } = deriveLayout({ width: windowWidth, height: windowHeight });
  const screenId = useId();
  const [isOpen, setIsOpen] = useState(true);
  const [dismissing, setDismissing] = useState(false);
  const headerMode = props.headerMode ?? "native";
  const flushPhoneSheet = headerMode !== "native" && !usesSplitView;
  const translateY = useSharedValue(flushPhoneSheet ? windowHeight : 0);
  const backdropOpacity = useSharedValue(flushPhoneSheet ? 0 : 1);
  const dismissDisabled = props.dismissDisabled === true;
  const { onClose } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives native UI-thread Reanimated enter transition for the flush modal sheet.
  useEffect(() => {
    if (!flushPhoneSheet) return;
    backdropOpacity.set(withTiming(1, { duration: 200 }));
    translateY.set(withTiming(0, { duration: 240, easing: Easing.out(Easing.cubic) }));
  }, [backdropOpacity, flushPhoneSheet, translateY]);

  const finishFlushClose = useEffectEvent(() => {
    if (dismissDisabled || dismissing) return;
    setDismissing(true);
    Keyboard.dismiss();
    onClose();
  });

  const close = () => {
    if (dismissDisabled || dismissing) return;
    if (flushPhoneSheet) {
      setDismissing(true);
      Keyboard.dismiss();
      backdropOpacity.set(withTiming(0, { duration: 180 }));
      translateY.set(
        withTiming(windowHeight, { duration: 180 }, (finished) => {
          if (finished) {
            runOnJS(onClose)();
          }
        }),
      );
      return;
    }
    setIsOpen(false);
  };

  const dismissPan = createSheetDismissPan(
    flushPhoneSheet && !dismissDisabled && !dismissing,
    translateY,
    backdropOpacity,
    windowHeight,
    finishFlushClose,
  );

  const flushAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.get() }],
  }));
  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.get(),
  }));

  const headerContent = (
    <View collapsable={false}>
      {flushPhoneSheet ? (
        <View
          pointerEvents="none"
          className="mt-2 h-1 w-9 self-center rounded-full bg-foreground/20"
        />
      ) : null}
      {headerMode === "inline" ? (
        <View className={flushPhoneSheet ? "pt-0.5" : "pt-2"}>
          <SheetHeader
            presentation="inline"
            title={props.title ?? ""}
            subtitle={props.subtitle}
            dismissDisabled={props.dismissDisabled}
            trailing={props.headerTrailing}
            onClose={close}
          />
        </View>
      ) : (
        <View className={flushPhoneSheet ? "pt-4 pb-2" : "pt-4"} />
      )}
    </View>
  );

  const inlineHeader = flushPhoneSheet ? (
    <GestureDetector gesture={dismissPan}>{headerContent}</GestureDetector>
  ) : (
    headerContent
  );

  const inlineBody = (
    <BottomSheetContext value>
      <RoutedFormSheetContext value={false}>
        {/* The sheet starts below the status bar. */}
        <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
          {inlineHeader}
          {props.children}
        </SafeAreaInsetsContext>
      </RoutedFormSheetContext>
    </BottomSheetContext>
  );

  if (flushPhoneSheet) {
    const detent = props.initialDetent ?? 0.5;
    const availableHeight = Math.max(240, windowHeight - insets.top);
    const sheetSizing =
      detent >= 0.7
        ? {
            height: Math.min(Math.round(windowHeight * detent), availableHeight),
            maxHeight: availableHeight,
          }
        : {
            maxHeight: Math.min(Math.round(windowHeight * Math.max(detent, 0.75)), availableHeight),
          };
    const sheetPanel = (
      <Animated.View
        collapsable={false}
        className="w-full overflow-hidden bg-sheet-solid"
        style={[styles.flushSurface, sheetSizing, flushAnimatedStyle]}
      >
        {inlineBody}
      </Animated.View>
    );

    return (
      <Modal
        visible={isOpen}
        transparent
        animationType="none"
        statusBarTranslucent
        onRequestClose={close}
      >
        <GestureHandlerRootView style={styles.flushBackdrop}>
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.flushScrim, backdropAnimatedStyle]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Close {title}", { title: props.title ?? "" })}
            disabled={dismissDisabled || dismissing}
            style={StyleSheet.absoluteFill}
            onPress={close}
          />
          {props.avoidsKeyboard ? (
            <KeyboardAvoidingView
              automaticOffset
              behavior="padding"
              collapsable={false}
              style={[styles.flushKeyboardWrap, { maxHeight: availableHeight }]}
            >
              {sheetPanel}
            </KeyboardAvoidingView>
          ) : (
            sheetPanel
          )}
        </GestureHandlerRootView>
      </Modal>
    );
  }

  return (
    <FormSheet
      isOpen={isOpen}
      detents={formSheetDetents(props.initialDetent ?? 0.5, 0.9)}
      prefersGrabberVisible
      preventNativeDismiss={props.dismissDisabled}
      // The header holds the close button, so the Duo needs no rail inside this sheet.
      prefersHorizontalBars
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      {/* Flex children are not bounded by the FormSheet host, so pin to its edges. */}
      {headerMode === "native" ? (
        <View collapsable={false} className="absolute inset-0 bg-sheet">
          <ScreenStack style={{ flex: 1 }}>
            <NativeScreen
              activityState={2}
              enabled
              isNativeStack
              screenId={`app-sheet-${screenId}`}
              scrollEdgeEffects={HEADER_SCROLL_EDGE_EFFECTS}
              className="flex-1 bg-sheet"
            >
              {props.children}
              <NativeHeader
                backgroundColor="rgba(0,0,0,0)"
                tintColorClassName="accent-foreground"
                hideBackButton
                hideShadow={false}
                title={props.title ?? ""}
                titleColorClassName="accent-foreground"
                titleFontSize={18}
                titleFontWeight="800"
                translucent
                headerRightBarButtonItems={[
                  {
                    type: "button",
                    icon: { name: "xmark", type: "sfSymbol" },
                    accessibilityLabel: gt("Close {title}", { title: props.title ?? "" }),
                    identifier: `app-sheet-close-${screenId}`,
                    disabled: props.dismissDisabled,
                    onPress: close,
                  },
                ]}
              />
            </NativeScreen>
          </ScreenStack>
        </View>
      ) : props.avoidsKeyboard ? (
        <KeyboardAvoidingView
          automaticOffset
          behavior="padding"
          collapsable={false}
          className="absolute inset-0 bg-sheet"
        >
          {inlineBody}
        </KeyboardAvoidingView>
      ) : (
        <View collapsable={false} className="absolute inset-0 bg-sheet">
          {inlineBody}
        </View>
      )}
    </FormSheet>
  );
}

const styles = StyleSheet.create({
  flushBackdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  flushScrim: {
    backgroundColor: "rgba(0,0,0,0.42)",
  },
  flushKeyboardWrap: {
    width: "100%",
  },
  flushSurface: {
    flexShrink: 1,
    borderTopLeftRadius: SHEET_CORNER_RADIUS,
    borderTopRightRadius: SHEET_CORNER_RADIUS,
    borderCurve: "continuous",
  },
});
