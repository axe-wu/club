import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { fetchClubDesktopRelease } from "@t3tools/shared/cliRelease";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { m } from "../../i18n/messages";
import { useEnvironments } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import {
  classifyClubEnvironmentUpdate,
  type ClubEnvironmentUpdateAssessment,
  summarizeClubComputerUpdates,
} from "@t3tools/client-runtime/club-machine-card";
import { type ClubHubEnvironment, getClubHubEnvironment } from "./clubHubEnvironment";
import { isClubMobileApp } from "./clubMode";

export const CLUB_DESKTOP_RELEASE_CACHE_TTL_MS = 15 * 60 * 1000;
const CLUB_DESKTOP_RELEASE_TIMEOUT_MS = 20_000;

export interface ClubDesktopLatestSnapshot {
  readonly version: string | null;
  readonly checkedAtMs: number | null;
  readonly refreshing: boolean;
  readonly error: string | null;
}

const EMPTY_SNAPSHOT: ClubDesktopLatestSnapshot = {
  version: null,
  checkedAtMs: null,
  refreshing: false,
  error: null,
};

const snapshots = new Map<ClubHubEnvironment, ClubDesktopLatestSnapshot>();
const inFlight = new Map<ClubHubEnvironment, Promise<string | null>>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function getSnapshot(environment: ClubHubEnvironment): ClubDesktopLatestSnapshot {
  return snapshots.get(environment) ?? EMPTY_SNAPSHOT;
}

function setSnapshot(environment: ClubHubEnvironment, next: ClubDesktopLatestSnapshot): void {
  snapshots.set(environment, next);
  notifyListeners();
}

export function resetClubDesktopLatestCacheForTest(): void {
  snapshots.clear();
  inFlight.clear();
  listeners.clear();
}

export function recordClubDesktopLatestVersion(
  environment: ClubHubEnvironment,
  version: string,
  now: () => number = Date.now,
): void {
  setSnapshot(environment, {
    version,
    checkedAtMs: now(),
    refreshing: false,
    error: null,
  });
}

export interface RefreshClubDesktopLatestOptions {
  readonly force?: boolean;
  readonly fetchRelease?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export function refreshClubDesktopLatestVersion(
  environment: ClubHubEnvironment,
  options: RefreshClubDesktopLatestOptions = {},
): Promise<string | null> {
  const now = options.now ?? Date.now;
  const fetchRelease = options.fetchRelease ?? fetch;
  const timeoutMs = options.timeoutMs ?? CLUB_DESKTOP_RELEASE_TIMEOUT_MS;
  const current = getSnapshot(environment);
  const currentTime = now();

  if (
    !options.force &&
    current.checkedAtMs !== null &&
    current.version !== null &&
    currentTime - current.checkedAtMs < CLUB_DESKTOP_RELEASE_CACHE_TTL_MS
  ) {
    return Promise.resolve(current.version);
  }

  const pending = inFlight.get(environment);
  if (pending !== undefined) {
    return pending;
  }

  setSnapshot(environment, {
    ...current,
    refreshing: true,
    error: null,
  });

  const controller = new AbortController();
  const timeoutId =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => controller.abort(new Error("Request timed out.")), timeoutMs)
      : null;

  const task = fetchClubDesktopRelease(environment, controller.signal, fetchRelease)
    .then((version) => {
      recordClubDesktopLatestVersion(environment, version, now);
      return version;
    })
    .catch((cause: unknown) => {
      const latest = getSnapshot(environment);
      setSnapshot(environment, {
        ...latest,
        refreshing: false,
        error:
          cause instanceof Error ? cause.message : m(msg("Could not check Club desktop updates.")),
      });
      return latest.version;
    })
    .finally(() => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
      if (inFlight.get(environment) === task) {
        inFlight.delete(environment);
      }
    });

  inFlight.set(environment, task);
  return task;
}

function subscribeCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useClubDesktopLatestRelease(requested = isClubMobileApp()) {
  const { environment } = getClubHubEnvironment();
  const enabled = requested && process.env.EXPO_PUBLIC_CLUB_DESKTOP_UPDATES === "1";
  const snapshot = useSyncExternalStore(
    subscribeCache,
    () => getSnapshot(environment),
    () => EMPTY_SNAPSHOT,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState foreground transitions and fetches the Club desktop release feed
  useEffect(() => {
    if (!enabled) return;
    void refreshClubDesktopLatestVersion(environment);
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void refreshClubDesktopLatestVersion(environment);
      }
    });
    return () => subscription.remove();
  }, [enabled, environment]);

  return {
    environment,
    latestVersion: enabled ? snapshot.version : null,
    checkedAtMs: enabled ? snapshot.checkedAtMs : null,
    refreshing: enabled ? snapshot.refreshing : false,
    error: enabled ? snapshot.error : null,
    refresh: () =>
      enabled
        ? refreshClubDesktopLatestVersion(environment, { force: true })
        : Promise.resolve(null),
  };
}

const environmentUpdateStatesMapAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const states = new Map<EnvironmentId, ServerUpdateState>();
  for (const environmentId of presentations.keys()) {
    states.set(environmentId, get(serverEnvironment.updateStateAtom(environmentId)));
  }
  return states;
}).pipe(Atom.withLabel("mobile:club-environment-update-states"));

export function useClubEnvironmentUpdateOverview(enabled = isClubMobileApp()) {
  const messages = useMessages();
  const { environments } = useEnvironments();
  const updateStates = useAtomValue(environmentUpdateStatesMapAtom);
  const release = useClubDesktopLatestRelease(enabled);
  const assessments = new Map<EnvironmentId, ClubEnvironmentUpdateAssessment>();
  const list: Array<ClubEnvironmentUpdateAssessment> = [];

  for (const environment of environments) {
    const assessment = classifyClubEnvironmentUpdate({
      connected: environment.connection.phase === "connected",
      incompatible:
        environment.entry.serverUpdateRequired === true ||
        (environment.connection.phase === "unsupported" &&
          Boolean(environment.entry.unsupportedReason)),
      serverVersion: environment.serverConfig?.environment.serverVersion,
      latestVersion: release.latestVersion,
      capabilities: environment.serverConfig?.environment.capabilities,
      updateState: updateStates.get(environment.environmentId) ?? { status: "idle" },
      updatesDenial: managedUpdatesDenial(environment.serverConfig?.managedPolicy, messages),
    });
    assessments.set(environment.environmentId, assessment);
    list.push(assessment);
  }

  return {
    ...summarizeClubComputerUpdates(list),
    assessments,
    latestVersion: release.latestVersion,
    refreshing: release.refreshing,
    error: release.error,
    refresh: release.refresh,
  };
}
