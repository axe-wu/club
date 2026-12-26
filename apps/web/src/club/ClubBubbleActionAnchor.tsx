import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { useGT } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";

const INTERACTIVE_BUBBLE_TARGET_SELECTOR =
  "a, button, input, textarea, select, summary, [role='button'], [role='link']";
const TABBABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const CLOSE_DELAY_MS = 140;
const SIDECAR_FULL_CLEARANCE_PX = 128;
const SIDECAR_COMPACT_CLEARANCE_PX = 40;

let activeBubbleAction: { readonly token: symbol; readonly close: () => void } | null = null;

function isVisibleTabbable(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function getTabbables(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    isVisibleTabbable,
  );
}

function focusAdjacentTabbable(
  anchor: HTMLElement,
  direction: 1 | -1,
  excludeRoot?: Element | null,
) {
  const all = getTabbables(document).filter((el) => !excludeRoot || !excludeRoot.contains(el));
  const index = all.indexOf(anchor);
  if (index === -1) return;
  let targetIndex = index + direction;
  if (direction === 1) {
    while (targetIndex < all.length && anchor.contains(all[targetIndex]!)) {
      targetIndex += 1;
    }
  }
  all[targetIndex]?.focus();
}

function canFineHover(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(hover: hover)").matches;
}

/**
 * Anchors a bubble's floating action pill outside the bubble via Base UI's Portal + Positioner.
 * Prefers the open horizontal side of the bubble; when horizontal clearance fits only a compact
 * trigger (40..127px), shows a single "More" button beside the bubble so neighboring bubbles and
 * links are never covered until explicitly expanded.
 */
