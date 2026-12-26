import { clubStorageScope } from "../club/clubHubEnvironment";
import {
  EnvironmentId,
  HubComputerListResult,
  HubDevSessionResult,
  isRetiredClubTunnelUrl,
  type HubComputer,
  type ClubLoginInput,
  type HubUser,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { localizeClubHubErrorMessage } from "@t3tools/client-runtime/club-hub-error-copy";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

import { appendClubDiagnosticLog } from "./clubDiagnosticsLog";
import {
  ensureClubHubEnvironmentLoaded,
  getActiveClubHubUrl,
  isClubHubEnvironmentLoaded,
  getClubHubEnvironment,
} from "./clubHubEnvironment";

const SESSION_STORAGE_KEY = `club.${clubStorageScope}.session.v1`;
const LAST_USER_STORAGE_KEY = `club.${clubStorageScope}.last-user.v1`;
export interface ClubAccountSession {
  readonly hubUrl: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly user: HubUser;
}

const decodeSessionResult = Schema.decodeUnknownSync(HubDevSessionResult);
const decodeComputerList = Schema.decodeUnknownSync(HubComputerListResult);

export function configuredClubHubUrl(): string | null {
  return getActiveClubHubUrl() || null;
}

export interface ClubSavedEnvironmentState {
  readonly environmentId: string;
  readonly isEnabled: boolean;
  readonly connectionState:
    | "available"
    | "offline"
    | "connecting"
    | "reconnecting"
    | "connected"
    | "error"
    | "unsupported";
  readonly routeHttpBaseUrls?: ReadonlyArray<string>;
  readonly needsScopeUpgrade?: boolean;
  /** 仅当已连接且新会话权限查询已落定（非 waiting）并确认授予 AuthSettingsWriteScope 时为 true。 */
  readonly hasVerifiedSettingsWriteScope?: boolean;
}

const HUB_UNAUTHORIZED_SYMBOL = Symbol("ClubHubUnauthorized");

function createClubHubUnauthorizedError(
  message = m(msg("Your Club sign-in has expired. Sign in again.")),
): Error {
  return Object.assign(new Error(message), { [HUB_UNAUTHORIZED_SYMBOL]: true as const });
}

export function isClubHubUnauthorizedError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error as Error & { readonly [HUB_UNAUTHORIZED_SYMBOL]?: boolean })[HUB_UNAUTHORIZED_SYMBOL] ===
      true
  );
}

export function normalizeClubEndpointBaseUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

type HubComputerWithPairingUrl = HubComputer & { readonly pairingUrl: string };

interface ClubAutoConnectCandidate {
  readonly computer: HubComputerWithPairingUrl;
  readonly normalizedBase: string | null;
  readonly isScopeUpgrade: boolean;
}

export function pickAutoConnectComputers(
  computers: ReadonlyArray<HubComputer>,
  savedEnvironments: ReadonlyArray<ClubSavedEnvironmentState>,
  pairedScopeUpgradeBaseUrlByComputerId?: Map<string, string>,
): ReadonlyArray<ClubAutoConnectCandidate> {
  const byId = new Map<string, ClubSavedEnvironmentState>();
  for (const environment of savedEnvironments) {
    byId.set(environment.environmentId, environment);
  }
  const candidates: ClubAutoConnectCandidate[] = [];
  for (const computer of computers) {
    if (computer.status === "offline") {
      pairedScopeUpgradeBaseUrlByComputerId?.delete(computer.id);
      continue;
    }
    const { pairingUrl } = computer;
    if (!pairingUrl?.trim()) continue;
    if (isRetiredClubTunnelUrl(pairingUrl)) continue;
    const existing = byId.get(computer.id);
    // 保留用户禁用的电脑和权限完整的连接，只升级仍缺少权限的旧连接。
    if (existing && !existing.isEnabled) continue;
    const isScopeUpgrade =
      existing?.connectionState === "connected" && existing.needsScopeUpgrade === true;
    if (existing?.connectionState === "connected" && !isScopeUpgrade) continue;
    const normalizedBase = normalizeClubEndpointBaseUrl(pairingUrl);
    if (
      isScopeUpgrade &&
      pairedScopeUpgradeBaseUrlByComputerId?.get(computer.id) === normalizedBase
    ) {
      continue;
    }
    if (
      (existing?.connectionState === "connecting" || existing?.connectionState === "unsupported") &&
      normalizedBase !== null &&
      existing.routeHttpBaseUrls?.some(
        (routeUrl) => normalizeClubEndpointBaseUrl(routeUrl) === normalizedBase,
      )
    ) {
      continue;
    }
    candidates.push({ computer: { ...computer, pairingUrl }, normalizedBase, isScopeUpgrade });
  }
  return candidates;
}

