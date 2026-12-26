import { useState } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import { AppBar } from "./AppBar";
import { BottomSheetContext } from "./BottomSheetContext";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { ScreenContent } from "./ScreenContent";
import { SHEET_CORNER_RADIUS, type SheetProps } from "./Sheet.types";
export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const containerStyle = useResolveClassNames("bg-header");
  const insets = useSafeAreaInsets();
  const [isOpen, setIsOpen] = useState(true);
  const initialDetent = props.initialDetent ?? 0.5;
  const detents = initialDetent >= 0.9 ? [initialDetent] : [initialDetent, 0.9];
  const headerMode = props.headerMode ?? "native";
  const body = props.avoidsKeyboard ? (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
      {props.children}
    </KeyboardAvoidingView>
  ) : (
    props.children
  );

  return (
    <FormSheet
      isOpen={isOpen}
      detents={detents}
      preferredCornerRadius={SHEET_CORNER_RADIUS}
      prefersGrabberVisible={false}
      preventNativeDismiss={props.dismissDisabled}
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* The sheet starts below the status bar, so zero top inset inside its body. */}
          <SafeAreaInsetsContext value={{ ...insets, top: 0 }}>
            {/* Android FormSheet does not bound flex children. */}
            <View collapsable={false} className="absolute inset-0 bg-header">
              <View
                pointerEvents="none"
                className="mt-2 mb-1 h-1 w-9 self-center rounded-full bg-header-foreground/30"
              />
              {headerMode !== "none" ? (
                <AppBar
                  sheet
                  title={props.title ?? ""}
                  subtitle={props.subtitle}
                  trailing={props.headerTrailing}
                  onBack={props.dismissDisabled ? undefined : () => setIsOpen(false)}
                  hideBottomBorder
                />
              ) : (
                <View className="h-2" />
              )}
              <ScreenContent>{body}</ScreenContent>
            </View>
          </SafeAreaInsetsContext>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
