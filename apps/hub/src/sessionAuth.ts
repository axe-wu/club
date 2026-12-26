import { hubSessionTokenHash } from "./store.ts";
import type * as Effect from "effect/Effect";
import { HubError, type HubStore } from "./store.ts";

export function makeSessionAuth(deps: {
  readonly store: HubStore;
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly now?: () => number;
}) {
  const monotonicNow = deps.now ?? (() => performance.now());
  // Short-TTL opaque session cache backed by hub_session_revoked LISTEN (fail-closed: cleared & bypassed when listener is down).
  const opaqueSessionCache = new Map<
    string,
    { readonly userId: string; readonly expiresAtMs: number }
  >();
  const OPAQUE_SESSION_CACHE_MAX = 4_000;
  let sessionCacheReady = false;
  let sessionCacheGeneration = 0;
  let sessionCacheHits = 0;
  let sessionCacheMisses = 0;
  const opaqueCacheTtlMs = (() => {
    const raw = process.env.HUB_SESSION_CACHE_MS?.trim();
    if (!raw) return 20_000;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 20_000;
  })();
  const sha256Hex = hubSessionTokenHash;
  const setSessionCacheReady = (ready: boolean) => {
    if (!ready || !sessionCacheReady) {
      sessionCacheGeneration += 1;
    }
    sessionCacheReady = ready;
    if (!ready) opaqueSessionCache.clear();
  };
  const invalidateSessionHash = (tokenHash: string) => {
    sessionCacheGeneration += 1;
    opaqueSessionCache.delete(`user:${tokenHash}`);
    opaqueSessionCache.delete(`node:${tokenHash}`);
  };
  const authenticateOpaque = async (token: string, allowNodeScope: boolean): Promise<string> => {
    if (!sessionCacheReady || opaqueCacheTtlMs === 0) {
      return deps.run(deps.store.authenticate(token, { allowNodeScope }));
    }
    const tokenHash = sha256Hex(token);
    const lookupStartMs = monotonicNow();
    const userKey = `user:${tokenHash}`;
    const cachedUser = opaqueSessionCache.get(userKey);
    if (cachedUser) {
      if (cachedUser.expiresAtMs > lookupStartMs) {
        sessionCacheHits += 1;
        return cachedUser.userId;
      }
      opaqueSessionCache.delete(userKey);
    }
    if (allowNodeScope) {
      const nodeKey = `node:${tokenHash}`;
      const cachedNode = opaqueSessionCache.get(nodeKey);
      if (cachedNode) {
        if (cachedNode.expiresAtMs > lookupStartMs) {
          sessionCacheHits += 1;
          return cachedNode.userId;
        }
        opaqueSessionCache.delete(nodeKey);
      }
    }
    sessionCacheMisses += 1;
    const gen = sessionCacheGeneration;
    const auth = await deps.run(deps.store.authenticateSession(token, { allowNodeScope }));
    const settledMs = monotonicNow();
    if (!Number.isFinite(auth.remainingMs) || auth.remainingMs <= 0) {
      throw new HubError({ code: "unauthorized", message: "登录会话无效或已过期" });
    }
    const sessionDeadlineMs = lookupStartMs + auth.remainingMs;
    if (sessionDeadlineMs <= settledMs) {
      throw new HubError({ code: "unauthorized", message: "登录会话无效或已过期" });
    }
    const deadlineMs = Math.min(sessionDeadlineMs, lookupStartMs + opaqueCacheTtlMs);
    if (
      sessionCacheReady &&
      opaqueCacheTtlMs > 0 &&
      gen === sessionCacheGeneration &&
      deadlineMs > settledMs
    ) {
      const key = allowNodeScope ? `node:${tokenHash}` : userKey;
      if (opaqueSessionCache.size >= OPAQUE_SESSION_CACHE_MAX) {
        const oldest = opaqueSessionCache.keys().next().value;
        if (oldest !== undefined) opaqueSessionCache.delete(oldest);
      }
      opaqueSessionCache.set(key, { userId: auth.userId, expiresAtMs: deadlineMs });
    }
    return auth.userId;
  };

  return {
    setSessionCacheReady,
    invalidateSessionHash,
    getSessionCacheStats: () => ({
      entries: opaqueSessionCache.size,
      hits: sessionCacheHits,
      misses: sessionCacheMisses,
    }),
    authenticateToken: (
      token: string,
      options?: { allowNodeScope?: boolean; refreshProfile?: boolean },
    ) => authenticateOpaque(token, options?.allowNodeScope === true),
  };
}
export type SessionAuth = ReturnType<typeof makeSessionAuth>;
