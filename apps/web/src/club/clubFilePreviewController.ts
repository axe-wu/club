import type { HubRoomAttachment, ScopedThreadRef } from "@t3tools/contracts";
import { createContext, useContext } from "react";

import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import type { ChatFileAttachment } from "../types";
import type { ClubMainContentKind } from "./clubWorkspaceLayout.logic";

export type ClubActiveFile =
  | {
      readonly kind: "workspace-file";
      readonly threadRef: ScopedThreadRef;
      readonly path: string;
      readonly cwd: string | undefined;
      readonly line?: number | undefined;
      readonly revealRequestId: number;
      readonly origin?: string | undefined;
    }
  | {
      readonly kind: "attachment";
      readonly threadRef: ScopedThreadRef;
      readonly attachment: ChatFileAttachment;
    }
  | {
      readonly kind: "room-attachment";
      readonly roomId: string;
      readonly attachment: HubRoomAttachment;
    };

export type ClubActiveFileInput =
  | Omit<Extract<ClubActiveFile, { kind: "workspace-file" }>, "revealRequestId">
  | Extract<ClubActiveFile, { kind: "attachment" | "room-attachment" }>;

export interface ClubWorkspaceViewSnapshot {
  readonly main: ClubMainContentKind;
  readonly modalOpen: boolean;
  readonly pendingAgent: boolean;
}

export interface ClubFilePreviewController {
  readonly resolveTarget: (options?: {
    readonly inSidePanel?: boolean | undefined;
  }) => "club-panel" | "dialog";
  readonly canOpenInSidePanel: () => boolean;
  readonly openFile: (file: ClubActiveFileInput) => void;
  readonly closeFile: () => void;
}

let activeController: ClubFilePreviewController | null = null;
let workspaceViewSnapshot: ClubWorkspaceViewSnapshot = {
  main: "route",
  modalOpen: false,
  pendingAgent: false,
};

export function registerClubFilePreviewController(
  controller: ClubFilePreviewController | null,
): void {
  activeController = controller;
}

export function getClubFilePreviewController(): ClubFilePreviewController | null {
  return activeController;
}

export function updateClubWorkspaceViewSnapshot(snapshot: ClubWorkspaceViewSnapshot): void {
  workspaceViewSnapshot = snapshot;
}

export function readClubWorkspaceViewSnapshot(): ClubWorkspaceViewSnapshot {
  return workspaceViewSnapshot;
}

export function isNarrowClubViewport(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches
  );
}

export function isActiveElementInClubSidePanel(): boolean {
  if (typeof document === "undefined") return false;
  const activeElement = document.activeElement;
  return (
    activeElement instanceof Element && activeElement.closest("[data-club-task-panel]") !== null
  );
}

export function clubActiveFileTitle(file: ClubActiveFile): string {
  if (file.kind === "workspace-file") {
    return file.path.split(/[\\/]/).at(-1) || file.path;
  }
  return file.attachment.name;
}

/** True inside ClubSessionPanel's task/profile/PR content so clicks inside the right panel open in a dialog. */
export const ClubSidePanelContext = createContext(false);

export function useIsInClubSidePanel(): boolean {
  return useContext(ClubSidePanelContext);
}