export function ClubBubbleActionAnchor({
  actions,
  placementSide = "right",
  forceOpen = false,
  className,
  children,
}: {
  readonly actions: ReactNode;
  readonly placementSide?: "left" | "right" | undefined;
  readonly forceOpen?: boolean | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [placement, setPlacement] = useState<{
    readonly side: "left" | "right" | "top";
    readonly compact: boolean;
  }>({ side: placementSide, compact: false });
  const popupRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const suppressNextAnchorClickRef = useRef(false);
  const suppressCleanupRef = useRef<(() => void) | null>(null);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("club-bubble-action");
  }

  const clearSuppressListeners = () => {
    suppressCleanupRef.current?.();
    suppressCleanupRef.current = null;
  };

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const closeImmediately = () => {
    cancelClose();
    setOpen(false);
    setExpanded(false);
    if (activeBubbleAction?.token === tokenRef.current) {
      activeBubbleAction = null;
    }
  };

  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
      setExpanded(false);
      if (activeBubbleAction?.token === tokenRef.current) {
        activeBubbleAction = null;
      }
    }, CLOSE_DELAY_MS);
  };

  const computePlacement = (
    el: HTMLDivElement | null,
  ): { readonly side: "left" | "right" | "top"; readonly compact: boolean } => {
    if (!el) return { side: placementSide, compact: false };
    const rect = el.getBoundingClientRect();
    const viewport = el.closest("[data-assistant-citation-viewport], .messages-timeline-scroll");
    const bounds = viewport ? viewport.getBoundingClientRect() : null;
    const minX = bounds ? bounds.left : 0;
    const maxX = bounds ? bounds.right : window.innerWidth;
    const leftRoom = rect.left - minX;
    const rightRoom = maxX - rect.right;
    const preferredRoom = placementSide === "left" ? leftRoom : rightRoom;
    const oppositeSide = placementSide === "left" ? "right" : "left";
    const oppositeRoom = placementSide === "left" ? rightRoom : leftRoom;
    if (preferredRoom >= SIDECAR_FULL_CLEARANCE_PX) {
      return { side: placementSide, compact: false };
    }
    if (preferredRoom >= SIDECAR_COMPACT_CLEARANCE_PX) {
      return { side: placementSide, compact: true };
    }
    if (oppositeRoom >= SIDECAR_COMPACT_CLEARANCE_PX) {
      return { side: oppositeSide, compact: true };
    }
    return { side: "top", compact: true };
  };

  const openPill = () => {
    cancelClose();
    if (activeBubbleAction && activeBubbleAction.token !== tokenRef.current) {
      activeBubbleAction.close();
    }
    activeBubbleAction = { token: tokenRef.current!, close: closeImmediately };
    setPlacement(computePlacement(anchorEl));
    setExpanded(false);
    setOpen(true);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending close timer, listeners, and active handle on unmount
  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      suppressCleanupRef.current?.();
      suppressCleanupRef.current = null;
      if (activeBubbleAction?.token === tokenRef.current) {
        activeBubbleAction = null;
      }
    },
    [],
  );

  if (!actions) {
    return <div className={className}>{children}</div>;
  }

  const isOpen = open || forceOpen;
  const showFullActions = !placement.compact || expanded || forceOpen;
  const isSidecar = placement.side === "left" || placement.side === "right";

  return (
    <div
      ref={setAnchorEl}
      tabIndex={0}
      className={cn(
        "rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      )}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch" || !canFineHover()) return;
        openPill();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "touch" || !canFineHover()) return;
        scheduleClose();
      }}
      onClick={(event) => {
        if (suppressNextAnchorClickRef.current) {
          suppressNextAnchorClickRef.current = false;
          clearSuppressListeners();
          return;
        }
        // On touch/coarse environments without hover, tapping non-interactive bubble area toggles the pill.
        if (canFineHover()) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest(INTERACTIVE_BUBBLE_TARGET_SELECTOR)) return;
        if (window.getSelection()?.toString().trim()) return;
        if (open) {
          closeImmediately();
        } else {
          openPill();
        }
      }}
      onFocus={(event) => {
        // Only keyboard navigation (:focus-visible) opens via focus so touch/mouse clicks never race onClick.
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.matches(":focus-visible")) return;
        if (!isOpen) {
          openPill();
        } else {
          cancelClose();
        }
      }}
      onBlur={(event) => {
        const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
        if (next && (anchorEl?.contains(next) || popupRef.current?.contains(next))) return;
        scheduleClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && isOpen) {
          event.preventDefault();
          closeImmediately();
          anchorEl?.focus();
          return;
        }
        if (event.key !== "Tab" || event.shiftKey || !anchorEl || !popupRef.current) return;
        // Natural order: bubble anchor -> inner bubble links/controls -> portal action buttons -> next element.
        const innerTabbables = getTabbables(anchorEl);
        const isAtLastAnchorStop =
          innerTabbables.length === 0
            ? event.target === anchorEl
            : event.target === innerTabbables[innerTabbables.length - 1];
        if (!isAtLastAnchorStop) return;
        const popupTabbables = getTabbables(popupRef.current);
        if (popupTabbables.length > 0) {
          event.preventDefault();
          cancelClose();
          popupTabbables[0]!.focus();
        }
      }}
    >
      {children}
      <PopoverPrimitive.Root
        open={isOpen}
        modal={false}
        onOpenChange={(nextOpen, eventDetails) => {
          if (nextOpen) {
            openPill();
            return;
          }
          // When Base UI dismisses on mousedown/pointerdown inside the bubble itself (touch 2nd tap),
          // suppress the immediately-following anchor onClick so it stays closed instead of reopening.
          const eventTarget =
            eventDetails?.event && "target" in eventDetails.event
              ? (eventDetails.event.target as Node | null)
              : null;
          if (
            eventDetails?.reason === "outside-press" &&
            eventTarget !== null &&
            anchorEl?.contains(eventTarget)
          ) {
            clearSuppressListeners();
            suppressNextAnchorClickRef.current = true;
            let releaseTimer: number | null = null;
            const detach = () => {
              window.removeEventListener("pointerup", onRelease);
              window.removeEventListener("pointercancel", onRelease);
            };
            const onRelease = () => {
              detach();
              releaseTimer = window.setTimeout(() => {
                releaseTimer = null;
                suppressNextAnchorClickRef.current = false;
                if (suppressCleanupRef.current === cleanup) {
                  suppressCleanupRef.current = null;
                }
              }, 80);
            };
            const cleanup = () => {
              detach();
              if (releaseTimer !== null) {
                window.clearTimeout(releaseTimer);
                releaseTimer = null;
              }
            };
            suppressCleanupRef.current = cleanup;
            window.addEventListener("pointerup", onRelease);
            window.addEventListener("pointercancel", onRelease);
          }
          closeImmediately();
        }}
      >
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Positioner
            anchor={anchorEl}
            side={placement.side}
            align={isSidecar ? "center" : "end"}
            sideOffset={isSidecar ? 6 : 4}
            collisionPadding={8}
            className="z-40"
          >
            <PopoverPrimitive.Popup
              ref={popupRef}
              initialFocus={false}
              finalFocus={false}
              className="outline-none"
              onPointerEnter={(event) => {
                if (event.pointerType === "touch" || !canFineHover()) return;
                cancelClose();
                setOpen(true);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "touch" || !canFineHover()) return;
                scheduleClose();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  closeImmediately();
                  anchorEl?.focus();
                  return;
                }
                if (event.key !== "Tab" || !popupRef.current || !anchorEl) return;
                const popupTabbables = getTabbables(popupRef.current);
                if (popupTabbables.length === 0) return;
                const active = document.activeElement as HTMLElement | null;
                if (event.shiftKey && active === popupTabbables[0]) {
                  event.preventDefault();
                  const innerTabbables = getTabbables(anchorEl);
                  if (innerTabbables.length > 0) {
                    innerTabbables[innerTabbables.length - 1]!.focus();
                  } else {
                    anchorEl.focus();
                  }
                } else if (
                  !event.shiftKey &&
                  active === popupTabbables[popupTabbables.length - 1]
                ) {
                  event.preventDefault();
                  closeImmediately();
                  focusAdjacentTabbable(anchorEl, 1, popupRef.current);
                }
              }}
              onBlur={(event) => {
                const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
                if (next && (anchorEl?.contains(next) || popupRef.current?.contains(next))) return;
                scheduleClose();
              }}
            >
              <div className="club-bubble-action-pill">
                {showFullActions ? (
                  actions
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    aria-label={gt("More")}
                    aria-expanded={false}
                    onClick={() => {
                      setExpanded(true);
                      queueMicrotask(() => {
                        if (popupRef.current && document.activeElement === document.body) {
                          getTabbables(popupRef.current)[0]?.focus();
                        }
                      });
                    }}
                  >
                    <EllipsisIcon className="size-3.5" aria-hidden />
                  </Button>
                )}
              </div>
            </PopoverPrimitive.Popup>
          </PopoverPrimitive.Positioner>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </div>
  );
}
