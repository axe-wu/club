import { useAtomValue } from "@effect/atom-react";
import { CommonActions, useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { msg, useMessages } from "gt-react-native";
import { Keyboard, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useAndroidWorkspaceRoot } from "../layout/workspace/AndroidWorkspaceTabsProvider";
import { androidWorkspaceTabNavigationState } from "../layout/workspace/android-workspace-tabs";
import { ClubNativeText as Text } from "./ClubText";
import type { ClubWorkspaceTab } from "./ClubWorkspaceTabs";
import {
  useClubHubPendingApprovals,
  useClubHubRoomIndicators,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubClient";
import { useClubHubInboxPrefs } from "./clubHubInboxPrefs";
import { computeClubNotificationBadges } from "./clubNotificationBadge";
import { useClubPushNotificationState } from "./clubPushNotifications";
import { useClubMobilePalette } from "./clubTheme";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";

export const CLUB_ANDROID_TABS: readonly {
  readonly key: ClubWorkspaceTab;
  readonly title: string;
  readonly icon: AppSymbolName;
}[] = [
  { key: "inbox", title: msg("Inbox"), icon: "tray" },
  { key: "tasks", title: msg("Tasks"), icon: "checklist" },
  { key: "contacts", title: msg("Contacts"), icon: "person.2" },
  { key: "settings", title: msg("Settings"), icon: "gearshape" },
] as const;

export function ClubAndroidTabBar(props: {
  readonly rail?: boolean;
  readonly onSelect?: () => void;
  /** The iOS split sidebar owns its tab outside the Android workspace root. */
  readonly tab?: ClubWorkspaceTab;
  readonly onSelectTab?: (tab: ClubWorkspaceTab) => void;
}) {
  const root = useAndroidWorkspaceRoot();
  const navigation = useNavigation();
  const resolve = useMessages();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useSoftKeyboardShowing();
  const { layout } = useAdaptiveWorkspaceLayout();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const hubRooms = useClubHubRooms();
  const hubPendingApprovals = useClubHubPendingApprovals();
  const hubRoomIndicators = useClubHubRoomIndicators();
  const { hiddenHubRoomSeqs } = useClubHubInboxPrefs();
  const hubState = useClubHubState();
  const pushState = useClubPushNotificationState();

  const { inboxBadgeCount, tasksBadgeCount } = computeClubNotificationBadges({
    threads,
    hubRooms,
    hubPendingApprovals,
    hubRoomIndicators,
    hiddenHubRoomSeqs,
    currentUserId: hubState.userId,
    ownedEnvironmentIds: ownedRuntimeFilter.ownedEnvironmentIds,
    ownedAgentIds: ownedRuntimeFilter.ownedAgentIds,
    notifyOnApproval: pushState.preferences.notifyOnApproval,
    notifyOnCompletion: pushState.preferences.notifyOnCompletion,
  });

  const rail = Boolean(props.rail);
  const splitSidebarBar = !rail && layout.usesSplitView;
  if (!rail && !layout.usesSplitView && keyboardVisible) return null;

  const currentTab: ClubWorkspaceTab =
    props.tab ?? (root?.settingsOpen ? "settings" : (root?.clubTab ?? "inbox"));

  const handleSelect = (nextTab: ClubWorkspaceTab) => {
    Keyboard.dismiss();
    if (nextTab !== currentTab) {
      void Haptics.selectionAsync();
    }
    if (props.onSelectTab) {
      props.onSelectTab(nextTab);
      props.onSelect?.();
      return;
    }
    root?.setClubTab(nextTab);
    if (root?.settingsOpen && nextTab !== "settings") {
      const rootState = rootNavigationRef.getRootState();
      if (rootState) {
        navigation.dispatch({
          ...CommonActions.reset(
            androidWorkspaceTabNavigationState(rootState, "threads", layout.usesSplitView),
          ),
          target: root.key,
        });
      }
    }
    props.onSelect?.();
  };

  return (
    <View
      testID={rail ? "club-android-rail" : "club-android-tab-bar"}
      accessibilityRole="tablist"
      style={[
        rail ? styles.rail : styles.bar,
        {
          backgroundColor: palette.canvas,
          borderColor: palette.hair,
          paddingLeft: rail ? Math.max(insets.left, 6) : 8,
          paddingRight: rail ? 6 : 8,
          paddingTop: rail ? insets.top + 12 : splitSidebarBar ? 4 : 6,
          paddingBottom: rail
            ? Math.max(insets.bottom, 12)
            : splitSidebarBar
              ? 8
              : Math.max(insets.bottom, 8),
        },
      ]}
    >
      {CLUB_ANDROID_TABS.map((tab) => {
        const selected = currentTab === tab.key;
        const badgeCount =
          tab.key === "inbox" ? inboxBadgeCount : tab.key === "tasks" ? tasksBadgeCount : 0;
        const badgeText = badgeCount > 99 ? "99+" : badgeCount > 0 ? String(badgeCount) : null;
        const label = resolve(tab.title);
        const tint = selected ? palette.ink : palette.muted;

        return (
          <Pressable
            key={tab.key}
            testID={`club-android-tab-${tab.key}`}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={label}
            onPress={() => handleSelect(tab.key)}
            style={({ pressed }) => [
              rail ? styles.railItem : splitSidebarBar ? styles.sidebarBarItem : styles.barItem,
              { opacity: pressed ? 0.72 : 1 },
            ]}
          >
            <View style={styles.iconWrap}>
              <SymbolView name={tab.icon} size={22} tintColor={tint} />
              {badgeText ? (
                <View style={[styles.badge, { backgroundColor: palette.unread }]}>
                  <Text
                    allowFontScaling={false}
                    style={[styles.badgeText, { color: palette.onStatus }]}
                  >
                    {badgeText}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text
              allowFontScaling={false}
              numberOfLines={1}
              style={[
                styles.label,
                {
                  color: tint,
                  fontWeight: selected ? "700" : "500",
                },
              ]}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
  },
  barItem: {
    flex: 1,
    minHeight: 50,
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
  sidebarBarItem: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  rail: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  railItem: {
    width: "100%",
    maxWidth: 60,
    minHeight: 54,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    borderRadius: 12,
  },
  iconWrap: {
    position: "relative",
    width: 28,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -4,
    right: -10,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
    lineHeight: 12,
  },
  label: {
    fontSize: 11,
    lineHeight: 14,
  },
});
