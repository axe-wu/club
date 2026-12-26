import type { HighContextUsageAlert } from "@t3tools/client-runtime/state/context-window";
import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useClubMobilePalette } from "../club/clubTheme";

export function HighContextNotice(props: {
  readonly alert: HighContextUsageAlert;
  readonly canCompact: boolean;
  readonly compactDisabled: boolean;
  readonly onCompact: () => void;
  readonly onFreshSession: () => void;
  readonly onDismiss: () => void;
}) {
  const palette = useClubMobilePalette();
  const gt = useGT();
  const danger = props.alert.severity === "danger";
  const accentColor = danger ? palette.statusFailed : palette.statusWaiting;
  const borderColor = danger ? "rgba(206, 63, 55, 0.28)" : "rgba(154, 97, 25, 0.24)";

  return (
    <View style={styles.outer}>
      <View
        accessibilityRole="alert"
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor,
          },
        ]}
      >
        <View style={[styles.dot, { backgroundColor: accentColor }]} />
        <Text numberOfLines={1} style={[styles.label, { color: palette.body }]}>
          {gt("Context used")}{" "}
          <Text style={[styles.percent, { color: accentColor }]}>{props.alert.usedPercent}%</Text>
        </Text>
        <View style={styles.actions}>
          {props.canCompact ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Compact context")}
              disabled={props.compactDisabled}
              onPress={props.onCompact}
              style={({ pressed }) => [
                styles.pill,
                {
                  backgroundColor: palette.ink,
                  borderColor: palette.ink,
                  opacity: props.compactDisabled ? 0.45 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[styles.pillText, { color: palette.surface }]}>
                {gt("Compact", { $context: "button, compacts the agent context" })}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Start a new session")}
            onPress={props.onFreshSession}
            style={({ pressed }) => [
              styles.pill,
              props.canCompact
                ? {
                    backgroundColor: palette.surface,
                    borderColor: palette.hair,
                    opacity: pressed ? 0.75 : 1,
                  }
                : {
                    backgroundColor: palette.ink,
                    borderColor: palette.ink,
                    opacity: pressed ? 0.8 : 1,
                  },
            ]}
          >
            <Text
              style={[styles.pillText, { color: props.canCompact ? palette.ink : palette.surface }]}
            >
              {gt("New session", { $context: "button, starts a fresh agent session" })}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Dismiss notice")}
            hitSlop={10}
            onPress={props.onDismiss}
            style={({ pressed }) => [styles.dismiss, { opacity: pressed ? 0.6 : 1 }]}
          >
            <SymbolView name="xmark" size={13} tintColor={palette.muted} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  label: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    lineHeight: 17,
  },
  percent: {
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  pill: {
    minWidth: 56,
    height: 26,
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  pillText: {
    fontSize: 12,
    fontWeight: "500",
    lineHeight: 15,
  },
  dismiss: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
  },
});
