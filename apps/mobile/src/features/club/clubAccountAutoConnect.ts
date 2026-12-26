import { clubStorageScope } from "../club/clubHubEnvironment";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  routeHttpBaseUrl,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  EnvironmentId,
  isRetiredClubTunnelUrl,
  type HubComputer,
  sessionGrantsScope,
  sessionHasLegacyPermissions,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as SecureStore from "expo-secure-store";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

import type * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import { pairEnvironment } from "../../state/use-remote-environment-registry";
import { workspaceConnections } from "../../state/workspace";
import { appendClubDiagnosticLog } from "./clubDiagnosticsLog";
import { ensureClubHubEnvironmentLoaded, isClubHubEnvironmentLoaded } from "./clubHubEnvironment";
import {
  configuredClubHubUrl,
  ensureClubSessionLoaded,
  getCurrentClubSession,
  normalizeClubEndpointBaseUrl,
  subscribeClubAccountClear,
  subscribeClubSession,
  syncClubComputersForSession,
  type ClubAccountConnectContext,
  type ClubAccountConnectOutcome,
  type ClubAccountSession,
  type ClubAccountSkippedRoute,
  type ClubSavedEnvironmentState,
} from "./clubAccountAuth";

const SAME_PAIRING_URL_COOLDOWN_MS = 15_000;
const MANAGED_ROUTES_STORAGE_KEY = `club.${clubStorageScope}.managed-routes.v1`;
const AUTH_PAUSED_ENVS_STORAGE_KEY = `club.${clubStorageScope}.auth-paused-envs.v1`;

export interface ManagedClubRouteRecord {
  readonly environmentId: string;
  readonly userId: string;
  readonly routeBaseUrl: string;
}

/** 按 (environmentId, userId, routeBaseUrl) 路由粒度记录 Club 托管路由，绝不误删手动路由。 */
let managedRoutesCache: ManagedClubRouteRecord[] | null = null;
/** 串行化托管路由表的所有读-改-写操作，防止并发登记覆盖丢记录。 */
let managedRoutesMutex: Promise<void> = Promise.resolve();
/** 按 (environmentId, routeBaseUrl) 串行化同路由配对，防止旧失败请求撤销新成功请求的归属。 */
const routePairingMutexByKey = new Map<string, Promise<void>>();
/** 追踪所有正在进行中的 Club 自动配对，供退出/切号清理屏障等待 settle 后再判定成功。 */
const inFlightPairings = new Set<Promise<void>>();

let autoConnectInstalled = false;
let initialAutoConnectSettled = false;
let autoConnectReconcileCount = 0;
const autoConnectPendingListeners = new Set<() => void>();

function getAutoConnectPendingSnapshot(): boolean {
  return autoConnectInstalled && (!initialAutoConnectSettled || autoConnectReconcileCount > 0);
}

function notifyAutoConnectPendingListeners(): void {
  for (const listener of autoConnectPendingListeners) listener();
}

function subscribeAutoConnectPending(listener: () => void): () => void {
  autoConnectPendingListeners.add(listener);
  return () => {
    autoConnectPendingListeners.delete(listener);
  };
}

export function useClubAccountAutoConnectPending(): boolean {
  return useSyncExternalStore(
    subscribeAutoConnectPending,
    getAutoConnectPendingSnapshot,
    getAutoConnectPendingSnapshot,
  );
}

async function withRoutePairingLock<T>(
  environmentId: string,
  routeBaseUrl: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!routeBaseUrl) return fn();
  const key = `${environmentId}\u0000${routeBaseUrl}`;
  const previous = routePairingMutexByKey.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  routePairingMutexByKey.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (routePairingMutexByKey.get(key) === tail) {
      routePairingMutexByKey.delete(key);
    }
  }
}

async function withManagedRoutesLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = managedRoutesMutex;
  let release!: () => void;
  managedRoutesMutex = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

function managedRouteKey(record: ManagedClubRouteRecord): string {
  return `${record.userId}\u0000${record.environmentId}\u0000${record.routeBaseUrl}`;
}

/**
 * 读取托管路由表（Fail-Closed）：SecureStore 读失败或数据损坏时直接抛错，绝不伪造空表放行清理。
 */
async function loadManagedRoutesUnlocked(): Promise<ManagedClubRouteRecord[]> {
  if (managedRoutesCache) return [...managedRoutesCache];
  const raw = await SecureStore.getItemAsync(MANAGED_ROUTES_STORAGE_KEY);
  const list: ManagedClubRouteRecord[] = [];
  const seen = new Set<string>();
  if (raw !== null) {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("托管路由归属数据损坏。");
    }
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).environmentId === "string" &&
        typeof (item as Record<string, unknown>).userId === "string" &&
        typeof (item as Record<string, unknown>).routeBaseUrl === "string"
      ) {
        const record: ManagedClubRouteRecord = {
          environmentId: (item as Record<string, string>).environmentId!,
          userId: (item as Record<string, string>).userId!,
          routeBaseUrl: (item as Record<string, string>).routeBaseUrl!,
        };
        const key = managedRouteKey(record);
        if (!seen.has(key)) {
          seen.add(key);
          list.push(record);
        }
      }
    }
  }
  managedRoutesCache = list;
  return [...list];
}

/**
 * 持久化托管路由表（Fail-Closed）：仅在 SecureStore 成功落盘后才更新内存缓存，失败直接抛出阻断配对/放行。
 */
async function persistManagedRoutesUnlocked(records: ManagedClubRouteRecord[]): Promise<void> {
  if (records.length === 0) {
    await SecureStore.deleteItemAsync(MANAGED_ROUTES_STORAGE_KEY);
  } else {
    await SecureStore.setItemAsync(MANAGED_ROUTES_STORAGE_KEY, JSON.stringify(records));
  }
  managedRoutesCache = [...records];
}

