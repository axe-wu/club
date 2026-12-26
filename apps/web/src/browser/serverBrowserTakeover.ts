import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";

const TAKEOVER_CLICK_SLOP_PX = 8;
export const TAKEOVER_CLICK_TIMEOUT_MS = 800;

export interface PendingTakeoverClick {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly x: number;
  readonly y: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly modifiers: number;
  readonly timeStamp: number;
  readonly requestedAt: number;
  readonly released: boolean;
}

export type TakeoverControlResolution =
  | { readonly kind: "none" }
  | { readonly kind: "wait" }
  | { readonly kind: "cancel" }
  | { readonly kind: "dispatch"; readonly click: PendingTakeoverClick };

export function canRequestClickTakeover(input: {
  readonly interactive: boolean;
  readonly control: PreviewStreamControl | null;
  readonly button: number;
}): boolean {
  return (
    input.interactive &&
    input.button === 0 &&
    input.control !== null &&
    input.control.canOperate &&
    input.control.controller !== "you" &&
    input.control.controller !== "another-viewer"
  );
}

export function updatePendingTakeoverPointer(
  pending: PendingTakeoverClick | null,
  event: {
    readonly type: "pointermove" | "pointerup" | "pointercancel";
    readonly pointerId: number;
    readonly clientX: number;
    readonly clientY: number;
  },
): PendingTakeoverClick | null {
  if (!pending || pending.pointerId !== event.pointerId) return pending;
  if (event.type === "pointercancel") return null;
  if (
    Math.hypot(event.clientX - pending.clientX, event.clientY - pending.clientY) >
    TAKEOVER_CLICK_SLOP_PX
  ) {
    return null;
  }
  if (event.type === "pointerup") {
    return { ...pending, released: true };
  }
  return pending;
}

export function resolveTakeoverOnControl(
  pending: PendingTakeoverClick | null,
  control: PreviewStreamControl | null,
  nowMs: number,
): TakeoverControlResolution {
  if (!pending) return { kind: "none" };
  if (nowMs - pending.requestedAt >= TAKEOVER_CLICK_TIMEOUT_MS) {
    return { kind: "cancel" };
  }
  if (!control || !control.canOperate || control.controller === "another-viewer") {
    return { kind: "cancel" };
  }
  if (control.controller === "you") {
    return { kind: "dispatch", click: pending };
  }
  return { kind: "wait" };
}
