import { useGT } from "gt-react-native";
import { useRef, type RefObject } from "react";
import { Platform, Pressable, TextInput, type TextInputInstance, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export function searchFieldHeight(scale: number): number {
  return Platform.OS === "android" ? Math.max(48, 42 * scale) : Math.max(40, 40 * scale);
}

export interface SearchFieldProps {
  readonly autoFocus?: boolean;
  readonly inputRef?: RefObject<TextInputInstance | null>;
  readonly accessibilityLabel: string;
  readonly clearAccessibilityLabel?: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly className?: string;
}

export function SearchField({
  inputRef,
  autoFocus = true,
  accessibilityLabel,
  clearAccessibilityLabel,
  placeholder,
  value,
  onChangeText,
  className = "flex-1",
}: SearchFieldProps) {
  const gt = useGT();
  const internalRef = useRef<TextInputInstance | null>(null);
  const resolvedRef = inputRef ?? internalRef;
  const { scale, mediumIconSize } = useAndroidControlSizing();
  const isAndroid = Platform.OS === "android";

  return (
    <View
      className={cn(
        "min-w-0 flex-row items-center rounded-full border border-input-border bg-input",
        className,
      )}
      style={{
        minHeight: searchFieldHeight(scale),
        gap: 7 * scale,
        paddingHorizontal: 12 * scale,
      }}
    >
      <SymbolView
        name="magnifyingglass"
        size={mediumIconSize}
        tintColorClassName="accent-foreground-muted"
      />
      <TextInput
        ref={resolvedRef}
        accessibilityLabel={accessibilityLabel}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        placeholder={placeholder}
        placeholderTextColorClassName="accent-placeholder"
        selectionColorClassName="accent-focus/32"
        cursorColorClassName="accent-focus"
        selectionHandleColorClassName="accent-focus"
        className="min-w-0 flex-1 font-sans text-base text-foreground"
        style={{ paddingVertical: isAndroid ? 7 * scale : 6 }}
        value={value}
        onChangeText={onChangeText}
      />
      {value.length > 0 ? (
        <Pressable
          accessibilityLabel={clearAccessibilityLabel ?? gt("Clear search")}
          accessibilityRole="button"
          hitSlop={10}
          onPress={() => {
            onChangeText("");
            resolvedRef.current?.focus();
          }}
        >
          <SymbolView
            name="xmark.circle.fill"
            size={mediumIconSize}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      ) : null}
    </View>
  );
}
