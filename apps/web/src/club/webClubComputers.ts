import {
  connectionRouteId,
  connectionRoutes,
  routeHttpBaseUrl,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type DesktopBridge,
  HubComputerEnrollmentResult,
  HubComputerListResult,
  type HubConnectionState,
  isRetiredClubTunnelHost,
  type EnvironmentId,
  type HubComputer,
  sessionGrantsScope,
  sessionHasLegacyPermissions,
} from "@t3tools/contracts";
import { pairingBaseUrl } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { connectPairing } from "../connection/onboarding";
import { isElectron } from "../env";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import {
  getWebClubAuth,
  hubApiUrl,
  type WebClubAuthController,
  type WebClubHubEndpoints,
  type WebClubHubSession,
} from "./webClubAuth";

export const WEB_CLUB_MANAGED_COMPUTERS_KEY = "club.web-hub.managed-computers.v1";
const COMPUTERS_TIMEOUT_MS = 10_000;
const SAME_PAIRING_URL_COOLDOWN_MS = 15_000;

const decodeComputerList = Schema.decodeUnknownSync(HubComputerListResult);
const decodeComputerEnrollment = Schema.decodeUnknownSync(HubComputerEnrollmentResult);

export interface WebClubManagedComputerRoute {
  readonly userId: string;
  readonly environmentId: EnvironmentId;
  readonly routeBaseUrl: string;
}

export interface WebClubSavedEnvironmentSnapshot {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly phase:
    | "connected"
    | "connecting"
    | "reconnecting"
    | "offline"
    | "error"
    | "available"
    | "unsupported";
  readonly routeHttpBaseUrls: ReadonlyArray<string>;
  readonly hasVerifiedSettingsWriteScope: boolean;
  readonly needsScopeUpgrade: boolean;
  readonly isLocal?: boolean;
}

export interface WebClubComputerSyncState {
  readonly enabled: boolean;
  readonly syncing: boolean;
  readonly computers: ReadonlyArray<HubComputer>;
  readonly error: string | null;
}

export interface ClubComputerSyncSession {
  readonly userId: string;
  readonly sessionKey: string;
  readonly endpoints: WebClubHubEndpoints;
}

export type ClubComputerListFetchResult =
  | { readonly ok: true; readonly computers: ReadonlyArray<HubComputer> }
  | { readonly ok: false; readonly unauthorized?: boolean; readonly error: string };

export interface ClubComputerSyncSource {
  readonly getSession: () => ClubComputerSyncSession | null;
  readonly listComputers: (
    session: ClubComputerSyncSession,
  ) => Promise<ClubComputerListFetchResult>;
  readonly subscribeSession: (
    listener: (session: ClubComputerSyncSession | null) => void,
  ) => () => void;
  readonly onBeforeSignOut?: (listener: (userId: string) => Promise<void> | void) => () => void;
  readonly dispose?: () => void;
}

const DISABLED_SYNC_STATE: WebClubComputerSyncState = Object.freeze({
  enabled: false,
  syncing: false,
  computers: [],
  error: null,
});

function normalizeEndpointBaseUrl(raw: string): string | null {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  if (isRetiredClubTunnelHost(parsed.hostname)) return null;
  return pairingBaseUrl(parsed).replace(/\/+$/, "");
}

function normalizeHubBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  return parsed.href.replace(/\/+$/, "");
}

export function resolveWebClubComputerPairingUrl(
  rawPairingUrl: string,
  endpoints: WebClubHubEndpoints,
): string | null {
  const trimmed = rawPairingUrl.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  if (isRetiredClubTunnelHost(parsed.hostname)) return null;
  if (endpoints.apiBaseUrl !== endpoints.publicBaseUrl) {
    const publicRelayPrefix = `${endpoints.publicBaseUrl}/api/hub/relay/`;
    if (parsed.href.startsWith(publicRelayPrefix)) {
      return `${endpoints.apiBaseUrl}/api/hub/relay/${parsed.href.slice(publicRelayPrefix.length)}`;
    }
  }
  return parsed.href;
}

