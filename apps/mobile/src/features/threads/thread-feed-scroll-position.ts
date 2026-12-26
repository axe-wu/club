export interface ThreadWorkGroupScrollPosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
}

export function resolveThreadWorkGroupInitialScroll(
  rows: ReadonlyArray<{ readonly id: string }>,
  position: ThreadWorkGroupScrollPosition | undefined,
) {
  const index = position ? rows.findIndex((row) => row.id === position.rowId) : -1;
  return index >= 0 && position ? { index, viewOffset: -position.offsetWithinRow } : undefined;
}

export function shouldFollowThreadFeedSubmission(input: {
  readonly contentPresentationKind: string;
  readonly queued: boolean;
  readonly deliveryDeferred: boolean;
}): boolean {
  return input.contentPresentationKind === "ready" && !input.queued && !input.deliveryDeferred;
}
