import { rectContainsPoint } from "./snapPickerProtocol.ts";
import type {
  SnapOverlayHoverUpdate,
  SnapCandidate,
  SnapOverlayPreloadBridge,
  SnapOverlaySnapshot,
  SnapRect,
} from "./snapPickerProtocol.ts";

const DRAG_THRESHOLD_PX = 8;
const SCROLL_UNLOCK_DISTANCE_PX = 12;
const BADGE_HEIGHT_PX = 32;
const BADGE_GAP_PX = 8;

export function mountQuickComposerSnapOverlayUi(
  doc: Document,
  bridge: SnapOverlayPreloadBridge,
): { readonly dispose: () => void } {
  const stage = doc.getElementById("snap-stage") as HTMLElement;
  const boxEl = doc.getElementById("snap-box") as HTMLElement;
  const badgeEl = doc.getElementById("snap-badge") as HTMLElement;
  const badgeIcon = doc.getElementById("snap-badge-icon") as HTMLImageElement;
  const badgeApp = doc.getElementById("snap-badge-app") as HTMLElement;
  const badgeLabel = doc.getElementById("snap-badge-label") as HTMLElement;
  const badgeDepth = doc.getElementById("snap-badge-depth") as HTMLElement;
  const hintEl = doc.getElementById("snap-hint") as HTMLElement;

  const settings = doc.getElementById("snap-settings") as HTMLButtonElement;
  const openSettings = () => {
    clickVersion++;
    bridge.cancel("open-accessibility");
  };
  settings.addEventListener("click", openSettings);

  let init: SnapOverlaySnapshot | null = null;
  let liveOverlayBounds: SnapRect | null = null;
  let hasLiveBoundsUpdate = false;
  let receivedExternalHover = false;
  let hoverVersion = 0;
  let candidates: ReadonlyArray<SnapCandidate> = [];
  let levelIndex = 0;
  let scrollAnchor: { readonly clientX: number; readonly clientY: number } | null = null;
  let lastClientPoint: { readonly clientX: number; readonly clientY: number } | null = null;
  let permission: Pick<SnapOverlayHoverUpdate, "axTrusted" | "accessibilityUnavailable"> = {
    axTrusted: true,
  };
  let clickVersion = 0;
  let probing = false;
  let pendingPoint: { readonly x: number; readonly y: number } | null = null;
  let disposed = false;

  let dragStartScreen: { readonly screenX: number; readonly screenY: number } | null = null;
  let dragRectScreen: SnapRect | null = null;
  let isDragging = false;

  const rectsEqual = (a: SnapRect | null, b: SnapRect | null): boolean =>
    a !== null &&
    b !== null &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height;

  const currentOverlayBounds = (): SnapRect | null =>
    liveOverlayBounds ?? init?.overlayBounds ?? null;

  const applyOverlayBounds = (next: SnapRect, options?: { readonly render?: boolean }): void => {
    hasLiveBoundsUpdate = true;
    const prev = currentOverlayBounds();
    liveOverlayBounds = next;
    if (rectsEqual(prev, next)) return;
    if (prev) {
      const dx = prev.x - next.x;
      const dy = prev.y - next.y;
      if (dx !== 0 || dy !== 0) {
        if (lastClientPoint) {
          lastClientPoint = {
            clientX: lastClientPoint.clientX + dx,
            clientY: lastClientPoint.clientY + dy,
          };
        }
        if (scrollAnchor) {
          scrollAnchor = {
            clientX: scrollAnchor.clientX + dx,
            clientY: scrollAnchor.clientY + dy,
          };
        }
      }
    }
    if (options?.render !== false && init) {
      renderHover();
    }
  };

  const activeCandidate = (): SnapCandidate | null =>
    candidates[Math.min(levelIndex, Math.max(0, candidates.length - 1))] ?? null;

  const updateHint = () => {
    if (!init) return;
    const { strings } = init;
    settings.hidden =
      !strings.openSystemSettings ||
      !(permission.accessibilityUnavailable ?? !permission.axTrusted);
    if (!permission.axTrusted) {
      hintEl.textContent = `${strings.axHintWindowOnly} · ${strings.hintDrag} · ${strings.hintCancel}`;
      return;
    }
    if (candidates.length > 1) {
      hintEl.textContent = `${strings.hintHover} · ${strings.hintWheel} · ${strings.hintCancel}`;
      return;
    }
    hintEl.textContent = `${strings.hintHover} · ${strings.hintDrag} · ${strings.hintCancel}`;
  };

  const renderRectAndBadge = (
    localRect: SnapRect | null,
    meta: {
      readonly appName: string;
      readonly label: string;
      readonly iconDataUrl?: string;
      readonly depthText?: string;
    } | null,
    dragging: boolean,
  ) => {
    if (!localRect || localRect.width <= 0 || localRect.height <= 0) {
      boxEl.dataset.visible = "false";
      boxEl.dataset.dragging = "false";
      badgeEl.dataset.visible = "false";
      return;
    }

    boxEl.dataset.visible = "true";
    boxEl.dataset.dragging = dragging ? "true" : "false";
    boxEl.style.transform = `translate3d(${localRect.x}px, ${localRect.y}px, 0)`;
    boxEl.style.width = `${localRect.width}px`;
    boxEl.style.height = `${localRect.height}px`;

    if (!meta) {
      badgeEl.dataset.visible = "false";
      return;
    }

    badgeApp.textContent = meta.appName;
    badgeLabel.textContent = meta.label;
    if (meta.iconDataUrl) {
      badgeIcon.src = meta.iconDataUrl;
      badgeIcon.dataset.visible = "true";
    } else {
      badgeIcon.removeAttribute("src");
      badgeIcon.dataset.visible = "false";
    }
    if (meta.depthText) {
      badgeDepth.textContent = meta.depthText;
      badgeDepth.dataset.visible = "true";
    } else {
      badgeDepth.dataset.visible = "false";
    }

    const origin = currentOverlayBounds() ?? init?.displayBounds;
    const viewportW = origin?.width ?? doc.documentElement.clientWidth;
    const viewportH = origin?.height ?? doc.documentElement.clientHeight;
    const preferredTop = localRect.y - BADGE_HEIGHT_PX - BADGE_GAP_PX;
    const badgeY =
      preferredTop >= 8
        ? preferredTop
        : localRect.y + localRect.height + BADGE_GAP_PX + BADGE_HEIGHT_PX <= viewportH - 8
          ? localRect.y + localRect.height + BADGE_GAP_PX
          : Math.max(8, localRect.y + 8);
    const badgeX = Math.max(8, Math.min(localRect.x, Math.max(8, viewportW - 260)));
    badgeEl.style.transform = `translate3d(${Math.round(badgeX)}px, ${Math.round(badgeY)}px, 0)`;
    badgeEl.dataset.visible = "true";
  };

  const renderHover = () => {
    if (!init) return;
    const origin = currentOverlayBounds();
    if (!origin) return;
    if (isDragging && dragRectScreen) {
      const localDragRect: SnapRect = {
        x: dragRectScreen.x - origin.x,
        y: dragRectScreen.y - origin.y,
        width: dragRectScreen.width,
        height: dragRectScreen.height,
      };
      renderRectAndBadge(
        localDragRect,
        {
          appName: `${dragRectScreen.width} × ${dragRectScreen.height}`,
          label: init.strings.customRegionLabel,
        },
        true,
      );
      return;
    }

    const candidate = activeCandidate();
    if (!candidate) {
      renderRectAndBadge(null, null, false);
      updateHint();
      return;
    }
    const localRect: SnapRect = {
      x: candidate.bounds.x - origin.x,
      y: candidate.bounds.y - origin.y,
      width: candidate.bounds.width,
      height: candidate.bounds.height,
    };
    renderRectAndBadge(
      localRect,
      {
        appName: candidate.appName,
        label: candidate.label,
        ...(candidate.appIconDataUrl ? { iconDataUrl: candidate.appIconDataUrl } : {}),
        ...(candidates.length > 1 ? { depthText: `${levelIndex + 1}/${candidates.length}` } : {}),
      },
      false,
    );
    updateHint();
  };

  const runProbeLoop = async () => {
    if (probing || disposed) return;
    probing = true;
    try {
      while (pendingPoint) {
        if (disposed || isDragging || receivedExternalHover) {
          pendingPoint = null;
          break;
        }
        const point = pendingPoint;
        pendingPoint = null;
        const versionAtDispatch = ++hoverVersion;
        const result = await bridge.probePoint(point.x, point.y).catch(() => null);
        if (disposed || !result) continue;
        if (result.overlayBounds) {
          applyOverlayBounds(result.overlayBounds, { render: false });
        }
        if (isDragging || receivedExternalHover || versionAtDispatch !== hoverVersion) continue;
        permission = result;
        candidates = result.candidates;
        // Clamp levelIndex to valid range while keeping finest-by-default on fresh hover.
        levelIndex = Math.min(levelIndex, Math.max(0, candidates.length - 1));
        if (candidates.length === 0) levelIndex = 0;
        renderHover();
      }
    } finally {
      probing = false;
      if (pendingPoint && !disposed && !isDragging && !receivedExternalHover) {
        void runProbeLoop();
      }
    }
  };

  const scheduleProbe = (clientX: number, clientY: number) => {
    const origin = currentOverlayBounds();
    if (!init || !origin || isDragging || receivedExternalHover) return;
    pendingPoint = {
      x: Math.round(origin.x + clientX),
      y: Math.round(origin.y + clientY),
    };
    void runProbeLoop();
  };

  const eventScreenPoint = (event: MouseEvent): { screenX: number; screenY: number } | null => {
    // Prefer event.screenX/screenY directly so drag endpoints stay exact even if mouse events
    // arrive before an async overlay onBoundsChange IPC update.
    if (event.screenX !== 0 || event.screenY !== 0) {
      return { screenX: event.screenX, screenY: event.screenY };
    }
    const win = doc.defaultView;
    if (event.isTrusted && win) {
      return {
        screenX: win.screenX + event.clientX,
        screenY: win.screenY + event.clientY,
      };
    }
    const origin = currentOverlayBounds();
    if (!origin) return null;
    return {
      screenX: origin.x + event.clientX,
      screenY: origin.y + event.clientY,
    };
  };

  const updateDragFromEvent = (event: MouseEvent): boolean => {
    if (!dragStartScreen) return false;
    const pt = eventScreenPoint(event);
    if (!pt) return false;
    const dx = pt.screenX - dragStartScreen.screenX;
    const dy = pt.screenY - dragStartScreen.screenY;
    if (!isDragging && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
      isDragging = true;
    }
    if (isDragging) {
      dragRectScreen = {
        x: Math.round(Math.min(dragStartScreen.screenX, pt.screenX)),
        y: Math.round(Math.min(dragStartScreen.screenY, pt.screenY)),
        width: Math.round(Math.abs(dx)),
        height: Math.round(Math.abs(dy)),
      };
      return true;
    }
    return false;
  };

  const onMouseMove = (event: MouseEvent) => {
    lastClientPoint = { clientX: event.clientX, clientY: event.clientY };
    if (dragStartScreen && updateDragFromEvent(event)) {
      renderHover();
      return;
    }
    // Keep user-selected scroll depth steady against tiny hand jitter while clicking.
    if (scrollAnchor) {
      const moved = Math.hypot(
        event.clientX - scrollAnchor.clientX,
        event.clientY - scrollAnchor.clientY,
      );
      if (moved < SCROLL_UNLOCK_DISTANCE_PX) {
        return;
      }
      scrollAnchor = null;
    }
    // When main-process 60fps cursor tracking is attached, avoid duplicate renderer-driven probes.
    if (bridge.onHover) {
      return;
    }
    levelIndex = 0;
    scheduleProbe(event.clientX, event.clientY);
  };

  const confirmCandidate = (candidate: SnapCandidate) => {
    bridge.confirmSelection({
      bounds: candidate.bounds,
      appName: candidate.appName,
      label: candidate.label,
      ...(candidate.windowId !== undefined ? { windowId: candidate.windowId } : {}),
      ...(candidate.elementWindowId !== undefined
        ? { elementWindowId: candidate.elementWindowId }
        : {}),
    });
  };

  const onMouseDown = (event: MouseEvent) => {
    clickVersion++;
    if (event.button === 2) {
      event.preventDefault();
      bridge.cancel();
      return;
    }
    if (event.button !== 0) return;
    event.preventDefault();
    const pt = eventScreenPoint(event);
    if (!pt) return;
    settings.style.pointerEvents = "none";
    dragStartScreen = pt;
    dragRectScreen = null;
    isDragging = false;
  };

  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0 || !dragStartScreen || !init) return;
    event.preventDefault();
    updateDragFromEvent(event);
    const wasDragging = isDragging;
    const finalizedDrag = dragRectScreen;
    settings.style.pointerEvents = "";
    dragStartScreen = null;
    dragRectScreen = null;
    isDragging = false;

    if (wasDragging && finalizedDrag && finalizedDrag.width >= 8 && finalizedDrag.height >= 8) {
      bridge.confirmSelection({
        bounds: finalizedDrag,
        appName: activeCandidate()?.appName ?? "Screen",
        label: init.strings.customRegionLabel,
      });
      return;
    }

    const point = eventScreenPoint(event);
    if (!point) return;
    const { screenX, screenY } = point;
    const candidate = activeCandidate();
    if (!init.recheckClick) {
      if (candidate) confirmCandidate(candidate);
      else bridge.cancel();
      return;
    }
    if (candidate && rectContainsPoint(candidate.bounds, screenX, screenY)) {
      confirmCandidate(candidate);
      return;
    }
    // The hover IPC may still describe a previous window. Resolve this click independently.
    const version = clickVersion;
    void bridge.probePoint(screenX, screenY).then(
      (result) => {
        if (disposed || version !== clickVersion) return;
        const hit = result.candidates[0];
        if (hit && rectContainsPoint(hit.bounds, screenX, screenY)) confirmCandidate(hit);
        else bridge.cancel();
      },
      () => {
        if (!disposed && version === clickVersion) bridge.cancel();
      },
    );
  };

  const onWheel = (event: WheelEvent) => {
    if (isDragging || candidates.length <= 1) return;
    event.preventDefault();
    if (event.deltaY < 0) {
      levelIndex = Math.min(candidates.length - 1, levelIndex + 1);
    } else if (event.deltaY > 0) {
      levelIndex = Math.max(0, levelIndex - 1);
    }
    scrollAnchor = levelIndex > 0 ? lastClientPoint : null;
    renderHover();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      clickVersion++;
      event.preventDefault();
      bridge.cancel();
      return;
    }
    if (event.key === "ArrowUp" && candidates.length > 1) {
      event.preventDefault();
      levelIndex = Math.min(candidates.length - 1, levelIndex + 1);
      scrollAnchor = levelIndex > 0 ? lastClientPoint : null;
      renderHover();
      return;
    }
    if (event.key === "ArrowDown" && candidates.length > 1) {
      event.preventDefault();
      levelIndex = Math.max(0, levelIndex - 1);
      scrollAnchor = levelIndex > 0 ? lastClientPoint : null;
      renderHover();
      return;
    }
    if (event.key === "Enter" && event.target !== settings) {
      event.preventDefault();
      const candidate = activeCandidate();
      if (candidate) confirmCandidate(candidate);
    }
  };

  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    bridge.cancel();
  };

  stage.addEventListener("mousemove", onMouseMove);
  stage.addEventListener("mousedown", onMouseDown);
  stage.addEventListener("mouseup", onMouseUp);
  stage.addEventListener("wheel", onWheel, { passive: false });
  stage.addEventListener("contextmenu", onContextMenu);
  doc.addEventListener("keydown", onKeyDown);

  const unsubscribeBounds = bridge.onBoundsChange?.((bounds) => {
    if (disposed) return;
    applyOverlayBounds(bounds, { render: true });
  });

  const unsubscribeHover = bridge.onHover?.((update) => {
    if (disposed) return;
    receivedExternalHover = true;
    hoverVersion += 1;
    pendingPoint = null;
    if (update.overlayBounds) {
      applyOverlayBounds(update.overlayBounds, { render: isDragging });
    }
    if (isDragging) return;
    const origin = currentOverlayBounds();
    if (!origin) return;
    const localX = update.screenX - origin.x;
    const localY = update.screenY - origin.y;
    lastClientPoint = { clientX: localX, clientY: localY };
    if (update.paused) {
      candidates = [];
      levelIndex = 0;
      scrollAnchor = null;
      if (init) renderHover();
      return;
    }
    if (scrollAnchor) {
      const moved = Math.hypot(localX - scrollAnchor.clientX, localY - scrollAnchor.clientY);
      if (moved < SCROLL_UNLOCK_DISTANCE_PX) {
        if (init) renderHover();
        return;
      }
      scrollAnchor = null;
    }
    permission = update;
    candidates = update.candidates;
    levelIndex = 0;
    if (init) renderHover();
  });

  void bridge.getInit().then(
    (snapshot) => {
      if (disposed) return;
      init = snapshot;
      settings.textContent = snapshot.strings.openSystemSettings ?? "";
      if (!hasLiveBoundsUpdate) {
        liveOverlayBounds = snapshot.overlayBounds;
      }
      doc.documentElement.dataset.theme = snapshot.dark ? "dark" : "light";
      updateHint();
      if (receivedExternalHover) {
        renderHover();
        return;
      }
      if (snapshot.initialCursor && !bridge.onHover) {
        const origin = currentOverlayBounds() ?? snapshot.overlayBounds;
        const localX = snapshot.initialCursor.x - origin.x;
        const localY = snapshot.initialCursor.y - origin.y;
        lastClientPoint = { clientX: localX, clientY: localY };
        scheduleProbe(localX, localY);
      }
    },
    () => undefined,
  );

  return {
    dispose: () => {
      disposed = true;
      settings.removeEventListener("click", openSettings);
      unsubscribeBounds?.();
      unsubscribeHover?.();
      stage.removeEventListener("mousemove", onMouseMove);
      stage.removeEventListener("mousedown", onMouseDown);
      stage.removeEventListener("mouseup", onMouseUp);
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("contextmenu", onContextMenu);
      doc.removeEventListener("keydown", onKeyDown);
    },
  };
}
