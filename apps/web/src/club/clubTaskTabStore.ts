import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { PreviewMiniPlayerDeliverable } from "../previewMiniPlayerStore";

export type ClubTaskTab = "conversation" | "deliverables";

export type ClubTaskPendingDeliverable = PreviewMiniPlayerDeliverable | { readonly type: "diff" };

interface ClubTaskTabEntry {
  readonly tab: ClubTaskTab;
  /** A deliverable the deliverables tab should open on, e.g. one expanded from the floating preview or a turn diff card. */
  readonly deliverable: ClubTaskPendingDeliverable | null;
}

interface ClubTaskTabStoreState {
  readonly byThreadKey: Record<string, ClubTaskTabEntry>;
  readonly setTab: (ref: ScopedThreadRef, tab: ClubTaskTab) => void;
  readonly openDeliverable: (ref: ScopedThreadRef, deliverable: ClubTaskPendingDeliverable) => void;
}

/** Which side of a task's 对话 | 交付物 switch is showing; shared so the floating preview can flip it. */
export const useClubTaskTabStore = create<ClubTaskTabStoreState>((set) => ({
  byThreadKey: {},
  setTab: (ref, tab) =>
    set((state) => ({
      byThreadKey: { ...state.byThreadKey, [scopedThreadKey(ref)]: { tab, deliverable: null } },
    })),
  openDeliverable: (ref, deliverable) =>
    set((state) => ({
      byThreadKey: {
        ...state.byThreadKey,
        [scopedThreadKey(ref)]: { tab: "deliverables", deliverable },
      },
    })),
}));

export function useClubTaskTab(ref: ScopedThreadRef): ClubTaskTab {
  return useClubTaskTabStore(
    (state) => state.byThreadKey[scopedThreadKey(ref)]?.tab ?? "conversation",
  );
}

export function pendingClubTaskDeliverable(
  ref: ScopedThreadRef,
): ClubTaskPendingDeliverable | null {
  return useClubTaskTabStore.getState().byThreadKey[scopedThreadKey(ref)]?.deliverable ?? null;
}
