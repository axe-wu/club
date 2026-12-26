import { useNavigationState } from "@react-navigation/native";
import { StyleSheet, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { settingsOpenIn } from "../settings/settings-navigation";

import { ClubAndroidTabBar } from "./ClubAndroidTabBar";
import { ClubContactsScreen } from "./ClubContactsScreen";
import { ClubInboxScreen } from "./ClubInboxScreen";
import { ClubSettingsScreen } from "./ClubSettingsScreen";
import { ClubTasksScreen } from "./ClubTasksScreen";
import { ClubWorkspaceTabContext, type ClubWorkspaceTab } from "./ClubWorkspaceTabs";
import { setClubSelectedTab, useClubSelectedTab } from "./clubSelectedTab";
import { useClubMobilePalette } from "./clubTheme";

// iOS split view: the selected tab's list fills the full sidebar width with the compact tab bar
// docked along its bottom edge, avoiding a second vertical rail opposite the Duo system bar.
export function ClubWorkspaceSidebar() {
  const tab = useClubSelectedTab();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const { openWorkspaceTab } = useAdaptiveWorkspaceLayout();
  // A Settings route opened from the phone's tab bar outlives unfolding; leave it with the tab.
  const settingsOpen = useNavigationState((state) =>
    state ? settingsOpenIn(state.routes.slice(0, state.index + 1)) : false,
  );
  const selectTab = (next: ClubWorkspaceTab) => {
    setClubSelectedTab(next);
    if (next !== "settings" && settingsOpen) openWorkspaceTab("threads");
  };
  return (
    <View
      testID="club-workspace-sidebar"
      style={[styles.column, { backgroundColor: palette.canvas, borderColor: palette.hair }]}
    >
      <SafeAreaInsetsContext value={{ ...insets, bottom: 0 }}>
        <View style={styles.list}>
          <ClubWorkspaceTabContext value={tab}>
            {tab === "settings" ? (
              <ClubSettingsScreen />
            ) : tab === "tasks" ? (
              <ClubTasksScreen />
            ) : tab === "contacts" ? (
              <ClubContactsScreen />
            ) : (
              <ClubInboxScreen />
            )}
          </ClubWorkspaceTabContext>
        </View>
      </SafeAreaInsetsContext>
      <ClubAndroidTabBar tab={tab} onSelectTab={selectTab} />
    </View>
  );
}

const styles = StyleSheet.create({
  column: { flex: 1, borderRightWidth: StyleSheet.hairlineWidth },
  list: { flex: 1, minWidth: 0 },
});