export async function recordClubManagedRoute(
  environmentId: string,
  ownerUserId: string,
  routeBaseUrl: string,
): Promise<boolean> {
  const normalized = normalizeClubEndpointBaseUrl(routeBaseUrl);
  if (!normalized) return false;
  return withManagedRoutesLock(async () => {
    const records = await loadManagedRoutesUnlocked();
    const next: ManagedClubRouteRecord = {
      environmentId,
      userId: ownerUserId,
      routeBaseUrl: normalized,
    };
    const key = managedRouteKey(next);
    if (records.some((item) => managedRouteKey(item) === key)) return false;
    await persistManagedRoutesUnlocked([...records, next]);
    return true;
  });
}

async function deleteClubManagedRoute(
  environmentId: string,
  ownerUserId: string,
  routeBaseUrl: string,
): Promise<void> {
  const normalized = normalizeClubEndpointBaseUrl(routeBaseUrl);
  if (!normalized) return;
  await withManagedRoutesLock(async () => {
    const records = await loadManagedRoutesUnlocked();
    const key = managedRouteKey({ environmentId, userId: ownerUserId, routeBaseUrl: normalized });
    const remaining = records.filter((item) => managedRouteKey(item) !== key);
    if (remaining.length !== records.length) {
      await persistManagedRoutesUnlocked(remaining);
    }
  });
}

export async function getManagedRoutesSnapshotForTest(): Promise<
  readonly ManagedClubRouteRecord[]
> {
  return withManagedRoutesLock(() => loadManagedRoutesUnlocked());
}

export function resetManagedEnvironmentsForTest(): void {
  managedRoutesCache = null;
  managedRoutesMutex = Promise.resolve();
  routePairingMutexByKey.clear();
  inFlightPairings.clear();
}

export type ClubAutoConnectTrigger =
  | "launch"
  | "catalog-ready"
  | "foreground"
  | "network-online"
  | "environment-unhealthy"
  | "scope-upgrade";

export function readClubSavedEnvironments(): ReadonlyArray<ClubSavedEnvironmentState> {
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return environments.map((environment) => {
    const entry = catalog.entries.get(environment.environmentId);
    const routeHttpBaseUrls = entry
      ? connectionRoutes(entry)
          .map((route) => routeHttpBaseUrl(route))
          .filter((url): url is string => url !== null)
      : environment.displayUrl
        ? [environment.displayUrl]
        : [];
    const sessionState = appAtomRegistry.get(
      environmentSession.sessionStateAtom(environment.environmentId),
    );
    const sessionSettled =
      environment.connectionState === "connected" &&
      sessionState._tag === "Success" &&
      !sessionState.waiting;
    const hasVerifiedSettingsWriteScope =
      sessionSettled &&
      !sessionHasLegacyPermissions(sessionState.value) &&
      sessionGrantsScope(sessionState.value, AuthSettingsWriteScope);
    const needsScopeUpgrade = sessionSettled && !hasVerifiedSettingsWriteScope;
    return {
      environmentId: environment.environmentId,
      isEnabled: environment.isEnabled,
      connectionState: environment.connectionState,
      routeHttpBaseUrls,
      needsScopeUpgrade,
      hasVerifiedSettingsWriteScope,
    };
  });
}

function isUnhealthyEnabledEnvironment(environment: ClubSavedEnvironmentState): boolean {
  return (
    environment.isEnabled &&
    (environment.connectionState === "offline" ||
      environment.connectionState === "reconnecting" ||
      environment.connectionState === "error")
  );
}

/**
 * 按路由粒度移除 Club 托管路由：有其他手动路由时仅删托管路由并保留草稿/待发，无剩余路由时原子移除电脑。
 */
async function removeSavedRouteByBaseUrl(
  environmentId: EnvironmentId,
  routeBaseUrl: string,
): Promise<boolean> {
  const normalizedTarget = normalizeClubEndpointBaseUrl(routeBaseUrl);
  if (!normalizedTarget) return true;
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (!entry) return true;
  const matchingRoutes = connectionRoutes(entry).filter((route) => {
    const url = routeHttpBaseUrl(route);
    return url !== null && normalizeClubEndpointBaseUrl(url) === normalizedTarget;
  });
  if (matchingRoutes.length === 0) return true;

  for (const route of matchingRoutes) {
    const routeId = connectionRouteId(route.target);
    const result = await runAtomCommand(
      appAtomRegistry,
      environmentCatalog.removeRoute,
      { environmentId, routeId },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      const latest = appAtomRegistry
        .get(environmentCatalog.catalogValueAtom)
        .entries.get(environmentId);
      const stillPresent =
        latest !== undefined &&
        connectionRoutes(latest).some((candidate) => {
          const url = routeHttpBaseUrl(candidate);
          return url !== null && normalizeClubEndpointBaseUrl(url) === normalizedTarget;
        });
      if (stillPresent) return false;
    }
  }
  return true;
}

/**
 * 退出或切号清理指定 Club 账号的全部托管路由（Fail-Closed）：
 * 1. 先屏障等待所有在途配对 settle；
 * 2. 仅清理明确登记在该 Club 账号名下的托管路由，绝不误删旧版或新版手动添加的电脑与草稿；
 * 3. 若安全存储读写异常或任意一条路由删除失败，返回 false 保留归属与上一账号记录。
 */
