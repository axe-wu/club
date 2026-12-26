import { NavigationRouteContext, useNavigationState } from "@react-navigation/native";
import { use } from "react";

import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";

/**
 * `AppBar`'s `onBackToList` for a Club page opened from a list row: in split view the list is
 * beside it, so Back would only reveal the empty detail. A page drilled into from another
 * page keeps its Back.
 */
export function useClubBackToList(): (() => void) | undefined {
  const goBack = useWorkspaceBackNavigation();
  // Inspector panes render thread content outside a route of their own.
  const routeKey = use(NavigationRouteContext)?.key;
  const openedFromList = useNavigationState((state) => {
    if (routeKey === undefined) return false;
    const index = state.routes.findIndex((route) => route.key === routeKey);
    return index > 0 && state.routes[index - 1]?.name === "Home";
  });
  return openedFromList ? goBack : undefined;
}
