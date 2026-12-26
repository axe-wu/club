// @effect-diagnostics globalTimers:off - Frame pacing runs in browser/WebView hosts without Effect.

/** A synchronous, borrowed frame. The producer releases its source after present returns. */
export interface DeviceFrameSink {
  readonly present: (source: CanvasImageSource, width: number, height: number) => boolean;
  readonly dispose?: () => void;
}

export interface CanvasFrameRenderBudget {
  /** Maximum backing-store pixel dimensions; omit to render at native source resolution. */
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  /** Minimum interval in ms between consecutive canvas paints; 0 or omitted paints every frame. */
  readonly minFrameIntervalMs?: number;
}

export function resolveCanvasBackingSize(
  width: number,
  height: number,
  budget?: CanvasFrameRenderBudget | null,
): { readonly width: number; readonly height: number } {
  if (!budget?.maxWidth || !budget.maxHeight) return { width, height };
  if (width <= budget.maxWidth && height <= budget.maxHeight) return { width, height };
  const scale = Math.min(budget.maxWidth / width, budget.maxHeight / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const isCloneableVideoFrame = (
  source: CanvasImageSource,
): source is VideoFrame & { clone: () => VideoFrame; close: () => void } =>
  typeof source === "object" &&
  source !== null &&
  "clone" in source &&
  typeof (source as { clone?: unknown }).clone === "function" &&
  "close" in source &&
  typeof (source as { close?: unknown }).close === "function";

const isCloseableOnlySource = (source: CanvasImageSource): boolean =>
  typeof source === "object" &&
  source !== null &&
  "close" in source &&
  typeof (source as { close?: unknown }).close === "function" &&
  !isCloneableVideoFrame(source);

interface PendingFrame {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly ownedClose?: () => void;
}

export function createCanvasFrameSink(
  canvas: HTMLCanvasElement,
  onFrame?: (width: number, height: number) => void,
  getBudget?: () => CanvasFrameRenderBudget | null | undefined,
): DeviceFrameSink {
  let lastPaintAt = -Infinity;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingFrame: PendingFrame | null = null;

  const clearPending = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    if (pendingFrame !== null) {
      pendingFrame.ownedClose?.();
      pendingFrame = null;
    }
  };

  const drawNow = (source: CanvasImageSource, width: number, height: number): boolean => {
    const context = canvas.getContext("2d");
    if (!context) return false;
    const target = resolveCanvasBackingSize(width, height, getBudget?.());
    if (canvas.width !== target.width || canvas.height !== target.height) {
      canvas.width = target.width;
      canvas.height = target.height;
    }
    context.drawImage(source, 0, 0, target.width, target.height);
    lastPaintAt = performance.now();
    onFrame?.(width, height);
    return true;
  };

  const schedulePending = (next: PendingFrame, delayMs: number) => {
    pendingFrame?.ownedClose?.();
    pendingFrame = next;
    if (pendingTimer === null) {
      pendingTimer = setTimeout(
        () => {
          pendingTimer = null;
          const frame = pendingFrame;
          pendingFrame = null;
          if (!frame) return;
          try {
            drawNow(frame.source, frame.width, frame.height);
          } finally {
            frame.ownedClose?.();
          }
        },
        Math.max(1, Math.ceil(delayMs)),
      );
    }
  };

  return {
    present(source, width, height) {
      const minInterval = getBudget?.()?.minFrameIntervalMs ?? 0;
      if (minInterval <= 0) {
        clearPending();
        return drawNow(source, width, height);
      }
      const now = performance.now();
      const elapsed = now - lastPaintAt;
      if (elapsed >= minInterval) {
        clearPending();
        return drawNow(source, width, height);
      }
      // Closeable-only sources (e.g. one-off ImageBitmap seeds) are closed by the caller right
      // after `present` returns, so paint immediately rather than dropping or reading after close.
      if (isCloseableOnlySource(source)) {
        clearPending();
        return drawNow(source, width, height);
      }
      if (isCloneableVideoFrame(source)) {
        try {
          const cloned = source.clone();
          schedulePending(
            { source: cloned, width, height, ownedClose: () => cloned.close() },
            minInterval - elapsed,
          );
          return true;
        } catch {
          clearPending();
          return drawNow(source, width, height);
        }
      }
      // Persistent sources (HTMLVideoElement, HTMLCanvasElement, etc.) remain valid for the trailing paint.
      schedulePending({ source, width, height }, minInterval - elapsed);
      return true;
    },
    dispose: clearPending,
  };
}
