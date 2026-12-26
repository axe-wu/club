import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ChatAttachment, DevicePlatform, ScopedThreadRef } from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { create } from "zustand";

export interface PreviewMiniPlayerPosition {
  readonly x: number;
  readonly y: number;
}

export interface PreviewMiniPlayerSize {
  readonly width: number;
  readonly height: number;
}

export type PreviewMiniPlayerCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/** An agent's output shown in the floating player, so it stays in view beside the conversation. */
export type PreviewMiniPlayerDeliverable =
  | { readonly type: "html-render"; readonly htmlRender: HtmlRenderReference }
  | { readonly type: "workspace-file"; readonly cwd: string; readonly relativePath: string }
  | { readonly type: "attachment"; readonly attachment: ChatAttachment };

export type PreviewMiniPlayerSource =
  | { readonly kind: "browser"; readonly tabId: string }
  | { readonly kind: "deliverable"; readonly deliverable: PreviewMiniPlayerDeliverable }
  | {
      readonly kind: "device";
      readonly hostId: string;
      readonly deviceId: string;
      readonly platform: DevicePlatform;
      readonly name: string;
    };

export interface PreviewMiniPlayerState {
  readonly source: PreviewMiniPlayerSource;
  readonly position: PreviewMiniPlayerPosition | null;
  readonly width: number | null;
  readonly lastInteraction: "drag" | "resize";
  readonly collapsed: boolean;
  readonly corner: PreviewMiniPlayerCorner;
}

interface PreviewMiniPlayerStoreState {
  readonly byThreadKey: Record<string, PreviewMiniPlayerState>;
  readonly open: (ref: ScopedThreadRef, source: PreviewMiniPlayerSource) => void;
  /** Optional `expectedSource` (object identity) prevents a stale async close from dismissing a switched or reopened preview. */
  readonly close: (ref: ScopedThreadRef, expectedSource?: PreviewMiniPlayerSource) => void;
  readonly setCollapsed: (ref: ScopedThreadRef, collapsed: boolean) => void;
  /** `sourceKey` guards against a drag that outlives the source it started on. */
  readonly move: (
    ref: ScopedThreadRef,
    sourceKey: string,
    position: PreviewMiniPlayerPosition,
    corner?: PreviewMiniPlayerCorner,
  ) => void;
  readonly resize: (
    ref: ScopedThreadRef,
    sourceKey: string,
    width: number,
    position?: PreviewMiniPlayerPosition,
  ) => void;
  readonly removeThread: (ref: ScopedThreadRef) => void;
}

// Pages need room to read and mark up; the default box suits phone-shaped previews.
const DELIVERABLE_DEFAULT_WIDTH = 520;

function deliverableKey(deliverable: PreviewMiniPlayerDeliverable): string {
  switch (deliverable.type) {
    case "html-render":
      return `html:${deliverable.htmlRender.attachmentId}`;
    case "workspace-file":
      return `file:${encodeURIComponent(deliverable.cwd)}:${encodeURIComponent(deliverable.relativePath)}`;
    case "attachment":
      return `attachment:${deliverable.attachment.id}`;
  }
}

export function previewMiniPlayerSourceKey(source: PreviewMiniPlayerSource): string {
  switch (source.kind) {
    case "browser":
      return `browser:${source.tabId}`;
    case "deliverable":
      return `deliverable:${deliverableKey(source.deliverable)}`;
    case "device":
      return `device:${encodeURIComponent(source.hostId)}:${encodeURIComponent(source.deviceId)}`;
  }
}

export const browserMiniPlayerSource = (tabId: string): PreviewMiniPlayerSource => ({
  kind: "browser",
  tabId,
});

export const usePreviewMiniPlayerStore = create<PreviewMiniPlayerStoreState>()((set) => ({
  byThreadKey: {},
  open: (ref, source) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (
        current &&
        previewMiniPlayerSourceKey(current.source) === previewMiniPlayerSourceKey(source)
      ) {
        if (!current.collapsed) return state;
        return {
          byThreadKey: {
            ...state.byThreadKey,
            [threadKey]: { ...current, collapsed: false },
          },
        };
      }
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: {
            source,
            position: current?.position ?? null,
            width:
              current?.width ?? (source.kind === "deliverable" ? DELIVERABLE_DEFAULT_WIDTH : null),
            lastInteraction: current?.lastInteraction ?? "drag",
            collapsed: false,
            corner: current?.corner ?? "top-right",
          },
        },
      };
    }),
  close: (ref, expectedSource) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (!current) return state;
      if (expectedSource !== undefined && current.source !== expectedSource) {
        return state;
      }
      const { [threadKey]: _closed, ...byThreadKey } = state.byThreadKey;
      return { byThreadKey };
    }),
  setCollapsed: (ref, collapsed) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (!current || current.collapsed === collapsed) return state;
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: { ...current, collapsed },
        },
      };
    }),
  move: (ref, sourceKey, position, corner) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (!current || previewMiniPlayerSourceKey(current.source) !== sourceKey) return state;
      const nextCorner = corner ?? current.corner;
      if (
        current.position?.x === position.x &&
        current.position.y === position.y &&
        current.lastInteraction === "drag" &&
        current.corner === nextCorner
      )
        return state;
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: { ...current, position, corner: nextCorner, lastInteraction: "drag" },
        },
      };
    }),
  resize: (ref, sourceKey, width, position) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      const current = state.byThreadKey[threadKey];
      if (
        !current ||
        previewMiniPlayerSourceKey(current.source) !== sourceKey ||
        (current.width === width &&
          current.lastInteraction === "resize" &&
          (!position || (current.position?.x === position.x && current.position.y === position.y)))
      ) {
        return state;
      }
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: {
            ...current,
            width,
            position: position ?? current.position,
            lastInteraction: "resize",
          },
        },
      };
    }),
  removeThread: (ref) =>
    set((state) => {
      const threadKey = scopedThreadKey(ref);
      if (!(threadKey in state.byThreadKey)) return state;
      const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
      return { byThreadKey };
    }),
}));

export function selectThreadPreviewMiniPlayer(
  byThreadKey: Record<string, PreviewMiniPlayerState>,
  ref: ScopedThreadRef | null | undefined,
): PreviewMiniPlayerState | null {
  if (!ref) return null;
  return byThreadKey[scopedThreadKey(ref)] ?? null;
}

export function selectThreadPreviewMiniPlayerTabId(
  byThreadKey: Record<string, PreviewMiniPlayerState>,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  const source = selectThreadPreviewMiniPlayer(byThreadKey, ref)?.source;
  return source?.kind === "browser" ? source.tabId : null;
}