async function passwordLogin(
  hubUrl: string,
  credentials: ClubLoginInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ClubAccountSession> {
  const base = hubUrl.replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/api/hub/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(credentials),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    let serverMessage: string | null = null;
    try {
      const payload = (await response.json()) as { readonly message?: unknown };
      if (typeof payload.message === "string" && payload.message.trim()) {
        serverMessage = payload.message.trim();
      }
    } catch {
      // 忽略非 JSON 错误体。
    }
    throw new Error(
      serverMessage !== null
        ? localizeClubHubErrorMessage(serverMessage, m)
        : response.status === 401
          ? m(msg("Your Club sign-in has expired. Sign in again."))
          : m(
              msg("Club sign-in exchange failed (HTTP {status}).", {
                status: String(response.status),
              }),
            ),
    );
  }
  const result = decodeSessionResult(await response.json());
  return {
    hubUrl: base,
    token: result.token,
    expiresAt: result.expiresAt,
    user: result.user,
  };
}

export async function fetchHubComputers(
  session: Pick<ClubAccountSession, "hubUrl" | "token">,
  fetchImpl: typeof fetch = fetch,
): Promise<ReadonlyArray<HubComputer>> {
  const base = session.hubUrl.replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/api/hub/computers`, {
    headers: {
      authorization: `Bearer ${session.token}`,
      accept: "application/json",
    },
  });
  if (response.status === 401) {
    throw createClubHubUnauthorizedError();
  }
  if (!response.ok) {
    throw new Error(
      m(
        msg("Couldn't load the machine list (HTTP {status}).", { status: String(response.status) }),
      ),
    );
  }
  return decodeComputerList(await response.json()).computers;
}

async function loadSavedClubSession(): Promise<ClubAccountSession | null> {
  try {
    const [, raw] = await Promise.all([
      ensureClubHubEnvironmentLoaded(),
      SecureStore.getItemAsync(SESSION_STORAGE_KEY),
    ]);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ClubAccountSession>;
    if (
      typeof parsed.hubUrl !== "string" ||
      typeof parsed.token !== "string" ||
      typeof parsed.expiresAt !== "string" ||
      !parsed.user
    ) {
      return null;
    }
    if (Date.parse(parsed.expiresAt) <= Date.now()) {
      await SecureStore.deleteItemAsync(SESSION_STORAGE_KEY);
      appendClubDiagnosticLog("info", "[account] 本地会话已过期，已自动清理");
      return null;
    }
    const configured = isClubHubEnvironmentLoaded() ? configuredClubHubUrl() : null;
    if (!configured || parsed.hubUrl.replace(/\/+$/, "") !== configured) {
      await SecureStore.deleteItemAsync(SESSION_STORAGE_KEY);
      await writeLastSignedInUserId(null);
      appendClubDiagnosticLog("info", "[account] 检测到 Hub 环境切换，已清理旧环境登录会话");
      return null;
    }
    return parsed as ClubAccountSession;
  } catch {
    return null;
  }
}

async function saveClubSession(session: ClubAccountSession): Promise<void> {
  await SecureStore.setItemAsync(SESSION_STORAGE_KEY, JSON.stringify(session));
}

async function clearClubSession(): Promise<void> {
  await SecureStore.deleteItemAsync(SESSION_STORAGE_KEY);
}

const listeners = new Set<(session: ClubAccountSession | null) => void>();
const authErrorListeners = new Set<(error: string | null) => void>();
const accountClearListeners = new Set<(userId: string) => Promise<boolean> | boolean>();
let currentSession: ClubAccountSession | null = null;
let lastAuthError: string | null = null;
let lastSignedInUserId: string | null = null;
let sessionVersion = 0;
let loaded = false;
let loadInFlight: Promise<ClubAccountSession | null> | null = null;

function publishAuthError(next: string | null) {
  if (lastAuthError === next) return;
  lastAuthError = next;
  for (const listener of authErrorListeners) listener(next);
}

function subscribeClubAuthError(listener: (error: string | null) => void): () => void {
  authErrorListeners.add(listener);
  return () => {
    authErrorListeners.delete(listener);
  };
}

function publishSession(next: ClubAccountSession | null) {
  sessionVersion += 1;
  currentSession = next;
  if (next) {
    lastSignedInUserId = next.user.id;
    publishAuthError(null);
  }
  loaded = true;
  for (const listener of listeners) listener(next);
}

export function getCurrentClubSession(): ClubAccountSession | null {
  return currentSession;
}

export function subscribeClubSession(
  listener: (session: ClubAccountSession | null) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeClubAccountClear(
  listener: (userId: string) => Promise<boolean> | boolean,
): () => void {
  accountClearListeners.add(listener);
  return () => {
    accountClearListeners.delete(listener);
  };
}

async function runAccountClearHandlers(userId: string): Promise<boolean> {
  const results = await Promise.allSettled(
    [...accountClearListeners].map((listener) => Promise.resolve(listener(userId))),
  );
  return results.every((result) => result.status === "fulfilled" && result.value === true);
}

async function readLastSignedInUserId(): Promise<string | null> {
  if (lastSignedInUserId) return lastSignedInUserId;
  try {
    const saved = await SecureStore.getItemAsync(LAST_USER_STORAGE_KEY);
    if (saved) lastSignedInUserId = saved;
    return saved;
  } catch {
    return null;
  }
}

async function writeLastSignedInUserId(userId: string | null): Promise<void> {
  lastSignedInUserId = userId;
  try {
    if (userId) await SecureStore.setItemAsync(LAST_USER_STORAGE_KEY, userId);
    else await SecureStore.deleteItemAsync(LAST_USER_STORAGE_KEY);
  } catch {
    // 忽略安全存储异常。
  }
}

export async function signOutClubSession(): Promise<{ readonly clearedEnvironments: boolean }> {
  const previous = currentSession;
  const previousUserId = currentSession?.user.id ?? (await readLastSignedInUserId());
  const versionAtStart = sessionVersion + 1;
  publishAuthError(null);
  // 先同步发布登出状态并递增会话代次，让所有在途配对与同步立即感知会话失效。
  publishSession(null);
  if (sessionVersion === versionAtStart) {
    await clearClubSession();
  }
  if (previous) {
    await fetch(previous.hubUrl + "/api/hub/logout", {
      method: "POST",
      headers: { authorization: "Bearer " + previous.token },
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
  const clearedEnvironments = previousUserId ? await runAccountClearHandlers(previousUserId) : true;
  // 仅当上一账号关联电脑全部清理成功且期间未重新登录时，才清除上一账号标识；失败时保留以便下次重试清理。
  if (clearedEnvironments && sessionVersion === versionAtStart) {
    await writeLastSignedInUserId(null);
  }
  return { clearedEnvironments };
}

export function setClubSessionForTest(session: ClubAccountSession | null): void {
  publishSession(session);
}

export function resetClubSessionLoadedForTest(): void {
  loaded = false;
  loadInFlight = null;
  currentSession = null;
}

export async function ensureClubSessionLoaded(): Promise<ClubAccountSession | null> {
  if (loaded) return currentSession;
  if (!loadInFlight) {
    const versionAtStart = sessionVersion;
    loadInFlight = loadSavedClubSession()
      .then((saved) => {
        if (sessionVersion === versionAtStart) {
          publishSession(saved);
        }
        return currentSession;
      })
      .finally(() => {
        loadInFlight = null;
      });
  }
  return loadInFlight;
}

export async function expireClubSession(
  expectedSession?: Pick<ClubAccountSession, "hubUrl" | "token">,
): Promise<boolean> {
  if (
    expectedSession &&
    (currentSession === null ||
      currentSession.token !== expectedSession.token ||
      currentSession.hubUrl !== expectedSession.hubUrl)
  ) {
    return false;
  }
  const versionBeforeDelete = sessionVersion;
  await clearClubSession();
  // 等待安全存储删除期间若已有新会话登录，绝不能把新账号踢下线，并把新会话重新落盘保护。
  if (sessionVersion !== versionBeforeDelete) {
    if (currentSession) {
      await saveClubSession(currentSession).catch(() => {});
    }
    return false;
  }
  publishSession(null);
  publishAuthError(m(msg("Your Club sign-in has expired. Sign in again.")));
  appendClubDiagnosticLog("warn", "[account] 收到 401，已清除本地 Club 会话");
  return true;
}

export interface ClubAccountSkippedRoute {
  readonly environmentId: string;
  readonly routeBaseUrl: string;
}

export interface ClubAccountConnectContext {
  readonly computerName?: string;
  readonly ownerUserId?: string;
  readonly isSessionCurrent?: () => boolean;
  readonly allowReplaceExistingSameRoute?: boolean;
}

export interface ClubAccountConnectOutcome {
  readonly ok: boolean;
  readonly error: string | null;
  readonly skippedExistingSameRoute?: ClubAccountSkippedRoute;
}

export interface ClubAccountSyncOutcome {
  readonly total: number;
  readonly connected: number;
  readonly attempted: number;
  readonly skippedExistingSameRoutes: ReadonlyArray<ClubAccountSkippedRoute>;
  readonly error: string | null;
}

function skippedRouteKey(route: ClubAccountSkippedRoute): string {
  return `${route.environmentId}\u0000${route.routeBaseUrl}`;
}

export async function syncClubComputersForSession(input: {
  readonly session: Pick<ClubAccountSession, "hubUrl" | "token"> & {
    readonly user?: Pick<HubUser, "id">;
  };
  readonly readSavedEnvironments: () => ReadonlyArray<ClubSavedEnvironmentState>;
  readonly connectPairingUrl: (
    pairingUrl: string,
    expectedEnvironmentId: EnvironmentId,
    context?: ClubAccountConnectContext,
  ) => Promise<ClubAccountConnectOutcome>;
  readonly isSessionCurrent?: () => boolean;
  readonly onUnauthorized?: () => Promise<void>;
  readonly filterCandidate?: (computer: HubComputerWithPairingUrl) => boolean;
  readonly pairedScopeUpgradeBaseUrlByComputerId?: Map<string, string>;
  /** 仅允许替换此白名单中精确匹配的 (environmentId, routeBaseUrl) 旧连接。 */
  readonly replaceExistingSameRoutes?: ReadonlyArray<ClubAccountSkippedRoute>;
  readonly fetchImpl?: typeof fetch;
}): Promise<ClubAccountSyncOutcome> {
  const isCurrent =
    input.isSessionCurrent ??
    (() =>
      currentSession !== null &&
      currentSession.token === input.session.token &&
      currentSession.hubUrl === input.session.hubUrl);
  let computers: ReadonlyArray<HubComputer>;
  try {
    computers = await fetchHubComputers(input.session, input.fetchImpl);
  } catch (error) {
    if (isClubHubUnauthorizedError(error) && isCurrent()) {
      await (input.onUnauthorized ? input.onUnauthorized() : expireClubSession(input.session));
    }
    throw error;
  }
  if (!isCurrent()) {
    return {
      total: 0,
      connected: 0,
      attempted: 0,
      skippedExistingSameRoutes: [],
      error: null,
    };
  }
  const approvedReplacementKeys = new Set(
    (input.replaceExistingSameRoutes ?? [])
      .map((route) => {
        const normalized = normalizeClubEndpointBaseUrl(route.routeBaseUrl);
        return normalized
          ? skippedRouteKey({ environmentId: route.environmentId, routeBaseUrl: normalized })
          : null;
      })
      .filter((key): key is string => key !== null),
  );
  const candidates = pickAutoConnectComputers(
    computers,
    input.readSavedEnvironments(),
    input.pairedScopeUpgradeBaseUrlByComputerId,
  ).filter(({ computer }) => input.filterCandidate?.(computer) ?? true);
  let connected = 0;
  let attempted = 0;
  const skippedExistingSameRoutes: ClubAccountSkippedRoute[] = [];
  let lastError: string | null = null;
  const outcomes = await Promise.all(
    candidates.map(async ({ computer, normalizedBase, isScopeUpgrade }) => {
      if (!isCurrent()) return null;
      attempted += 1;
      const allowReplace =
        normalizedBase !== null &&
        approvedReplacementKeys.has(
          skippedRouteKey({ environmentId: computer.id, routeBaseUrl: normalizedBase }),
        );
      const outcome = await input.connectPairingUrl(
        computer.pairingUrl,
        EnvironmentId.make(computer.id),
        {
          computerName: computer.name,
          ...(input.session.user?.id ? { ownerUserId: input.session.user.id } : {}),
          isSessionCurrent: isCurrent,
          ...(allowReplace ? { allowReplaceExistingSameRoute: true } : {}),
        },
      );
      if (!isCurrent()) return null;
      if (outcome.ok && isScopeUpgrade && normalizedBase !== null) {
        input.pairedScopeUpgradeBaseUrlByComputerId?.set(computer.id, normalizedBase);
      }
      return outcome;
    }),
  );
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.ok) connected += 1;
    else if (outcome.skippedExistingSameRoute) {
      skippedExistingSameRoutes.push(outcome.skippedExistingSameRoute);
    } else if (outcome.error) lastError = outcome.error;
  }
  return {
    total: computers.length,
    connected,
    attempted,
    skippedExistingSameRoutes,
    error: lastError,
  };
}

async function signInWithPassword(input: {
  readonly hubUrl: string;
  readonly credentials: ClubLoginInput;
  readonly readSavedEnvironments: () => ReadonlyArray<ClubSavedEnvironmentState>;
  readonly connectPairingUrl: (
    pairingUrl: string,
    expectedEnvironmentId: EnvironmentId,
    context?: {
      readonly ownerUserId?: string;
      readonly isSessionCurrent?: () => boolean;
    },
  ) => Promise<{ readonly ok: boolean; readonly error: string | null }>;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly ok: boolean; readonly message: string | null }> {
  const expectedHubUrl = input.hubUrl.replace(/\/+$/, "");
  const versionAtStart = sessionVersion;
  const nextSession = await passwordLogin(input.hubUrl, input.credentials, input.fetchImpl).catch(
    (error: unknown) =>
      error instanceof Error ? error : new Error(m(msg("Club sign-in failed. Try again."))),
  );
  if (sessionVersion !== versionAtStart || configuredClubHubUrl() !== expectedHubUrl) {
    return { ok: false, message: null };
  }
  if (nextSession instanceof Error) {
    appendClubDiagnosticLog("error", `[account] 授权码换取会话失败: ${nextSession.message}`);
    publishAuthError(nextSession.message);
    return { ok: false, message: nextSession.message };
  }
  const previousUserId = await readLastSignedInUserId();
  if (previousUserId && previousUserId !== nextSession.user.id) {
    const cleared = await runAccountClearHandlers(previousUserId);
    if (sessionVersion !== versionAtStart || configuredClubHubUrl() !== expectedHubUrl) {
      return { ok: false, message: null };
    }
    if (!cleared) {
      const message = m(
        msg(
          "Machines linked to the previous account aren't cleaned up yet. Try switching accounts again.",
        ),
      );
      appendClubDiagnosticLog("warn", `[account] ${message}`);
      publishAuthError(message);
      return { ok: false, message };
    }
  }
  if (sessionVersion !== versionAtStart || configuredClubHubUrl() !== expectedHubUrl) {
    return { ok: false, message: null };
  }
  await saveClubSession(nextSession);
  if (sessionVersion !== versionAtStart || configuredClubHubUrl() !== expectedHubUrl) {
    if (currentSession) {
      await saveClubSession(currentSession).catch(() => {});
    } else {
      await clearClubSession().catch(() => {});
    }
    return { ok: false, message: null };
  }
  await writeLastSignedInUserId(nextSession.user.id);
  publishSession(nextSession);
  appendClubDiagnosticLog(
    "info",
    `[account] Club 登录成功 (memberId=${nextSession.user.memberId ?? "none"})`,
  );
  const syncOutcome = await syncClubComputersForSession({
    session: nextSession,
    readSavedEnvironments: input.readSavedEnvironments,
    connectPairingUrl: input.connectPairingUrl,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  }).catch((error: unknown) => ({
    total: 0,
    connected: 0,
    attempted: 0,
    error: error instanceof Error ? error.message : m(msg("Couldn't sync machines.")),
  }));
  if (syncOutcome.error) {
    appendClubDiagnosticLog("warn", `[account] 登录后同步机器失败: ${syncOutcome.error}`);
  }
  if (syncOutcome.connected > 0) {
    return { ok: true, message: null };
  }
  if (syncOutcome.total === 0) {
    return {
      ok: true,
      message: m(
        msg(
          "Signed in to Club, but no online machines were found for this account. Sign in to Club on your machine with the same Club account first.",
        ),
      ),
    };
  }
  return { ok: syncOutcome.error === null, message: syncOutcome.error };
}

export function useClubAccountAuth() {
  const { hubUrl } = getClubHubEnvironment();
  const [session, setSession] = useState<ClubAccountSession | null>(currentSession);
  const [sessionLoaded, setSessionLoaded] = useState(loaded);
  const [lastError, setLastError] = useState<string | null>(lastAuthError);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 订阅钥匙串持久化的 Club 会话状态，保持多页一致。
  useEffect(() => {
    let active = true;
    const unsubscribeSession = subscribeClubSession((next) => {
      setSession(next);
      setSessionLoaded(true);
    });
    const unsubscribeError = subscribeClubAuthError(setLastError);
    void ensureClubSessionLoaded().finally(() => {
      if (active) setSessionLoaded(true);
    });
    return () => {
      active = false;
      unsubscribeSession();
      unsubscribeError();
    };
  }, []);

  const signInAndConnect = async (
    readSavedEnvironments: () => ReadonlyArray<ClubSavedEnvironmentState>,
    connectPairingUrl: (
      pairingUrl: string,
      expectedEnvironmentId: EnvironmentId,
      context?: {
        readonly ownerUserId?: string;
        readonly isSessionCurrent?: () => boolean;
      },
    ) => Promise<{ readonly ok: boolean; readonly error: string | null }>,
    credentials?: ClubLoginInput,
  ): Promise<{ readonly ok: boolean; readonly message: string | null }> => {
    await ensureClubHubEnvironmentLoaded();
    const activeHubUrl = configuredClubHubUrl();
    if (!activeHubUrl) {
      const message = m(msg("This version has no Club Hub address configured."));
      publishAuthError(message);
      return { ok: false, message };
    }
    publishAuthError(null);
    setBusy(true);
    if (!credentials) {
      setBusy(false);
      return { ok: false, message: m(msg("Sign in to Club")) };
    }
    return signInWithPassword({
      hubUrl: activeHubUrl,
      credentials,
      readSavedEnvironments,
      connectPairingUrl,
    }).finally(() => {
      setBusy(false);
    });
  };

  const refreshComputers = async (
    readSavedEnvironments: () => ReadonlyArray<ClubSavedEnvironmentState>,
    connectPairingUrl: (
      pairingUrl: string,
      expectedEnvironmentId: EnvironmentId,
      context?: ClubAccountConnectContext,
    ) => Promise<ClubAccountConnectOutcome>,
    options?: {
      readonly replaceExistingSameRoutes?: ReadonlyArray<ClubAccountSkippedRoute>;
      readonly filterCandidate?: (
        computer: HubComputer & { readonly pairingUrl: string },
      ) => boolean;
    },
  ): Promise<{
    readonly total: number;
    readonly connected: number;
    readonly skippedExistingSameRoutes: ReadonlyArray<ClubAccountSkippedRoute>;
    readonly error: string | null;
  }> => {
    const activeSession = currentSession;
    if (!activeSession) {
      return {
        total: 0,
        connected: 0,
        skippedExistingSameRoutes: [],
        error: m(msg("Sign in to Club first.")),
      };
    }
    setBusy(true);
    const outcome = await syncClubComputersForSession({
      session: activeSession,
      readSavedEnvironments,
      connectPairingUrl,
      ...(options?.replaceExistingSameRoutes
        ? { replaceExistingSameRoutes: options.replaceExistingSameRoutes }
        : {}),
      ...(options?.filterCandidate ? { filterCandidate: options.filterCandidate } : {}),
    }).catch((error: unknown) => ({
      total: 0,
      connected: 0,
      attempted: 0,
      skippedExistingSameRoutes: [] as ReadonlyArray<ClubAccountSkippedRoute>,
      error: error instanceof Error ? error.message : m(msg("Couldn't sync machines.")),
    }));
    setBusy(false);
    return {
      total: outcome.total,
      connected: outcome.connected,
      skippedExistingSameRoutes: outcome.skippedExistingSameRoutes,
      error: outcome.error,
    };
  };

  const signOut = () => {
    setBusy(true);
    publishAuthError(null);
    return signOutClubSession()
      .then(() => undefined)
      .finally(() => {
        setBusy(false);
      });
  };

  return {
    hubUrl,
    session,
    loading: !sessionLoaded,
    lastError,
    busy,
    signInAndConnect,
    refreshComputers,
    signOut,
  };
}

export interface ClubAccountProfilePatch {
  readonly name?: string;
  readonly avatarUrl?: string | null;
  readonly description?: string;
}

function isSessionStillActive(
  session: Pick<ClubAccountSession, "hubUrl" | "token">,
  expectedVersion: number,
): boolean {
  return (
    sessionVersion === expectedVersion &&
    currentSession !== null &&
    currentSession.token === session.token &&
    currentSession.hubUrl === session.hubUrl &&
    configuredClubHubUrl() === session.hubUrl.replace(/\/+$/, "")
  );
}

export async function refreshClubProfile(fetchImpl: typeof fetch = fetch): Promise<HubUser | null> {
  const session = await ensureClubSessionLoaded();
  if (!session) return null;
  const versionAtStart = sessionVersion;
  const response = await fetchImpl(`${session.hubUrl}/api/hub/me`, {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${session.token}`,
    },
  });
  if (response.status === 401) {
    await expireClubSession(session);
    throw createClubHubUnauthorizedError();
  }
  if (!response.ok) {
    throw new Error(
      m(msg("Couldn't load your profile (HTTP {status}).", { status: String(response.status) })),
    );
  }
  const user = (await response.json()) as HubUser;
  if (!isSessionStillActive(session, versionAtStart)) {
    return null;
  }
  const nextSession: ClubAccountSession = { ...session, user };
  await saveClubSession(nextSession);
  if (!isSessionStillActive(session, versionAtStart)) {
    if (currentSession) {
      await saveClubSession(currentSession).catch(() => {});
    } else {
      await clearClubSession().catch(() => {});
    }
    return null;
  }
  publishSession(nextSession);
  return user;
}

