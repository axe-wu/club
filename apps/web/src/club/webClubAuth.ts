import {
  HubDevSessionResult,
  HubUser,
  type DesktopBridge,
  type DesktopClubAuthSession,
  type DesktopClubUser,
} from "@t3tools/contracts";
import { localizeClubHubErrorMessage } from "@t3tools/client-runtime/club-hub-error-copy";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { configuredWebClubHubUrl, isElectron, isWebClubHubProxied } from "../env";
import { m } from "../i18n/messages";
import { normalizeConfiguredClubHubUrl } from "./clubHubUrl";

export const WEB_CLUB_SESSION_STORAGE_KEY = "club.web-hub.session.v1";
const LOGOUT_TIMEOUT_MS = 10_000;

export interface WebClubHubEndpoints {
  readonly publicBaseUrl: string;
  readonly apiBaseUrl: string;
}

export interface WebClubHubSession {
  readonly hubUrl: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly user: HubUser;
}

export type ClubAuthBridge = Pick<
  DesktopBridge,
  "getClubAuthSession" | "beginClubLogin" | "logoutClub" | "onClubAuthChanged"
>;

export interface WebClubAuthController extends ClubAuthBridge {
  readonly endpoints: WebClubHubEndpoints;
  readonly getCurrentHubSession: () => WebClubHubSession | null;
  readonly subscribeHubSession: (
    listener: (session: WebClubHubSession | null) => void,
  ) => () => void;
  readonly onBeforeSignOut: (listener: (userId: string) => Promise<void> | void) => () => void;
  readonly expireHubSession: (expectedToken?: string) => void;
}

const decodeSessionResult = Schema.decodeUnknownSync(HubDevSessionResult);
const decodeHubUser = Schema.decodeUnknownSync(HubUser);
const decodeStoredSession = Schema.decodeUnknownOption(
  Schema.Struct({
    hubUrl: Schema.String,
    token: Schema.String,
    expiresAt: Schema.String,
    user: HubUser,
  }),
);

export function resolveWebClubHubEndpoints(
  configuredUrl: string,
  proxied: boolean,
  pageOrigin: string,
): WebClubHubEndpoints | null {
  const normalized = normalizeConfiguredClubHubUrl(configuredUrl);
  if (!normalized) return null;
  const originUrl = URL.parse(pageOrigin);
  if (!originUrl || (originUrl.protocol !== "http:" && originUrl.protocol !== "https:")) {
    return null;
  }
  const normalizedOrigin = originUrl.origin;
  if (normalized.startsWith("/")) {
    const base = normalized === "/" ? normalizedOrigin : `${normalizedOrigin}${normalized}`;
    return { publicBaseUrl: base, apiBaseUrl: base };
  }
  return {
    publicBaseUrl: normalized,
    apiBaseUrl: proxied ? normalizedOrigin : normalized,
  };
}

export function shouldUseWebClubHubHostedShell(input: {
  readonly isElectron: boolean;
  readonly hasWebClubSession: boolean;
  readonly pathname: string;
  readonly serverAuthStatus: "authenticated" | "requires-auth" | "unreachable";
}): boolean {
  return (
    !input.isElectron &&
    input.hasWebClubSession &&
    input.pathname !== "/pair" &&
    input.serverAuthStatus !== "authenticated"
  );
}

export function hubApiUrl(endpoints: WebClubHubEndpoints, path: string): string {
  return `${endpoints.apiBaseUrl}/api/hub/${path.replace(/^\/+/, "")}`;
}

export function hubWsUrl(endpoints: WebClubHubEndpoints, ticket: string): string {
  const url = new URL(`${endpoints.apiBaseUrl}/ws/client`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.href;
}

function toDesktopClubUser(user: HubUser): DesktopClubUser {
  return {
    name: user.name,
    avatarUrl: user.avatarUrl,
  };
}

function readJsonStorage<T>(storage: Pick<Storage, "getItem"> | null, key: string): T | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJsonStorage(
  storage: Pick<Storage, "setItem" | "removeItem"> | null,
  key: string,
  value: unknown,
): void {
  if (!storage) return;
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
  } catch {
    // 浏览器隐私模式或配额受限时忽略存储异常，保留内存态会话。
  }
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { readonly message?: unknown };
    if (typeof payload.message === "string" && payload.message.trim()) {
      return localizeClubHubErrorMessage(payload.message.trim(), m);
    }
  } catch {
    // 忽略非 JSON 错误响应。
  }
  return fallback;
}

