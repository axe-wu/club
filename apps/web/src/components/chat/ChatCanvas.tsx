import { useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { useStore } from "zustand";
import { ChatCanvasContext, ChatCanvasTimelineRegistrationContext } from "./ChatCanvasContext";
import type { ChatCanvasPreview } from "./chatCanvasLayout";
import {
  resolveChatCanvasModel,
  selectCanvasMeasurements,
  type ChatCanvasStore,
} from "./canvasStore";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { observeResize } from "../../lib/observeResize";
import type { ScopedThreadRef } from "@t3tools/contracts";

function panelWidthTransitions(element: HTMLElement) {
  const panels = element
    .closest("[data-panel-animations]")
    ?.querySelectorAll('[data-slot="sidebar-gap"], [data-preview-panel-mode="inline"]');
  return Array.from(panels ?? []).flatMap((panel) =>
    panel
      .getAnimations()
      .filter(
        (animation): animation is CSSTransition =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === "width" &&
          animation.playState === "running",
      ),
  );
}

// Sample only the layout panels; seeking unrelated transitions can change their lifecycle.
function measureTransitionWidths(element: HTMLElement, transitions: CSSTransition[]) {
  if (transitions.length === 0) return null;
  const times = transitions.map((animation) => animation.currentTime);
  // Opposite panel transitions can reach their widest points at different times.
  for (const animation of transitions) {
    const end = Number(animation.effect?.getComputedTiming().endTime ?? 0);
    animation.currentTime = 0;
    const startWidth = element.clientWidth;
    animation.currentTime = end;
    if (startWidth < element.clientWidth) animation.currentTime = 0;
  }
  const narrowestWidth = element.clientWidth;
  transitions.forEach((animation, index) => {
    animation.currentTime = times[index] ?? null;
  });
  return { transitions, narrowestWidth };
}

type ResolvedChatCanvasModel = ReturnType<typeof resolveChatCanvasModel>;

interface ChatCanvasRenderSnapshot {
  readonly hasPreview: boolean;
  readonly previewKey: string | null;
  readonly timelineGutter: number;
  readonly model: ResolvedChatCanvasModel;
}

function sameDetailsCardRect(
  a: ResolvedChatCanvasModel["preferredDetailsCard"],
  b: ResolvedChatCanvasModel["preferredDetailsCard"],
  compareX: boolean,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    (!compareX || a.x === b.x) &&
    a.right === b.right &&
    a.width === b.width &&
    a.y === b.y &&
    a.height === b.height
  );
}