export async function removeManagedClubEnvironmentsForUser(
  ownerUserId: string,
  removeRouteImpl: (
    environmentId: EnvironmentId,
    routeBaseUrl: string,
  ) => Promise<boolean> = removeSavedRouteByBaseUrl,
): Promise<boolean> {
  while (inFlightPairings.size > 0) {
    await Promise.allSettled(inFlightPairings);
  }

  let targets: ManagedClubRouteRecord[];
  try {
    const records = await withManagedRoutesLock(() => loadManagedRoutesUnlocked());
    targets = records.filter((record) => record.userId === ownerUserId);
  } catch {
    return false;
  }

  if (targets.length === 0) return true;

  let allRemoved = true;
  for (const target of targets) {
    const removedTarget = await withRoutePairingLock(
      target.environmentId,
      target.routeBaseUrl,
      async () => {
        const removed = await removeRouteImpl(
          EnvironmentId.make(target.environmentId),
          target.routeBaseUrl,
        ).catch(() => false);
        if (!removed) return false;
        const targetKey = managedRouteKey(target);
        try {
          await withManagedRoutesLock(async () => {
            const latest = await loadManagedRoutesUnlocked();
            await persistManagedRoutesUnlocked(
              latest.filter((item) => managedRouteKey(item) !== targetKey),
            );
          });
          return true;
        } catch {
          return false;
        }
      },
    );
    if (!removedTarget) {
      allRemoved = false;
    }
  }
  return allRemoved;
}

export interface ClubAutoConnectCoordinatorDeps {
  readonly isCatalogReady: () => boolean;
  readonly isNetworkOnline: () => boolean;
  readonly isAppActive: () => boolean;
  readonly getSession: () => ClubAccountSession | null;
  readonly readSavedEnvironments: () => ReadonlyArray<ClubSavedEnvironmentState>;
  readonly connectPairingUrl: (
    pairingUrl: string,
    expectedEnvironmentId: EnvironmentId,
    context?: ClubAccountConnectContext,
  ) => Promise<ClubAccountConnectOutcome>;
  readonly onUnauthorized?: (session: ClubAccountSession) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export function createClubAccountAutoConnectCoordinator(deps: ClubAutoConnectCoordinatorDeps) {
  const now = deps.now ?? (() => Date.now());
  let inFlight: Promise<void> | null = null;
  let pendingFollowUp: ClubAutoConnectTrigger | null = null;
  let lastSessionKey: string | null = null;
  const lastAttemptByComputerId = new Map<
    string,
    { readonly pairingUrl: string; readonly attemptedAt: number }
  >();
  // 升级配对成功后按地址去重，避免一次性票据轮换时反复重配仍可用的旧连接。
  const pairedScopeUpgradeBaseUrlByComputerId = new Map<string, string>();
  let previousUnhealthyIds = new Set<string>();
  let previousNeedsUpgradeIds = new Set<string>();

  const sessionKey = (session: ClubAccountSession | null) =>
    session ? `${session.hubUrl}\u0000${session.token}` : null;

  const run = (trigger: ClubAutoConnectTrigger): Promise<void> => {
    if (inFlight) {
      if (
        trigger === "environment-unhealthy" ||
        trigger === "network-online" ||
        trigger === "scope-upgrade"
      ) {
        pendingFollowUp = trigger;
      }
      return inFlight;
    }
    if (!deps.isCatalogReady() || !deps.isNetworkOnline()) return Promise.resolve();
    if (trigger !== "launch" && trigger !== "catalog-ready" && !deps.isAppActive()) {
      return Promise.resolve();
    }
    const session = deps.getSession();
    const key = sessionKey(session);
    if (!session || !key) {
      lastSessionKey = null;
      lastAttemptByComputerId.clear();
      pairedScopeUpgradeBaseUrlByComputerId.clear();
      return Promise.resolve();
    }
    if (lastSessionKey !== key) {
      lastSessionKey = key;
      lastAttemptByComputerId.clear();
      pairedScopeUpgradeBaseUrlByComputerId.clear();
    }

    inFlight = syncClubComputersForSession({
      session,
      readSavedEnvironments: deps.readSavedEnvironments,
      connectPairingUrl: (pairingUrl, environmentId, context) => {
        lastAttemptByComputerId.set(environmentId, { pairingUrl, attemptedAt: now() });
        return deps.connectPairingUrl(pairingUrl, environmentId, context);
      },
      fetchImpl: deps.fetchImpl,
      isSessionCurrent: () => sessionKey(deps.getSession()) === key,
      ...(deps.onUnauthorized ? { onUnauthorized: () => deps.onUnauthorized!(session) } : {}),
      filterCandidate: (computer) => {
        const recent = lastAttemptByComputerId.get(computer.id);
        return !(
          recent &&
          recent.pairingUrl === computer.pairingUrl &&
          now() - recent.attemptedAt < SAME_PAIRING_URL_COOLDOWN_MS
        );
      },
      pairedScopeUpgradeBaseUrlByComputerId,
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        inFlight = null;
        const followUp = pendingFollowUp;
        pendingFollowUp = null;
        if (followUp) {
          void run(followUp);
        }
      });
    return inFlight;
  };

  const onEnvironmentsChanged = (environments: ReadonlyArray<ClubSavedEnvironmentState>) => {
    const nextUnhealthyIds = new Set(
      environments.filter(isUnhealthyEnabledEnvironment).map((entry) => entry.environmentId),
    );
    let newlyUnhealthy = false;
    for (const id of nextUnhealthyIds) {
      if (!previousUnhealthyIds.has(id)) {
        newlyUnhealthy = true;
        break;
      }
    }
    previousUnhealthyIds = nextUnhealthyIds;

    const nextUpgradeIds = new Set(
      environments
        .filter(
          (entry) =>
            entry.isEnabled && entry.connectionState === "connected" && entry.needsScopeUpgrade,
        )
        .map((entry) => entry.environmentId),
    );
    let newlyNeedsUpgrade = false;
    for (const id of nextUpgradeIds) {
      if (!previousNeedsUpgradeIds.has(id)) {
        newlyNeedsUpgrade = true;
        break;
      }
    }
    previousNeedsUpgradeIds = nextUpgradeIds;

    if (newlyUnhealthy) {
      return run("environment-unhealthy");
    }
    if (newlyNeedsUpgrade) {
      return run("scope-upgrade");
    }
    return Promise.resolve();
  };

  const resetForSignedOut = () => {
    lastSessionKey = null;
    pendingFollowUp = null;
    lastAttemptByComputerId.clear();
    pairedScopeUpgradeBaseUrlByComputerId.clear();
  };

  return {
    run,
    onEnvironmentsChanged,
    resetForSignedOut,
  };
}

const DIRECT_PREFERRED_ROUTE_KINDS = new Set(["loopback", "lan", "tailnet", "vpn"]);

async function promoteRouteForBaseUrl(
  expectedEnvironmentId: EnvironmentId,
  targetBase: string,
): Promise<boolean> {
  const entry = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(expectedEnvironmentId);
  if (!entry) return true;
  const routes = connectionRoutes(entry);
  const matchingIndex = routes.findIndex((route) => {
    const url = routeHttpBaseUrl(route);
    return url !== null && normalizeClubEndpointBaseUrl(url) === targetBase;
  });
  if (matchingIndex <= 0) return true;
  const matchingRoute = routes[matchingIndex];
  if (!matchingRoute) return true;
  // 保留更快的私网局域网/Tailnet 直连路由在最前，仅把中继路由提到旧中继或公网路由之前。
  const insertIndex = DIRECT_PREFERRED_ROUTE_KINDS.has(connectionRouteKind(matchingRoute))
    ? 0
    : routes.findIndex((route) => !DIRECT_PREFERRED_ROUTE_KINDS.has(connectionRouteKind(route)));
  if (insertIndex === -1 || insertIndex >= matchingIndex) return true;
  const routeIds = routes.map((route) => connectionRouteId(route.target));
  const [preferred] = routeIds.splice(matchingIndex, 1);
  if (preferred === undefined) return true;
  routeIds.splice(insertIndex, 0, preferred);
  const result = await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.reorderRoutes,
    { environmentId: expectedEnvironmentId, routeIds },
    { reportFailure: false },
  );
  return result._tag === "Success";
}

