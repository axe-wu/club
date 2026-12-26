import { useEnvironmentLookups } from "../components/CommandPaletteLookups";
import { isTopLevelClubTask } from "@t3tools/client-runtime/club-task-state";

import { useNavigate } from "@tanstack/react-router";
import { CheckIcon, ChevronDownIcon, FolderGit2Icon, Settings2Icon } from "lucide-react";
import { msg, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../components/ui/button";
import { useStableCallback } from "../hooks/useStableCallback";
import { cn } from "../lib/utils";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../state/entities";
import { dismissClubZoomGuide, setClubZoomProject, useClubZoomMode } from "./clubZoomMode";
import {
  applyZoomSlotWheel,
  createZoomSlotPhysics,
  filterZoomSelectableProjects,
  INITIAL_ZOOM_PAWL_STATE,
  isLocalPersonalClubTask,
  positiveMod,
  resolveZoomProject,
  startZoomSlotGlide,
  stepZoomPawlFrame,
  stepZoomSlotFrame,
  type ZoomPawlState,
  type ZoomSlotPhysicsState,
} from "./clubZoomMode.logic";

const SLOT_ROW_HEIGHT = 28;

export function useZoomSelectableProjects() {
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const scratchByEnv = new Map(
    [...serverConfigs.entries()].map(([envId, cfg]) => [envId, cfg.scratchWorkspaceRoot]),
  );
  return filterZoomSelectableProjects(allProjects, scratchByEnv);
}

export function ClubZoomProjectPicker() {
  const m = useMessages();
  const navigate = useNavigate();
  const zoomMode = useClubZoomMode();
  const selectableProjects = useZoomSelectableProjects();
  const allThreads = useQuietThreadShells();

  const selected = resolveZoomProject(selectableProjects, zoomMode);
  const currentIndex = selected ? selectableProjects.indexOf(selected) : 0;
  const { projectEnvironmentLocationById } = useEnvironmentLookups();
  const label = (project: (typeof selectableProjects)[number]) =>
    selectableProjects.some(
      (p) => p.title === project.title && p.environmentId !== project.environmentId,
    )
      ? project.title +
        " · " +
        (projectEnvironmentLocationById.get(project.environmentId)?.label ?? project.environmentId)
      : project.title;
  const activeTaskCountByProject = new Map<string, number>();
  for (const thread of allThreads) {
    if (
      !isTopLevelClubTask(thread) ||
      !isLocalPersonalClubTask(thread) ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled"
    ) {
      continue;
    }
    for (const id of [thread.projectId, ...(thread.club.relatedProjectIds ?? [])]) {
      const key = thread.environmentId + ":" + id;
      activeTaskCountByProject.set(key, (activeTaskCountByProject.get(key) ?? 0) + 1);
    }
  }

  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [animState, setAnimState] = useState<{
    readonly moving: boolean;
    readonly pos: number;
  }>({ moving: false, pos: currentIndex });
  const [guideAnchor, setGuideAnchor] = useState<{ top: number; left: number } | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const physicsRef = useRef<ZoomSlotPhysicsState>(
    createZoomSlotPhysics(selectableProjects.length, currentIndex),
  );
  const dustRef = useRef<SVGGElement | null>(null);
  const pawlRef = useRef<SVGGElement | null>(null);
  const pawlStateRef = useRef<ZoomPawlState>(INITIAL_ZOOM_PAWL_STATE);
  const lastLoopAtRef = useRef<number>(0);
  const rafRef = useRef<number>(0);

  const applyPawlTransform = (angle: number) => {
    const node = pawlRef.current;
    if (!node) return;
    if (Math.abs(angle) < 0.01) {
      node.removeAttribute("transform");
    } else {
      node.setAttribute("transform", `rotate(${angle.toFixed(2)} 3 8)`);
    }
  };

  const resetPawl = () => {
    pawlStateRef.current = INITIAL_ZOOM_PAWL_STATE;
    lastLoopAtRef.current = 0;
    applyPawlTransform(0);
  };

  const syncPhysicsToProp = () => {
    if (
      physicsRef.current.count !== selectableProjects.length ||
      (physicsRef.current.phase === "idle" &&
        positiveMod(Math.round(physicsRef.current.pos), Math.max(1, selectableProjects.length)) !==
          currentIndex)
    ) {
      physicsRef.current = createZoomSlotPhysics(selectableProjects.length, currentIndex);
    }
  };

  const commitIndexStable = useStableCallback((index: number) => {
    const chosen = selectableProjects[index];
    if (chosen && chosen !== selected) {
      setClubZoomProject(chosen);
    }
  });

  const ensureAnimationLoop = useStableCallback(() => {
    if (rafRef.current !== 0) return;
    lastLoopAtRef.current = performance.now();
    const tick = (now: number) => {
      const previous = physicsRef.current;
      const dtSec = Math.min(0.05, Math.max(0.001, (now - (lastLoopAtRef.current || now)) / 1000));
      lastLoopAtRef.current = now;
      const result = stepZoomSlotFrame(previous, now);
      physicsRef.current = result.state;
      if (result.committedIndex !== null) {
        commitIndexStable(result.committedIndex);
      }

      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      let pawlAnimating = false;
      if (reducedMotion) {
        if (pawlStateRef.current.angle !== 0 || pawlStateRef.current.velocity !== 0) {
          pawlStateRef.current = INITIAL_ZOOM_PAWL_STATE;
          applyPawlTransform(0);
        }
      } else {
        const pawlStep = stepZoomPawlFrame(pawlStateRef.current, {
          dtSec,
          prevPos: previous.pos,
          nextPos: result.state.pos,
          reelMoving: result.isAnimating,
        });
        pawlStateRef.current = pawlStep.state;
        pawlAnimating = pawlStep.isAnimating;
        applyPawlTransform(pawlStep.state.angle);
        const dust = dustRef.current;
        if (
          dust &&
          result.isAnimating &&
          Math.round(previous.pos) !== Math.round(result.state.pos) &&
          !dust.getAnimations({ subtree: true }).length
        ) {
          const radians = (pawlStep.state.angle * Math.PI) / 180;
          dust.setAttribute(
            "transform",
            `translate(${3 + 12.7 * Math.cos(radians)} ${8 + 12.7 * Math.sin(radians)})`,
          );
          for (const [i, spark] of Array.from(dust.children).entries()) {
            const x = [-2, 2, 5][i] ?? 0;
            spark.animate(
              [
                { opacity: 0, transform: "translate(0,0)" },
                { opacity: 0.54, transform: `translate(${x * 0.55}px,-1px)`, offset: 0.21 },
                { opacity: 0, transform: `translate(${x}px,${6 + i * 2}px)` },
              ],
              { duration: 320 + i * 42, delay: i * 24 },
            );
          }
        }
      }

      if (result.isAnimating) {
        setAnimState({ moving: true, pos: result.state.pos });
      } else if (previous.phase !== "idle") {
        setAnimState({ moving: false, pos: result.state.pos });
      }

      if (result.isAnimating || pawlAnimating) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
        lastLoopAtRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  });

  const handleWheelEvent = useStableCallback((event: WheelEvent) => {
    if (dropdownOpen) return;

    event.preventDefault();
    event.stopPropagation();
    if (selectableProjects.length <= 1 || Math.abs(event.deltaY) < 1) return;
    dismissClubZoomGuide();
    syncPhysicsToProp();
    physicsRef.current = applyZoomSlotWheel(
      physicsRef.current,
      event.deltaY,
      event.deltaMode,
      performance.now(),
    );
    ensureAnimationLoop();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 绑定非 passive wheel 事件以阻断父滚动容器，并在卸载时取消 rAF。
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    el.addEventListener("wheel", handleWheelEvent, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleWheelEvent);
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [handleWheelEvent]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 下拉展开时监听文档外部点击与 Escape 键关闭。
  useEffect(() => {
    if (!dropdownOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDropdownOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dropdownOpen]);

  const showGuide = zoomMode.enabled && !zoomMode.guideDismissed;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 首次引导浮层通过 Portal 定位到选择器右侧，需测量 DOM 边界并响应窗口缩放。
  useEffect(() => {
    if (!showGuide) return;
    let frameId = 0;
    const measure = () => {
      frameId = requestAnimationFrame(() => {
        const el = rootRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const sidebarRect = el.closest("[data-app-sidebar]")?.getBoundingClientRect();
        setGuideAnchor({
          top: Math.max(52, rect.top - 4),
          left: (sidebarRect ? Math.max(rect.right, sidebarRect.right) : rect.right) + 12,
        });
      });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("resize", measure);
    };
  }, [showGuide]);

  const selectProjectByIndex = (index: number) => {
    const chosen = selectableProjects[index];
    if (!chosen) return;
    dismissClubZoomGuide();
    setDropdownOpen(false);
    setClubZoomProject(chosen);
    if (selectableProjects.length > 1) {
      syncPhysicsToProp();
      physicsRef.current = startZoomSlotGlide(physicsRef.current, index, performance.now());
      ensureAnimationLoop();
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (selectableProjects.length <= 1) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const dir = event.key === "ArrowDown" ? 1 : -1;
      const nextIdx = positiveMod(currentIndex + dir, selectableProjects.length);
      selectProjectByIndex(nextIdx);
    }
  };

  const openManageProjects = () => {
    dismissClubZoomGuide();
    setDropdownOpen(false);
    void navigate({ to: "/settings/projects" });
  };

  const projectCount = selectableProjects.length;
  const displayPos = animState.moving ? animState.pos : currentIndex;
  const baseIndex = Math.floor(displayPos);
  const frac = displayPos - baseIndex;
  const visibleSlots =
    projectCount === 0
      ? []
      : [-1, 0, 1, 2].map((offset) => {
          const idx = positiveMod(baseIndex + offset, projectCount);
          const project = selectableProjects[idx]!;
          const yPx = (offset - frac) * SLOT_ROW_HEIGHT;
          const dist = Math.abs(offset - frac);
          const opacity = animState.moving ? Math.max(0, 1 - dist * 0.85) : dist < 0.01 ? 1 : 0;
          const scale = 1 - Math.min(0.12, dist * 0.12);
          return {
            key: baseIndex + offset,
            title: label(project),
            yPx,
            opacity,
            scale,
          };
        });

  const activeProject = selectableProjects[currentIndex] ?? null;

  return (
    <div ref={rootRef} className="relative min-w-0 flex-1" data-club-zoom-picker="">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={dropdownOpen}
        aria-label={
          activeProject
            ? m(msg("Zoom project: {name}", { name: label(activeProject) }))
            : m(msg("Select Zoom project"))
        }
        onClick={() => {
          dismissClubZoomGuide();
          cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
          physicsRef.current = createZoomSlotPhysics(selectableProjects.length, currentIndex);
          resetPawl();
          setAnimState({ moving: false, pos: currentIndex });
          setDropdownOpen((open) => !open);
        }}
        onKeyDown={handleKeyDown}
        className={cn(
          "club-sidebar-search w-full cursor-pointer select-none justify-between text-left transition-colors",
          "hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        )}
      >
        {activeProject ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="club-zoom-pawl text-primary"
            fill="none"
          >
            <g ref={dustRef} fill="currentColor" className="club-zoom-dust" pointerEvents="none">
              <circle r=".72" opacity="0" />
              <path d="M0-1.8 .45-.45 1.8 0 .45.45 0 1.8-.45.45-1.8 0-.45-.45Z" opacity="0" />
              <circle r=".62" opacity="0" />
            </g>
            <circle cx="3" cy="8" r="3.7" fill="currentColor" opacity=".16" />
            <g ref={pawlRef}>
              <path
                d="M3 5.35 14.9 7a1.01 1.01 0 0 1 0 2L3 10.65a2.65 2.65 0 0 1 0-5.3Z"
                fill="currentColor"
              />
            </g>
            <circle cx="3" cy="8" r="2.65" fill="currentColor" />
            <circle cx="3" cy="8" r="1.05" fill="var(--club-list-control, var(--background))" />
          </svg>
        ) : (
          <FolderGit2Icon className="size-3.5 shrink-0 text-primary/85" aria-hidden="true" />
        )}
        <div
          className="relative h-7 min-w-0 flex-1 overflow-hidden"
          style={{
            maskImage: animState.moving
              ? "linear-gradient(to bottom, transparent 0%, black 22%, black 78%, transparent 100%)"
              : undefined,
            WebkitMaskImage: animState.moving
              ? "linear-gradient(to bottom, transparent 0%, black 22%, black 78%, transparent 100%)"
              : undefined,
          }}
        >
          {projectCount === 0 ? (
            <span className="flex h-7 items-center truncate text-sm text-muted-foreground">
              {m(msg("Add a project…"))}
            </span>
          ) : (
            visibleSlots.map((slot) => (
              <span
                key={slot.key}
                className="pointer-events-none absolute inset-x-0 top-0 flex h-7 items-center truncate text-sm font-medium text-foreground will-change-transform"
                style={{
                  transform: `translate3d(0, ${slot.yPx.toFixed(2)}px, 0) scale(${slot.scale.toFixed(3)})`,
                  opacity: slot.opacity,
                  color: animState.moving
                    ? `color-mix(in srgb, var(--primary) ${slot.opacity ** 3 * 100}%, var(--foreground))`
                    : undefined,
                  transformOrigin: "left center",
                }}
              >
                <span className="truncate">{slot.title}</span>
              </span>
            ))
          )}
        </div>
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 text-(--sidebar-icon-color) transition-transform duration-150",
            dropdownOpen && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>

      {dropdownOpen ? (
        <div
          role="listbox"
          aria-label={m(msg("Projects"))}
          className="absolute inset-x-0 top-[calc(100%+6px)] z-50 overflow-hidden rounded-xl border border-border bg-popover/98 p-1 shadow-lg backdrop-blur-md"
        >
          <div className="max-h-60 overflow-y-auto">
            {selectableProjects.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-xs text-muted-foreground">
                {m(msg("No projects yet"))}
              </div>
            ) : (
              selectableProjects.map((project, index) => {
                const selected = index === currentIndex;
                const key = project.environmentId + ":" + project.id;
                const count = activeTaskCountByProject.get(key) ?? 0;
                return (
                  <button
                    key={key}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => selectProjectByIndex(index)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                      selected
                        ? "bg-primary/10 font-medium text-foreground"
                        : "text-foreground/85 hover:bg-accent",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{label(project)}</span>
                    {count > 0 ? (
                      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                        {count}
                      </span>
                    ) : null}
                    <CheckIcon
                      className={cn(
                        "size-3.5 shrink-0 text-primary transition-opacity",
                        selected ? "opacity-100" : "opacity-0",
                      )}
                      aria-hidden="true"
                    />
                  </button>
                );
              })
            )}
          </div>
          <div className="mt-1 border-t border-border/70 pt-1">
            <button
              type="button"
              onClick={openManageProjects}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Settings2Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{m(msg("Manage projects"))}</span>
            </button>
          </div>
        </div>
      ) : null}

      {showGuide && guideAnchor !== null && typeof document !== "undefined"
        ? createPortal(
            <div
              role="dialog"
              aria-label={m(msg("Zoom focus mode"))}
              data-club-zoom-guide=""
              style={{ top: guideAnchor.top, left: guideAnchor.left }}
              className="fixed z-50 w-64 rounded-xl border border-border bg-popover p-3.5 text-popover-foreground shadow-xl"
            >
              <div className="text-sm font-semibold tracking-tight text-foreground">
                {m(msg("Zoom focus mode"))}
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                {m(
                  msg(
                    "Scroll or click here to switch projects. Tasks and chats stay focused on this repo while external noise is muted.",
                  ),
                )}
              </p>
              <div className="mt-3 flex justify-end">
                <Button type="button" size="xs" variant="secondary" onClick={dismissClubZoomGuide}>
                  {m(msg("Got it"))}
                </Button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
