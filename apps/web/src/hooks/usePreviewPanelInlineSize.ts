import { useLayoutEffect, useRef, useState } from "react";

import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth";
import { observeResize } from "../lib/observeResize";

export interface PreviewPanelInlineSize {
  readonly width: number;
  readonly handlers: ResizableWidthHandlers;
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void;
}

const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "t3code:preview-panel-width";
const PREVIEW_PANEL_MIN_WIDTH = 360;
const PREVIEW_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360;
const PREVIEW_PANEL_DEFAULT_WIDTH = 540;

function readEntryInlineWidth(
  entries: readonly ResizeObserverEntry[] | undefined,
  fallbackElement: HTMLElement | null,
): number | undefined {
  const entry = entries?.[0];
  const borderBoxWidth = entry?.borderBoxSize?.[0]?.inlineSize;
  if (typeof borderBoxWidth === "number" && borderBoxWidth > 0) return borderBoxWidth;
  if (entry && entry.contentRect.width > 0) return entry.contentRect.width;
  return fallbackElement?.clientWidth;
}

export function usePreviewPanelInlineSize(
  options: {
    readonly enabled?: boolean | undefined;
    readonly widthStorageKey?: string | undefined;
    readonly defaultWidth?: number | undefined;
    readonly container?: HTMLElement | null | undefined;
  } = {},
): PreviewPanelInlineSize {
  const enabled = options.enabled ?? true;
  const container = options.container;
  const [maxWidth, setMaxWidth] = useState(() =>
    getPreviewPanelMaxWidth(typeof window === "undefined" ? 1280 : window.innerWidth),
  );
  const latestMaxWidthRef = useRef(maxWidth);
  const committedMaxWidthRef = useRef(maxWidth);
  const { width, handlers } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: options.defaultWidth ?? PREVIEW_PANEL_DEFAULT_WIDTH,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    getMaxWidth: () => latestMaxWidthRef.current,
    edge: "left",
  });
  const widthRef = useRef(width);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors committed width and max ceiling into refs read by ResizeObserver
  useLayoutEffect(() => {
    committedMaxWidthRef.current = maxWidth;
    widthRef.current = width;
  }, [maxWidth, width]);
  const observeRow = (host: HTMLElement) => {
    const row = container ?? (enabled ? host.parentElement : null) ?? null;
    // Ref callbacks run before paint, so the width is clamped without an over-wide
    // flash on mount. Non-clamping row resizes (such as sidebar drags with room to
    // spare) update the live ceiling ref without triggering React re-renders.
    const measure = (entries?: readonly ResizeObserverEntry[]) => {
      const nextMax = getPreviewPanelMaxWidth(
        window.innerWidth,
        readEntryInlineWidth(entries, row),
      );
      latestMaxWidthRef.current = nextMax;
      const currentWidth = widthRef.current;
      const committedMax = committedMaxWidthRef.current;
      if (nextMax < currentWidth || (nextMax > committedMax && currentWidth >= committedMax)) {
        committedMaxWidthRef.current = nextMax;
        setMaxWidth(nextMax);
      }
    };
    measure();
    let frame = 0;
    const onResize = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    window.addEventListener("resize", onResize);
    const stopObserving = row ? observeResize(row, (entries) => measure(entries)) : undefined;
    return () => {
      window.removeEventListener("resize", onResize);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      stopObserving?.();
    };
  };
  return { width, handlers, observeRow };
}

function getPreviewPanelMaxWidth(viewportWidth: number, containerWidth?: number): number {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION);
  const containerCap =
    containerWidth === undefined ? Infinity : Math.floor(containerWidth) - SIBLING_COLUMN_MIN_WIDTH;
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap));
}
