import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import { applyGrokSessionModelSelection } from "./adapter.ts";
import { TextGenerationError } from "@t3tools/contracts";
import type { GrokSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";

import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import {
  GROK_TEXT_ONLY_ARGS,
  applyGrokAcpModelSelection,
  currentGrokModelIdFromSessionSetup,
  currentGrokReasoningEffortFromSessionSetup,
  makeGrokAcpRuntime,
  isValidGrokReasoningEffortToken,
  resolveGrokAcpBaseModelId,
} from "./acpSupport.ts";

const GROK_TIMEOUT_MS = 180_000;

const isTextGenerationError = Schema.is(TextGenerationError);

/**
 * Headless flags for a sandboxed outreach call, which must only talk. `--tools` with one entry
 * turns off default tool injection; `--disallowed-tools` then removes that entry and the deferred
 * MCP tools (`search_tool`/`use_tool`), so the model is offered no tool at all. The seatbelt
 * profile and the fresh GROK_HOME stay the real boundary; these flags keep the prompt tool-free.
 */
export const GROK_SANDBOX_ARGS: ReadonlyArray<string> = [
  "--output-format",
  "json",
  ...GROK_TEXT_ONLY_ARGS,
];

const GrokHeadlessResult = Schema.Struct({
  type: Schema.optional(Schema.String),
  is_error: Schema.optional(Schema.Boolean),
  message: Schema.optional(Schema.String),
  result: Schema.optional(Schema.String),
  structured_output: Schema.optional(Schema.Unknown),
});
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeGrokHeadlessResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(GrokHeadlessResult),
);

/** Picks the final JSON object from headless stdout, which may carry warnings before it. */
function parseGrokHeadlessOutput(stdout: string) {
  const start = stdout.indexOf("{");
  return start < 0 ? Option.none() : decodeGrokHeadlessResult(stdout.slice(start).trim());
}

