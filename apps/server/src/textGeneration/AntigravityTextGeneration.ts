import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderSetupError,
  TextGenerationError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as RcRef from "effect/RcRef";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { type AcpError, AcpRequestError } from "effect-acp/errors";

import { collectSessionConfigOptionValues } from "@t3tools/provider-acp/server/runtimeModel";
import { lowestSuggestionEffort } from "@t3tools/provider-core/server/promptSuggestion";
import {
  antigravityThinkingConfig,
  applyAntigravityAcpModelSelection,
} from "../provider/acp/AntigravityAcpSupport.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  antigravityAuthConfigIssue,
  antigravityEnvironment,
  antigravityProfileSettings,
  isAntigravitySignInRequiredError,
  type AntigravityAuthConfig,
} from "../provider/antigravityAuthSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

const ANTIGRAVITY_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 128_000;
const ANTIGRAVITY_OUTREACH_APP_DATA_DIR = "antigravity-acp";
const ANTIGRAVITY_EFFORT_LEVEL_PATTERN = /^(?:low|medium|high|xhigh|max)$/u;
const ANTIGRAVITY_LEGACY_EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/u;

export const ANTIGRAVITY_OUTREACH_AGENT_NAME = "club-outreach-notools";
/**
 * Extra session-scoped permission lockdown for a sandboxed outreach call. The custom agent's
 * `tools: []` removes file/command/web/MCP tools from the model and the seatbelt profile enforces
 * the OS boundary; these deny rules guard every permission category on top.
 */
export const ANTIGRAVITY_OUTREACH_SETTINGS = JSON.stringify({
  toolPermission: "strict",
  permissions: {
    deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "mcp(*)"],
  },
});

