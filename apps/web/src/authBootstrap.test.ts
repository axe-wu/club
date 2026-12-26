import {
  EnvironmentAuthInvalidError,
  type AuthBrowserSessionResult,
  type AuthCreatePairingCredentialInput,
  type AuthSessionState,
  type DesktopBridge,
  type DesktopPrimaryBackendStartupState,
} from "@t3tools/contracts";
import { createBrowserHistory } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest } from "effect/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../test/environmentHttpTest";
import { __setPrimaryHttpRunnerForTests } from "./lib/runtime";

type TestWindow = {
  location: URL;
  history: {
    state: unknown;
    replaceState: (_data: unknown, _unused: string, url?: string) => void;
  };
  desktopBridge?: DesktopBridge;
};

const LOOPBACK_AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESKTOP_AUTH = {
  policy: "desktop-managed-local",
  bootstrapMethods: ["desktop-bootstrap"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const SESSION_EXPIRES_AT = DateTime.makeUnsafe("2026-04-05T00:00:00.000Z");
const unauthenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: false,
  auth,
});

const authenticatedSession = (auth: AuthSessionState["auth"]): AuthSessionState => ({
  authenticated: true,
  auth,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

const browserSession = (scopes: AuthBrowserSessionResult["scopes"]): AuthBrowserSessionResult => ({
  authenticated: true,
  scopes,
  sessionMethod: "browser-session-cookie",
  expiresAt: SESSION_EXPIRES_AT,
});

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      state: null,
      replaceState: (data, _unused, nextUrl) => {
        testWindow.history.state = data;
        if (nextUrl !== undefined) {
          testWindow.location = new URL(nextUrl, testWindow.location.href);
        }
      },
    },
  };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "T3 Code" });

  return testWindow;
}

function sequence<A>(...values: ReadonlyArray<A>) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

