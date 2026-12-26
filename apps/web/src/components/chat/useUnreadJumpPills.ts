import { useEffect, useEffectEvent, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import {
  computeUnreadJumpPills,
  markVisibleUnreadTargetsSeen,
  resolveVirtualizedTargetPositions,
  unreadJumpPillsEqual,
  type UnreadJumpPillModel,
  type UnreadJumpTarget,
  type UnreadJumpViewportPosition,
} from "@t3tools/client-runtime/unread-jump";

const EMPTY_PILLS: ReadonlyArray<UnreadJumpPillModel> = [];

export interface UnreadJumpMeasuredDom {
  readonly mountedPositions: ReadonlyMap<string, UnreadJumpViewportPosition>;
  readonly mountedOrderRange: { readonly minOrder: number; readonly maxOrder: number } | null;
}

/**
 * Tracks off-screen unread important targets (pending approvals / unread @ mentions) inside a
 * virtualized timeline viewport. Detaches scroll/resize listeners once all targets are seen and
 * bails out of state updates when scroll changes do not alter the rendered pills.
 */
export function useUnreadJumpPills(input: {
  readonly scopeKey: string;
  readonly viewport: HTMLElement | null;
  readonly targets: ReadonlyArray<UnreadJumpTarget>;
  readonly measureDom: (viewport: HTMLElement) => UnreadJumpMeasuredDom;
  readonly onJump: (targetId: string) => void;
}): {
  readonly pills: ReadonlyArray<UnreadJumpPillModel>;
  readonly jumpTo: (pill: UnreadJumpPillModel) => void;
} {
  const { scopeKey, viewport, targets, measureDom, onJump } = input;
  const [seenState, setSeenState] = useState<{
    readonly scopeKey: string;
    readonly ids: ReadonlySet<string>;
  }>(() => ({ scopeKey, ids: new Set() }));
  const [pillsState, setPillsState] = useState<{
    readonly scopeKey: string;
    readonly pills: ReadonlyArray<UnreadJumpPillModel>;
  }>(() => ({ scopeKey, pills: EMPTY_PILLS }));

  const seenIds = seenState.scopeKey === scopeKey ? seenState.ids : new Set<string>();
  const remaining = targets.filter((t) => !seenIds.has(t.id));
  const hasRemaining = remaining.length > 0;
  const targetSignature = remaining.map((t) => `${t.id}:${t.order}`).join("|");

  const recompute = useEffectEvent((markVisible: boolean) => {
    if (!viewport || remaining.length === 0) return;
    const { mountedPositions, mountedOrderRange } = measureDom(viewport);
    const positions = resolveVirtualizedTargetPositions(
      remaining,
      mountedPositions,
      mountedOrderRange,
    );
    const nextSeen = markVisible
      ? markVisibleUnreadTargetsSeen(remaining, seenIds, positions)
      : seenIds;
    if (nextSeen !== seenIds) setSeenState({ scopeKey, ids: nextSeen });
    const nextPills = computeUnreadJumpPills(remaining, nextSeen, positions);
    if (pillsState.scopeKey !== scopeKey || !unreadJumpPillsEqual(pillsState.pills, nextPills)) {
      setPillsState({ scopeKey, pills: nextPills });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 仅在存在未读重要目标时订阅视口滚动与尺寸变化，全部看过后自动卸载监听。
  useEffect(() => {
    if (!viewport || !hasRemaining) return;
    let settleTimer: number | null = null;
    let rafId: number | null = null;
    const schedule = (markVisibleAfterSettle: boolean) => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        recompute(false);
      });
      if (markVisibleAfterSettle) {
        if (settleTimer !== null) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          recompute(true);
        }, 260);
      }
    };
    const onScroll = () => schedule(true);
    schedule(true);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    const stopObserve = observeResize(viewport, () => schedule(false));
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      stopObserve();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- scopeKey and targetSignature re-trigger measurement when room or remaining targets change.
  }, [viewport, scopeKey, hasRemaining, targetSignature]);

  const pills =
    viewport && hasRemaining && pillsState.scopeKey === scopeKey ? pillsState.pills : EMPTY_PILLS;
  const jumpTo = (pill: UnreadJumpPillModel) => {
    if (!seenIds.has(pill.nextId)) {
      const next = new Set(seenIds);
      next.add(pill.nextId);
      setSeenState({ scopeKey, ids: next });
    }
    onJump(pill.nextId);
  };

  return { pills, jumpTo };
}
