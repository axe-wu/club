import { useGT } from "gt-react-native";
import { Pressable, Text, View, type ColorValue } from "react-native";

export function HistoryControl(props: {
  readonly onPress: (() => void) | undefined;
  readonly color: ColorValue;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly label?: string;
  readonly activity?: boolean;
}) {
  const gt = useGT();
  if (!props.onPress && !props.loading && !props.error) return null;
  const label = props.activity
    ? props.loading
      ? gt("Loading earlier activity…")
      : gt("Load earlier activity")
    : props.loading
      ? gt("Loading earlier messages…")
      : props.error
        ? gt("Retry loading earlier messages")
        : (props.label ?? gt("Load earlier messages"));
  return (
    <View className="items-center px-2 pb-2">
      {props.onPress || props.loading ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ busy: props.loading, disabled: props.loading }}
          disabled={props.loading}
          hitSlop={6}
          onPress={props.onPress}
        >
          <Text
            accessibilityLiveRegion="polite"
            className="py-2 text-center text-xs"
            style={{ color: props.color }}
          >
            {label}
          </Text>
        </Pressable>
      ) : null}
      {props.error && !props.loading ? (
        <Text
          accessibilityLiveRegion="polite"
          className="text-center text-xs"
          style={{ color: props.color }}
        >
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}
