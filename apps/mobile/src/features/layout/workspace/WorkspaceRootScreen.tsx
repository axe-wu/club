import { usePaneRole } from "../../../components/ui/Pane";
import { ClubContactsScreen } from "../../club/ClubContactsScreen";
import { ClubEmptyDetail } from "../../club/ClubEmptyDetail";
import { ClubInboxScreen } from "../../club/ClubInboxScreen";
import { ClubSettingsScreen } from "../../club/ClubSettingsScreen";
import { ClubTasksScreen } from "../../club/ClubTasksScreen";
import { useClubWorkspaceTab } from "../../club/ClubWorkspaceTabs";
import { useClubSelectedTab } from "../../club/clubSelectedTab";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";

export function WorkspaceRootScreen() {
  const workspace = useWorkspaceTabs();
  const clubTab = useClubWorkspaceTab();
  const { layout } = useAdaptiveWorkspaceLayout();
  const role = usePaneRole();
  const selectedTab = useClubSelectedTab();
  // In split view the list lives in the sidebar; the content root waits for a selection.
  if (layout.usesSplitView && role === "content") return <ClubEmptyDetail tab={selectedTab} />;
  if (workspace?.settingsOpen || clubTab === "settings") return <ClubSettingsScreen />;
  if (clubTab === "tasks") return <ClubTasksScreen />;
  if (clubTab === "contacts") return <ClubContactsScreen />;
  return <ClubInboxScreen />;
}
