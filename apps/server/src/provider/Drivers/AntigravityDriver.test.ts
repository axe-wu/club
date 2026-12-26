import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type AntigravitySettings,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import { ANTIGRAVITY_ACCOUNT_BINDING_FILE } from "../antigravityUsageLimits.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    /** Extra instance variables, such as ones a parent T3 turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly instanceId?: ProviderInstanceId;
    readonly seedToken?: {
      readonly accessToken: string;
      readonly email?: string;
    } | null;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  const instanceId = options.instanceId ?? ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  if (options.seedToken !== null) {
    const seed = options.seedToken ?? {
      accessToken: "default-test-token",
      email: "default@example.com",
    };
    yield* fs.makeDirectory(acpDirectory, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(
      path.join(acpDirectory, "antigravity-oauth-token"),
      JSON.stringify({
        token: {
          access_token: seed.accessToken,
          refresh_token: `refresh-${seed.accessToken}`,
          expiry: "2099-01-01T00:00:00Z",
        },
        ...(seed.email ? { id_token_email: seed.email } : {}),
      }),
      { mode: 0o600 },
    );
  }
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export T3_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export T3_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        `export T3_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = { selected: first, failResolution: false, beforeAcquire: Effect.void };
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    forceCliFileTokenStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    tempDirectory: string | undefined;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      launches.push({
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: env("GEMINI_HOME"),
        forceFileStorage: env("AGY_ACP_FORCE_FILE_STORAGE"),
        forceCliFileTokenStorage: env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        tempDirectory: agentExecutables.has(command.command) ? env("TMPDIR") : undefined,
        handle,
      });
      return handle;
    }),
  );
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "T3_ACP_ANTIGRAVITY", value: "1" },
      { name: "T3_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      if (launch.tempDirectory) expect(yield* fs.exists(launch.tempDirectory)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const authHeader = request.headers.authorization;
          const bearer = authHeader?.startsWith("Bearer ")
            ? authHeader.slice("Bearer ".length)
            : "";
          const accounts: Record<string, { id: string; email: string }> = {
            "default-test-token": { id: "google-default", email: "default@example.com" },
            "token-alice": { id: "google-alice", email: "alice@example.com" },
            "token-bob": { id: "google-bob", email: "bob@example.com" },
          };
          if (request.url.endsWith("/userinfo")) {
            const account = accounts[bearer];
            return HttpClientResponse.fromWeb(
              request,
              account ? Response.json(account) : Response.json({}, { status: 401 }),
            );
          }
          if (request.url.endsWith(":retrieveUserQuotaSummary")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                groups: [
                  {
                    displayName: "Gemini",
                    buckets: [
                      {
                        bucketId: "gemini-5h",
                        window: "5h",
                        remainingFraction: bearer === "token-bob" ? 0.5 : 0.9,
                      },
                    ],
                  },
                ],
              }),
            );
          }
          return HttpClientResponse.fromWeb(request, Response.json({ models: {} }));
        }),
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.tempDirectory !== undefined);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.forceCliFileTokenStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "auth/login",
          "session/new",
          "initialize",
          "auth/login",
          "session/new",
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);

        // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and T3 answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const runtimeMode of ["full-access", "auto-accept-edits"] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          expect(h.launches.at(-1)?.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own T3 thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3CODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "T3_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "T3_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-environment-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          T3CODE_THREAD_ID: threadId,
          T3_ACP_MCP_ENDPOINT: endpoint,
          T3_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          T3_ACP_MCP_NODE: process.execPath,
          T3_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          T3CODE_THREAD_ID: "thread-antigravity-ambient",
          T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          T3_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          T3_ACP_MCP_NODE: "/ambient/node",
          T3_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "refuses to open a session on a PATH executable older than 1.5",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const old = yield* h.makeExecutable("runtime old", { agentVersion: "1.4.5" });
        h.controls.selected = { ...old, source: "path", version: null };
        const threadId = ThreadId.make("thread-antigravity-old-runtime");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const error = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-old-runtime-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-antigravity-old-runtime"),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        ).pipe(Effect.flip);
        const message = `Antigravity 1.4.5 does not work with this T3 Code release. Update the Antigravity executable at ${old.executablePath} to >=1.5.12 <2, then retry.`;
        expect(knownProviderFailureMessage(error)).toBe(message);
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
        const methods = (yield* h.readRequests).map((request) => request.method);
        expect(methods).toContain("initialize");
        expect(methods).not.toContain("session/new");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = h.signedOut;
        yield* h.refresh().pipe(Effect.flip);
        expect(yield* h.instance.snapshot.getSnapshot).toMatchObject({
          status: "warning",
          auth: before.auth,
          models: before.models,
        });
        yield* h.fs.remove(
          h.path.join(h.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
        );
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(3);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toContain("previous model list is unchanged");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "reports the missing SOCKS dependency when session creation fails and keeps the catalog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: { details: "python-socks is required to use a SOCKS proxy" },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(
          "Could not refresh Antigravity models. The previous model list is unchanged. Antigravity reported: python-socks is required to use a SOCKS proxy",
        );
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        for (const [name, data] of [
          ["runtime unknown details", { details: `Token refresh failed for ${secret}` }],
          ["runtime object details", { details: { stack: "secret frame", env: { HOME: "/" } } }],
          ["runtime no details", ["python-socks is required to use a SOCKS proxy"]],
        ] as const) {
          h.controls.selected = yield* h.makeExecutable(name, { newSessionErrorData: data });
          const error = yield* h.refresh().pipe(Effect.flip);
          expect(error.detail).toBe(generic);
        }
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        expect(after.status).toBe("warning");
        h.controls.selected = h.first;
        yield* h.refresh();
        expect((yield* h.instance.snapshot.getSnapshot).status).toBe("ready");
        h.controls.selected = yield* h.makeExecutable("revoked", {
          newSessionErrorData: { details: "invalid_grant" },
        });
        yield* h.refresh().pipe(Effect.flip);
        expect(yield* h.instance.snapshot.getSnapshot).toMatchObject({
          auth: { status: "unauthenticated" },
          models: [],
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const xhighSelection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-thought-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: xhighSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeId) {
              return yield* Effect.die("Expected Antigravity session to have a native thread id");
            }
            return nativeId;
          }),
        );

        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["xhigh"]);

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "t3-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "isolates two Google accounts across code login, alternating sessions, restart, tampering, rebind, and logout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const nodePath = yield* HostProcess.ExecutablePath;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-dual-account-" });
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const loginUrl =
          "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=dual-state";
        const cliScriptPath = path.join(root, "fake-agy.mjs");
        yield* fs.writeFileString(
          cliScriptPath,
          [
            'import * as fs from "node:fs";',
            'import * as path from "node:path";',
            'import { spawn } from "node:child_process";',
            "const args = process.argv.slice(2);",
            'const geminiIdx = args.indexOf("--gemini-dir");',
            "const geminiDir = geminiIdx >= 0 ? args[geminiIdx + 1] : process.env.GEMINI_HOME;",
            'const appIdx = args.indexOf("--app-data-dir");',
            'const appDir = appIdx >= 0 ? args[appIdx + 1] : "antigravity-acp";',
            'const tokenPath = path.join(geminiDir, appDir, "antigravity-oauth-token");',
            'if (args.includes("--login")) {',
            '  if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") {',
            '    process.stderr.write("missing AGY_CLI_FORCE_FILE_TOKEN_STORAGE\\n");',
            "    process.exit(2);",
            "  }",
            `  process.stdout.write(${JSON.stringify(`${loginUrl}\n`)});`,
            '  let input = "";',
            '  process.stdin.setEncoding("utf8");',
            '  process.stdin.on("data", (chunk) => {',
            "    input += chunk;",
            '    if (!input.includes("\\n")) return;',
            "    const code = input.trim();",
            '    const accounts = { "code-alice": { token: "token-alice", email: "alice@example.com" }, "code-bob": { token: "token-bob", email: "bob@example.com" } };',
            "    const selected = accounts[code];",
            '    if (code !== "code-no-file" && selected) {',
            "      fs.mkdirSync(path.dirname(tokenPath), { recursive: true });",
            "      fs.writeFileSync(tokenPath, JSON.stringify({ token: { access_token: selected.token, refresh_token: `refresh-${selected.token}`, expiry: '2099-01-01T00:00:00Z' }, id_token_email: selected.email }), { mode: 0o600 });",
            "    }",
            "    process.exit(0);",
            "  });",
            "} else {",
            "  const child = spawn(process.execPath, [process.env.T3_MOCK_AGENT, ...args], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, T3_ACP_AGENT_VERSION: '1.5.28', T3_ACP_AUTH_METHOD_ID: 'oauth-personal' } });",
            '  let inBuf = "";',
            "  process.stdin.on('data', (chunk) => {",
            "    inBuf += chunk.toString('utf8');",
            "    while (inBuf.includes('\\n')) {",
            "      const nl = inBuf.indexOf('\\n');",
            "      const line = inBuf.slice(0, nl);",
            "      inBuf = inBuf.slice(nl + 1);",
            "      try {",
            "        const msg = JSON.parse(line);",
            "        if (msg.method === 'logout' || msg.method === 'auth/logout') {",
            "          if (fs.existsSync(tokenPath)) fs.rmSync(tokenPath);",
            "          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
            "          continue;",
            "        }",
            "      } catch {}",
            "      child.stdin.write(line + '\\n');",
            "    }",
            "  });",
            "  child.stdout.pipe(process.stdout);",
            "  child.on('exit', (code) => process.exit(code ?? 0));",
            "}",
            "",
          ].join("\n"),
        );
        const executablePath = path.join(root, "agy");
        yield* fs.writeFileString(
          executablePath,
          [
            "#!/bin/sh",
            `export T3_MOCK_AGENT=${shellQuote(mockAgentPath)}`,
            `exec ${shellQuote(nodePath)} ${shellQuote(cliScriptPath)} "$@"`,
            "",
          ].join("\n"),
        );
        yield* fs.chmod(executablePath, 0o755);

        const executable = {
          executablePath,
          source: "managed" as const,
          version: "1.5.28",
          managedVersionDirectory: root,
        };
        const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
          managedDirectory: root,
          compatibility: (version) =>
            Effect.succeed(
              resolveProviderCompatibility(
                ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                ProviderDriverKind.make("antigravity"),
                version,
              ),
            ),
          resolve: () => Effect.succeed(executable),
          acquire: () => Effect.succeed(executable),
        });

        const createInstance = (id: ProviderInstanceId, displayName: string) =>
          AntigravityDriver.create({
            instanceId: id,
            displayName,
            enabled: true,
            config: AntigravityDriver.defaultConfig(),
            environment: [{ name: "T3_ACP_ANTIGRAVITY", value: "1", sensitive: false }],
          }).pipe(Effect.provide(layerInstallation));

        const signInWithCode = (
          instance: Effect.Success<ReturnType<typeof createInstance>>,
          code: string,
        ) =>
          Effect.gen(function* () {
            const ownerSession = "dual-account-owner";
            const auth = instance.auth!;
            const started = yield* auth.start(ownerSession);
            const waiting = yield* auth.subscribe(ownerSession).pipe(
              Stream.filter((state) => state.phase === "waiting"),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(waiting.interaction?.type).toBe("credentials");
            yield* auth.respond!(ownerSession, {
              instanceId: instance.instanceId,
              flowId: started.flowId!,
              interactionId: started.flowId!,
              response: { type: "credentials", values: { code } },
            });
            return yield* auth.subscribe(ownerSession).pipe(
              Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
          });

        const openAndEnsureSession = (
          instance: Effect.Success<ReturnType<typeof createInstance>>,
          suffix: string,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* fs.makeTempDirectoryScoped({ prefix: `t3-ag-${suffix}-` });
              const threadId = ThreadId.make(`thread-${suffix}`);
              const modelSelection = { instanceId: instance.instanceId, model: "gemini-test-low" };
              const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
              });
              const session = yield* instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(`provider-session-${suffix}`),
                modelSelection,
                runtimePolicy,
              });
              yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
            }),
          );

        const idA = ProviderInstanceId.make("antigravity-dual-a");
        const idB = ProviderInstanceId.make("antigravity-dual-b");
        const dirA = yield* resolveAntigravityInstanceDirectories(config.stateDir, idA);
        const dirB = yield* resolveAntigravityInstanceDirectories(config.stateDir, idB);

        // 1. Both instances sign in independently with different Google accounts.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const instanceA = yield* createInstance(idA, "Account A");
            const instanceB = yield* createInstance(idB, "Account B");

            // Sign-in fails cleanly if the runtime does not write an isolated credential file.
            const missingCredSignIn = yield* signInWithCode(instanceA, "code-no-file");
            expect(missingCredSignIn.phase).toBe("failed");
            expect(missingCredSignIn.message).toContain("isolated credential file");

            expect((yield* signInWithCode(instanceA, "code-alice")).phase).toBe("succeeded");
            expect((yield* signInWithCode(instanceB, "code-bob")).phase).toBe("succeeded");

            expect((yield* instanceA.snapshot.getSnapshot).auth.email).toBe("alice@example.com");
            expect((yield* instanceB.snapshot.getSnapshot).auth.email).toBe("bob@example.com");
            expect(
              yield* fs.exists(
                path.join(dirA.profile, "antigravity-acp", ANTIGRAVITY_ACCOUNT_BINDING_FILE),
              ),
            ).toBe(true);
            expect(
              yield* fs.exists(
                path.join(dirB.profile, "antigravity-acp", ANTIGRAVITY_ACCOUNT_BINDING_FILE),
              ),
            ).toBe(true);

            // 2. Alternating new sessions stay isolated on their own accounts.
            yield* openAndEnsureSession(instanceA, "a-1");
            yield* openAndEnsureSession(instanceB, "b-1");
            yield* openAndEnsureSession(instanceA, "a-2");
            expect((yield* instanceA.snapshot.getSnapshot).auth.email).toBe("alice@example.com");
            expect((yield* instanceB.snapshot.getSnapshot).auth.email).toBe("bob@example.com");
          }),
        );

        // 3. Restart (fresh driver instances against the same stateDir): bindings & isolation hold.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restartedA = yield* createInstance(idA, "Account A");
            const restartedB = yield* createInstance(idB, "Account B");

            yield* openAndEnsureSession(restartedA, "a-restarted");
            yield* openAndEnsureSession(restartedB, "b-restarted");
            expect((yield* restartedA.snapshot.getSnapshot).auth.email).toBe("alice@example.com");
            expect((yield* restartedB.snapshot.getSnapshot).auth.email).toBe("bob@example.com");

            // 4. Cross-account contamination is rejected instead of silently authenticating as Bob.
            yield* fs.writeFileString(
              path.join(dirA.profile, "antigravity-acp", "antigravity-oauth-token"),
              JSON.stringify({
                token: {
                  access_token: "token-bob",
                  refresh_token: "refresh-token-bob",
                  expiry: "2099-01-01T00:00:00Z",
                },
                id_token_email: "bob@example.com",
              }),
              { mode: 0o600 },
            );
            const sessionMismatch = yield* openAndEnsureSession(restartedA, "a-tampered").pipe(
              Effect.flip,
            );
            expect(knownProviderFailureMessage(sessionMismatch)).toContain("alice@example.com");
            expect(knownProviderFailureMessage(sessionMismatch)).toContain("bob@example.com");
            // Session mismatch must immediately downgrade the provider snapshot to `error`.
            const afterSessionMismatch = yield* restartedA.snapshot.getSnapshot;
            expect(afterSessionMismatch.status).toBe("error");
            expect(afterSessionMismatch.message).toContain("alice@example.com");

            // Sandboxed outreach must also fail closed on the mismatched profile credential.
            const outreachDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-outreach-" });
            const outreachMismatch = yield* restartedA
              .outreach!.run({
                operation: "clubOutreachReply",
                cwd: outreachDir,
                prompt: "hello",
                outputSchema: Schema.Struct({ reply: Schema.String }),
                modelSelection: {
                  instanceId: restartedA.instanceId,
                  model: "gemini-test-low",
                },
                sandbox: {
                  cwd: outreachDir,
                  env: { GEMINI_HOME: dirA.profile, TMPDIR: outreachDir },
                  wrap: (command, args) => ({ command, args }),
                },
              })
              .pipe(Effect.flip);
            expect(outreachMismatch.detail).toContain("alice@example.com");
            expect(outreachMismatch.detail).toContain("bob@example.com");

            const refreshMismatch = yield* restartedA.refreshModels!().pipe(Effect.flip);
            expect(refreshMismatch.detail).toContain("alice@example.com");
            expect(refreshMismatch.detail).toContain("bob@example.com");

            // 5. Explicit account switch rebinds Instance A cleanly without affecting Instance B.
            expect((yield* signInWithCode(restartedA, "code-bob")).phase).toBe("succeeded");
            expect((yield* restartedA.snapshot.getSnapshot).auth.email).toBe("bob@example.com");
            yield* openAndEnsureSession(restartedA, "a-switched");

            // 6. Signing out Instance A clears its binding, legacy acp_token.json, and CLI token while Instance B remains usable.
            yield* fs.writeFileString(
              path.join(dirA.profile, "antigravity-acp", "acp_token.json"),
              JSON.stringify({
                client_id: "legacy-client",
                client_secret: "legacy-secret",
                refresh_token: "legacy-refresh",
              }),
              { mode: 0o600 },
            );
            yield* restartedA.auth!.logout(Effect.void);
            expect((yield* restartedA.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
            expect(
              yield* fs.exists(
                path.join(dirA.profile, "antigravity-acp", ANTIGRAVITY_ACCOUNT_BINDING_FILE),
              ),
            ).toBe(false);
            expect(
              yield* fs.exists(path.join(dirA.profile, "antigravity-acp", "acp_token.json")),
            ).toBe(false);
            expect(
              yield* fs.exists(
                path.join(dirA.profile, "antigravity-acp", "antigravity-oauth-token"),
              ),
            ).toBe(false);
            yield* openAndEnsureSession(restartedB, "b-after-a-logout");
            expect((yield* restartedB.snapshot.getSnapshot).auth.email).toBe("bob@example.com");
          }),
        );
      }),
  );
});