export interface ConnectClubComputerDeps {
  readonly pairImpl?: typeof pairEnvironment;
  readonly removeRouteImpl?: (
    environmentId: EnvironmentId,
    routeBaseUrl: string,
  ) => Promise<boolean>;
  readonly promoteRouteImpl?: (
    expectedEnvironmentId: EnvironmentId,
    targetBase: string,
  ) => Promise<boolean>;
  readonly readSavedEnvironments?: () => ReadonlyArray<ClubSavedEnvironmentState>;
}

/** 配对 Hub 在线入口：串行持久化归属（Fail-Closed），不覆写同地址手动路由，退出/切号时回滚。 */
export async function connectClubComputerPairingUrl(
  pairingUrl: string,
  expectedEnvironmentId: EnvironmentId,
  context?: ClubAccountConnectContext,
  deps?: ConnectClubComputerDeps,
): Promise<ClubAccountConnectOutcome> {
  const pairImpl = deps?.pairImpl ?? pairEnvironment;
  const removeRouteImpl = deps?.removeRouteImpl ?? removeSavedRouteByBaseUrl;
  const promoteImpl = deps?.promoteRouteImpl ?? promoteRouteForBaseUrl;
  const readSavedEnvironments = deps?.readSavedEnvironments ?? readClubSavedEnvironments;

  const ownerUserId = context?.ownerUserId ?? getCurrentClubSession()?.user.id;
  const sessionAtStart = getCurrentClubSession();
  const isCurrent =
    context?.isSessionCurrent ??
    (() => {
      if (!sessionAtStart) return true;
      const nowSession = getCurrentClubSession();
      return (
        nowSession !== null &&
        nowSession.token === sessionAtStart.token &&
        nowSession.hubUrl === sessionAtStart.hubUrl &&
        nowSession.user.id === sessionAtStart.user.id
      );
    });

  if (!isCurrent()) {
    return { ok: false, error: null };
  }

  const targetBase = normalizeClubEndpointBaseUrl(pairingUrl);
  let releaseBarrier!: () => void;
  const barrierPromise = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  inFlightPairings.add(barrierPromise);

  try {
    return await withRoutePairingLock(expectedEnvironmentId, targetBase, async () => {
      if (!isCurrent()) {
        return { ok: false, error: null };
      }
      let addedNewRecord = false;
      if (ownerUserId && targetBase) {
        try {
          const registration = await withManagedRoutesLock(async () => {
            const existingRecords = await loadManagedRoutesUnlocked();
            const alreadyManagedByUser = existingRecords.some(
              (record) =>
                record.environmentId === expectedEnvironmentId &&
                record.userId === ownerUserId &&
                record.routeBaseUrl === targetBase,
            );
            const savedEnvironment = readSavedEnvironments().find(
              (environment) => environment.environmentId === expectedEnvironmentId,
            );
            const hasSameRoute = (savedEnvironment?.routeHttpBaseUrls ?? []).some(
              (routeUrl) => normalizeClubEndpointBaseUrl(routeUrl) === targetBase,
            );
            // 未登记在托管表中的同地址路由视为用户手动连接（即使权限较低也不静默接管），
            // 仅当用户显式确认替换时才允许以 Club 凭据接管并登记托管。
            if (!alreadyManagedByUser && hasSameRoute && !context?.allowReplaceExistingSameRoute) {
              return "skip-manual" as const;
            }
            if (alreadyManagedByUser) {
              return "existing" as const;
            }
            await persistManagedRoutesUnlocked([
              ...existingRecords,
              {
                environmentId: expectedEnvironmentId,
                userId: ownerUserId,
                routeBaseUrl: targetBase,
              },
            ]);
            return "added" as const;
          });
          if (registration === "skip-manual") {
            return {
              ok: false,
              error: null,
              skippedExistingSameRoute: {
                environmentId: expectedEnvironmentId,
                routeBaseUrl: targetBase,
              },
            };
          }
          addedNewRecord = registration === "added";
        } catch {
          // 归属表读/写失败时绝不继续写入高权限电脑连接。
          return {
            ok: false,
            error: m(
              msg(
                "Secure storage isn't available, so the machine connection owner can't be saved.",
              ),
            ),
          };
        }
      }

      const activeHubBase = sessionAtStart
        ? normalizeClubEndpointBaseUrl(sessionAtStart.hubUrl)
        : null;
      const isVerifiedClubHubRelay =
        targetBase !== null &&
        activeHubBase !== null &&
        targetBase.toLowerCase().startsWith(`${activeHubBase.toLowerCase()}/api/hub/relay/`);
      const outcome = deps?.pairImpl
        ? await pairImpl(pairingUrl, expectedEnvironmentId)
        : await pairEnvironment(
            pairingUrl,
            expectedEnvironmentId,
            isVerifiedClubHubRelay ? { clubHubRelay: true } : undefined,
          );
      if (!isCurrent()) {
        if (outcome.ok && targetBase) {
          const rolledBack = await removeRouteImpl(expectedEnvironmentId, targetBase).catch(
            () => false,
          );
          if (rolledBack && ownerUserId) {
            await deleteClubManagedRoute(expectedEnvironmentId, ownerUserId, targetBase).catch(
              () => undefined,
            );
          }
          if (!rolledBack && ownerUserId) {
            await recordClubManagedRoute(expectedEnvironmentId, ownerUserId, targetBase).catch(
              () => undefined,
            );
          }
        } else if (!outcome.ok && addedNewRecord && ownerUserId && targetBase) {
          await deleteClubManagedRoute(expectedEnvironmentId, ownerUserId, targetBase).catch(
            () => undefined,
          );
        }
        return { ok: false, error: null };
      }

      if (!outcome.ok) {
        if (addedNewRecord && ownerUserId && targetBase) {
          await deleteClubManagedRoute(expectedEnvironmentId, ownerUserId, targetBase).catch(
            () => undefined,
          );
        }
        return outcome;
      }

      if (targetBase) {
        const reordered = await promoteImpl(expectedEnvironmentId, targetBase);
        if (!reordered) {
          await promoteImpl(expectedEnvironmentId, targetBase);
        }
      }
      return outcome;
    });
  } finally {
    inFlightPairings.delete(barrierPromise);
    releaseBarrier();
  }
}

