import { readClubHubHasSession, useClubHubHasSession } from "./clubHubStore";
import { readProjects, readServerConfigs, readThreadShell } from "../state/entities";
import {
  DEFAULT_CLUB_ZOOM_STATE,
  type ClubZoomModeState,
  filterZoomSelectableProjects,
  resolveZoomProject,
  shouldAllowThreadNotificationInZoom,
  type ZoomSelectableProject,
} from "./clubZoomMode.logic";
import type { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts";

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "club:zoom-mode:v1";

export type ZoomOrigin = { readonly x: number; readonly y: number };
type TransitionHandler = (nextEnabled: boolean, commit: () => void, origin?: ZoomOrigin) => void;

const listeners = new Set<() => void>();
let transitionHandler: TransitionHandler | null = null;
let state: ClubZoomModeState = readPersistedState();

function readPersistedState(): ClubZoomModeState {
  if (typeof window === "undefined") return DEFAULT_CLUB_ZOOM_STATE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CLUB_ZOOM_STATE;
    const parsed = JSON.parse(raw) as Partial<ClubZoomModeState>;
    return {
      environmentId:
        typeof parsed.environmentId === "string" ? (parsed.environmentId as EnvironmentId) : null,
      enabled: parsed.enabled === true,
      projectId:
        typeof parsed.projectId === "string" && parsed.projectId.trim().length > 0
          ? (parsed.projectId as ProjectId)
          : null,
      guideDismissed: parsed.guideDismissed === true,
    };
  } catch {
    return DEFAULT_CLUB_ZOOM_STATE;
  }
}

function persistState(next: ClubZoomModeState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function emit(next: ClubZoomModeState): void {
  if (
    next.enabled === state.enabled &&
    next.environmentId === state.environmentId &&
    next.projectId === state.projectId &&
    next.guideDismissed === state.guideDismissed
  ) {
    return;
  }
  state = next;
  persistState(next);
  for (const listener of listeners) listener();
}

function resolveSessionZoomState(
  raw: ClubZoomModeState,
  hasHubSession: boolean,
): ClubZoomModeState {
  if (hasHubSession || !raw.enabled) return raw;
  return { ...raw, enabled: false };
}

export function getClubZoomModeState(): ClubZoomModeState {
  return resolveSessionZoomState(state, readClubHubHasSession());
}

export function subscribeClubZoomMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useClubZoomMode(): ClubZoomModeState {
  const raw = useSyncExternalStore(
    subscribeClubZoomMode,
    () => state,
    () => state,
  );
  const hasHubSession = useClubHubHasSession();
  return resolveSessionZoomState(raw, hasHubSession);
}

function currentProject() {
  const roots = new Map([...readServerConfigs()].map(([id, c]) => [id, c.scratchWorkspaceRoot]));
  return resolveZoomProject(filterZoomSelectableProjects(readProjects(), roots), state);
}
function setClubZoomEnabled(enabled: boolean) {
  const project =
    enabled && (state.projectId === null || state.environmentId === null) ? currentProject() : null;
  emit(
    project
      ? { ...state, enabled, environmentId: project.environmentId, projectId: project.id }
      : { ...state, enabled },
  );
}

export function setClubZoomProject(project: ZoomSelectableProject | null) {
  emit({ ...state, environmentId: project?.environmentId ?? null, projectId: project?.id ?? null });
}
export function exitClubZoomMode(): void {
  pendingEnabled = null;
  if (!state.enabled) return;
  setClubZoomEnabled(false);
}

export function readEffectiveZoom() {
  const effectiveState = getClubZoomModeState();
  if (!effectiveState.enabled) return effectiveState;
  const project = currentProject();
  return {
    ...effectiveState,
    environmentId: project?.environmentId ?? null,
    projectId: project?.id ?? null,
  };
}
export function zoomAllowsThread(
  zoom: ClubZoomModeState,
  thread: { environmentId: EnvironmentId; id: ThreadId },
) {
  if (!zoom.enabled) return true;
  const effective = readEffectiveZoom();
  const environmentId = thread.environmentId;
  const shell = readThreadShell({ environmentId, threadId: thread.id });
  if (!shell || shell.deletedAt !== null) return false;
  return shouldAllowThreadNotificationInZoom({
    zoomEnabled: true,
    environmentId,
    zoomEnvironmentId: effective.environmentId,
    zoomProjectId: effective.projectId,
    threadId: shell.id,
    projectId: shell.projectId,
    club: shell.club,
    parent:
      shell.club?.kind === "participant"
        ? readThreadShell({ environmentId, threadId: shell.club.sourceThreadId })
        : null,
  });
}
let pendingEnabled: boolean | null = null;
if (typeof window !== "undefined")
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    pendingEnabled = null;
    state = readPersistedState();
    for (const listener of listeners) listener();
  });

export function dismissClubZoomGuide(): void {
  if (state.guideDismissed) return;
  emit({ ...state, guideDismissed: true });
}

export function registerClubZoomTransitionHandler(handler: TransitionHandler): () => void {
  transitionHandler = handler;
  return () => {
    if (transitionHandler === handler) {
      transitionHandler = null;
      pendingEnabled = null;
    }
  };
}

export function toggleClubZoomMode(origin?: ZoomOrigin): void {
  const nextEnabled = !(pendingEnabled ?? state.enabled);
  pendingEnabled = nextEnabled;
  const commit = () => {
    if (pendingEnabled !== nextEnabled) return;
    pendingEnabled = null;
    setClubZoomEnabled(nextEnabled);
  };
  if (transitionHandler !== null) {
    transitionHandler(nextEnabled, commit, origin);
    return;
  }
  commit();
}
