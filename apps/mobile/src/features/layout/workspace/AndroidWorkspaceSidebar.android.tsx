import { ClubContactsScreen } from "../../club/ClubContactsScreen";
import { ClubInboxScreen } from "../../club/ClubInboxScreen";
import { ClubSettingsScreen } from "../../club/ClubSettingsScreen";
import { ClubTasksScreen } from "../../club/ClubTasksScreen";
import { ClubWorkspaceTabContext, type ClubWorkspaceTab } from "../../club/ClubWorkspaceTabs";
import { useAndroidWorkspaceRoot } from "./AndroidWorkspaceTabsProvider";

/** The Home route in the Android split-view sidebar column: renders the active Club tab. */
export function AndroidWorkspaceSidebar() {
  const root = useAndroidWorkspaceRoot();
  const currentTab: ClubWorkspaceTab = root?.settingsOpen ? "settings" : (root?.clubTab ?? "inbox");

  return (
    <ClubWorkspaceTabContext value={currentTab}>
      {currentTab === "settings" ? (
        <ClubSettingsScreen />
      ) : currentTab === "tasks" ? (
        <ClubTasksScreen />
      ) : currentTab === "contacts" ? (
        <ClubContactsScreen />
      ) : (
        <ClubInboxScreen />
      )}
    </ClubWorkspaceTabContext>
  );
}