export function isMismatchedClubHubRelayUrl(
  rawUrl: string,
  expectedHubUrl: string | null = configuredClubHubUrl(),
): boolean {
  if (!expectedHubUrl) return false;
  const normalizedUrl = normalizeClubEndpointBaseUrl(rawUrl);
  const normalizedHub = normalizeClubEndpointBaseUrl(expectedHubUrl);
  if (!normalizedUrl || !normalizedHub) return false;
  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return false;
  }
  if (!/\/api\/hub\/relay(?:\/|$)/i.test(parsed.pathname)) return false;
  const expectedPrefix = `${normalizedHub}/api/hub/relay/`;
  return !normalizedUrl.toLowerCase().startsWith(expectedPrefix.toLowerCase());
}

/**
 * 清理指向其他 Hub 环境的旧中继路由（例如 UAT 覆盖安装生产包后遗留的 galley-la-stage 中继），
 * 避免未登录生产账号时仍在后台自动连着旧环境电脑。
 */
async function purgeObsoleteClubRoutes(
  expectedHubUrl?: string | null,
): Promise<{ readonly removedCount: number; readonly complete: boolean }> {
  let targetHubUrl: string | null;
  if (expectedHubUrl !== undefined) {
    targetHubUrl = expectedHubUrl;
  } else {
    await ensureClubHubEnvironmentLoaded();
    if (!isClubHubEnvironmentLoaded()) return { removedCount: 0, complete: false };
    targetHubUrl = configuredClubHubUrl();
  }
  if (!targetHubUrl) return { removedCount: 0, complete: false };
  const isObsolete = (url: string) =>
    isRetiredClubTunnelUrl(url) || isMismatchedClubHubRelayUrl(url, targetHubUrl);
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const failedRoutes = new Map<string, Set<string>>();
  let removedCount = 0;
  let complete = true;
  for (const [environmentId, entry] of catalog.entries) {
    const obsoleteRoutes = connectionRoutes(entry).filter((route) => {
      const url = routeHttpBaseUrl(route);
      return url !== null && isObsolete(url);
    });
    for (const route of obsoleteRoutes) {
      const routeId = connectionRouteId(route.target);
      const result = await runAtomCommand(
        appAtomRegistry,
        environmentCatalog.removeRoute,
        { environmentId, routeId },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        removedCount += 1;
      } else {
        complete = false;
        const failed = failedRoutes.get(environmentId) ?? new Set<string>();
        const baseUrl = normalizeClubEndpointBaseUrl(routeHttpBaseUrl(route) ?? "");
        if (baseUrl !== null) failed.add(baseUrl);
        failedRoutes.set(environmentId, failed);
      }
    }
  }
  try {
    await withManagedRoutesLock(async () => {
      const records = await loadManagedRoutesUnlocked();
      const remaining = records.filter((record) => {
        if (!isObsolete(record.routeBaseUrl)) return true;
        const baseUrl = normalizeClubEndpointBaseUrl(record.routeBaseUrl);
        return baseUrl !== null && (failedRoutes.get(record.environmentId)?.has(baseUrl) ?? false);
      });
      if (remaining.length !== records.length) {
        await persistManagedRoutesUnlocked(remaining);
      }
    });
  } catch {
    complete = false;
  }
  if (removedCount > 0) {
    appendClubDiagnosticLog("info", `[account] 已清理 ${removedCount} 条旧机器连接地址`);
  }
  return { removedCount, complete };
}

export async function purgeMismatchedHubRelayRoutes(
  expectedHubUrl?: string | null,
): Promise<number> {
  const result = await purgeObsoleteClubRoutes(expectedHubUrl);
  return result.removedCount;
}

