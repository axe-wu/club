import { useSyncExternalStore } from "react";

import type { ClubWorkspaceTab } from "./ClubWorkspaceTabs";

// iOS keeps the selected Club tab outside the tab host: the split-view sidebar, rendered
// beside the navigator, shows the same tab and switches it from its rail.
let selected: ClubWorkspaceTab = "inbox";
const listeners = new Set<() => void>();

export function setClubSelectedTab(tab: ClubWorkspaceTab) {
  if (tab === selected) return;
  selected = tab;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useClubSelectedTab(): ClubWorkspaceTab {
  return useSyncExternalStore(subscribe, () => selected);
}