export interface PlannedComputerPairing {
  readonly computer: HubComputer;
  readonly pairingUrl: string;
  readonly routeBaseUrl: string;
}

export function planWebClubComputerPairings(input: {
  readonly computers: ReadonlyArray<HubComputer>;
  readonly endpoints: WebClubHubEndpoints;
  readonly savedEnvironments: ReadonlyArray<WebClubSavedEnvironmentSnapshot>;
  readonly excludedEnvironmentIds?: ReadonlySet<string>;
  readonly recentAttempts: ReadonlyMap<string, number>;
  readonly nowMs: number;
  readonly force?: boolean;
}): ReadonlyArray<PlannedComputerPairing> {
  const planned: PlannedComputerPairing[] = [];
  const seenUrls = new Set<string>();
  for (const computer of input.computers) {
    if (computer.status !== "online" || !computer.pairingUrl) continue;
    if (input.excludedEnvironmentIds?.has(computer.id)) continue;
    const pairingUrl = resolveWebClubComputerPairingUrl(computer.pairingUrl, input.endpoints);
    if (!pairingUrl || seenUrls.has(pairingUrl)) continue;
    const routeBaseUrl = normalizeEndpointBaseUrl(pairingUrl);
    if (!routeBaseUrl) continue;

    const matchingEnv = input.savedEnvironments.find(
      (env) =>
        env.environmentId === computer.id ||
        env.routeHttpBaseUrls.some((url) => normalizeEndpointBaseUrl(url) === routeBaseUrl),
    );
    if (matchingEnv?.isLocal === true) {
      continue;
    }
    if (matchingEnv && !matchingEnv.enabled && !input.force) {
      continue;
    }
    if (
      matchingEnv &&
      matchingEnv.enabled &&
      matchingEnv.phase === "connected" &&
      matchingEnv.hasVerifiedSettingsWriteScope
    ) {
      continue;
    }
    if (matchingEnv && matchingEnv.enabled && matchingEnv.phase === "connecting" && !input.force) {
      continue;
    }
    const lastAttemptAt = input.recentAttempts.get(pairingUrl);
    if (
      !input.force &&
      lastAttemptAt !== undefined &&
      input.nowMs - lastAttemptAt < SAME_PAIRING_URL_COOLDOWN_MS
    ) {
      continue;
    }
    seenUrls.add(pairingUrl);
    planned.push({ computer, pairingUrl, routeBaseUrl });
  }
  return planned;
}

function readManagedRoutes(
  storage: Pick<Storage, "getItem"> | null,
): WebClubManagedComputerRoute[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(WEB_CLUB_MANAGED_COMPUTERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const records: WebClubManagedComputerRoute[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).userId === "string" &&
        typeof (item as Record<string, unknown>).environmentId === "string" &&
        typeof (item as Record<string, unknown>).routeBaseUrl === "string"
      ) {
        const record: WebClubManagedComputerRoute = {
          userId: (item as Record<string, string>).userId!,
          environmentId: (item as Record<string, string>).environmentId! as EnvironmentId,
          routeBaseUrl: (item as Record<string, string>).routeBaseUrl!,
        };
        const key = `${record.userId}\0${record.environmentId}\0${record.routeBaseUrl}`;
        if (!seen.has(key)) {
          seen.add(key);
          records.push(record);
        }
      }
    }
    return records;
  } catch {
    return [];
  }
}

function writeManagedRoutes(
  storage: Pick<Storage, "setItem" | "removeItem"> | null,
  records: ReadonlyArray<WebClubManagedComputerRoute>,
): void {
  if (!storage) return;
  try {
    if (records.length === 0) {
      storage.removeItem(WEB_CLUB_MANAGED_COMPUTERS_KEY);
    } else {
      storage.setItem(WEB_CLUB_MANAGED_COMPUTERS_KEY, JSON.stringify(records));
    }
  } catch {
    // 忽略浏览器存储受限异常。
  }
}