export const makeGrokTextGenerationRunner = Effect.fn("makeGrokTextGenerationRunner")(function* (
  grokSettings: GrokSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const random = yield* SecureRandom.SecureRandom;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const runGrokJson: TextGenerationOperations.Runner = Effect.fn("GrokTextGeneration.runGrokJson")(
    function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;

      const outputRef = yield* Ref.make("");
      const runtime = yield* makeGrokAcpRuntime({
        grokSettings,
        environment,
        cwd,
        clientInfo: { name: "club-git-text", version: "0.0.0" },
        // Grok config may always-approve; ask mode sends tool approvals here, and none are granted.
        runtimeMode: "approval-required",
        textOnly: operation === "suggestNextPrompt",
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
      );

      yield* runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "cancelled" as const } }),
      );

      yield* runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        if (update.sessionUpdate !== "agent_message_chunk") {
          return Effect.void;
        }
        const content = update.content;
        if (content.type !== "text") {
          return Effect.void;
        }
        return Ref.update(outputRef, (current) => current + content.text);
      });

      const promptResult = yield* Effect.gen(function* () {
        const resolvedModel = resolveGrokAcpBaseModelId(modelSelection.model);
        const started = yield* runtime.start();
        if (operation === "suggestNextPrompt") {
          yield* applyGrokSessionModelSelection({
            runtime,
            startResult: started,
            modelSelection,
            forSuggestion: true,
          });
        } else {
          const requestedReasoningEffort = getModelSelectionStringOptionValue(
            modelSelection,
            "reasoningEffort",
          );
          yield* applyGrokAcpModelSelection({
            runtime,
            currentModelId: currentGrokModelIdFromSessionSetup(started.sessionSetupResult),
            currentReasoningEffort: currentGrokReasoningEffortFromSessionSetup(
              started.sessionSetupResult,
            ),
            requestedModelId: resolvedModel,
            requestedReasoningEffort,
            mapError: (cause) =>
              new TextGenerationError({
                operation,
                detail: "Failed to set Grok ACP base model for text generation.",
                cause,
              }),
          });
        }
        return yield* runtime.prompt({
          prompt: [{ type: "text", text: prompt }],
        });
      }).pipe(
        Effect.timeoutOption(GROK_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Grok ACP request timed out." }),
              ),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause: EffectAcpErrors.AcpError | TextGenerationError) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Grok ACP request failed.",
                cause,
              }),
        ),
      );

      const trimmed = (yield* Ref.get(outputRef)).trim();
      if (!trimmed) {
        return yield* new TextGenerationError({
          operation,
          detail:
            promptResult.stopReason === "cancelled"
              ? "Grok ACP request was cancelled."
              : "Grok Agent returned empty output.",
        });
      }

      return yield* TextGenerationOperations.decodeJsonReply(request, "Grok Agent", trimmed);
    },
    (effect, request) => {
      const { operation } = request;
      return effect.pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Grok ACP text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      );
    },
  );

  const runGrokSandboxed: TextGenerationOperations.Runner = Effect.fn(
    "GrokTextGeneration.runGrokSandboxed",
  )(
    function* (request) {
      const { operation, prompt, modelSelection, outputSchema } = request;
      const sandbox = request.sandbox;
      if (!sandbox || request.investigate) {
        return yield* new TextGenerationError({
          operation,
          detail: "A sandboxed Grok call cannot investigate a checkout.",
        });
      }
      const failure = (detail: string) => (cause: unknown) =>
        new TextGenerationError({ operation, detail, cause });
      const schemaJson = yield* encodeJson(toJsonSchemaObject(outputSchema)).pipe(
        Effect.mapError(failure("Failed to encode the output schema for Grok.")),
      );
      const reasoningEffort = getModelSelectionStringOptionValue(
        modelSelection,
        "reasoningEffort",
      )?.trim();
      const args = [
        ...GROK_SANDBOX_ARGS,
        "--model",
        resolveGrokAcpBaseModelId(modelSelection.model),
        ...(reasoningEffort && isValidGrokReasoningEffortToken(reasoningEffort)
          ? ["--reasoning-effort", reasoningEffort]
          : []),
        "--json-schema",
        schemaJson,
        ...(sandbox.systemPrompt ? ["--system-prompt-override", sandbox.systemPrompt] : []),
        // Last, without a value: the prompt arrives on stdin, never on the command line.
        "-p",
      ];
      const wrapped = sandbox.wrap(grokSettings.binaryPath || "grok", args);
      const child = yield* commandSpawner
        .spawn(
          ChildProcess.make(wrapped.command, [...wrapped.args], {
            cwd: sandbox.cwd,
            env: { ...environment, ...sandbox.env },
            stdin: { stream: Stream.encodeText(Stream.make(prompt)) },
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.mapError(failure("Failed to spawn Grok CLI process.")));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError(failure("Failed to read Grok CLI output.")));
      const parsed = Option.getOrUndefined(parseGrokHeadlessOutput(stdout));
      if (exitCode !== 0 || !parsed || parsed.is_error === true || parsed.type === "error") {
        const detail = (parsed?.message ?? stderr.trim()) || `exit code ${exitCode}`;
        return yield* new TextGenerationError({
          operation,
          detail: `Grok CLI command failed: ${detail.slice(0, 500)}`,
        });
      }
      const text =
        parsed.structured_output !== undefined
          ? yield* encodeJson(parsed.structured_output).pipe(
              Effect.mapError(failure("Grok Agent returned invalid structured output.")),
            )
          : (parsed.result ?? "").trim();
      if (!text) {
        return yield* new TextGenerationError({
          operation,
          detail: "Grok Agent returned empty output.",
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "Grok Agent", text);
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: GROK_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: "Grok CLI request timed out.",
              }),
            ),
        }),
      ),
  );

  const unsandboxed = TextGenerationOperations.withoutInvestigation("Grok", runGrokJson);
  const runner: TextGenerationOperations.Runner = (request) =>
    request.sandbox ? runGrokSandboxed(request) : unsandboxed(request);

  return {
    runner,
    textGeneration: TextGenerationOperations.fromRunner("GrokTextGeneration", runner),
  };
});

export const makeGrokTextGeneration = (...args: Parameters<typeof makeGrokTextGenerationRunner>) =>
  makeGrokTextGenerationRunner(...args).pipe(Effect.map(({ textGeneration }) => textGeneration));