export interface CreateWebClubAuthDeps {
  readonly endpoints: WebClubHubEndpoints;
  readonly localStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export function createWebClubAuth(deps: CreateWebClubAuthDeps): WebClubAuthController {
  const { endpoints } = deps;
  const local =
    deps.localStorage !== undefined
      ? deps.localStorage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const now = deps.now ?? (() => Date.now());

  const authListeners = new Set<(session: DesktopClubAuthSession) => void>();
  const hubSessionListeners = new Set<(session: WebClubHubSession | null) => void>();
  const beforeSignOutListeners = new Set<(userId: string) => Promise<void> | void>();
  let currentHubSession: WebClubHubSession | null = null;
  let currentAuthSession: DesktopClubAuthSession = { status: "signed-out" };
  let initialLoadPromise: Promise<DesktopClubAuthSession> | null = null;

  const notifyAuth = (next: DesktopClubAuthSession) => {
    currentAuthSession = next;
    for (const listener of authListeners) listener(next);
  };

  const setHubSession = (next: WebClubHubSession | null) => {
    const changed =
      currentHubSession?.token !== next?.token ||
      currentHubSession?.user.id !== next?.user.id ||
      currentHubSession?.hubUrl !== next?.hubUrl ||
      currentHubSession?.user.account !== next?.user.account ||
      currentHubSession?.user.memberId !== next?.user.memberId ||
      currentHubSession?.user.employeeCode !== next?.user.employeeCode ||
      currentHubSession?.user.name !== next?.user.name;
    currentHubSession = next;
    writeJsonStorage(local, WEB_CLUB_SESSION_STORAGE_KEY, next);
    if (changed) {
      for (const listener of hubSessionListeners) listener(next);
    }
  };

  const loadSavedSession = (): WebClubHubSession | null => {
    const raw = readJsonStorage<unknown>(local, WEB_CLUB_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const decoded = decodeStoredSession(raw);
    if (decoded._tag === "None") {
      writeJsonStorage(local, WEB_CLUB_SESSION_STORAGE_KEY, null);
      return null;
    }
    const saved = decoded.value;
    if (saved.hubUrl !== endpoints.publicBaseUrl || Date.parse(saved.expiresAt) <= now()) {
      writeJsonStorage(local, WEB_CLUB_SESSION_STORAGE_KEY, null);
      return null;
    }
    return saved;
  };

  const resolveInitialSession = async (): Promise<DesktopClubAuthSession> => {
    const saved = loadSavedSession();
    if (!saved) {
      const next: DesktopClubAuthSession = { status: "signed-out" };
      currentAuthSession = next;
      return next;
    }

    try {
      const response = await fetchImpl(hubApiUrl(endpoints, "me"), {
        method: "GET",
        headers: {
          authorization: `Bearer ${saved.token}`,
          accept: "application/json",
        },
      });
      if (response.status === 401 || response.status === 403) {
        setHubSession(null);
        const next: DesktopClubAuthSession = {
          status: "signed-out",
          error: m(msg("Your Club sign-in has expired. Sign in again.")),
        };
        currentAuthSession = next;
        return next;
      }
      if (response.ok) {
        const user = decodeHubUser(await response.json());
        const refreshed: WebClubHubSession = { ...saved, user };
        setHubSession(refreshed);
        const next: DesktopClubAuthSession = {
          status: "authenticated",
          user: toDesktopClubUser(user),
        };
        currentAuthSession = next;
        return next;
      }
    } catch {
      // 瞬时网络波动时保留未过期本地会话，由后续 WS 重连继续恢复。
    }

    setHubSession(saved);
    const next: DesktopClubAuthSession = {
      status: "authenticated",
      user: toDesktopClubUser(saved.user),
    };
    currentAuthSession = next;
    return next;
  };

  return {
    endpoints,
    getCurrentHubSession: () => currentHubSession,
    subscribeHubSession(listener) {
      hubSessionListeners.add(listener);
      return () => {
        hubSessionListeners.delete(listener);
      };
    },
    onBeforeSignOut(listener) {
      beforeSignOutListeners.add(listener);
      return () => {
        beforeSignOutListeners.delete(listener);
      };
    },
    expireHubSession(expectedToken) {
      if (expectedToken && currentHubSession?.token !== expectedToken) return;
      if (!currentHubSession && currentAuthSession.status === "signed-out") return;
      setHubSession(null);
      const next: DesktopClubAuthSession = {
        status: "signed-out",
        error: m(msg("Your Club sign-in has expired. Sign in again.")),
      };
      initialLoadPromise = Promise.resolve(next);
      notifyAuth(next);
    },
    getClubAuthSession() {
      initialLoadPromise ??= resolveInitialSession();
      return initialLoadPromise;
    },
    async beginClubLogin(input) {
      try {
        const response = await fetchImpl(hubApiUrl(endpoints, "auth/login"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) {
          return {
            status: "signed-out",
            error: await readErrorMessage(response, m(msg("Sign-in failed. Please try again."))),
          };
        }
        const session = decodeSessionResult(await response.json());
        setHubSession({ ...session, hubUrl: endpoints.publicBaseUrl });
        const next: DesktopClubAuthSession = {
          status: "authenticated",
          user: toDesktopClubUser(session.user),
        };
        initialLoadPromise = Promise.resolve(next);
        notifyAuth(next);
        return next;
      } catch {
        return { status: "signed-out", error: m(msg("Sign-in failed. Please try again.")) };
      }
    },
    async logoutClub() {
      const session = currentHubSession;
      if (session) {
        let confirmed = false;
        try {
          // 先由 Hub 确认撤销当前浏览器独立会话令牌，失败时保留本地凭据以便重试。
          const response = await fetchImpl(hubApiUrl(endpoints, "logout"), {
            method: "POST",
            headers: { authorization: `Bearer ${session.token}`, accept: "application/json" },
            signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
          });
          confirmed = response.ok || response.status === 401;
        } catch {
          confirmed = false;
        }
        if (!confirmed) {
          return {
            status: "authenticated",
            user: toDesktopClubUser(session.user),
            logoutPending: true,
            error: m(msg("Couldn't sign out. Try again.")),
          };
        }
      }
      if (session) {
        await Promise.allSettled(
          [...beforeSignOutListeners].map((listener) => Promise.resolve(listener(session.user.id))),
        );
      }
      setHubSession(null);
      const signedOut: DesktopClubAuthSession = { status: "signed-out" };
      initialLoadPromise = Promise.resolve(signedOut);
      notifyAuth(signedOut);
      return signedOut;
    },
    onClubAuthChanged(listener) {
      authListeners.add(listener);
      return () => {
        authListeners.delete(listener);
      };
    },
  };
}

let cachedWebClubAuth: WebClubAuthController | null | undefined;

export function getWebClubAuth(): WebClubAuthController | null {
  if (isElectron || typeof window === "undefined") return null;
  if (cachedWebClubAuth !== undefined) return cachedWebClubAuth;
  const endpoints = resolveWebClubHubEndpoints(
    configuredWebClubHubUrl,
    isWebClubHubProxied,
    window.location.origin,
  );
  cachedWebClubAuth = endpoints ? createWebClubAuth({ endpoints }) : null;
  return cachedWebClubAuth;
}

export function getClubAuthBridge(): ClubAuthBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const desktop = window.desktopBridge;
  if (desktop && typeof desktop.getClubAuthSession === "function") return desktop;
  return getWebClubAuth() ?? undefined;
}
