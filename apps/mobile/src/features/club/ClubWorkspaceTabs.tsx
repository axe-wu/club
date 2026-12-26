import { createContext, use } from "react";
import type { SwipeableProps } from "react-native-gesture-handler/ReanimatedSwipeable";

export type ClubWorkspaceTab = "inbox" | "tasks" | "contacts" | "settings";

// 沿用 T3 的原生 tab 控制器，每个列表保留自己的导航和滚动位置。
export const ClubWorkspaceTabContext = createContext<ClubWorkspaceTab | null>(null);

export const ClubTabEdgeSwipeGesturesContext = createContext<
  SwipeableProps["requireToFail"] | null
>(null);

export function useClubWorkspaceTab() {
  return use(ClubWorkspaceTabContext);
}

export function useClubTabEdgeSwipeGestures() {
  return use(ClubTabEdgeSwipeGesturesContext);
}
