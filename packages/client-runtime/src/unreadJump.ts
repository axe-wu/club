export type UnreadJumpKind = "approval" | "mention";

export type UnreadJumpDirection = "up" | "down";

export type UnreadJumpViewportPosition = "above" | "visible" | "below";

export interface UnreadJumpVerticalBounds {
  readonly top: number;
  readonly bottom: number;
}

export interface UnreadJumpTarget {
  readonly id: string;
  readonly kind: UnreadJumpKind;
  readonly order: number;
}

export interface UnreadJumpPillModel {
  readonly kind: UnreadJumpKind;
  readonly count: number;
  readonly nextId: string;
  readonly direction: UnreadJumpDirection;
}

const KIND_ORDER: readonly UnreadJumpKind[] = ["approval", "mention"];

/**
 * Computes independent parallel jump pills (approval first, then mention) for unread targets that
 * are currently scrolled outside the viewport. Each kind jumps oldest-unread first.
 */
export function computeUnreadJumpPills(
  targets: ReadonlyArray<UnreadJumpTarget>,
  seenIds: ReadonlySet<string>,
  positions: ReadonlyMap<string, UnreadJumpViewportPosition>,
): ReadonlyArray<UnreadJumpPillModel> {
  const pills: UnreadJumpPillModel[] = [];
  for (const kind of KIND_ORDER) {
    const offscreen = targets
      .filter((target) => {
        if (target.kind !== kind || seenIds.has(target.id)) return false;
        const pos = positions.get(target.id);
        return pos === "above" || pos === "below";
      })
      .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    const first = offscreen[0];
    if (!first) continue;
    pills.push({
      kind,
      count: offscreen.length,
      nextId: first.id,
      direction: positions.get(first.id) === "below" ? "down" : "up",
    });
  }
  return pills;
}

/** Returns a new Set with every currently visible unread target marked seen (or the same reference). */
export function markVisibleUnreadTargetsSeen(
  targets: ReadonlyArray<UnreadJumpTarget>,
  seenIds: ReadonlySet<string>,
  positions: ReadonlyMap<string, UnreadJumpViewportPosition>,
): ReadonlySet<string> {
  let next: Set<string> | null = null;
  for (const target of targets) {
    if (seenIds.has(target.id) || positions.get(target.id) !== "visible") continue;
    if (next === null) next = new Set(seenIds);
    next.add(target.id);
  }
  return next ?? seenIds;
}

export function measureRectViewportPosition(
  viewportRect: UnreadJumpVerticalBounds,
  elementRect: UnreadJumpVerticalBounds,
  tolerancePx = 8,
): UnreadJumpViewportPosition {
  if (elementRect.bottom <= viewportRect.top + tolerancePx) return "above";
  if (elementRect.top >= viewportRect.bottom - tolerancePx) return "below";
  return "visible";
}

export function resolveVirtualizedTargetPositions(
  targets: ReadonlyArray<UnreadJumpTarget>,
  mountedPositions: ReadonlyMap<string, UnreadJumpViewportPosition>,
  mountedOrderRange: { readonly minOrder: number; readonly maxOrder: number } | null,
): Map<string, UnreadJumpViewportPosition> {
  const result = new Map<string, UnreadJumpViewportPosition>();
  for (const target of targets) {
    const measured = mountedPositions.get(target.id);
    if (measured !== undefined) {
      result.set(target.id, measured);
      continue;
    }
    if (mountedOrderRange === null) continue;
    if (target.order < mountedOrderRange.minOrder) result.set(target.id, "above");
    else if (target.order > mountedOrderRange.maxOrder) result.set(target.id, "below");
  }
  return result;
}