let authPausedEnvsMutex: Promise<void> = Promise.resolve();

async function withAuthPausedEnvsLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = authPausedEnvsMutex;
  let release!: () => void;
  authPausedEnvsMutex = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function loadAuthPausedEnvironmentIdsUnlocked(): Promise<string[]> {
  try {
    const raw = await SecureStore.getItemAsync(AUTH_PAUSED_ENVS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter((item): item is string => typeof item === "string" && item.length > 0),
      ),
    ];
  } catch {
    return [];
  }
}

async function saveAuthPausedEnvironmentIdsUnlocked(ids: readonly string[]): Promise<void> {
  try {
    if (ids.length === 0) {
      await SecureStore.deleteItemAsync(AUTH_PAUSED_ENVS_STORAGE_KEY);
    } else {
      await SecureStore.setItemAsync(
        AUTH_PAUSED_ENVS_STORAGE_KEY,
        JSON.stringify([...new Set(ids)]),
      );
    }
  } catch {
    // 忽略安全存储异常，不阻断连接暂停与恢复。
  }
}

/**
 * Club 未登录时暂停全部已启用电脑连接，确保未登录状态下不会在后台保持或重连电脑；
 * 仅记录本次因未登录被暂停的电脑 ID，避免覆盖用户主动关闭的偏好。
 */
export async function pauseClubEnvironmentsForSignedOut(deps?: {
  readonly readCatalog?: () => {
    readonly isReady: boolean;
    readonly entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>;
  };
  readonly setEnabledImpl?: (environmentId: EnvironmentId, enabled: boolean) => Promise<boolean>;
}): Promise<number> {
  if (!configuredClubHubUrl()) return 0;
  return withAuthPausedEnvsLock(async () => {
    const catalog = deps?.readCatalog
      ? deps.readCatalog()
      : appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return 0;
    const enabledIds = [...catalog.entries.entries()]
      .filter(([, entry]) => entry.enabled)
      .map(([environmentId]) => environmentId);
    if (enabledIds.length === 0) return 0;

    const existingPaused = await loadAuthPausedEnvironmentIdsUnlocked();
    const pausedSet = new Set(existingPaused);
    let pausedCount = 0;
    for (const environmentId of enabledIds) {
      const ok = deps?.setEnabledImpl
        ? await deps.setEnabledImpl(environmentId, false)
        : (
            await runAtomCommand(
              appAtomRegistry,
              environmentCatalog.setEnabled,
              { environmentId, enabled: false },
              { reportFailure: false },
            )
          )._tag === "Success";
      if (ok) {
        pausedSet.add(environmentId);
        pausedCount += 1;
      }
    }
    await saveAuthPausedEnvironmentIdsUnlocked([...pausedSet]);
    if (pausedCount > 0) {
      appendClubDiagnosticLog("info", `[account] 未登录状态下已暂停 ${pausedCount} 台机器连接`);
    }
    return pausedCount;
  });
}

export async function resumeAuthPausedClubEnvironments(deps?: {
  readonly readCatalog?: () => {
    readonly isReady: boolean;
    readonly entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>;
  };
  readonly setEnabledImpl?: (environmentId: EnvironmentId, enabled: boolean) => Promise<boolean>;
}): Promise<number> {
  if (!configuredClubHubUrl()) return 0;
  return withAuthPausedEnvsLock(async () => {
    const catalog = deps?.readCatalog
      ? deps.readCatalog()
      : appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return 0;
    const pausedIds = await loadAuthPausedEnvironmentIdsUnlocked();
    if (pausedIds.length === 0) return 0;

    const remaining: string[] = [];
    let resumedCount = 0;
    for (const rawId of pausedIds) {
      const environmentId = EnvironmentId.make(rawId);
      const entry = catalog.entries.get(environmentId);
      if (!entry) continue;
      if (entry.enabled) {
        resumedCount += 1;
        continue;
      }
      const ok = deps?.setEnabledImpl
        ? await deps.setEnabledImpl(environmentId, true)
        : (
            await runAtomCommand(
              appAtomRegistry,
              environmentCatalog.setEnabled,
              { environmentId, enabled: true },
              { reportFailure: false },
            )
          )._tag === "Success";
      if (ok) {
        resumedCount += 1;
      } else {
        remaining.push(rawId);
      }
    }
    await saveAuthPausedEnvironmentIdsUnlocked(remaining);
    return resumedCount;
  });
}

/**
 * 界面交互式同步电脑（设置「同步电脑」、我的电脑刷新、新建 Agent 升级权限共用）：
 * 默认绝不替换未登记托管的同地址连接；若首次发现跳过项，确认范围严格绑定首次命中的
 * 具体 (environmentId, routeBaseUrl) 列表（同一地址可刷新令牌，绝不扩大到第二次查询新出现的电脑）；
 * 重新关联完成后如实校验权限状态，若旧桌面端仍签发低权限会话则明确提示升级电脑端。
 */
