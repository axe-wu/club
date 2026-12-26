// @effect-diagnostics globalFetch:off globalFetchInEffect:off -- Desktop shares the native HTTP transport with ClubHubClient.
import {
  type ClubToolHostAction,
  ClubLoginInput,
  HubDevSessionResult,
  type ClubToolHostResult,
  type DesktopClubAuthSession,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { resolveClubHubRuntimeConfig } from "../club/ClubHubBundledConfig.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";

type HubTokenInput = {
  readonly resource: string;
  readonly scope?: string;
  readonly forceRefresh?: boolean;
};

export class DesktopClubAuth extends Context.Service<
  DesktopClubAuth,
  {
    readonly getSession: Effect.Effect<DesktopClubAuthSession>;
    readonly beginLogin: (input: ClubLoginInput) => Effect.Effect<DesktopClubAuthSession>;
    readonly logout: Effect.Effect<DesktopClubAuthSession>;
    readonly exchangeHubToken?: (
      input: HubTokenInput,
    ) => Effect.Effect<string, DesktopClubAuthError>;
    readonly requestToolAction?: (
      action: Exclude<
        ClubToolHostAction,
        { kind: "hub" | "desktop_screen_list" | "desktop_screen_capture" }
      >,
    ) => Effect.Effect<ClubToolHostResult>;
    readonly subscribe: (
      listener: (session: DesktopClubAuthSession) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/app/DesktopClubAuth") {}

class DesktopClubAuthError extends Schema.TaggedError<DesktopClubAuthError>()(
  "DesktopClubAuthError",
  {
    code: Schema.String,
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ? `${this.code}: ${this.detail}` : this.code;
  }
}

const storedSession = Schema.fromJsonString(
  Schema.Struct({
    hubUrl: Schema.String,
    session: HubDevSessionResult,
  }),
);

const encodeLogin = Schema.encodeEffect(Schema.fromJsonString(ClubLoginInput));
const decodeError = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const decodeSession = Schema.decodeUnknownEffect(HubDevSessionResult);
const encodeOwner = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ hubUrl: Schema.String, userId: Schema.String })),
);
const encodeStored = Schema.encodeEffect(storedSession);
export const make = Effect.gen(function* () {
  const env = yield* DesktopEnvironment.DesktopEnvironment;
  const clock = yield* Clock.Clock;
  const fs = yield* FileSystem.FileSystem;
  const windows = yield* ElectronWindow.ElectronWindow;
  const storage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const config = yield* resolveClubHubRuntimeConfig();
  const mutex = yield* Semaphore.make(1);
  const expiry = yield* FiberHandle.make<void>();
  const listeners = new Set<(session: DesktopClubAuthSession) => void>();
  const sessionPath = env.path.join(env.stateDir, "club-session.bin");
  const ownerPath = env.path.join(env.stateDir, "club-owner.json");
  const { hubUrl } = config;
  let active: HubDevSessionResult | undefined;
  let restored = false;
  const remaining = (session: HubDevSessionResult) =>
    Date.parse(session.expiresAt) - clock.currentTimeMillisUnsafe();
  const view = (): DesktopClubAuthSession => {
    if (!hubUrl) return { status: "local" };
    return active
      ? {
          status: "authenticated",
          user: { name: active.user.name, avatarUrl: active.user.avatarUrl ?? null },
        }
      : { status: "signed-out" };
  };
  const publish = Effect.fn("DesktopClubAuth.publish")(function* (
    next: HubDevSessionResult | undefined,
  ) {
    active = next;
    const session = view();
    for (const listener of listeners) listener(session);
    const window = yield* windows.currentMainOrFirst;
    if (Option.isSome(window) && !window.value.isDestroyed()) {
      window.value.webContents.send(IpcChannels.CLUB_AUTH_CHANGED_CHANNEL, session);
    }
    return session;
  });
  const forget = Effect.gen(function* () {
    if (env.isPackaged) yield* fs.remove(sessionPath, { force: true }).pipe(Effect.ignore);
    return yield* publish(undefined);
  });
  const expireIfNeeded = Effect.gen(function* () {
    if (active && !(remaining(active) > 0)) yield* forget;
  });
  const activate = Effect.fn("DesktopClubAuth.activate")(function* (session: HubDevSessionResult) {
    if (!(remaining(session) > 0)) return yield* forget;
    const state = yield* publish(session);
    yield* FiberHandle.run(
      expiry,
      Effect.gen(function* () {
        // The wall clock can move backwards while a laptop is asleep.
        let delay = remaining(session);
        while (delay > 0) {
          yield* Effect.sleep(delay);
          if (active !== session) return;
          delay = remaining(session);
        }
        yield* mutex.withPermits(1)(expireIfNeeded);
      }),
    );
    return state;
  });
  const request = (path: string, init: RequestInit) =>
    Effect.tryPromise({
      try: () =>
        globalThis.fetch(hubUrl + "/api/hub/" + path, {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        }),
      catch: () => new DesktopClubAuthError({ code: "unreachable" }),
    });
  const revoke = (token: string) =>
    request("logout", { method: "POST", headers: { authorization: "Bearer " + token } });
  const rejected = (token: string) =>
    request("me", { headers: { authorization: "Bearer " + token } }).pipe(
      Effect.map((response) => response.status === 401 || response.status === 403),
      Effect.orElseSucceed(() => false),
    );
  const getSession = mutex.withPermits(1)(
    Effect.gen(function* () {
      yield* expireIfNeeded;
      if (!hubUrl || !env.isPackaged || restored) return view();
      restored = true;
      const saved = yield* fs
        .readFile(sessionPath)
        .pipe(
          Effect.flatMap(storage.decryptString),
          Effect.flatMap(Schema.decodeUnknownEffect(storedSession)),
          Effect.option,
        );
      if (
        Option.isNone(saved) ||
        saved.value.hubUrl !== hubUrl ||
        !(remaining(saved.value.session) > 0)
      )
        return view();
      const session = saved.value.session;
      if (yield* rejected(session.token)) return yield* forget;
      return yield* activate(session);
    }),
  );
  const beginLogin = (input: ClubLoginInput) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* expireIfNeeded;
        if (!hubUrl || active) return view();
        const response = yield* request("auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: yield* encodeLogin(input),
        });
        const body: unknown = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: () => new DesktopClubAuthError({ code: "invalid_response" }),
        });
        if (!response.ok) {
          const message = decodeError(body);
          return {
            status: "signed-out",
            error: Option.isSome(message) ? message.value.message : "登录失败，请重试",
          } as const;
        }
        const session = yield* decodeSession(body);
        // A Hub account must never inherit another account's local Agents or workspaces.
        const binding = yield* encodeOwner({ hubUrl, userId: session.user.id });
        yield* fs.makeDirectory(env.stateDir, { recursive: true });
        if (!(yield* fs.exists(ownerPath))) {
          yield* fs.writeFileString(ownerPath, binding, { flag: "wx", mode: 0o600 });
        } else if ((yield* fs.readFileString(ownerPath)) !== binding) {
          yield* revoke(session.token).pipe(Effect.ignore);
          return {
            status: "signed-out",
            error: "本机目录已绑定其他账号，请为新账号指定独立的 CLUB_HOME。",
          } as const;
        }
        restored = true;
        // Unsigned Electron shares the host's default safe-storage slot. Keep its Hub token in memory.
        const available =
          env.isPackaged &&
          (yield* storage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false)));
        if (available && !Option.contains(yield* storage.selectedStorageBackend, "basic_text")) {
          yield* storage.encryptString(yield* encodeStored({ hubUrl, session })).pipe(
            Effect.flatMap((bytes) => fs.writeFile(sessionPath, bytes, { mode: 0o600 })),
            Effect.ignore,
          );
        }
        return yield* activate(session);
      }).pipe(
        Effect.orElseSucceed((): DesktopClubAuthSession => ({
          status: "signed-out",
          error: "登录失败，请检查消息服务和本机数据目录。",
        })),
      ),
    );
  const logout = mutex.withPermits(1)(
    Effect.gen(function* () {
      yield* expireIfNeeded;
      if (!active) return view();
      const response = yield* revoke(active.token).pipe(Effect.option);
      if (Option.isNone(response) || (!response.value.ok && response.value.status !== 401)) {
        return { ...view(), error: "未能退出登录，请重试" };
      }
      yield* FiberHandle.clear(expiry);
      return yield* forget;
    }),
  );
  const exchangeHubToken = (input: HubTokenInput) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* expireIfNeeded;
        if (
          !active ||
          !hubUrl ||
          input.resource !== config.hubResource ||
          (input.scope && input.scope !== config.hubScope)
        )
          return yield* new DesktopClubAuthError({ code: "login_required" });
        if (input.forceRefresh && (yield* rejected(active.token))) {
          yield* forget;
          return yield* new DesktopClubAuthError({ code: "login_required" });
        }
        return active.token;
      }),
    );
  return DesktopClubAuth.of({
    getSession,
    beginLogin,
    logout,
    exchangeHubToken,
    requestToolAction: Effect.fn("DesktopClubAuth.requestToolAction")((action) => {
      const unavailable: ClubToolHostResult = { status: "unavailable" };
      if (action.kind === "hub_delegation_token")
        return exchangeHubToken(action).pipe(
          Effect.map((token): ClubToolHostResult => ({ status: "hub_token", token })),
          Effect.orElseSucceed(() => unavailable),
        );
      return mutex.withPermits(1)(
        expireIfNeeded.pipe(
          Effect.map((): ClubToolHostResult => {
            if (hubUrl && !active) return unavailable;
            return action.kind === "dm_task_owner_session"
              ? { status: "approved", ownerSession: active?.user.id ?? "local" }
              : { status: "approved" };
          }),
        ),
      );
    }),
    subscribe: Effect.fn("DesktopClubAuth.subscribe")((listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          listeners.add(listener);
          listener(view());
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(listener);
          }),
      ),
    ),
  });
});
export const layer = Layer.effect(DesktopClubAuth, make);