const AntigravityStreamEvent = Schema.Struct({
  event: Schema.optional(Schema.String),
  result: Schema.optional(
    Schema.Struct({
      status: Schema.optional(Schema.String),
      response: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    }),
  ),
});
const decodeAntigravityStreamEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityStreamEvent),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isTextGenerationError = Schema.is(TextGenerationError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const Configuration = Schema.Record(Schema.String, Schema.Unknown);
const decodeConfiguration = Schema.decodeEffect(Schema.fromJsonString(Configuration));
const decodeConfigurationObject = Schema.decodeUnknownEffect(Configuration);

type AntigravityTextRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "start"
  | "startFreshSession"
  | "closeSession"
  | "setMode"
  | "getConfigOptions"
  | "getEvents"
  | "setModel"
  | "setConfigOption"
  | "prompt"
  | "cancel"
  | "handleSessionUpdate"
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

export interface AntigravityTextGenerationOptions {
  readonly profileDirectory: string;
  readonly defaultModel?: Effect.Effect<string | undefined>;
  readonly auth?: AntigravityAuthConfig;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly binaryPath?: string;
  readonly resolveBinaryPath?: Effect.Effect<string, ProviderSetupError, Scope.Scope>;
  readonly verifyAccount?: Effect.Effect<void, ProviderSetupError>;
  readonly makeRuntime: (
    cwd: string,
  ) => Effect.Effect<AntigravityTextRuntime, AcpError | ProviderSetupError, Scope.Scope>;
  readonly withProcess: <A, E, R>(
    stop: Effect.Effect<void>,
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

/** Global hooks and MCP servers can run before a helper can deny a tool request. */
export const isAntigravityTextGenerationAvailable = Effect.fn(
  "isAntigravityTextGenerationAvailable",
)(function* (profileDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of ["hooks.json", "mcp_config.json"]) {
    const configurationPath = path.join(profileDirectory, "config", name);
    if (!(yield* fs.exists(configurationPath))) {
      continue;
    }
    const info = yield* fs.stat(configurationPath);
    if (info.type !== "File" || info.size > 64_000n) {
      return false;
    }
    // CLI 1.5.8 writes a 0-byte mcp_config.json before any server exists.
    const empty = yield* fs.readFileString(configurationPath).pipe(
      Effect.flatMap((text) =>
        text.trim().length === 0
          ? Effect.succeed(true)
          : decodeConfiguration(text).pipe(
              Effect.flatMap((configuration) =>
                decodeConfigurationObject(
                  configuration[name === "hooks.json" ? "hooks" : "mcpServers"] ?? configuration,
                ),
              ),
              Effect.map((configuration) => Object.keys(configuration).length === 0),
            ),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (!empty) return false;
  }
  return true;
});

const DEFAULT_SANDBOX_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

const DEFAULT_OUTREACH_AGENT_PROMPT =
  "Answer only with the requested JSON object. Do not use tools, read or write files, or run commands.";

function buildOutreachAgentMarkdown(systemPrompt: string | undefined): string {
  const body = systemPrompt?.trim() || DEFAULT_OUTREACH_AGENT_PROMPT;
  return [
    "---",
    `name: ${ANTIGRAVITY_OUTREACH_AGENT_NAME}`,
    "description: Pure text outreach agent with no tools.",
    "tools: []",
    "mainAgent: true",
    "subagent: false",
    "---",
    body,
    "",
  ].join("\n");
}

function parseAntigravityStreamResult(stdout: string) {
  let result:
    | {
        readonly status?: string | undefined;
        readonly response?: string | undefined;
        readonly error?: string | undefined;
      }
    | undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const decoded = Option.getOrUndefined(decodeAntigravityStreamEvent(trimmed));
    if (decoded?.event === "result" && decoded.result !== undefined) {
      result = decoded.result;
    }
  }
  return result;
}

function isUnsupportedEffortError(detail: string): boolean {
  return /--effort is not supported|invalid effort|conflicts with --effort/iu.test(detail);
}

export const makeAntigravityTextGenerationRunner = Effect.fn("makeAntigravityTextGenerationRunner")(
  function* (options: AntigravityTextGenerationOptions) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const hasOnlyRuntimeDirectories = Effect.fn(
      "AntigravityTextGeneration.hasOnlyRuntimeDirectories",
    )(function* (cwd: string) {
      const root = yield* fs.realPath(cwd);
      // ACP creates these empty skill directories before the first prompt.
      const allowed = new Set([
        path.join(root, ".agents"),
        path.join(root, ".agents", "skills"),
        path.join(root, ".gemini"),
        path.join(root, ".gemini", "skills"),
      ]);
      const directories = [root];
      for (const directory of directories) {
        for (const name of yield* fs.readDirectory(directory)) {
          const entry = path.join(directory, name);
          if (
            !allowed.has(entry) ||
            (yield* fs.realPath(entry)) !== entry ||
            (yield* fs.stat(entry)).type !== "Directory"
          ) {
            return false;
          }
          directories.push(entry);
        }
      }
      return true;
    });

    const available = isAntigravityTextGenerationAvailable(options.profileDirectory).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

    // One warm helper per provider instance. A concurrent request uses the ordinary
    // disposable path; never share an active session or queue behind another prediction.
    const permit = yield* Semaphore.make(1);
    const tempDirectory = fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-" });
    const predictions = yield* RcRef.make({
      idleTimeToLive: "60 seconds",
      acquire: Effect.gen(function* () {
        const cwd = yield* tempDirectory;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const runtime = yield* options
          .withProcess(Scope.close(scope, Exit.void), options.makeRuntime(cwd))
          .pipe(Effect.provideService(Scope.Scope, scope));
        type Handler = Parameters<AntigravityTextRuntime["handleSessionUpdate"]>[0];
        // ACP appends notification handlers. Register once and release the per-call closure.
        const worker = {
          runtime,
          cwd,
          used: false,
          scope,
          receive: undefined as Handler | undefined,
        };
        yield* runtime.handleSessionUpdate((event) => worker.receive?.(event) ?? Effect.void);
        return worker;
      }),
    });

    // Only an explicitly unsupported session/new may take the disposable path.
    // No prompt has been sent at this point.
    const reuseUnsupported = new TextGenerationError({
      operation: "suggestNextPrompt",
      detail: "Antigravity cannot start another session.",
    });
    const runAntigravityJson = Effect.fn("AntigravityTextGeneration.runJson")(
      function* <S extends Schema.Top>(input: TextGenerationOperations.Request<S>, reuse: boolean) {
        const { operation } = input;
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
        const helper = Effect.gen(function* () {
          if (!(yield* available)) {
            return yield* new TextGenerationError({
              operation,
              detail:
                "Antigravity text generation is unavailable for profiles with global hooks or MCP configuration. Select another system model.",
            });
          }

          const cached = reuse ? yield* RcRef.get(predictions) : undefined;
          // Signing out closes the registered process even when no prediction is running.
          const worker = cached?.scope.state._tag === "Closed" ? undefined : cached;
          if (cached && !worker) yield* RcRef.invalidate(predictions);
          const retire = worker
            ? Scope.close(worker.scope, Exit.void).pipe(
                Effect.andThen(RcRef.invalidate(predictions)),
              )
            : Effect.void;
          // A reused ACP process keeps its original working directory even when
          // session/new switches the session's workspace.
          const processDir = worker?.used ? worker.cwd : undefined;
          const checkDirectory = (directory: string) =>
            hasOnlyRuntimeDirectories(directory).pipe(
              Effect.filterOrFail(
                Boolean,
                () =>
                  new TextGenerationError({
                    operation,
                    detail: "Antigravity wrote files during text generation.",
                  }),
              ),
              Effect.onError(() => retire),
            );
          if (processDir) yield* checkDirectory(processDir);
          const cwd = worker && !worker.used ? worker.cwd : yield* tempDirectory;
          let sessionId: string | undefined;
          yield* Effect.addFinalizer(() =>
            removeAntigravitySessionFiles({
              profileDirectory: options.profileDirectory,
              sessionId,
              cwd,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
          );

          const rawResult = yield* Effect.gen(function* () {
            const runtime = worker?.runtime ?? (yield* options.makeRuntime(cwd));
            if (worker) {
              yield* Effect.addFinalizer((exit) => {
                worker.receive = undefined;
                return Exit.isFailure(exit) ? retire : Effect.void;
              });
            }
            yield* runtime.getEvents().pipe(
              Stream.runForEach((event) =>
                event._tag === "EventStreamBarrier"
                  ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.forkScoped,
            );
            const output = yield* Ref.make("");
            const rejected = yield* Deferred.make<never, TextGenerationError>();
            const reject = (detail: string) =>
              Deferred.fail(rejected, new TextGenerationError({ operation, detail })).pipe(
                Effect.asVoid,
              );
            const rejectToolRequest = () =>
              reject("Antigravity text generation requested a tool or user input.").pipe(
                Effect.andThen(
                  Effect.fail(
                    new AcpRequestError({
                      code: -32601,
                      errorMessage: "Tools and user input are disabled for text generation.",
                    }),
                  ),
                ),
              );

            yield* runtime.handleRequestPermission(() =>
              reject("Antigravity text generation requested a tool permission or user input.").pipe(
                Effect.as({ outcome: { outcome: "cancelled" as const } }),
              ),
            );
            yield* runtime.handleElicitation(() =>
              reject("Antigravity text generation requested user input.").pipe(
                Effect.as({ action: "decline" as const }),
              ),
            );
            yield* runtime.handleReadTextFile(rejectToolRequest);
            yield* runtime.handleWriteTextFile(rejectToolRequest);
            yield* runtime.handleCreateTerminal(rejectToolRequest);
            yield* runtime.handleTerminalOutput(rejectToolRequest);
            yield* runtime.handleTerminalWaitForExit(rejectToolRequest);
            yield* runtime.handleTerminalKill(rejectToolRequest);
            yield* runtime.handleTerminalRelease(rejectToolRequest);
            yield* runtime.handleUnknownExtRequest(rejectToolRequest);
            const receive: Parameters<AntigravityTextRuntime["handleSessionUpdate"]>[0] =
              Effect.fnUntraced(function* (notification) {
                if (notification.sessionId !== sessionId) return;
                const update = notification.update;
                if (
                  update.sessionUpdate === "tool_call" ||
                  update.sessionUpdate === "tool_call_update"
                ) {
                  return yield* reject("Antigravity attempted tool work during text generation.");
                }
                if (
                  update.sessionUpdate !== "agent_message_chunk" ||
                  update.content.type !== "text"
                ) {
                  return;
                }
                const text = update.content.text;
                const exceeded = yield* Ref.modify(output, (current) =>
                  current.length + text.length > MAX_OUTPUT_CHARS
                    ? [true, current]
                    : [false, current + text],
                );
                if (exceeded) {
                  return yield* reject("Antigravity text generation exceeded the output limit.");
                }
              });
            if (worker) worker.receive = receive;
            else yield* runtime.handleSessionUpdate(receive);

            return yield* Effect.gen(function* () {
              const started =
                worker?.used && runtime.startFreshSession
                  ? yield* runtime
                      .startFreshSession(cwd)
                      .pipe(
                        Effect.mapError((error) =>
                          error._tag === "AcpRequestError" &&
                          (error.code === -32601 || error.code === -32602)
                            ? reuseUnsupported
                            : error,
                        ),
                      )
                  : yield* runtime.start();
              if (worker) worker.used = true;
              sessionId = started.sessionId;
              if (!isNativeSessionId(sessionId)) {
                return yield* new TextGenerationError({
                  operation,
                  detail: "Antigravity returned an invalid text helper session ID.",
                });
              }
              yield* runtime.setMode("default");
              yield* applyAntigravityAcpModelSelection({
                runtime,
                model: input.modelSelection.model,
                forSuggestion: operation === "suggestNextPrompt",
                defaultModel: yield* options.defaultModel ?? Effect.undefined,
                mapError: (cause) =>
                  new TextGenerationError({
                    operation,
                    detail: "Could not select the Antigravity model for text generation.",
                    cause,
                  }),
              });

              // A model switch can replace the thinking menu. Only adjust the prediction session.
              if (operation === "suggestNextPrompt") {
                const thinking = antigravityThinkingConfig(yield* runtime.getConfigOptions);
                if (thinking) {
                  const level = lowestSuggestionEffort(collectSessionConfigOptionValues(thinking));
                  if (level)
                    yield* runtime.setConfigOption(thinking.id, level).pipe(
                      Effect.catchTags({
                        AcpRequestError: () =>
                          Effect.logDebug(
                            "Antigravity refused prediction effort; keeping the session default.",
                          ),
                      }),
                    );
                }
              }

              const result = yield* runtime.prompt({
                prompt: [
                  {
                    type: "text",
                    text: [
                      "Use only the input below. Do not use tools, read or write files, run commands, or ask questions.",
                      "Return only the requested JSON object.",
                      "",
                      input.prompt,
                    ].join("\n"),
                  },
                ],
              });
              if (yield* Deferred.isDone(rejected)) {
                return yield* Deferred.await(rejected);
              }
              if (result.stopReason === "cancelled") {
                return yield* new TextGenerationError({
                  operation,
                  detail: "Antigravity text generation was cancelled.",
                });
              }
              if (worker) {
                const closed = yield* runtime.closeSession(sessionId).pipe(
                  Effect.timeoutOption(2_000),
                  Effect.orElseSucceed(() => Option.none()),
                );
                if (Option.isNone(closed) || !runtime.startFreshSession) yield* retire;
              }
              return (yield* Ref.get(output)).trim();
            }).pipe(
              Effect.onInterrupt(() =>
                runtime.cancel.pipe(Effect.timeoutOption(2_000), Effect.ignore),
              ),
              Effect.raceFirst(Deferred.await(rejected)),
            );
          }).pipe(Effect.scoped);

          yield* checkDirectory(cwd);
          if (processDir) yield* checkDirectory(processDir);
          if (!rawResult) {
            return yield* new TextGenerationError({
              operation,
              detail: "Antigravity returned empty text generation output.",
            });
          }
          return yield* TextGenerationOperations.decodeJsonReply(input, "Antigravity", rawResult);
        }).pipe(
          Effect.scoped,
          Effect.timeoutOption(ANTIGRAVITY_TIMEOUT_MS),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new TextGenerationError({
                    operation,
                    detail: "Antigravity text generation timed out.",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );

        return yield* options
          .withProcess(Scope.close(scope, Exit.void), helper)
          .pipe(Effect.provideService(Scope.Scope, scope));
      },
      (effect, input, _reuse) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isTextGenerationError(cause)
              ? cause
              : new TextGenerationError({
                  operation: input.operation,
                  detail: isProviderSetupError(cause)
                    ? cause.detail
                    : isAntigravitySignInRequiredError(cause)
                      ? ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE
                      : "Antigravity text generation failed.",
                  cause,
                }),
          ),
          Effect.scoped,
        ),
    );

    const runAntigravitySandboxed: TextGenerationOperations.Runner = Effect.fn(
      "AntigravityTextGeneration.runSandboxed",
    )(
      function* (request) {
        const { operation, prompt, modelSelection, sandbox } = request;
        if (!sandbox || request.investigate) {
          return yield* new TextGenerationError({
            operation,
            detail: "A sandboxed Antigravity call cannot investigate a checkout.",
          });
        }
        if (Option.isNone(spawnerOption)) {
          return yield* new TextGenerationError({
            operation,
            detail: "Child process spawner is unavailable for Antigravity.",
          });
        }
        const spawner = spawnerOption.value;
        const auth = options.auth ?? DEFAULT_SANDBOX_AUTH;
        const authIssue = antigravityAuthConfigIssue(auth);
        if (authIssue !== null) {
          return yield* new TextGenerationError({ operation, detail: authIssue });
        }
        if (options.verifyAccount) {
          yield* options.verifyAccount.pipe(
            Effect.mapError(
              (cause) => new TextGenerationError({ operation, detail: cause.detail, cause }),
            ),
          );
        }
        const failure = (detail: string) => (cause: unknown) =>
          new TextGenerationError({ operation, detail, cause });

        const geminiHome = sandbox.env.GEMINI_HOME ?? path.join(sandbox.cwd, "geminihome");
        const appDataDir = path.join(geminiHome, ANTIGRAVITY_OUTREACH_APP_DATA_DIR);
        const agentDir = path.join(geminiHome, "config", "agents", ANTIGRAVITY_OUTREACH_AGENT_NAME);
        yield* fs
          .makeDirectory(appDataDir, { recursive: true, mode: 0o700 })
          .pipe(
            Effect.andThen(fs.makeDirectory(agentDir, { recursive: true, mode: 0o700 })),
            Effect.andThen(
              fs.writeFileString(
                path.join(agentDir, "agent.md"),
                buildOutreachAgentMarkdown(sandbox.systemPrompt),
              ),
            ),
            Effect.mapError(failure("Failed to prepare Antigravity outreach agent files.")),
          );
        const settingsPath = path.join(appDataDir, "settings.json");
        if (
          options.auth !== undefined ||
          !(yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false)))
        ) {
          yield* fs
            .writeFileString(settingsPath, antigravityProfileSettings(auth))
            .pipe(
              Effect.andThen(fs.chmod(settingsPath, 0o600)),
              Effect.mapError(failure("Failed to write Antigravity outreach settings.")),
            );
        }

        const binaryPath = options.resolveBinaryPath
          ? yield* options.resolveBinaryPath.pipe(
              Effect.mapError(
                (cause) => new TextGenerationError({ operation, detail: cause.detail, cause }),
              ),
            )
          : options.binaryPath || "agy";

        const rawEffort = (
          getModelSelectionStringOptionValue(modelSelection, "thought_level") ??
          getModelSelectionStringOptionValue(modelSelection, "thinking_level") ??
          getModelSelectionStringOptionValue(modelSelection, "effort")
        )?.trim();
        const effort =
          rawEffort && ANTIGRAVITY_EFFORT_LEVEL_PATTERN.test(rawEffort) ? rawEffort : undefined;

        const requestedModel =
          modelSelection.model && modelSelection.model !== ANTIGRAVITY_DEFAULT_MODEL
            ? modelSelection.model
            : yield* options.defaultModel ?? Effect.undefined;
        const explicitModel =
          requestedModel && requestedModel !== ANTIGRAVITY_DEFAULT_MODEL
            ? requestedModel
            : undefined;
        // Legacy 1.3 IDs bake the level into the slug (e.g. `gemini-4-neon-high`), which agy
        // rejects when paired with `--effort`. Strip the suffix when an explicit effort is passed.
        const resolvedModel =
          explicitModel && effort
            ? explicitModel.replace(ANTIGRAVITY_LEGACY_EFFORT_SUFFIX, "")
            : explicitModel;

        const platform = yield* HostProcess.Platform;
        const env = {
          ...antigravityEnvironment(
            {
              platform,
              geminiHome,
              tempDirectory: sandbox.env.TMPDIR ?? sandbox.cwd,
              browserCommand: "/usr/bin/true",
            },
            options.baseEnv ?? {},
            auth,
            sandbox.env.TMPDIR ?? sandbox.cwd,
          ),
          ...sandbox.env,
        };
        const stdinLine = `${yield* encodeJson({
          event: "user",
          message: { content: prompt },
        }).pipe(Effect.mapError(failure("Failed to encode Antigravity outreach input.")))}\n`;

        const invoke = Effect.fn("AntigravityTextGeneration.invokeSandboxed")(function* (
          withEffort: string | undefined,
        ) {
          const args = [
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--gemini_dir",
            geminiHome,
            "--app_data_dir",
            ANTIGRAVITY_OUTREACH_APP_DATA_DIR,
            "--agent",
            ANTIGRAVITY_OUTREACH_AGENT_NAME,
            "--disable-slash-commands",
            "--settings",
            ANTIGRAVITY_OUTREACH_SETTINGS,
            "--print-timeout",
            `${Math.ceil(ANTIGRAVITY_TIMEOUT_MS / 1000)}s`,
            ...(resolvedModel ? ["--model", resolvedModel] : []),
            ...(withEffort ? ["--effort", withEffort] : []),
          ];
          const wrapped = sandbox.wrap(binaryPath, args);
          const child = yield* spawner
            .spawn(
              ChildProcess.make(wrapped.command, [...wrapped.args], {
                cwd: sandbox.cwd,
                env,
                extendEnv: false,
                stdin: { stream: Stream.encodeText(Stream.make(stdinLine)) },
                forceKillAfter: "1 second",
              }),
            )
            .pipe(Effect.mapError(failure("Failed to spawn Antigravity CLI process.")));
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              child.stdout.pipe(Stream.decodeText(), Stream.mkString),
              child.stderr.pipe(Stream.decodeText(), Stream.mkString),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.mapError(failure("Failed to read Antigravity CLI output.")));
          return {
            exitCode: Number(exitCode),
            parsed: parseAntigravityStreamResult(stdout),
            stderr,
          };
        });

        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        let attempt = yield* options
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              let result = yield* invoke(effort);
              if (
                effort !== undefined &&
                (result.exitCode !== 0 || result.parsed?.status !== "SUCCESS") &&
                isUnsupportedEffortError(`${result.parsed?.error ?? ""}\n${result.stderr}`)
              ) {
                result = yield* invoke(undefined);
              }
              return result;
            }),
          )
          .pipe(
            Effect.provideService(Scope.Scope, processScope),
            Effect.mapError((cause) =>
              isTextGenerationError(cause)
                ? cause
                : new TextGenerationError({ operation, detail: cause.detail, cause }),
            ),
          );

        if (attempt.exitCode !== 0 || attempt.parsed?.status !== "SUCCESS") {
          const detail =
            (attempt.parsed?.error ?? attempt.stderr.trim()) || `exit code ${attempt.exitCode}`;
          if (/authentication required/iu.test(detail)) {
            return yield* new TextGenerationError({
              operation,
              detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
            });
          }
          return yield* new TextGenerationError({
            operation,
            detail: `Antigravity CLI command failed: ${detail.slice(0, 500)}`,
          });
        }
        const text = (attempt.parsed.response ?? "").trim();
        if (!text) {
          return yield* new TextGenerationError({
            operation,
            detail: "Antigravity returned empty text generation output.",
          });
        }
        if (text.length > MAX_OUTPUT_CHARS) {
          return yield* new TextGenerationError({
            operation,
            detail: "Antigravity text generation exceeded the output limit.",
          });
        }
        return yield* TextGenerationOperations.decodeJsonReply(request, "Antigravity", text);
      },
      (effect, request) =>
        effect.pipe(
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: ANTIGRAVITY_TIMEOUT_MS,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: "Antigravity text generation timed out.",
                }),
              ),
          }),
        ),
    );

    const unsandboxed = TextGenerationOperations.withoutInvestigation("Antigravity", (request) => {
      const disposable = () => runAntigravityJson(request, false);
      if (request.operation !== "suggestNextPrompt") return disposable();
      return permit
        .withPermitsIfAvailable(1)(runAntigravityJson(request, true))
        .pipe(
          Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: disposable })),
          Effect.catchIf((error) => error === reuseUnsupported, disposable),
        );
    });
    const runner: TextGenerationOperations.Runner = (request) =>
      request.sandbox ? runAntigravitySandboxed(request) : unsandboxed(request);

    return {
      runner,
      textGeneration: TextGenerationOperations.fromRunner("AntigravityTextGeneration", runner),
    };
  },
);