export async function runInteractiveClubComputerSync(input: {
  readonly refreshComputers: (options?: {
    readonly replaceExistingSameRoutes?: ReadonlyArray<ClubAccountSkippedRoute>;
    readonly filterCandidate?: (computer: HubComputer & { readonly pairingUrl: string }) => boolean;
  }) => Promise<{
    readonly total: number;
    readonly connected: number;
    readonly skippedExistingSameRoutes: ReadonlyArray<ClubAccountSkippedRoute>;
    readonly error: string | null;
  }>;
  readonly readSavedEnvironments?: () => ReadonlyArray<ClubSavedEnvironmentState>;
  readonly confirm: typeof Dialog.confirm;
  readonly alert: typeof Dialog.alert;
  readonly silentNoChange?: boolean;
  readonly filterCandidate?: (computer: HubComputer & { readonly pairingUrl: string }) => boolean;
}): Promise<void> {
  await purgeObsoleteClubRoutes().catch(() => undefined);
  const sessionAtPrompt = getCurrentClubSession();
  const outcome = await input.refreshComputers(
    input.filterCandidate ? { filterCandidate: input.filterCandidate } : undefined,
  );
  if (outcome.error) {
    if (!input.silentNoChange) {
      input.alert(m(msg("Couldn't sync machines")), outcome.error);
    }
    return;
  }
  if (outcome.skippedExistingSameRoutes.length > 0) {
    const approvedRoutes = outcome.skippedExistingSameRoutes;
    const approvedKeySet = new Set(
      approvedRoutes.map((route) => `${route.environmentId}\u0000${route.routeBaseUrl}`),
    );
    const approvedEnvIds = new Set(approvedRoutes.map((route) => route.environmentId));
    const count = approvedRoutes.length;
    const message =
      outcome.connected > 0
        ? m(
            msg(
              "Connected {connected, plural, one {{connected} online machine} other {{connected} online machines}} automatically. {count, plural, one {{count} machine already has} other {{count} machines already have}} a connection at the same address and must be relinked through Club to update permissions or come back online. Confirming replaces only {count, plural, one {this connection} other {these {count} connections}} with Club-managed connections (removed when you sign out of Club); canceling keeps the existing connections.",
              { connected: outcome.connected, count },
            ),
          )
        : m(
            msg(
              "{count, plural, one {{count} machine already has} other {{count} machines already have}} a connection at the same address and must be relinked through Club to update permissions or come back online. Confirming replaces only {count, plural, one {this connection} other {these {count} connections}} with Club-managed connections (removed when you sign out of Club); canceling keeps the existing connections.",
              { count },
            ),
          );
    input.confirm({
      title: m(msg("Relink existing machine connections?")),
      message,
      confirmText: m(msg("Relink")),
      cancelText: m(msg("Keep existing connections")),
      onConfirm: () => {
        void (async () => {
          if (sessionAtPrompt) {
            const latest = getCurrentClubSession();
            if (
              !latest ||
              latest.user.id !== sessionAtPrompt.user.id ||
              latest.hubUrl !== sessionAtPrompt.hubUrl
            ) {
              input.alert(
                m(msg("Account changed")),
                m(msg("Your Club sign-in changed, so the connections weren't replaced.")),
              );
              return;
            }
          }
          const retry = await input.refreshComputers({
            replaceExistingSameRoutes: approvedRoutes,
            filterCandidate: (computer) => {
              const base = normalizeClubEndpointBaseUrl(computer.pairingUrl);
              return (
                base !== null &&
                approvedKeySet.has(`${computer.id}\u0000${base}`) &&
                (input.filterCandidate ? input.filterCandidate(computer) : true)
              );
            },
          });
          if (retry.error) {
            input.alert(m(msg("Relink failed")), retry.error);
            return;
          }
          if (retry.connected === 0) {
            input.alert(
              m(msg("Couldn't relink")),
              m(
                msg(
                  "Make sure Club on the machine is updated to the latest version and online, then try again.",
                ),
              ),
            );
            return;
          }
          const savedAfter = (input.readSavedEnvironments?.() ?? []).filter((entry) =>
            approvedEnvIds.has(entry.environmentId),
          );
          const stillNeedsUpgrade = savedAfter.some((entry) => entry.needsScopeUpgrade);
          if (stillNeedsUpgrade) {
            input.alert(
              m(msg("Machine still has old permissions")),
              m(
                msg(
                  "The connection is back, but the machine still grants old permissions, so you can't create Agents yet. Update Club on the machine to the latest version, then try again.",
                ),
              ),
            );
            return;
          }
          const verifiedFullScope =
            savedAfter.length > 0 &&
            savedAfter.every((entry) => entry.hasVerifiedSettingsWriteScope === true);
          if (verifiedFullScope) {
            input.alert(
              m(msg("Connection upgraded")),
              m(
                msg(
                  "Relinked {count, plural, one {{count} machine} other {{count} machines}} through Club and updated connection permissions.",
                  { count: retry.connected },
                ),
              ),
            );
          } else {
            input.alert(
              m(msg("Machines relinked")),
              m(
                msg(
                  "Relinked {count, plural, one {{count} machine} other {{count} machines}} through Club. If you still can't create Agents, make sure Club on the machine is updated to the latest version.",
                  { count: retry.connected },
                ),
              ),
            );
          }
        })();
      },
    });
    return;
  }
  if (outcome.connected > 0) {
    if (!input.silentNoChange) {
      input.alert(
        m(msg("Machines linked")),
        m(
          msg(
            "Connected {count, plural, one {{count} online machine} other {{count} online machines}} automatically.",
            { count: outcome.connected },
          ),
        ),
      );
    }
    return;
  }
  if (!input.silentNoChange) {
    if (outcome.total === 0) {
      input.alert(
        m(msg("No online machines found")),
        m(msg("Sign in to Club on your machine with the same Club account first.")),
      );
    } else {
      input.alert(
        m(msg("No new machines")),
        m(msg("There are no new online machines to connect for this account.")),
      );
    }
  }
}