function createSignal() {
  let resolve = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let disposeHttpTest: (() => Promise<void>) | undefined;

async function installAuthApi(input: {
  readonly session?: () => AuthSessionState;
  readonly browserSession?: (
    credential: string,
  ) => Effect.Effect<AuthBrowserSessionResult, EnvironmentAuthInvalidError>;
  readonly pairingCredential?: (payload: AuthCreatePairingCredentialInput) => Effect.Effect<{
    readonly id: string;
    readonly credential: string;
    readonly label?: string;
    readonly expiresAt: DateTime.Utc;
  }>;
}) {
  const testApi = await installEnvironmentHttpTest({
    ...(input.session ? { session: () => Effect.succeed(input.session!()) } : {}),
    ...(input.browserSession
      ? { browserSession: (payload) => input.browserSession!(payload.credential) }
      : {}),
    ...(input.pairingCredential
      ? { pairingCredential: (payload) => input.pairingCredential!(payload) }
      : {}),
  });
  disposeHttpTest = testApi.dispose;
  return testApi;
}

function installBootstrapBridge(mode: "web" | "legacy" | "desktop" = "desktop") {
  const serviceUnavailable = new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({
      request: HttpClientRequest.get("http://localhost:3773/api/auth/session"),
      response: { status: 503 } as never,
    }),
  });
  let startupState: DesktopPrimaryBackendStartupState = {
    status: "migrating",
    progress: { currentStep: 1, totalSteps: 4 },
  };
  const listeners = new Set<(state: DesktopPrimaryBackendStartupState) => void>();
  const emitStartup = (next: DesktopPrimaryBackendStartupState) => {
    startupState = next;
    for (const listener of listeners) listener(next);
  };

  const readStartup = vi.fn(() => Promise.resolve(startupState));
  const testWindow = installTestBrowser("http://localhost/");
  if (mode !== "web") {
    testWindow.desktopBridge = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
          wsBaseUrl: "ws://localhost:3773",
          bootstrapToken: "desktop-bootstrap-token",
        },
      ],
      ...(mode === "desktop"
        ? {
            getPrimaryBackendStartupState: readStartup,
            onPrimaryBackendStartupStateChanged: (
              listener: (state: DesktopPrimaryBackendStartupState) => void,
            ) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          }
        : {}),
    } as unknown as DesktopBridge;
  }

  return { serviceUnavailable, emitStartup, listeners, readStartup };
}

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(async () => {
    await disposeHttpTest?.();
    disposeHttpTest = undefined;
    const { __resetServerAuthBootstrapForTests } = await import("./environments/primary");
    __resetServerAuthBootstrapForTests();
    __setPrimaryHttpRunnerForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses an in-flight silent bootstrap attempt", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });

    const { readStartup } = installBootstrapBridge();
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]);

    expect(readStartup).not.toHaveBeenCalled();
    expect(testApi.calls.session).toBe(2);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("retries the desktop bootstrap while the backend is still unreachable", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    // 模拟后端端口暂未监听时的连接错误。
    const connectionRefused = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("http://localhost:3773/api/auth/session"),
        cause: new TypeError("Failed to fetch"),
      }),
    });
    let unreachableAttempts = 1;
    __setPrimaryHttpRunnerForTests((effect) => {
      if (unreachableAttempts > 0) {
        unreachableAttempts -= 1;
        return Promise.reject(connectionRefused);
      }
      return testApi.run(effect);
    });

    installBootstrapBridge("legacy");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    await Promise.all([
      expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" }),
      vi.advanceTimersByTimeAsync(1_000),
    ]);
    expect(testApi.calls.browserSession).toEqual([{ credential: "desktop-bootstrap-token" }]);
  });

  it("waits past 15s while desktop backend is migrating and wakes immediately on ready", async () => {
    const nextSession = sequence(
      unauthenticatedSession(DESKTOP_AUTH),
      authenticatedSession(DESKTOP_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.succeed(browserSession(["orchestration:read", "access:write"])),
    });
    const { serviceUnavailable, emitStartup, listeners } = installBootstrapBridge();
    let backendReady = false;
    __setPrimaryHttpRunnerForTests((effect) =>
      backendReady ? testApi.run(effect) : Promise.reject(serviceUnavailable),
    );

    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let settled = false;
    const gatePromise = resolveInitialServerAuthGateState().finally(() => {
      settled = true;
    });

    // Advance well past the 15s browser retry budget while still migrating.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(settled).toBe(false);

    // Clearing Migrating back to Starting before Ready must not trip a 15s timeout either.
    emitStartup({ status: "starting" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).toBe(false);

    // Backend finishes boot and becomes ready: retry wakes without waiting for another timer tick.
    backendReady = true;
    emitStartup({ status: "ready" });
    await expect(gatePromise).resolves.toEqual({ status: "authenticated" });
    expect(listeners.size).toBe(0);
  });

  it("stops retrying immediately when desktop backend transitions to failing", async () => {
    const { serviceUnavailable, emitStartup, listeners } = installBootstrapBridge();
    __setPrimaryHttpRunnerForTests(() => Promise.reject(serviceUnavailable));
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const gatePromise = resolveInitialServerAuthGateState();
    const rejection = expect(gatePromise).rejects.toMatchObject({
      _tag: "PrimaryEnvironmentRequestError",
      status: 503,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    emitStartup({ status: "failing", reason: "The server could not start (code=1)." });
    await rejection;
    expect(listeners.size).toBe(0);
  });

  it.each([false, true])(
    "retries failed desktop auth once when ready before error view mount=%s",
    async (readyBeforeMount) => {
      const testApi = await installAuthApi({ session: () => authenticatedSession(DESKTOP_AUTH) });
      const { serviceUnavailable, emitStartup, listeners } = installBootstrapBridge();
      const { observeDesktopAuthRecovery, resolveInitialServerAuthGateState } =
        await import("./environments/primary/auth");
      const failing = {
        status: "failing",
        reason: "The server could not start (code=1).",
      } as const;
      let backendReady = false;
      let requests = 0;
      __setPrimaryHttpRunnerForTests((effect) => {
        requests += 1;
        return backendReady ? testApi.run(effect) : Promise.reject(serviceUnavailable);
      });

      emitStartup(failing);
      const error = await resolveInitialServerAuthGateState().catch((cause: unknown) => cause);
      expect(error).toMatchObject({ _tag: "PrimaryEnvironmentRequestError", status: 503 });

      const recoverBackend = () => {
        backendReady = true;
        emitStartup({ status: "ready" });
      };
      if (readyBeforeMount) recoverBackend();
      const retry = vi.fn(resolveInitialServerAuthGateState);
      const onChange = vi.fn();
      const dispose = observeDesktopAuthRecovery(error, () => void retry(), onChange);
      if (!readyBeforeMount) {
        emitStartup({ status: "starting" });
        const migration = {
          status: "migrating",
          progress: { currentStep: 2, totalSteps: 7 },
        } as const;
        emitStartup(migration);
        expect(onChange).toHaveBeenLastCalledWith(migration);
        emitStartup(failing);
        expect(onChange).toHaveBeenLastCalledWith(failing);
        expect(requests).toBe(1);
        recoverBackend();
      }
      await Promise.resolve();
      emitStartup({ status: "ready" });
      observeDesktopAuthRecovery(error, () => void retry());
      expect(retry).toHaveBeenCalledTimes(1);
      await expect(retry.mock.results[0]?.value).resolves.toEqual({ status: "authenticated" });
      expect(requests).toBe(2);
      expect(listeners.size).toBe(0);
      dispose?.();
    },
  );

  it("leaves manual auth retry available after the automatic retry also fails", async () => {
    const testApi = await installAuthApi({ session: () => authenticatedSession(DESKTOP_AUTH) });
    const { serviceUnavailable, emitStartup, listeners } = installBootstrapBridge();
    const { observeDesktopAuthRecovery, resolveInitialServerAuthGateState } =
      await import("./environments/primary/auth");
    const failing = { status: "failing", reason: "The server could not start (code=1)." } as const;
    __setPrimaryHttpRunnerForTests(() => Promise.reject(serviceUnavailable));
    emitStartup(failing);
    const error = await resolveInitialServerAuthGateState().catch((cause: unknown) => cause);

    const retry = vi.fn(() => {
      emitStartup(failing);
      return resolveInitialServerAuthGateState().catch((cause: unknown) => cause);
    });
    observeDesktopAuthRecovery(error, () => void retry());
    emitStartup({ status: "ready" });
    expect(retry).toHaveBeenCalledTimes(1);
    const retryError = await retry.mock.results[0]?.value;
    expect(retryError).toMatchObject({ _tag: "PrimaryEnvironmentRequestError", status: 503 });

    __setPrimaryHttpRunnerForTests(testApi.run);
    observeDesktopAuthRecovery(retryError, () => void retry());
    emitStartup({ status: "ready" });
    await Promise.resolve();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
  });

  it("surfaces desktop bearer bootstrap IPC failures immediately without faking HTTP 500", async () => {
    const ipcBootstrapFailure = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("http://127.0.0.1:3783/api/auth/session"),
        cause: new Error(
          "Error invoking remote method 'desktop:get-local-environment-bearer-token': DesktopLocalEnvironmentAuthSessionBootstrapError: Failed to create the local desktop bearer session (HTTP 401 EnvironmentAuthInvalidError: invalid_credential).",
        ),
      }),
    });
    let attempts = 0;
    __setPrimaryHttpRunnerForTests(() => {
      attempts += 1;
      return Promise.reject(ipcBootstrapFailure);
    });
    installBootstrapBridge("desktop");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const error = await resolveInitialServerAuthGateState().catch((caught: unknown) => caught);
    expect(attempts).toBe(1);
    expect(error).toMatchObject({
      _tag: "PrimaryEnvironmentRequestError",
      operation: "fetch-session-state",
    });
    expect((error as { status?: number }).status).toBeUndefined();
    expect((error as Error).message).toContain("DesktopLocalEnvironmentAuthSessionBootstrapError");
    expect((error as Error).message).toContain("invalid_credential");
    expect((error as Error).message).not.toContain("HTTP 500");
  });

  it.each(["web", "legacy"] as const)(
    "counts a slow first request towards the 15s timeout (%s)",
    async (mode) => {
      const { serviceUnavailable } = installBootstrapBridge(mode);
      const firstRequest = Promise.withResolvers<never>();
      __setPrimaryHttpRunnerForTests(() => firstRequest.promise);

      const { resolveInitialServerAuthGateState } = await import("./environments/primary");

      vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
      let settled = false;
      const gatePromise = resolveInitialServerAuthGateState().finally(() => {
        settled = true;
      });
      const rejection = expect(gatePromise).rejects.toMatchObject({
        _tag: "PrimaryEnvironmentRequestError",
        status: 503,
      });
      await vi.advanceTimersByTimeAsync(12_000);
      firstRequest.reject(serviceUnavailable);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await rejection;
    },
  );

  it.each([
    "https://club.example.test/pair#token=retired",
    "http://localhost/pair?host=other&token=retired",
    "http://localhost/pair/#token=retired",
  ])("ignores retired pairing links without exchanging a credential: %s", async (url) => {
    vi.stubEnv("DEV", false);
    const testApi = await installAuthApi({ session: () => authenticatedSession(LOOPBACK_AUTH) });
    const browser = installTestBrowser(url);
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");
    expect(await resolveInitialServerAuthGateState()).toEqual({ status: "authenticated" });
    expect(testApi.calls.browserSession).toEqual([]);
    expect(browser.location.hash).toBe("");
    expect(browser.location.searchParams.has("token")).toBe(false);
  });

  it("takes a pairing token from the location hash and strips it immediately", async () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");
    const { takePairingTokenFromUrl } = await import("./environments/primary");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
    expect(testWindow.location.searchParams.get("token")).toBeNull();
  });

  it.each([
    { suffix: "#token=replacement-token", cached: false },
    { suffix: "#token=replacement-token", cached: true },
    { suffix: "?token=replacement-token", cached: true },
    { suffix: "/#token=replacement-token", cached: true },
  ])(
    "re-pairs an authenticated browser with $suffix when cached=$cached",
    async ({ suffix, cached }) => {
      let scopes: AuthBrowserSessionResult["scopes"] = ["orchestration:read"];
      const testApi = await installAuthApi({
        session: () => ({ ...authenticatedSession(LOOPBACK_AUTH), scopes }),
        browserSession: () =>
          Effect.sync(() => {
            scopes = ["orchestration:read", "orchestration:operate"];
            return browserSession(scopes);
          }),
      });
      const testWindow = installTestBrowser("http://localhost/");
      const {
        resolveInitialServerAuthGateState,
        submitServerAuthCredential,
        takePairingTokenFromUrl,
      } = await import("./environments/primary");
      const { fetchSessionState } = await import("./environments/primary/auth");

      if (cached) {
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
          status: "authenticated",
        });
      }

      testWindow.location = new URL(`http://localhost/pair${suffix}`);
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "requires-auth",
        auth: LOOPBACK_AUTH,
      });
      expect(testApi.calls.browserSession).toEqual([]);

      const token = takePairingTokenFromUrl();
      expect(token).toBe("replacement-token");
      await submitServerAuthCredential(token!);

      expect(testApi.calls.browserSession).toEqual([{ credential: "replacement-token" }]);
      await expect(fetchSessionState()).resolves.toMatchObject({
        authenticated: true,
        scopes: ["orchestration:read", "orchestration:operate"],
      });
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
    },
  );

  it.each([false, true])(
    "keeps rejected replacement pairing open when cached=%s",
    async (cached) => {
      const existingSession = {
        ...authenticatedSession(LOOPBACK_AUTH),
        scopes: ["orchestration:read"] as const,
      };
      const exchangeStarted = createSignal();
      const finishExchange = createSignal();
      const testApi = await installAuthApi({
        session: () => existingSession,
        browserSession: () =>
          Effect.gen(function* () {
            exchangeStarted.resolve();
            yield* Effect.promise(() => finishExchange.promise);
            return yield* new EnvironmentAuthInvalidError({
              code: "auth_invalid",
              reason: "invalid_credential",
              traceId: "trace-invalid-replacement",
            });
          }),
      });
      const testWindow = installTestBrowser("http://localhost/");
      const {
        resolveInitialServerAuthGateState,
        submitServerAuthCredential,
        takePairingTokenFromUrl,
      } = await import("./environments/primary");
      const { fetchSessionState } = await import("./environments/primary/auth");
      if (cached) {
        await resolveInitialServerAuthGateState();
      }
      testWindow.location = new URL("http://localhost/pair#token=invalid-replacement");
      const history = createBrowserHistory({
        window: {
          get location() {
            return testWindow.location;
          },
          history: testWindow.history,
          addEventListener() {},
          removeEventListener() {},
        },
      });
      const gateLoads: Array<ReturnType<typeof resolveInitialServerAuthGateState>> = [];
      const unsubscribe = history.subscribe(() => {
        gateLoads.push(resolveInitialServerAuthGateState());
      });
      try {
        const requiresAuth = { status: "requires-auth", auth: LOOPBACK_AUTH };
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);

        // Token removal synchronously reloads the TanStack auth gate via replaceState.
        const pairingHistoryState = history.location.state;
        const token = takePairingTokenFromUrl();
        expect(history.location.state).toEqual(pairingHistoryState);
        expect(gateLoads).toHaveLength(1);
        await expect(gateLoads[0]).resolves.toEqual(requiresAuth);
        const rejected = expect(submitServerAuthCredential(token!)).rejects.toMatchObject({
          _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
          message: "Invalid pairing token. Check the token and try again.",
        });
        await exchangeStarted.promise;
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
        finishExchange.resolve();
        await rejected;
        await expect(resolveInitialServerAuthGateState()).resolves.toEqual(requiresAuth);
        expect(testApi.calls.browserSession).toEqual([{ credential: "invalid-replacement" }]);
        await expect(fetchSessionState()).resolves.toEqual(existingSession);

        testWindow.history.replaceState({}, "", "/");
        await expect(gateLoads[1]).resolves.toEqual({ status: "authenticated" });
        testWindow.history.replaceState({}, "", "/pair");
        await expect(gateLoads[2]).resolves.toEqual({ status: "authenticated" });
      } finally {
        finishExchange.resolve();
        unsubscribe();
        history.destroy();
      }
    },
  );

  it("makes later callers wait for a URL token that arrives during bootstrap", async () => {
    let releaseExchange!: () => void;
    const exchangeRelease = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    let markExchangeStarted!: () => void;
    const exchangeStarted = new Promise<void>((resolve) => {
      markExchangeStarted = resolve;
    });
    const nextSession = sequence(
      authenticatedSession(LOOPBACK_AUTH),
      authenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => {
        markExchangeStarted();
        return Effect.promise(() => exchangeRelease).pipe(
          Effect.andThen(
            Effect.fail(
              new EnvironmentAuthInvalidError({
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-rejected-queued-credential",
              }),
            ),
          ),
        );
      },
    });
    const testWindow = installTestBrowser("http://localhost/");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    const initialBootstrap = resolveInitialServerAuthGateState();
    testWindow.location = new URL("http://localhost/#token=reusable-token");
    const explicitPairing = resolveInitialServerAuthGateState();
    const laterCaller = resolveInitialServerAuthGateState();
    let laterCallerSettled = false;
    void laterCaller.then(() => {
      laterCallerSettled = true;
    });

    try {
      await expect(initialBootstrap).resolves.toEqual({ status: "authenticated" });
      await exchangeStarted;
      expect(laterCallerSettled).toBe(false);
    } finally {
      releaseExchange();
    }

    const rejectedState = {
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Invalid pairing token. Check the token and try again.",
    } as const;
    await expect(explicitPairing).resolves.toEqual(rejectedState);
    await expect(laterCaller).resolves.toEqual(rejectedState);
    expect(testApi.calls.browserSession).toEqual([{ credential: "reusable-token" }]);
    expect(testApi.calls.session).toBe(2);
  });

  it("reports a rejected URL token without caching false success", async () => {
    const cause = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-invalid-url-credential",
    });
    const nextSession = sequence(
      authenticatedSession(LOOPBACK_AUTH),
      unauthenticatedSession(LOOPBACK_AUTH),
    );
    const testApi = await installAuthApi({
      session: nextSession,
      browserSession: () => Effect.fail(cause),
    });
    installTestBrowser("http://localhost/#token=rejected-token");
    const { resolveInitialServerAuthGateState } = await import("./environments/primary");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
      errorMessage: "Invalid pairing token. Check the token and try again.",
    });
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      status: "requires-auth",
      auth: LOOPBACK_AUTH,
    });
    expect(testApi.calls.browserSession).toEqual([{ credential: "rejected-token" }]);
  });
});