function sameMiniPlayerFrame(
  a: ResolvedChatCanvasModel["layout"]["frame"],
  b: ResolvedChatCanvasModel["layout"]["frame"],
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sameChatCanvasRenderSnapshot(
  prev: ChatCanvasRenderSnapshot,
  next: ChatCanvasRenderSnapshot,
): boolean {
  if (
    prev.hasPreview !== next.hasPreview ||
    prev.previewKey !== next.previewKey ||
    prev.timelineGutter !== next.timelineGutter ||
    prev.model.container.height !== next.model.container.height ||
    prev.model.lane.padding !== next.model.lane.padding ||
    prev.model.lane.minChatWidth !== next.model.lane.minChatWidth ||
    prev.model.detailsCardTopInset !== next.model.detailsCardTopInset ||
    prev.model.layout.overlapsChat !== next.model.layout.overlapsChat ||
    prev.model.layout.overlapsDetailsCard !== next.model.layout.overlapsDetailsCard ||
    prev.model.layout.chat.insetStart !== next.model.layout.chat.insetStart ||
    prev.model.layout.chat.insetEnd !== next.model.layout.chat.insetEnd ||
    !sameDetailsCardRect(
      prev.model.preferredDetailsCard,
      next.model.preferredDetailsCard,
      next.hasPreview,
    ) ||
    !sameDetailsCardRect(
      prev.model.detailsCardPlacement,
      next.model.detailsCardPlacement,
      next.hasPreview,
    )
  ) {
    return false;
  }
  if (!next.hasPreview) return true;
  return (
    prev.model.container.width === next.model.container.width &&
    prev.model.layout.chat.left === next.model.layout.chat.left &&
    prev.model.layout.chat.width === next.model.layout.chat.width &&
    sameMiniPlayerFrame(prev.model.layout.frame, next.model.layout.frame)
  );
}

export function ChatCanvas({
  store,
  threadRef,
  preview,
  composerOverlayElement,
  detailsCardTopInset = 0,
  rightPanelOpen,
  children,
  ...props
}: Omit<ComponentProps<"div">, "className" | "style" | "ref"> & {
  store: ChatCanvasStore;
  /** Beside the canvas, so it decides which remembered width the first layout uses. */
  rightPanelOpen: boolean;
  /** The thread whose details card sits on the canvas; other threads' measurements are stale. */
  threadRef: ScopedThreadRef | null;
  /** The thread's mini player while it renders on this canvas. */
  preview: ChatCanvasPreview | null;
  composerOverlayElement: HTMLElement | null;
  detailsCardTopInset?: number;
}) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const widthProbeRef = useRef<HTMLDivElement | null>(null);
  const [timelineElement, registerTimeline] = useState<HTMLElement | null>(null);
  const detailsCardInlineOpen = useRightPanelStore((state) =>
    threadRef === null
      ? false
      : selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const cachedSnapshotRef = useRef<ChatCanvasRenderSnapshot | null>(null);
  // Keep canvas width changes from rerendering ChatCanvas when no consumer-visible
  // layout output changed (e.g. sidebar/right-panel drag with no active mini player).
  const snapshot = useStore(store, (state) => {
    const measurements = selectCanvasMeasurements(state, rightPanelOpen);
    const model = resolveChatCanvasModel({
      measurements,
      detailsCardMeasurement: state.detailsCardMeasurement,
      threadRef,
      preview,
      detailsCardInlineOpen,
    });
    const next: ChatCanvasRenderSnapshot = {
      hasPreview: preview !== null,
      previewKey: preview?.key ?? null,
      timelineGutter: measurements.timelineGutter,
      model,
    };
    const prev = cachedSnapshotRef.current;
    if (prev !== null && sameChatCanvasRenderSnapshot(prev, next)) {
      return prev;
    }
    cachedSnapshotRef.current = next;
    return next;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes canvas, find bar and timeline resizes and writes the measurements to the canvas store
  useLayoutEffect(() => {
    const element = elementRef.current;
    const probe = widthProbeRef.current;
    if (!element || !probe) return;
    const findBar =
      detailsCardTopInset > 0 ? element.querySelector<HTMLElement>("[data-thread-find-bar]") : null;
    const panelContainer = element.closest<HTMLElement>("[data-panel-animations]");
    let disposed = false;
    // Seeking forces layout, so it runs once when a transition starts, not every frame.
    let transitionWidths: ReturnType<typeof measureTransitionWidths> = null;
    let probeMetrics: {
      padding: number;
      maxChatWidth: number;
      minChatWidth: number;
    } | null = null;
    let cachedComposerHeight = 0;
    let cachedTimelineGutter = 0;
    const readProbeMetrics = () => {
      const styles = getComputedStyle(probe);
      probeMetrics = {
        padding: Number.parseFloat(styles.paddingLeft),
        maxChatWidth: Number.parseFloat(styles.width),
        minChatWidth: Number.parseFloat(styles.minWidth),
      };
      return probeMetrics;
    };
    const measure = (entries?: readonly ResizeObserverEntry[]) => {
      const initial = entries === undefined;
      let elementEntry: ResizeObserverEntry | undefined;
      let probeResized = initial;
      let composerResized = initial;
      let timelineResized = initial;
      if (entries) {
        for (const entry of entries) {
          if (entry.target === element) elementEntry = entry;
          else if (entry.target === probe) probeResized = true;
          else if (entry.target === composerOverlayElement) composerResized = true;
          else if (entry.target === timelineElement) timelineResized = true;
        }
      }
      const width = elementEntry ? Math.round(elementEntry.contentRect.width) : element.clientWidth;
      const height = elementEntry
        ? Math.round(elementEntry.contentRect.height)
        : element.clientHeight;
      const isResizeDragging = document.documentElement.dataset.resizeDragging === "true";
      const transitions =
        isResizeDragging || panelContainer?.dataset.panelAnimations !== "true"
          ? []
          : panelWidthTransitions(element);
      if (
        transitions.length !== (transitionWidths?.transitions.length ?? 0) ||
        transitions.some((animation, index) => animation !== transitionWidths?.transitions[index])
      ) {
        const settling = measureTransitionWidths(element, transitions);
        if (settling && transitionWidths) {
          settling.narrowestWidth = Math.min(
            settling.narrowestWidth,
            transitionWidths.narrowestWidth,
          );
        }
        transitionWidths = settling;
        // The last resize can arrive while the transitions still count as running.
        if (settling) {
          void Promise.allSettled(settling.transitions.map((animation) => animation.finished)).then(
            () => {
              if (disposed || transitionWidths !== settling) return;
              measure();
            },
          );
        }
      }
      const metrics = probeResized || probeMetrics === null ? readProbeMetrics() : probeMetrics;
      if (composerResized) {
        cachedComposerHeight = composerOverlayElement?.getBoundingClientRect().height ?? 0;
      }
      if (timelineResized) {
        cachedTimelineGutter = timelineElement
          ? (timelineElement.offsetWidth - timelineElement.clientWidth) / 2
          : 0;
      }
      let findBarEdges: { left: number; right: number; bottom: number } | null = null;
      if (detailsCardTopInset > 0) {
        if (findBar) {
          const canvasBounds = element.getBoundingClientRect();
          const findBarBounds = findBar.getBoundingClientRect();
          findBarEdges = {
            left: findBarBounds.left - canvasBounds.left,
            right: findBarBounds.right - canvasBounds.left,
            bottom: findBarBounds.bottom - canvasBounds.top,
          };
        } else {
          findBarEdges = { left: 0, right: 0, bottom: 0 };
        }
      }
      store.getState().setMeasurements(
        {
          findBar: findBarEdges,
          width,
          narrowestWidth: transitionWidths?.narrowestWidth ?? width,
          height,
          padding: metrics.padding,
          maxChatWidth: metrics.maxChatWidth,
          minChatWidth: metrics.minChatWidth,
          composerHeight: cachedComposerHeight,
          timelineGutter: cachedTimelineGutter,
        },
        rightPanelOpen,
      );
    };
    measure();
    const observed: Element[] = [element, probe];
    if (findBar) observed.push(findBar);
    if (composerOverlayElement) observed.push(composerOverlayElement);
    if (timelineElement) observed.push(timelineElement);
    const stopObserving = observeResize(observed, (entries) => measure(entries));
    const smBreakpoint =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(min-width: 640px)")
        : null;
    const onBreakpointChange = () => {
      probeMetrics = null;
      measure();
    };
    smBreakpoint?.addEventListener("change", onBreakpointChange);
    return () => {
      disposed = true;
      smBreakpoint?.removeEventListener("change", onBreakpointChange);
      stopObserving();
    };
  }, [store, composerOverlayElement, timelineElement, detailsCardTopInset, rightPanelOpen]);
  const { model, timelineGutter } = snapshot;
  const context = {
    container: model.container,
    lane: model.lane,
    layout: model.layout,
    previewKey: preview?.key ?? null,
    registerTimeline,
    measureDetailsCard: store.getState().measureDetailsCard,
    detailsCardTopInset: model.detailsCardTopInset,
    preferredDetailsCard: model.preferredDetailsCard,
    detailsCardPlacement: model.detailsCardPlacement,
  };
  const { layout } = context;
  return (
    <ChatCanvasTimelineRegistrationContext value={registerTimeline}>
      <ChatCanvasContext value={context}>
        <div
          {...props}
          ref={elementRef}
          data-chat-canvas
          data-preview-overlaps-chat={layout.overlapsChat || undefined}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
          style={
            {
              "--chat-timeline-gutter": `${timelineGutter}px`,
              "--chat-lane-inset-start": `${layout.chat.insetStart}px`,
              "--chat-lane-inset-end": `${layout.chat.insetEnd}px`,
            } as CSSProperties
          }
        >
          <div
            ref={widthProbeRef}
            aria-hidden
            className="pointer-events-none invisible absolute h-0 w-(--chat-content-max-width) min-w-[40rem] box-content ps-3 sm:ps-12 [.club-shell_&]:sm:ps-(--club-composer-inline-inset)"
          />
          {children}
        </div>
      </ChatCanvasContext>
    </ChatCanvasTimelineRegistrationContext>
  );
}
