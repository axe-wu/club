/**
 * Threshold (in viewport multiples) for LegendList's `onStartReachedThreshold`,
 * aligning iOS and Android chat feeds so earlier history prefetches before hitting y=0.
 */
export const CLUB_HISTORY_START_REACHED_THRESHOLD = 1.5;

const MIN_TOP_SCROLL_TRIGGER_PX = 160;
const TOP_EDGE_EPSILON_PX = 4;
const TOP_SCROLL_REARM_HYSTERESIS_PX = 48;

function computeTopHistoryScrollThresholdPx(viewportHeight: number, topInset?: number): number {
  return Math.max(
    MIN_TOP_SCROLL_TRIGGER_PX,
    (topInset ?? 0) + (viewportHeight > 0 ? viewportHeight * 0.75 : MIN_TOP_SCROLL_TRIGGER_PX),
  );
}

/**
 * Computes whether a scroll event near the top of a forward-ordered chat list should trigger
 * loading earlier history. Covers Android's non-negative y=0 scroll clamping and edge-gate
 * states where pulling/scrolling near the top may not re-arm `onStartReached`.
 */
export function shouldTriggerTopHistoryLoad(input: {
  readonly enabled: boolean;
  readonly settling: boolean;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly isFollowingEnd: boolean;
  readonly offsetY: number;
  readonly previousOffsetY: number | null;
  readonly viewportHeight: number;
  readonly topInset?: number;
  readonly currentAnchorKey: string | number | null;
  readonly lastAttemptedAnchorKey: string | number | null;
}): boolean {
  if (
    !input.enabled ||
    input.settling ||
    !input.hasMore ||
    input.loading ||
    input.hasError ||
    input.isFollowingEnd
  ) {
    return false;
  }
  if (input.currentAnchorKey !== null && input.lastAttemptedAnchorKey === input.currentAnchorKey) {
    return false;
  }
  const thresholdPx = computeTopHistoryScrollThresholdPx(input.viewportHeight, input.topInset);
  if (input.offsetY > thresholdPx) {
    return false;
  }
  if (input.previousOffsetY === null) {
    return input.offsetY <= TOP_EDGE_EPSILON_PX;
  }
  return input.offsetY < input.previousOffsetY || input.offsetY <= TOP_EDGE_EPSILON_PX;
}

/**
 * Returns true once the user scrolls far enough away from the top trigger zone to re-arm
 * automatic history loading on a subsequent upward scroll back to the top.
 */
export function shouldRearmTopHistoryAutoLoad(input: {
  readonly offsetY: number;
  readonly viewportHeight: number;
  readonly topInset?: number;
  readonly lastAttemptedAnchorKey: string | number | null;
}): boolean {
  if (input.lastAttemptedAnchorKey === null) {
    return false;
  }
  const thresholdPx = computeTopHistoryScrollThresholdPx(input.viewportHeight, input.topInset);
  return input.offsetY > thresholdPx + TOP_SCROLL_REARM_HYSTERESIS_PX;
}

/**
 * Resolves the next auto-load deduplication anchor after a history page request settles.
 * Clears the guard if the request failed or the oldest anchor advanced; keeps the attempted
 * anchor guarded when a successful page did not advance the anchor (e.g., empty or filtered page)
 * so resting at y=0 does not tight-loop while manual fallback or scroll-away re-arm remains available.
 */
export function resolveAutoLoadAnchorAfterCompletion<TAnchor extends string | number>(input: {
  readonly succeeded: boolean;
  readonly attemptedAnchorKey: TAnchor | null;
  readonly currentAnchorKey: TAnchor | null;
}): TAnchor | null {
  if (!input.succeeded || input.attemptedAnchorKey === null) {
    return null;
  }
  if (input.currentAnchorKey !== input.attemptedAnchorKey) {
    return null;
  }
  return input.attemptedAnchorKey;
}
