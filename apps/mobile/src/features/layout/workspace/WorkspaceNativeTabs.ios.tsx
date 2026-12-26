import {
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import * as Haptics from "expo-haptics";
import { msg, useMessages } from "gt-react-native";
import { type NativeSyntheticEvent } from "react-native";
import { Tabs, type TabSelectedEvent, type TabSelectionRejectedEvent } from "react-native-screens";

import { WorkspaceTabsContext, useWorkspaceTabs } from "./WorkspaceTabsContext";
import type { NavigationTab } from "./navigation-tab-order";
import {
  NativeWorkspaceModeContext,
  NativeWorkspaceTabActivityContext,
  WorkspaceSlotOptionsContext,
} from "../../../native/v5-workspace-context";
import { shouldHideClubNativeTabBar } from "./workspace-tabs-state";
import { useFloatingWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { WorkspaceSidebarTabs } from "./WorkspaceSidebarTabs";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useAtomValue } from "@effect/atom-react";
import { steadyNavigationThreadShellsAtom } from "../../../state/threads";
import { ClubWorkspaceTabContext, type ClubWorkspaceTab } from "../../club/ClubWorkspaceTabs";
import { ClubTabSwipeContainer } from "../../club/ClubTabSwipeContainer";
import { setClubSelectedTab, useClubSelectedTab } from "../../club/clubSelectedTab";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import {
  useClubHubPendingApprovals,
  useClubHubRoomIndicators,
  useClubHubRooms,
  useClubHubState,
} from "../../club/clubHubClient";
import { useClubHubInboxPrefs } from "../../club/clubHubInboxPrefs";
import { computeClubNotificationBadges } from "../../club/clubNotificationBadge";
import {
  syncClubAppIconBadge,
  useClubPushNotificationState,
} from "../../club/clubPushNotifications";
import { useClubMobilePalette } from "../../club/clubTheme";
import { useOwnedClubRuntimeFilter } from "../../club/useOwnedClubRuntimeFilter";
import { useWorkspaceCompose } from "./useWorkspaceCompose";

/** Retain each native controller tree; removing its root can leave RNS's stack empty. */
function RetainedWorkspaceTab(props: {
  readonly slot: string;
  readonly tab: NavigationTab;
  readonly active: boolean;
  /** Render a slot that hasn't been shown yet: its header, and the page it opens with. */
  readonly prewarm: boolean;
  readonly setMountedSlots: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setPrewarmRequests: Dispatch<SetStateAction<ReadonlyMap<string, number>>>;
  readonly children: (workspace: SlotWorkspace, headerOnly: boolean) => ReactNode;
}) {
  const workspace = useWorkspaceTabs()!;
  // Whether this slot is the visible one, read by cleanups after the switch has committed.
  const activeRef = useRef(props.active);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed active flag to a ref that header cleanups read after the tab switch commits
  useLayoutEffect(() => {
    activeRef.current = props.active;
  }, [props.active]);
  const isActive = () => activeRef.current;
  const [content, setContent] = useState(
    props.active
      ? { source: workspace, workspace, children: props.children, headerOnly: false }
      : null,
  );
  const stale = content?.source !== workspace || content?.children !== props.children;
  if (props.active && (content?.headerOnly !== false || stale))
    setContent({ source: workspace, workspace, children: props.children, headerOnly: false });
  // A slot not shown yet follows the workspace, so the page it opens with stays current.
  else if (!props.active && props.prewarm && (content === null || (content.headerOnly && stale)))
    setContent({
      source: workspace,
      workspace: {
        ...workspace,
        settingsOpen: props.slot === "settings",
        state: { ...workspace.state, selectedTab: props.tab },
      },
      children: props.children,
      headerOnly: true,
    });
  const activity = {
    active: props.active,
    isActive,
    headerOnly: content?.headerOnly === true,
  };
  const [optionsByRoute, setOptionsByRoute] = useState<ReadonlyMap<string, object>>(new Map());
  // Stable, so writers and the cleanups that depend on them don't re-run on every write.
  const setRouteOptions = (routeKey: string, options: object) =>
    setOptionsByRoute((current) =>
      new Map(current).set(routeKey, { ...current.get(routeKey), ...options }),
    );
  const slotOptions = { byRoute: optionsByRoute, set: setRouteOptions };
  const mounted = content !== null && !content.headerOnly;
  const headerOnly = content?.headerOnly === true;
  const { slot, setMountedSlots, setPrewarmRequests } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the slot's mount to the host, which uncovers the tab then
  useEffect(() => {
    if (!mounted) return;
    // Each header write commits in the render after it; the slot is ready once a frame passes
    // without one, which is when its native header and content are in place.
    const frame = requestAnimationFrame(() =>
      setMountedSlots((current) => (current.has(slot) ? current : new Set(current).add(slot))),
    );
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each header write re-arms the frame
  }, [mounted, optionsByRoute, slot, setMountedSlots]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a replacement slot (e.g. a re-enabled fourth tab) must report its own mount
  useEffect(
    () => () =>
      setMountedSlots((current) => {
        if (!current.has(slot)) return current;
        const next = new Set(current);
        next.delete(slot);
        return next;
      }),
    [slot, setMountedSlots],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks UIKit to prewarm a hidden header after each write, since bar items it rebuilds fade in on their own first entry
  useEffect(() => {
    if (!headerOnly || optionsByRoute.size === 0) return;
    const frame = requestAnimationFrame(() =>
      setPrewarmRequests((current) => new Map(current).set(slot, (current.get(slot) ?? 0) + 1)),
    );
    return () => cancelAnimationFrame(frame);
  }, [headerOnly, optionsByRoute, slot, setPrewarmRequests]);
  return content ? (
    <NativeWorkspaceTabActivityContext value={activity}>
      <WorkspaceSlotOptionsContext value={slotOptions}>
        <WorkspaceTabsContext value={content.workspace}>
          {content.children(content.workspace, content.headerOnly)}
        </WorkspaceTabsContext>
      </WorkspaceSlotOptionsContext>
    </NativeWorkspaceTabActivityContext>
  ) : null;
}

type SlotWorkspace = NonNullable<ReturnType<typeof useWorkspaceTabs>>;

export function WorkspaceNativeTabs(props: {
  /** Renders a slot's tree for its own tab, which can lay out differently from the shown one. */
  readonly children: (workspace: SlotWorkspace, headerOnly: boolean) => ReactNode;
  readonly hidden: boolean;
  /** The sidebar column draws the tabs itself, so they leave with it. */
  readonly tabsInSidebarColumn?: boolean;
}) {
  return <ClubPhoneWorkspaceTabs hidden={props.hidden}>{props.children}</ClubPhoneWorkspaceTabs>;
}

const CLUB_PHONE_TABS = [
  { key: "inbox", title: msg("Inbox"), icon: "tray", selectedIcon: "tray" },
  { key: "tasks", title: msg("Tasks"), icon: "checklist", selectedIcon: "checklist" },
  { key: "contacts", title: msg("Contacts"), icon: "person.2", selectedIcon: "person.2" },
  { key: "settings", title: msg("Settings"), icon: "gearshape", selectedIcon: "gearshape" },
] as const;

function ClubPhoneWorkspaceTabs(props: {
  readonly children: Parameters<typeof WorkspaceNativeTabs>[0]["children"];
  readonly hidden: boolean;
}) {
  const workspace = useWorkspaceTabs()!;
  const palette = useClubMobilePalette();
  const resolve = useMessages();
  const selectWorkspaceTab = useSelectWorkspaceTab();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const hubRooms = useClubHubRooms();
  const hubPendingApprovals = useClubHubPendingApprovals();
  const hubRoomIndicators = useClubHubRoomIndicators();
  const { hiddenHubRoomSeqs } = useClubHubInboxPrefs();
  const hubState = useClubHubState();
  const pushState = useClubPushNotificationState();
  const storedTab = useClubSelectedTab();
  // Settings picked in the split sidebar has no tab-bar slot of its own here.
  const selected = storedTab === "settings" ? "inbox" : storedTab;
  const setSelected = setClubSelectedTab;
  const nativeWorkspace = use(NativeWorkspaceModeContext);
  const { layout } = useAdaptiveWorkspaceLayout();
  // The JS split sidebar's rail switches tabs, so the bar under the content would duplicate it.
  // In native workspace mode, AdaptiveWorkspaceLayout skips that JS sidebar, so keep the native tab bar.
  const tabBarHidden = shouldHideClubNativeTabBar({
    hidden: props.hidden,
    nativeWorkspace,
    usesSplitView: layout.usesSplitView,
  });
  const [provenance, setProvenance] = useState(0);
  const current = workspace.settingsOpen ? "settings" : selected;
  const [mountedSlots, setMountedSlots] = useState<ReadonlySet<string>>(() => new Set());
  const [, setPrewarmRequests] = useState<ReadonlyMap<string, number>>(() => new Map());
  const { inboxBadgeCount, tasksBadgeCount, totalBadgeCount } = computeClubNotificationBadges({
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步应用图标角标，使其与「仅审批和完成」的底部 Tab 通知角标保持一致
  useEffect(() => {
    syncClubAppIconBadge(totalBadgeCount);
  }, [totalBadgeCount]);

  const selectClubTab = (nextTab: ClubWorkspaceTab) => {
    if (nextTab === current) return;
    void Haptics.selectionAsync();
    if (nextTab === "settings") {
      setClubSelectedTab("settings");
      selectWorkspaceTab("settings");
    } else {
      setSelected(nextTab);
      selectWorkspaceTab("threads");
    }
  };

  return (
    <Tabs.Host
      navStateRequest={{ selectedScreenKey: current, baseProvenance: provenance }}
      tabBarHidden={tabBarHidden}
      ios={{
        tabBarControllerMode: "tabBar",
        tabBarMinimizeBehavior: "onScrollDown",
        tabBarTintColor: palette.ink,
      }}
      onTabSelectionRejected={({ nativeEvent }: NativeSyntheticEvent<TabSelectionRejectedEvent>) =>
        setProvenance(nativeEvent.provenance)
      }
      onTabSelected={({ nativeEvent }: NativeSyntheticEvent<TabSelectedEvent>) => {
        setProvenance(nativeEvent.provenance);
        if (nativeEvent.actionOrigin === "programmatic-js") return;
        const tab = CLUB_PHONE_TABS.find((entry) => entry.key === nativeEvent.selectedScreenKey);
        if (!tab) return;
        if (tab.key === "settings") {
          setClubSelectedTab("settings");
          selectWorkspaceTab("settings");
        } else {
          setSelected(tab.key);
          selectWorkspaceTab("threads");
        }
      }}
    >
      {CLUB_PHONE_TABS.map((tab) => {
        const unread =
          tab.key === "inbox" ? inboxBadgeCount : tab.key === "tasks" ? tasksBadgeCount : 0;
        return (
          <Tabs.Screen
            key={tab.key}
            screenKey={tab.key}
            title={resolve(tab.title)}
            tabBarItemAccessibilityLabel={resolve(tab.title)}
            badgeValue={unread > 0 ? (unread > 99 ? "99+" : String(unread)) : undefined}
            ios={{
              icon: { type: "sfSymbol", name: tab.icon },
              selectedIcon: { type: "sfSymbol", name: tab.selectedIcon },
              contentReady: mountedSlots.has(tab.key),
              overrideScrollViewContentInsetAdjustmentBehavior: false,
              standardAppearance: {
                stacked: {
                  normal: {
                    tabBarItemTitleFontSize: 10.5,
                    tabBarItemTitleFontWeight: "600",
                    tabBarItemTitleFontColor: palette.body,
                  },
                  selected: {
                    tabBarItemTitleFontSize: 10.5,
                    tabBarItemTitleFontWeight: "600",
                    tabBarItemTitleFontColor: palette.ink,
                  },
                },
              },
            }}
          >
            <RetainedWorkspaceTab
              slot={tab.key}
              tab="threads"
              active={current === tab.key}
              prewarm={false}
              setMountedSlots={setMountedSlots}
              setPrewarmRequests={setPrewarmRequests}
            >
              {(tabWorkspace, headerOnly) => (
                <ClubWorkspaceTabContext value={tab.key}>
                  <ClubTabSwipeContainer
                    tab={tab.key}
                    hidden={props.hidden}
                    onSelectTab={selectClubTab}
                  >
                    {props.children(tabWorkspace, headerOnly)}
                  </ClubTabSwipeContainer>
                </ClubWorkspaceTabContext>
              )}
            </RetainedWorkspaceTab>
          </Tabs.Screen>
        );
      })}
    </Tabs.Host>
  );
}

/** The workspace tabs at the foot of the sidebar. */
export function WorkspaceSidebarTabsFooter() {
  const compose = useWorkspaceCompose();
  const compact = useFloatingWorkspaceTabs();
  return (
    <WorkspaceSidebarTabs
      compact={compact}
      reserveComposeSpace={compact}
      onNewTask={compact ? compose?.onPress : undefined}
    />
  );
}
