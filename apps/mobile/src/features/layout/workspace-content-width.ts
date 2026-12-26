import { createContext, use } from "react";
import type { SharedValue } from "react-native-reanimated";

// Controls follow the visible pane; keep the expensive navigator/feed at settled width during transitions.
export const WorkspaceContentWidthContext = createContext<SharedValue<number> | null>(null);

export function useWorkspaceContentWidth() {
  return use(WorkspaceContentWidthContext);
}

// The settled width itself. The feed lays its rows out at this width in the same commit that
// resizes the pane; waiting for its own onLayout re-measured every row twice, once against the
// old text widths, and the list jumped while it repositioned them.
export const WorkspaceSettledContentWidthContext = createContext<number | null>(null);

export function useWorkspaceSettledContentWidth() {
  return use(WorkspaceSettledContentWidthContext);
}

// The pane's target width on every platform (null when not split). Screens that size
// content from a number, not a SharedValue, read this instead of the window width.
export const WorkspacePaneTargetWidthContext = createContext<number | null>(null);

export function useWorkspacePaneTargetWidth() {
  return use(WorkspacePaneTargetWidthContext);
}