export function installClubAccountAutoConnect(): () => void {
  if (!configuredClubHubUrl()) return () => {};
  autoConnectInstalled = true;
  initialAutoConnectSettled = false;
  autoConnectReconcileCount = 0;
  notifyAutoConnectPendingListeners();

  let currentAppState: string = AppState.currentState ?? "active";
  let previousNetworkStatus = appAtomRegistry.get(environmentCatalog.networkStatusValueAtom);

  const coordinator = createClubAccountAutoConnectCoordinator({
    isCatalogReady: () => appAtomRegistry.get(workspaceConnections.isReadyAtom),
    isNetworkOnline: () =>
      appAtomRegistry.get(environmentCatalog.networkStatusValueAtom) !== "offline",
    isAppActive: () => currentAppState === "active",
    getSession: getCurrentClubSession,
    readSavedEnvironments: readClubSavedEnvironments,
    connectPairingUrl: connectClubComputerPairingUrl,
  });

  let sessionResolved = false;
  let lastPurgedHubUrl: string | null = null;
  let purgeInFlight: Promise<void> | null = null;

  const ensureRoutesPurgedForCurrentHub = (): Promise<void> => {
    if (!appAtomRegistry.get(workspaceConnections.isReadyAtom)) {
      return Promise.resolve();
    }
    if (isClubHubEnvironmentLoaded()) {
      const loadedHubUrl = configuredClubHubUrl();
      if (!loadedHubUrl || lastPurgedHubUrl === loadedHubUrl) return Promise.resolve();
    }
    if (!purgeInFlight) {
      purgeInFlight = (async () => {
        await ensureClubHubEnvironmentLoaded();
        if (!isClubHubEnvironmentLoaded()) return;
        if (!appAtomRegistry.get(workspaceConnections.isReadyAtom)) return;
        const targetHubUrl = configuredClubHubUrl();
        if (!targetHubUrl || lastPurgedHubUrl === targetHubUrl) return;
        const result = await purgeObsoleteClubRoutes(targetHubUrl).catch(() => null);
        if (result?.complete && configuredClubHubUrl() === targetHubUrl) {
          lastPurgedHubUrl = targetHubUrl;
        }
      })().finally(() => {
        purgeInFlight = null;
      });
    }
    return purgeInFlight;
  };

  const reconcileCatalogForAuth = async (trigger: ClubAutoConnectTrigger | "session-change") => {
    if (!sessionResolved || !appAtomRegistry.get(workspaceConnections.isReadyAtom)) return;
    autoConnectReconcileCount += 1;
    notifyAutoConnectPendingListeners();
    try {
      await ensureRoutesPurgedForCurrentHub();
      if (!getCurrentClubSession()) {
        await pauseClubEnvironmentsForSignedOut().catch(() => undefined);
        return;
      }
      await resumeAuthPausedClubEnvironments().catch(() => undefined);
      if (trigger !== "session-change") {
        await coordinator.run(trigger);
      }
    } finally {
      autoConnectReconcileCount = Math.max(0, autoConnectReconcileCount - 1);
      initialAutoConnectSettled = true;
      notifyAutoConnectPendingListeners();
    }
  };

  // 主动登录分支由 signInAndConnect 立即同步；此处同步恢复/暂停电脑连接与清理节流状态。
  const unsubscribeSession = subscribeClubSession((session) => {
    if (!session) coordinator.resetForSignedOut();
    void reconcileCatalogForAuth("session-change");
  });

  // 主动退出 Club 或切换不同 Club 账号时，仅撤离上一账号的托管路由。
  const unsubscribeAccountClear = subscribeClubAccountClear(async (previousUserId) => {
    coordinator.resetForSignedOut();
    return removeManagedClubEnvironmentsForUser(previousUserId);
  });

  const unsubscribeCatalogReady = appAtomRegistry.subscribe(
    workspaceConnections.isReadyAtom,
    (isReady) => {
      if (isReady) {
        void reconcileCatalogForAuth("catalog-ready");
      }
    },
  );

  const unsubscribeNetwork = appAtomRegistry.subscribe(
    environmentCatalog.networkStatusValueAtom,
    (status) => {
      const cameOnline = previousNetworkStatus === "offline" && status !== "offline";
      previousNetworkStatus = status;
      if (cameOnline) {
        void coordinator.run("network-online");
      }
    },
  );

  const unsubscribeEnvironments = appAtomRegistry.subscribe(
    workspaceConnections.environmentsAtom,
    () => {
      const saved = readClubSavedEnvironments();
      if (sessionResolved && !getCurrentClubSession()) {
        if (saved.some((entry) => entry.isEnabled)) {
          void pauseClubEnvironmentsForSignedOut().catch(() => undefined);
        }
        return;
      }
      coordinator.onEnvironmentsChanged(saved);
    },
  );

  // 会话权限可能晚于连接状态到达，订阅已连接环境的旧权限集合以便及时触发一次无感升级。
  const legacyScopeKeyAtom = Atom.make((get) =>
    get(workspaceConnections.environmentsAtom)
      .filter((environment) => environment.isEnabled && environment.connectionState === "connected")
      .filter((environment) => {
        const sessionState = get(environmentSession.sessionStateAtom(environment.environmentId));
        return (
          sessionState._tag === "Success" &&
          !sessionState.waiting &&
          (sessionHasLegacyPermissions(sessionState.value) ||
            !sessionGrantsScope(sessionState.value, AuthSettingsWriteScope))
        );
      })
      .map((environment) => environment.environmentId)
      .sort()
      .join(","),
  );
  const unsubscribeLegacyScopes = appAtomRegistry.subscribe(legacyScopeKeyAtom, (key) => {
    if (key.length > 0) {
      coordinator.onEnvironmentsChanged(readClubSavedEnvironments());
    }
  });

  const appStateSubscription = AppState.addEventListener("change", (nextState) => {
    const becameActive = currentAppState !== "active" && nextState === "active";
    currentAppState = nextState;
    if (becameActive) {
      void coordinator.run("foreground");
    }
  });

  void ensureClubSessionLoaded().then(() => {
    sessionResolved = true;
    void reconcileCatalogForAuth("launch");
  });

  return () => {
    autoConnectInstalled = false;
    initialAutoConnectSettled = false;
    autoConnectReconcileCount = 0;
    notifyAutoConnectPendingListeners();
    unsubscribeSession();
    unsubscribeAccountClear();
    unsubscribeCatalogReady();
    unsubscribeNetwork();
    unsubscribeEnvironments();
    unsubscribeLegacyScopes();
    appStateSubscription.remove();
  };
}
