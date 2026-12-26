import type { LegendListRef } from "@legendapp/list/react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import {
  measureTimelinePosition,
  readTimelinePosition,
  rememberTimelinePosition,
  type RememberedTimelinePosition,
} from "./timelineScrollAnchoring";
import { attachTimelineViewport, type TimelineViewport } from "./timelineViewport";
import { startTimelinePositionRestore } from "./useTimelinePositionRestore";

/**
 * Position memory for a LegendList timeline keyed per `identity`: opens at the end or the
 * row the reader left, remembers where they leave, and feeds useTimelineFollow the viewport.
 * MessagesTimeline keeps its own copy because its list outlives the thread it shows.
 */
export function useTimelineListPosition<Row extends { readonly id: string }>(input: {
  /** Shared with useTimelineFollow, which reads the same list. */
  readonly listRef: RefObject<LegendListRef | null>;
  readonly identity: string;
  readonly rows: ReadonlyArray<Row>;
  readonly liveFollowEnabled: boolean;
  readonly onIsAtEndChange: (isAtEnd: boolean) => void;
  readonly onViewportAttach?: (viewport: TimelineViewport) => (() => void) | undefined;
}) {
  const { listRef, identity, rows, liveFollowEnabled, onIsAtEndChange, onViewportAttach } = input;
  const [rememberedPosition] = useState(() => readTimelinePosition(identity));
  // At the end, initialScrollAtEnd lands the list; a reading position needs the restore below.
  const [positioned, setPositioned] = useState(rememberedPosition?.atEnd !== false);
  const viewportRef = useRef<TimelineViewport | null>(null);
  const lastRememberedRef = useRef<{
    readonly data: unknown;
    readonly position: RememberedTimelinePosition;
  } | null>(null);

  const restoreReady = !positioned && rows.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the remembered reading position before paint, after LegendList laid out its first rows
  useLayoutEffect(() => {
    const list = listRef.current;
    const viewport = viewportRef.current;
    if (!restoreReady || !list || !viewport) return;
    return startTimelinePositionRestore({
      list,
      viewport,
      listIdentityKey: identity,
      listOpenedOn: identity,
      rememberedPosition,
      citationPending: false,
      releaseForFind: false,
      onPositioned: () => setPositioned(true),
    });
  }, [identity, listRef, rememberedPosition, restoreReady]);

  const rememberPosition = (followingEnd: boolean) => {
    const list = listRef.current;
    const state = list?.getState();
    if (!positioned || !list || state?.data !== rows) return undefined;
    const isAtEnd = resolveTimelineIsAtEnd(state);
    const position = measureTimelinePosition(list, state, isAtEnd);
    if (position) {
      lastRememberedRef.current = { data: rows, position };
      rememberTimelinePosition(identity, position, followingEnd);
    }
    return isAtEnd;
  };

  const onScroll = useStableCallback(() => {
    const isAtEnd = rememberPosition(liveFollowEnabled);
    if (isAtEnd !== undefined) onIsAtEndChange(isAtEnd);
  });

  const capturePositionOnUnmount = useStableCallback(() => {
    const element = listRef.current?.getScrollableNode();
    if (!element || element.clientHeight <= 0) return;
    const domAtEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
    rememberPosition(liveFollowEnabled && domAtEnd);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- snapshots the live scroll position before unmounting so returning restores it
  useLayoutEffect(() => () => capturePositionOnUnmount(), [capturePositionOnUnmount]);

  // A follow release without a scroll after it would leave the position remembered as following.
  const rememberReleasedPosition = useStableCallback(() => {
    const last = lastRememberedRef.current;
    if (last && listRef.current?.getState().data === last.data) {
      rememberTimelinePosition(identity, last.position, false);
    }
  });

  /** Ref callback for the LegendList; stable, so the viewport attaches once per mount. */
  const setList = useStableCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const scrollNode = list?.getScrollableNode() ?? null;
    const viewport = scrollNode ? attachTimelineViewport(scrollNode) : null;
    viewportRef.current = viewport;
    const detachViewport = viewport ? onViewportAttach?.(viewport) : undefined;
    const stopRememberingRelease = viewport?.onFollowReleased(rememberReleasedPosition);
    // Content that grows without a scroll event (a reply streaming in) still moves the end.
    const stopListeningToContentSize = list?.getState().listen("totalSize", () => onScroll());
    return () => {
      stopListeningToContentSize?.();
      stopRememberingRelease?.();
      detachViewport?.();
      viewport?.dispose();
      if (viewportRef.current === viewport) viewportRef.current = null;
      listRef.current = null;
    };
  });

  /** Marks a UI action that moves the list (jump to a message) as the reader's navigation. */
  const navigate = () => viewportRef.current?.navigate({ releasesFollow: true });

  return {
    setList,
    onScroll,
    navigate,
    /** False while a remembered reading position is still being restored. */
    positioned,
    initialScrollAtEnd: rememberedPosition?.atEnd !== false,
    /** The restore owns the viewport until it lands; LegendList must not pin the end meanwhile. */
    restoringReadingPosition: !positioned,
  };
}
