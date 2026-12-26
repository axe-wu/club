import { useGT } from "gt-react-native";
import { StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { ClubNativeText as Text } from "./ClubText";
import type { ClubWorkspaceTab } from "./ClubWorkspaceTabs";
import { useClubMobilePalette } from "./clubTheme";

// The content pane before anything is opened from the split sidebar's list.
export function ClubEmptyDetail(props: { readonly tab: ClubWorkspaceTab | null }) {
  const gt = useGT();
  const palette = useClubMobilePalette();
  const text =
    props.tab === "tasks"
      ? gt("Select a task")
      : props.tab === "contacts"
        ? gt("Select a contact")
        : props.tab === "settings"
          ? gt("Select a setting")
          : gt("Select a chat");
  return (
    <>
      {/* Replaces the bar the phone's list left on Home, whose buttons belong to an unmounted list. */}
      <NativeStackScreenOptions
        optionsVersion={palette.canvas}
        options={{ headerShown: false, contentStyle: { backgroundColor: palette.canvas } }}
      />
      <View
        testID="club-empty-detail"
        style={[styles.container, { backgroundColor: palette.canvas }]}
      >
        <SymbolView
          name={
            props.tab === "tasks"
              ? "checklist"
              : props.tab === "contacts"
                ? "person.2"
                : props.tab === "settings"
                  ? "gearshape"
                  : "tray"
          }
          size={36}
          tintColor={palette.muted}
        />
        <Text style={[styles.text, { color: palette.muted }]}>{text}</Text>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 32 },
  text: { fontSize: 15, textAlign: "center" },
});
