import type { ClubWorkspaceTab } from "./ClubWorkspaceTabs";

export const CLUB_WORKSPACE_TAB_ORDER: readonly ClubWorkspaceTab[] = [
  "inbox",
  "tasks",
  "contacts",
  "settings",
];

export const CLUB_TAB_EDGE_ZONE_PX = 28;
export const CLUB_TAB_SWIPE_DISTANCE_PX = 56;
export const CLUB_TAB_SWIPE_VELOCITY_PX = 480;
export const CLUB_TAB_SWIPE_MIN_VELOCITY_DISTANCE_PX = 24;
export const CLUB_TAB_SWIPE_AXIS_RATIO = 1.25;
export const CLUB_TAB_DRAG_MAX_OFFSET_PX = 36;

export type ClubTabSwipeDirection = "next" | "prev";

export function adjacentClubWorkspaceTab(
  current: ClubWorkspaceTab,
  direction: ClubTabSwipeDirection,
): ClubWorkspaceTab | null {
  const index = CLUB_WORKSPACE_TAB_ORDER.indexOf(current);
  if (index < 0) return null;
  const targetIndex = direction === "next" ? index + 1 : index - 1;
  return CLUB_WORKSPACE_TAB_ORDER[targetIndex] ?? null;
}

export function resolveClubTabSwipeTarget(input: {
  readonly currentTab: ClubWorkspaceTab;
  readonly translationX: number;
  readonly translationY: number;
  readonly velocityX: number;
  readonly allowedDirection?: ClubTabSwipeDirection;
}): ClubWorkspaceTab | null {
  "worklet";
  if (input.allowedDirection === "prev" && input.translationX <= 0) {
    return null;
  }
  if (input.allowedDirection === "next" && input.translationX >= 0) {
    return null;
  }

  const absX = Math.abs(input.translationX);
  const absY = Math.abs(input.translationY);
  if (absX === 0 || absX < absY * CLUB_TAB_SWIPE_AXIS_RATIO) {
    return null;
  }

  const meetsDistance = absX >= CLUB_TAB_SWIPE_DISTANCE_PX;
  const meetsVelocity =
    absX >= CLUB_TAB_SWIPE_MIN_VELOCITY_DISTANCE_PX &&
    Math.abs(input.velocityX) >= CLUB_TAB_SWIPE_VELOCITY_PX &&
    Math.sign(input.velocityX) === Math.sign(input.translationX);

  if (!meetsDistance && !meetsVelocity) {
    return null;
  }

  const index = CLUB_WORKSPACE_TAB_ORDER.indexOf(input.currentTab);
  if (index < 0) return null;
  const targetIndex = input.translationX < 0 ? index + 1 : index - 1;
  return CLUB_WORKSPACE_TAB_ORDER[targetIndex] ?? null;
}

export function dampClubTabDragOffset(
  translationX: number,
  hasPrev: boolean,
  hasNext: boolean,
): number {
  "worklet";
  if (translationX > 0 && !hasPrev) return 0;
  if (translationX < 0 && !hasNext) return 0;
  const damped = translationX * 0.24;
  return Math.max(-CLUB_TAB_DRAG_MAX_OFFSET_PX, Math.min(CLUB_TAB_DRAG_MAX_OFFSET_PX, damped));
}