function createWebClubComputerSource(
  auth: WebClubAuthController,
  fetchImpl: typeof fetch,
): ClubComputerSyncSource {
  const toSession = (session: WebClubHubSession | null): ClubComputerSyncSession | null =>
    session
      ? {
          userId: session.user.id,
          sessionKey: session.token,
          endpoints: auth.endpoints,
        }
      : null;

  return {
    getSession: () => toSession(auth.getCurrentHubSession()),
    async listComputers(session) {
      const response = await fetchImpl(hubApiUrl(session.endpoints, "computers"), {
        method: "GET",
        headers: {
          authorization: `Bearer ${session.sessionKey}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(COMPUTERS_TIMEOUT_MS),
      });
      if (response.status === 401) {
        auth.expireHubSession(session.sessionKey);
        return {
          ok: false,
          unauthorized: true,
          error: m(msg("Club sign-in expired. Please sign in again.")),
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          error: m(msg("Couldn't load machines (HTTP {status})", { status: response.status })),
        };
      }
      const { computers } = decodeComputerList(await response.json());
      return { ok: true, computers };
    },
    subscribeSession(listener) {
      return auth.subscribeHubSession((next) => listener(toSession(next)));
    },
    onBeforeSignOut(listener) {
      return auth.onBeforeSignOut(listener);
    },
  };
}

export type DesktopClubComputerBridge = Pick<
  DesktopBridge,
  "getClubHubState" | "onClubHubEvent"
> & {
  readonly listClubHubComputers: NonNullable<DesktopBridge["listClubHubComputers"]>;
  readonly onClubAuthChanged?: DesktopBridge["onClubAuthChanged"];
};

function desktopHubStateToSession(
  state: HubConnectionState,
  previous: ClubComputerSyncSession | null,
): ClubComputerSyncSession | null {
  const baseUrl = normalizeHubBaseUrl(state.url);
  if (!state.userId || !baseUrl) return null;
  const sessionKey = `${baseUrl}:${state.userId}`;
  if (state.status !== "connected") {
    // 仅 WS 瞬断重连、登录身份未变时保留当前会话，避免误判登出而清理受管电脑路由与反复拉取列表。
    return previous?.sessionKey === sessionKey ? previous : null;
  }
  return {
    userId: state.userId,
    sessionKey,
    endpoints: { publicBaseUrl: baseUrl, apiBaseUrl: baseUrl },
  };
}

export function createDesktopClubComputerSource(
  bridge: DesktopClubComputerBridge,
): ClubComputerSyncSource {
  let currentSession: ClubComputerSyncSession | null = null;
  let sawLiveStateEvent = false;
  let disposed = false;
  const listeners = new Set<(session: ClubComputerSyncSession | null) => void>();

  const updateSession = (next: ClubComputerSyncSession | null) => {
    if (disposed) return;
    if (
      currentSession?.sessionKey === next?.sessionKey &&
      currentSession?.userId === next?.userId
    ) {
      return;
    }
    currentSession = next;
    for (const listener of listeners) listener(next);
  };

  const unsubscribeHub = bridge.onClubHubEvent((event) => {
    if (event.type === "state") {
      sawLiveStateEvent = true;
      updateSession(desktopHubStateToSession(event.state, currentSession));
    }
  });
  const unsubscribeAuth = bridge.onClubAuthChanged?.((session) => {
    if (session.status === "signed-out") {
      sawLiveStateEvent = true;
      updateSession(null);
    }
  });

  void bridge
    .getClubHubState()
    .then((state) => {
      if (!sawLiveStateEvent) {
        updateSession(desktopHubStateToSession(state, currentSession));
      }
    })
    .catch(() => undefined);

  return {
    getSession: () => currentSession,
    async listComputers() {
      try {
        const result = await bridge.listClubHubComputers();
        return { ok: true, computers: result.computers };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/\b401\b/.test(message)) {
          return {
            ok: false,
            unauthorized: true,
            error: m(msg("Club sign-in expired. Please sign in again.")),
          };
        }
        return {
          ok: false,
          error: m(msg("Couldn't load machines. Check your network and try again.")),
        };
      }
    },
    subscribeSession(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      disposed = true;
      unsubscribeHub();
      unsubscribeAuth?.();
      listeners.clear();
    },
  };
}

export interface WebClubComputerCoordinatorDeps {
  readonly auth?: WebClubAuthController;
  readonly source?: ClubComputerSyncSource;
  readonly fetchImpl?: typeof fetch;
  readonly storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  readonly now?: () => number;
  readonly readCatalogEntries: () => ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly readSavedEnvironments: () => ReadonlyArray<WebClubSavedEnvironmentSnapshot>;
  readonly readExcludedEnvironmentIds?: () => ReadonlySet<string>;
  readonly isCatalogReady: () => boolean;
  readonly subscribeCatalogReady?: (listener: () => void) => () => void;
  readonly pairComputer: (pairingUrl: string) => Promise<EnvironmentId | null>;
  readonly enableEnvironment: (environmentId: EnvironmentId) => Promise<void>;
  readonly removeManagedRoute: (
    environmentId: EnvironmentId,
    routeBaseUrl: string,
  ) => Promise<void>;
}

export interface WebClubComputerCoordinator {
  readonly getState: () => WebClubComputerSyncState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly sync: (options?: { readonly force?: boolean }) => Promise<void>;
  readonly cleanupForOtherUsers: (activeUserId: string | null) => Promise<void>;
  readonly dispose: () => void;
}

export function createWebClubComputerCoordinator(
  deps: WebClubComputerCoordinatorDeps,
): WebClubComputerCoordinator {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const source =
    deps.source ?? (deps.auth ? createWebClubComputerSource(deps.auth, fetchImpl) : null);
  if (!source) {
    throw new Error("Club computer coordinator requires an auth controller or sync source.");
  }
  const storage =
    deps.storage !== undefined
      ? deps.storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const now = deps.now ?? Date.now;

  let state: WebClubComputerSyncState = {
    enabled: true,
    syncing: false,
    computers: [],
    error: null,
  };
  let inFlightSync: Promise<void> | null = null;
  let queuedSync = false;
  let queuedForce = false;
  let disposed = false;
  const recentAttempts = new Map<string, number>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const setState = (patch: Partial<WebClubComputerSyncState>) => {
    state = { ...state, ...patch };
    emit();
  };

  const recordManagedRoute = (record: WebClubManagedComputerRoute) => {
    const existing = readManagedRoutes(storage);
    const key = `${record.userId}\0${record.environmentId}\0${record.routeBaseUrl}`;
    if (
      existing.some((item) => `${item.userId}\0${item.environmentId}\0${item.routeBaseUrl}` === key)
    ) {
      return;
    }
    writeManagedRoutes(storage, [...existing, record]);
  };

  const cleanupForOtherUsers = async (activeUserId: string | null): Promise<void> => {
    const records = readManagedRoutes(storage);
    const toRemove = records.filter((record) => record.userId !== activeUserId);
    if (toRemove.length === 0) return;
    const remaining: WebClubManagedComputerRoute[] = records.filter(
      (record) => record.userId === activeUserId,
    );
    for (const record of toRemove) {
      try {
        await deps.removeManagedRoute(record.environmentId, record.routeBaseUrl);
      } catch {
        remaining.push(record);
      }
    }
    writeManagedRoutes(storage, remaining);
  };

  const runSync = async (force: boolean): Promise<void> => {
    if (disposed || !deps.isCatalogReady()) return;
    const session = source.getSession();
    await cleanupForOtherUsers(session?.userId ?? null);
    if (!session || disposed) {
      setState({ syncing: false, computers: [], error: null });
      return;
    }

    setState({ syncing: true, error: null });
    try {
      const listResult = await source.listComputers(session);
      if (disposed || source.getSession()?.sessionKey !== session.sessionKey) return;
      if (!listResult.ok) {
        setState({
          syncing: false,
          ...(listResult.unauthorized ? { computers: [] } : {}),
          error: listResult.error,
        });
        return;
      }

      const { computers } = listResult;
      setState({ computers });

      const excludedEnvironmentIds = deps.readExcludedEnvironmentIds?.();
      const planned = planWebClubComputerPairings({
        computers,
        endpoints: session.endpoints,
        savedEnvironments: deps.readSavedEnvironments(),
        ...(excludedEnvironmentIds ? { excludedEnvironmentIds } : {}),
        recentAttempts,
        nowMs: now(),
        force,
      });

      let pairFailures = 0;
      for (const item of planned) {
        if (disposed || source.getSession()?.sessionKey !== session.sessionKey) return;
        recentAttempts.set(item.pairingUrl, now());
        const environmentId = await deps.pairComputer(item.pairingUrl);
        if (environmentId) {
          const latestExcluded = deps.readExcludedEnvironmentIds?.();
          if (!latestExcluded?.has(environmentId)) {
            recordManagedRoute({
              userId: session.userId,
              environmentId,
              routeBaseUrl: item.routeBaseUrl,
            });
          }
          const entry = deps.readCatalogEntries().get(environmentId);
          if (entry && !entry.enabled) {
            await deps.enableEnvironment(environmentId).catch(() => undefined);
          }
        } else {
          pairFailures += 1;
        }
      }

      if (disposed || source.getSession()?.sessionKey !== session.sessionKey) return;
      setState({
        syncing: false,
        error:
          pairFailures > 0 && planned.length === pairFailures
            ? m(
                msg(
                  "Couldn't connect to an online machine automatically. Make sure it's on and try again.",
                ),
              )
            : null,
      });
    } catch {
      if (!disposed) {
        setState({
          syncing: false,
          error: m(msg("Couldn't load machines. Check your network and try again.")),
        });
      }
    }
  };

  const sync = (options?: { readonly force?: boolean }): Promise<void> => {
    const force = options?.force === true;
    if (inFlightSync) {
      queuedSync = true;
      if (force) queuedForce = true;
      return inFlightSync;
    }
    const work = runSync(force).finally(() => {
      if (inFlightSync === work) {
        inFlightSync = null;
      }
      if ((queuedSync || queuedForce) && !disposed) {
        const nextForce = queuedForce;
        queuedSync = false;
        queuedForce = false;
        void sync(nextForce ? { force: true } : undefined);
      }
    });
    inFlightSync = work;
    return work;
  };

  const unsubscribeSession = source.subscribeSession((next) => {
    recentAttempts.clear();
    if (!next) {
      setState({ syncing: false, computers: [], error: null });
      void cleanupForOtherUsers(null);
      return;
    }
    void sync();
  });

  const unsubscribeBeforeSignOut = source.onBeforeSignOut?.(async () => {
    await cleanupForOtherUsers(null);
  });

  const unsubscribeCatalog = deps.subscribeCatalogReady?.(() => {
    if (deps.isCatalogReady()) {
      void sync();
    }
  });

  if (deps.isCatalogReady()) {
    void sync();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sync,
    cleanupForOtherUsers,
    dispose() {
      disposed = true;
      unsubscribeSession();
      unsubscribeBeforeSignOut?.();
      unsubscribeCatalog?.();
      source.dispose?.();
      listeners.clear();
    },
  };
}

function readWebSavedEnvironments(): ReadonlyArray<WebClubSavedEnvironmentSnapshot> {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const snapshots: WebClubSavedEnvironmentSnapshot[] = [];
  for (const [environmentId, entry] of catalog.entries) {
    const presentation = presentations.get(environmentId);
    const phase = presentation?.connection.phase ?? "available";
    const routeHttpBaseUrls = connectionRoutes(entry)
      .map((route) => routeHttpBaseUrl(route))
      .filter((url): url is string => url !== null);
    const sessionState = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
    const sessionSettled =
      phase === "connected" && sessionState._tag === "Success" && !sessionState.waiting;
    const hasVerifiedSettingsWriteScope =
      sessionSettled &&
      !sessionHasLegacyPermissions(sessionState.value) &&
      sessionGrantsScope(sessionState.value, AuthSettingsWriteScope);
    snapshots.push({
      environmentId,
      enabled: entry.enabled,
      phase,
      routeHttpBaseUrls,
      hasVerifiedSettingsWriteScope,
      needsScopeUpgrade: sessionSettled && !hasVerifiedSettingsWriteScope,
      isLocal:
        entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(entry.target),
    });
  }
  return snapshots;
}

function readExcludedLocalEnvironmentIds(): ReadonlySet<string> {
  const excluded = new Set<string>();
  const hostId = appAtomRegistry.get(hostEnvironmentIdAtom);
  if (hostId) excluded.add(hostId);
  const primaryId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (primaryId) excluded.add(primaryId);
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  for (const [environmentId, entry] of catalog.entries) {
    if (
      entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(entry.target)
    ) {
      excluded.add(environmentId);
    }
  }
  return excluded;
}

async function removeManagedRouteFromWebCatalog(
  environmentId: EnvironmentId,
  routeBaseUrl: string,
): Promise<void> {
  const normalizedTarget = normalizeEndpointBaseUrl(routeBaseUrl);
  if (!normalizedTarget) return;
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const entry = catalog.entries.get(environmentId);
  if (!entry) return;
  if (
    entry.target._tag === "PrimaryConnectionTarget" ||
    isDesktopLocalConnectionTarget(entry.target)
  ) {
    return;
  }
  const routes = connectionRoutes(entry);
  const matching = routes.filter((route) => {
    const base = routeHttpBaseUrl(route);
    return base !== null && normalizeEndpointBaseUrl(base) === normalizedTarget;
  });
  if (matching.length === 0) return;
  if (matching.length >= routes.length) {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId);
    return;
  }
  for (const route of matching) {
    await runAtomCommand(appAtomRegistry, environmentCatalog.removeRoute, {
      environmentId,
      routeId: connectionRouteId(route.target),
    });
  }
}

let activeCoordinator: WebClubComputerCoordinator | null = null;
const coordinatorListeners = new Set<() => void>();

export function startWebClubComputerAutoConnect(): () => void {
  if (typeof window === "undefined") return () => undefined;
  if (activeCoordinator) return () => undefined;

  let source: ClubComputerSyncSource | null = null;
  let hostIdentityReady = true;
  let resolveHostIdentity: (() => void) | null = null;

  if (isElectron) {
    const desktopBridge = window.desktopBridge;
    if (
      !desktopBridge ||
      typeof desktopBridge.getClubHubState !== "function" ||
      typeof desktopBridge.onClubHubEvent !== "function" ||
      typeof desktopBridge.listClubHubComputers !== "function"
    ) {
      return () => undefined;
    }
    source = createDesktopClubComputerSource({
      getClubHubState: desktopBridge.getClubHubState,
      onClubHubEvent: desktopBridge.onClubHubEvent,
      listClubHubComputers: desktopBridge.listClubHubComputers,
      ...(typeof desktopBridge.onClubAuthChanged === "function"
        ? { onClubAuthChanged: desktopBridge.onClubAuthChanged }
        : {}),
    });
    if (
      typeof desktopBridge.getHostEnvironmentId === "function" &&
      appAtomRegistry.get(hostEnvironmentIdAtom) === null &&
      appAtomRegistry.get(primaryEnvironmentIdAtom) === null
    ) {
      hostIdentityReady = false;
      resolveHostIdentity = () => {
        void desktopBridge
          .getHostEnvironmentId?.()
          .then((environmentId) => {
            if (environmentId) {
              appAtomRegistry.set(hostEnvironmentIdAtom, environmentId);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            hostIdentityReady = true;
            void coordinator.sync();
          });
      };
    }
  } else {
    const auth = getWebClubAuth();
    if (!auth) return () => undefined;
    source = createWebClubComputerSource(auth, globalThis.fetch.bind(globalThis));
  }

  const coordinator = createWebClubComputerCoordinator({
    source,
    readCatalogEntries: () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries,
    readSavedEnvironments: readWebSavedEnvironments,
    readExcludedEnvironmentIds: readExcludedLocalEnvironmentIds,
    isCatalogReady: () =>
      appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady && hostIdentityReady,
    subscribeCatalogReady: (listener) =>
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (next) => {
        if (next.isReady && hostIdentityReady) listener();
      }),
    pairComputer: async (pairingUrl) => {
      const result = await runAtomCommand(appAtomRegistry, connectPairing, { pairingUrl });
      return result._tag === "Success" ? result.value : null;
    },
    enableEnvironment: async (environmentId) => {
      await runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId,
        enabled: true,
      });
    },
    removeManagedRoute: removeManagedRouteFromWebCatalog,
  });

  activeCoordinator = coordinator;
  resolveHostIdentity?.();
  const unsubscribeForward = coordinator.subscribe(() => {
    for (const listener of coordinatorListeners) listener();
  });
  const onFocusOrOnline = () => {
    void coordinator.sync();
  };
  window.addEventListener("online", onFocusOrOnline);
  window.addEventListener("focus", onFocusOrOnline);

  return () => {
    window.removeEventListener("online", onFocusOrOnline);
    window.removeEventListener("focus", onFocusOrOnline);
    unsubscribeForward();
    coordinator.dispose();
    if (activeCoordinator === coordinator) {
      activeCoordinator = null;
    }
  };
}

export async function refreshWebClubComputers(options?: {
  readonly force?: boolean;
}): Promise<void> {
  if (!activeCoordinator) {
    startWebClubComputerAutoConnect();
  }
  await activeCoordinator?.sync(options);
}

export function useWebClubComputerSyncState(): WebClubComputerSyncState {
  return useSyncExternalStore(
    (listener) => {
      coordinatorListeners.add(listener);
      return () => {
        coordinatorListeners.delete(listener);
      };
    },
    () => activeCoordinator?.getState() ?? DISABLED_SYNC_STATE,
    () => DISABLED_SYNC_STATE,
  );
}

export async function createWebClubComputerEnrollment(): Promise<HubComputerEnrollmentResult> {
  if (isElectron) {
    const createEnrollment = window.desktopBridge?.createClubHubComputerEnrollment;
    if (typeof createEnrollment !== "function") {
      throw new Error(m(msg("Sign in to Club Hub to generate a machine connect command.")));
    }
    return createEnrollment();
  }
  const auth = getWebClubAuth();
  const session = auth?.getCurrentHubSession();
  if (!auth || !session) {
    throw new Error(m(msg("Sign in to Club Hub to generate a machine connect command.")));
  }
  const response = await globalThis.fetch(hubApiUrl(auth.endpoints, "computers/enrollments"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.token}`,
      "content-type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(COMPUTERS_TIMEOUT_MS),
  });
  if (response.status === 401) {
    auth.expireHubSession(session.token);
    throw new Error(m(msg("Club sign-in expired. Please sign in again.")));
  }
  if (!response.ok) {
    throw new Error(
      m(msg("Could not generate connect command (HTTP {status}).", { status: response.status })),
    );
  }
  return decodeComputerEnrollment(await response.json());
}
