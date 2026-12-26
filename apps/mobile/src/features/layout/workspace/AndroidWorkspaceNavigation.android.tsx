import { ClubAndroidTabBar } from "../../club/ClubAndroidTabBar";

// Matches RAIL_WIDTH in AdaptiveWorkspaceLayout.
export const ANDROID_WORKSPACE_RAIL_WIDTH = 72;

export function AndroidWorkspaceNavigation(props: {
  readonly onNewThread: () => void;
  readonly rail?: boolean;
  readonly floating?: boolean;
  readonly fillWidth?: boolean;
  readonly paneWidth?: number;
  readonly onSelect?: () => void;
  /** The rail needs the whole workspace while it widens over the list. */
  readonly onOverlayChange?: (overlay: boolean) => void;
}) {
  return <ClubAndroidTabBar rail={props.rail} onSelect={props.onSelect} />;
}

export function FloatingWorkspaceTabs(props: {
  readonly fillWidth?: boolean;
  readonly onNewThread: () => void;
  readonly paneWidth?: number;
  readonly onSelect?: () => void;
}) {
  return <ClubAndroidTabBar onSelect={props.onSelect} />;
}