/** Collects Hub room unread approval + @me jump targets (shared by desktop and mobile). */
export function collectHubRoomUnreadJumpTargets(input: {
  readonly pendingOwnerApprovals: ReadonlyArray<{ readonly requestSeq: number }>;
  readonly messages: ReadonlyArray<{
    readonly seq: number | null;
    readonly senderKind: string;
    readonly senderId: string;
    readonly mentions: ReadonlyArray<{ readonly actorKind: string; readonly actorId: string }>;
  }>;
  readonly currentUserId: string | null;
  readonly entryReadSeq: number | null;
}): UnreadJumpTarget[] {
  const targets: UnreadJumpTarget[] = [];
  const approvalSeqs = new Set<number>();
  for (const { requestSeq } of input.pendingOwnerApprovals) {
    if (approvalSeqs.has(requestSeq)) continue;
    approvalSeqs.add(requestSeq);
    targets.push({ id: `approval:${requestSeq}`, kind: "approval", order: requestSeq });
  }
  if (input.currentUserId !== null && input.entryReadSeq !== null) {
    for (const msg of input.messages) {
      if (msg.seq === null || msg.seq <= input.entryReadSeq) continue;
      if (msg.senderKind === "user" && msg.senderId === input.currentUserId) continue;
      if (msg.mentions.some((m) => m.actorKind === "user" && m.actorId === input.currentUserId)) {
        targets.push({ id: `mention:${msg.seq}`, kind: "mention", order: msg.seq });
      }
    }
  }
  return targets;
}

export const unreadJumpPillsEqual = (
  left: ReadonlyArray<UnreadJumpPillModel>,
  right: ReadonlyArray<UnreadJumpPillModel>,
): boolean =>
  left.length === right.length &&
  left.every(
    (a, i) =>
      a.kind === right[i]!.kind &&
      a.count === right[i]!.count &&
      a.nextId === right[i]!.nextId &&
      a.direction === right[i]!.direction,
  );

/**
 * Computes visible min/max order from a list's indexed slice (e.g. LegendList start..end over feedItems).
 * When the viewport rests entirely on unordered rows (streaming/pending), bounds by nearest committed order.
 */
export function resolveSliceOrderRange<T>(
  items: ReadonlyArray<T>,
  start: number,
  end: number,
  getOrder: (item: T) => number | null,
): { readonly minOrder: number; readonly maxOrder: number } | null {
  if (end < start || items.length === 0) return null;
  const lo = Math.max(0, start);
  const hi = Math.min(items.length - 1, end);
  let minOrder = Number.POSITIVE_INFINITY;
  let maxOrder = Number.NEGATIVE_INFINITY;
  for (let i = lo; i <= hi; i += 1) {
    const order = getOrder(items[i]!);
    if (order !== null) {
      if (order < minOrder) minOrder = order;
      if (order > maxOrder) maxOrder = order;
    }
  }
  if (Number.isFinite(minOrder) && Number.isFinite(maxOrder)) return { minOrder, maxOrder };
  let prevOrder: number | null = null;
  let nextOrder: number | null = null;
  for (let i = Math.min(lo - 1, items.length - 1); i >= 0 && prevOrder === null; i -= 1)
    prevOrder = getOrder(items[i]!);
  for (let i = Math.max(hi + 1, 0); i < items.length && nextOrder === null; i += 1)
    nextOrder = getOrder(items[i]!);
  if (prevOrder === null && nextOrder === null) return null;
  return {
    minOrder: prevOrder !== null ? prevOrder + 0.5 : Number.NEGATIVE_INFINITY,
    maxOrder: nextOrder !== null ? nextOrder - 0.5 : Number.POSITIVE_INFINITY,
  };
}

/** Resolves target positions from a contiguous visible order range (e.g. LegendList start..end). */
export function resolveOrderRangeTargetPositions(
  targets: ReadonlyArray<UnreadJumpTarget>,
  range: { readonly minOrder: number; readonly maxOrder: number } | null,
): Map<string, UnreadJumpViewportPosition> {
  const result = new Map<string, UnreadJumpViewportPosition>();
  if (range === null) return result;
  for (const { id, order } of targets) {
    result.set(id, order < range.minOrder ? "above" : order > range.maxOrder ? "below" : "visible");
  }
  return result;
}
