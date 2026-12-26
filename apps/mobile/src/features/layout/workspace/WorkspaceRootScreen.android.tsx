import { useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";

import { usePaneRole } from "../../../components/ui/Pane";
import { useHardwareBack } from "../../../lib/backHandler";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { ClubAndroidTabBar } from "../../club/ClubAndroidTabBar";
import { ClubContactsScreen } from "../../club/ClubContactsScreen";
import { ClubInboxScreen } from "../../club/ClubInboxScreen";
import { ClubSettingsScreen } from "../../club/ClubSettingsScreen";
import { ClubTabSwipeContainer } from "../../club/ClubTabSwipeContainer";
import { ClubTasksScreen } from "../../club/ClubTasksScreen";
import { ClubWorkspaceTabContext, type ClubWorkspaceTab } from "../../club/ClubWorkspaceTabs";
import { useClubMobilePalette } from "../../club/clubTheme";
import { useAdaptiveWorkspaceLayout } from "../AdaptiveWorkspaceLayout";
import { AndroidWorkspaceSidebar } from "./AndroidWorkspaceSidebar.android";
import { ClubEmptyDetail } from "../../club/ClubEmptyDetail";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";

const CLUB_TABS: readonly ClubWorkspaceTab[] = ["inbox", "tasks", "contacts", "settings"];

export function WorkspaceRootScreen() {
  const role = usePaneRole();
  const { layout } = useAdaptiveWorkspaceLayout();
  const root = useAndroidWorkspaceRoot();
  if (role === "sidebar") return <AndroidWorkspaceSidebar />;
  // The sidebar beside it already shows the tab's list; the content waits for a selection.
  if (layout.usesSplitView && role === "content") {
    return <ClubEmptyDetail tab={root?.settingsOpen ? "settings" : (root?.clubTab ?? "inbox")} />;
  }
  return <WorkspaceRoot />;
}

function renderClubTabScreen(tab: ClubWorkspaceTab) {
  if (tab === "settings") return <ClubSettingsScreen />;
  if (tab === "tasks") return <ClubTasksScreen />;
  if (tab === "contacts") return <ClubContactsScreen />;
  return <ClubInboxScreen />;
}

function AndroidClubTabPane(props: {
  readonly tab: ClubWorkspaceTab;
  readonly active: boolean;
  readonly hiddenSwipe: boolean;
  readonly onSelectTab: (nextTab: ClubWorkspaceTab) => void;
}) {
  const { active, hiddenSwipe, onSelectTab, tab } = props;
  const tabActivity = useMemo(() => ({ active, isActive: () => active }), [active]);
  return (
    <View
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? "auto" : "no-hide-descendants"}
      pointerEvents={active ? "auto" : "none"}
      style={[styles.pane, active ? styles.paneVisible : styles.paneHidden]}
    >
      <NativeWorkspaceTabActivityContext value={tabActivity}>
        <ClubWorkspaceTabContext value={tab}>
          <ClubTabSwipeContainer tab={tab} hidden={hiddenSwipe} onSelectTab={onSelectTab}>
            {renderClubTabScreen(tab)}
          </ClubTabSwipeContainer>
        </ClubWorkspaceTabContext>
      </NativeWorkspaceTabActivityContext>
    </View>
  );
}

function WorkspaceRoot() {
  const { layout } = useAdaptiveWorkspaceLayout();
  const root = useAndroidWorkspaceRoot();
  const palette = useClubMobilePalette();
  const [fallbackTab, setFallbackTab] = useState<ClubWorkspaceTab>("inbox");
  const currentTab: ClubWorkspaceTab = root?.settingsOpen
    ? "settings"
    : (root?.clubTab ?? fallbackTab);
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<ClubWorkspaceTab>>(
    () => new Set<ClubWorkspaceTab>(["inbox"]),
  );

  if (!mountedTabs.has(currentTab)) {
    setMountedTabs((prev) => new Set(prev).add(currentTab));
  }

  const selectClubTab = (nextTab: ClubWorkspaceTab) => {
    if (root) root.setClubTab(nextTab);
    else setFallbackTab(nextTab);
  };

  // Tabs are panes of Home, not routes, so Back returns to Inbox instead of leaving the app.
  useHardwareBack(currentTab !== "inbox", () => {
    selectClubTab("inbox");
    return true;
  });

  return (
    <View
      testID="club-android-workspace"
      style={[styles.container, { backgroundColor: palette.canvas }]}
    >
      {!layout.usesSplitView ? <NativeStackScreenOptions options={{ headerShown: false }} /> : null}
      <View style={styles.panes}>
        {CLUB_TABS.map((tab) => {
          if (!mountedTabs.has(tab)) return null;
          const active = currentTab === tab;
          return (
            <AndroidClubTabPane
              key={tab}
              tab={tab}
              active={active}
              hiddenSwipe={layout.usesSplitView || !active}
              onSelectTab={selectClubTab}
            />
          );
        })}
      </View>
      {layout.usesSplitView ? null : <ClubAndroidTabBar />}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  panes: { flex: 1, position: "relative" },
  pane: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  paneVisible: { opacity: 1, zIndex: 1 },
  paneHidden: { opacity: 0, zIndex: 0 },
});