export async function updateClubProfile(
  patch: ClubAccountProfilePatch,
  fetchImpl: typeof fetch = fetch,
): Promise<HubUser> {
  const session = await ensureClubSessionLoaded();
  if (!session) {
    throw createClubHubUnauthorizedError(m(msg("Sign in to Club first.")));
  }
  const versionAtStart = sessionVersion;
  const response = await fetchImpl(`${session.hubUrl}/api/hub/me`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${session.token}`,
    },
    body: JSON.stringify(patch),
  });
  if (response.status === 401) {
    await expireClubSession(session);
    throw createClubHubUnauthorizedError();
  }
  if (!response.ok) {
    let message = m(
      msg("Couldn't save your profile (HTTP {status}).", { status: String(response.status) }),
    );
    try {
      const payload = (await response.json()) as { readonly message?: unknown };
      if (typeof payload.message === "string" && payload.message.trim()) {
        message = localizeClubHubErrorMessage(payload.message.trim(), m);
      }
    } catch {
      // 沿用默认错误文案。
    }
    throw new Error(message);
  }
  const user = (await response.json()) as HubUser;
  if (!isSessionStillActive(session, versionAtStart)) {
    throw createClubHubUnauthorizedError(m(msg("Your Club sign-in changed. Try again.")));
  }
  const nextSession: ClubAccountSession = { ...session, user };
  await saveClubSession(nextSession);
  if (!isSessionStillActive(session, versionAtStart)) {
    if (currentSession) {
      await saveClubSession(currentSession).catch(() => {});
    } else {
      await clearClubSession().catch(() => {});
    }
    throw createClubHubUnauthorizedError(m(msg("Your Club sign-in changed. Try again.")));
  }
  publishSession(nextSession);
  return user;
}
