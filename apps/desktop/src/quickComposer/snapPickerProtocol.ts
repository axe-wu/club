export interface SnapRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SnapWindowInfo {
  readonly windowId: number;
  readonly pid: number;
  readonly ownerName: string;
  readonly title: string;
  readonly appPath: string;
  readonly bounds: SnapRect;
}

export interface RawSnapElement {
  readonly bounds: SnapRect;
  readonly role: string;
  readonly label: string;
}

export interface SnapCandidate {
  readonly bounds: SnapRect;
  readonly appName: string;
  readonly appPath: string;
  readonly appIconDataUrl?: string;
  readonly label: string;
  readonly role: string;
  readonly windowId?: number;
  readonly elementWindowId?: number;
  readonly pid?: number;
}

export interface SnapOverlayStrings {
  readonly hintHover: string;
  readonly hintWheel: string;
  readonly hintDrag: string;
  readonly hintCancel: string;
  readonly openSystemSettings?: string;
  readonly axHintWindowOnly: string;
  readonly customRegionLabel: string;
}

export interface SnapOverlaySnapshot {
  readonly displayBounds: SnapRect;
  readonly overlayBounds: SnapRect;
  readonly recheckClick?: boolean;
  readonly initialCursor?: { readonly x: number; readonly y: number };
  readonly dark: boolean;
  readonly strings: SnapOverlayStrings;
}

export interface SnapOverlayHoverUpdate {
  readonly candidates: ReadonlyArray<SnapCandidate>;
  readonly axTrusted: boolean;
  readonly accessibilityUnavailable?: boolean;
  readonly overlayBounds?: SnapRect;
}

export interface SnapOverlayExternalHoverUpdate extends SnapOverlayHoverUpdate {
  readonly screenX: number;
  readonly screenY: number;
  readonly paused: boolean;
  readonly overlayBounds: SnapRect;
}

export interface SnapOverlaySelection {
  readonly bounds: SnapRect;
  readonly appName: string;
  readonly label: string;
  readonly windowId?: number;
  readonly elementWindowId?: number;
}

export interface SnapOverlayPreloadBridge {
  readonly getInit: () => Promise<SnapOverlaySnapshot>;
  readonly probePoint: (screenX: number, screenY: number) => Promise<SnapOverlayHoverUpdate>;
  readonly onHover?: (listener: (update: SnapOverlayExternalHoverUpdate) => void) => () => void;
  readonly onBoundsChange?: (listener: (overlayBounds: SnapRect) => void) => () => void;
  readonly confirmSelection: (selection: SnapOverlaySelection) => void;
  readonly cancel: (action?: "open-accessibility") => void;
}

const MIN_ELEMENT_SIDE_PX = 8;
const NEAR_DUPLICATE_TOLERANCE_PX = 3;
const MAX_HIERARCHY_LEVELS = 8;

export function rectContainsPoint(rect: SnapRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

export function intersectRect(a: SnapRect, b: SnapRect): SnapRect | null {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const width = Math.round(right - left);
  const height = Math.round(bottom - top);
  if (width <= 0 || height <= 0) return null;
  return { x: Math.round(left), y: Math.round(top), width, height };
}

function rectsNearEqual(a: SnapRect, b: SnapRect): boolean {
  return (
    Math.abs(a.x - b.x) <= NEAR_DUPLICATE_TOLERANCE_PX &&
    Math.abs(a.y - b.y) <= NEAR_DUPLICATE_TOLERANCE_PX &&
    Math.abs(a.width - b.width) <= NEAR_DUPLICATE_TOLERANCE_PX &&
    Math.abs(a.height - b.height) <= NEAR_DUPLICATE_TOLERANCE_PX
  );
}

function cleanLabel(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 72);
}

/**
 * Normalizes a raw ancestor chain (leaf -> ancestors) plus the containing window fallback
 * into a deduplicated, display-clamped hierarchy ordered from finest (index 0) to largest (window).
 */
export function buildSnapHierarchy(input: {
  readonly elements: ReadonlyArray<RawSnapElement>;
  readonly window: SnapWindowInfo;
  readonly displayBounds: SnapRect;
  readonly appIconDataUrl?: string;
}): ReadonlyArray<SnapCandidate> {
  const appName = cleanLabel(input.window.ownerName) || "App";
  const windowLabel = cleanLabel(input.window.title);
  const clippedWindowBounds =
    intersectRect(input.window.bounds, input.displayBounds) ?? input.window.bounds;

  const candidates: SnapCandidate[] = [];

  for (const element of input.elements) {
    if (candidates.length >= MAX_HIERARCHY_LEVELS - 1) break;
    const clipped = intersectRect(element.bounds, clippedWindowBounds);
    if (!clipped) continue;
    if (clipped.width < MIN_ELEMENT_SIDE_PX || clipped.height < MIN_ELEMENT_SIDE_PX) continue;

    const label = cleanLabel(element.label);
    const existingIndex = candidates.findIndex((item) => rectsNearEqual(item.bounds, clipped));
    if (existingIndex !== -1) {
      // Prefer a non-empty semantic label when two ancestor wrappers share identical bounds.
      if (!candidates[existingIndex]!.label && label) {
        candidates[existingIndex] = {
          ...candidates[existingIndex]!,
          label,
          role: element.role || candidates[existingIndex]!.role,
        };
      }
      continue;
    }

    candidates.push({
      bounds: clipped,
      appName,
      appPath: input.window.appPath,
      ...(input.appIconDataUrl ? { appIconDataUrl: input.appIconDataUrl } : {}),
      label,
      role: element.role || "element",
      elementWindowId: input.window.windowId,
      pid: input.window.pid,
    });
  }

  // Sort from smallest area (finest control) to largest area (outer container).
  candidates.sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height);

  // Always include the L0 whole window at the top of the hierarchy unless already matched.
  if (
    clippedWindowBounds.width >= MIN_ELEMENT_SIDE_PX &&
    clippedWindowBounds.height >= MIN_ELEMENT_SIDE_PX
  ) {
    const existingWindowIndex = candidates.findIndex((item) =>
      rectsNearEqual(item.bounds, clippedWindowBounds),
    );
    const windowCandidate: SnapCandidate = {
      bounds: clippedWindowBounds,
      appName,
      appPath: input.window.appPath,
      ...(input.appIconDataUrl ? { appIconDataUrl: input.appIconDataUrl } : {}),
      label: windowLabel,
      role: "window",
      windowId: input.window.windowId,
      pid: input.window.pid,
    };
    if (existingWindowIndex !== -1) {
      candidates[existingWindowIndex] = {
        ...windowCandidate,
        label: windowLabel || candidates[existingWindowIndex]!.label,
      };
    } else {
      candidates.push(windowCandidate);
    }
  }

  return candidates;
}

export function sanitizeSnapFileName(appName: string, label: string): string {
  const parts = [appName, label]
    .map((part) =>
      part
        .trim()
        .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
        .replace(/\s+/g, "-")
        .slice(0, 32),
    )
    .filter((part) => part.length > 0);
  const stem = parts.length > 0 ? parts.join("-") : "snap";
  return `${stem}.png`;
}
