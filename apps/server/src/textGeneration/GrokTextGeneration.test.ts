// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";
import { GrokSettings } from "@t3tools/provider-grok/settings";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";
import {
  GROK_SANDBOX_ARGS,
  makeGrokTextGeneration,
  makeGrokTextGenerationRunner,
} from "@t3tools/provider-grok/testing";
import { execScriptSource, writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeGrokSettings = Schema.decodeSync(GrokSettings);

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../provider/testFixtures/grok-text-mock-agent.mjs");

const layerGrokTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-grok-text-generation-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

function makeAcpGrokWrapper(dir: string, env: Record<string, string>): string {
  return writeFakeCli({
    directory: NodePath.join(dir, "bin"),
    name: "grok",
    env,
    source: execScriptSource({
      scriptPath: mockAgentPath,
      expectedArgs: ["--permission-mode", "default", "agent", "stdio"],
    }),
  });
}

function withFakeAcpGrok<A, E, R>(
  env: Record<string, string>,
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-grok-text-acp-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }),
    );
    const binaryPath = makeAcpGrokWrapper(tempDir, env);
    const config = decodeGrokSettings({ binaryPath });
    const textGeneration = yield* makeGrokTextGeneration(config);
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

function readJsonRpcRequests(filePath: string): ReadonlyArray<{
  readonly id?: unknown;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}> {
  return NodeFS.readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> },
    );
}

it.layer(layerGrokTextGenerationTest)("GrokTextGeneration", (it) => {
  it.effect("uses ACP with disabled tool capabilities and forwards the requested model id", () => {
    const requestLogDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-grok-text-log-"),
    );
    const requestLogPath = NodePath.join(requestLogDir, "requests.ndjson");

    return withFakeAcpGrok(
      {
        T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        T3_ACP_REQUEST_PERMISSION: "1",
        T3_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          subject: "Add Grok provider",
          body: "Wire up the ACP runtime and headless text generation path.",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/grok",
            stagedSummary: "M apps/server/src/provider/Drivers/GrokDriver.ts",
            stagedPatch: "diff --git a/.../GrokDriver.ts b/.../GrokDriver.ts",
            modelSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-mock-alt"),
          });

          expect(generated.subject).toBe("Add Grok provider");
          expect(generated.body).toBe("Wire up the ACP runtime and headless text generation path.");

          const requests = readJsonRpcRequests(requestLogPath);
          expect(
            requests.find((request) => request.method === "initialize")?.params?.clientCapabilities,
          ).toMatchObject({
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          });
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_model" &&
                request.params?.modelId === "grok-mock-alt",
            ),
          ).toBe(true);
          expect(requests.find((request) => request.id === 9001)).toMatchObject({
            result: { outcome: { outcome: "cancelled" } },
          });
        }),
    );
  });

  it.effect("extracts the JSON object when Grok wraps it in conversational text", () =>
    withFakeAcpGrok(
      {
        T3_ACP_PROMPT_RESPONSE_TEXT:
          "Sure! Here's a thread title:\n\n" +
          JSON.stringify({ title: "Investigate failing CI" }) +
          "\n\nLet me know if you need anything else.",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "the lint job is red",
            modelSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-mock-alt"),
          });
          expect(generated.title).toBe("Investigate failing CI");
        }),
    ),
  );
  // The outreach sandbox runs one headless `grok -p` call: no tools, the rules as the system prompt,
  // the prompt on stdin, and the sandbox's cwd, env and wrapper.
  const runSandboxed = (stdoutJson: unknown, exitCode = 0) =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-grok-sandbox-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
      );
      const logPath = NodePath.join(tempDir, "call.json");
      const binaryPath = writeFakeCli({
        directory: NodePath.join(tempDir, "bin"),
        name: "grok",
        env: {
          FAKE_LOG: logPath,
          FAKE_STDOUT: JSON.stringify(stdoutJson),
          FAKE_EXIT: String(exitCode),
        },
        source: [
          'import { readFileSync, writeFileSync } from "node:fs";',
          'const stdin = readFileSync(0, "utf8");',
          "writeFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), stdin, cwd: process.cwd(), grokHome: process.env.GROK_HOME }));",
          'process.stdout.write("warning: something\\n" + process.env.FAKE_STDOUT);',
          "process.exit(Number(process.env.FAKE_EXIT));",
        ].join("\n"),
      });
      const workDir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(tempDir, "work-")));
      const wrapped: Array<string> = [];
      const { runner } = yield* makeGrokTextGenerationRunner(decodeGrokSettings({ binaryPath }));
      const result = yield* runner({
        operation: "clubOutreachReply",
        cwd: workDir,
        prompt: "colleague said hi",
        outputSchema: Schema.Struct({ reply: Schema.String }),
        modelSelection: createModelSelection(ProviderInstanceId.make("grok"), "grok-mock-alt", [
          { id: "reasoningEffort", value: "low" },
        ]),
        sandbox: {
          cwd: workDir,
          env: { GROK_HOME: NodePath.join(workDir, "grokhome") },
          systemPrompt: "OUTREACH RULES",
          wrap: (command, args) => {
            wrapped.push(command);
            return { command, args };
          },
        },
      }).pipe(Effect.result);
      const call = NodeFS.existsSync(logPath)
        ? (JSON.parse(NodeFS.readFileSync(logPath, "utf8")) as {
            args: Array<string>;
            stdin: string;
            cwd: string;
            grokHome: string;
          })
        : undefined;
      return { result, call, wrapped, binaryPath, workDir };
    }).pipe(Effect.scoped);

  it.effect("runs a sandboxed call headless with no tools and the rules as system prompt", () =>
    Effect.gen(function* () {
      const { result, call, wrapped, binaryPath, workDir } = yield* runSandboxed({
        type: "result",
        is_error: false,
        result: '{"reply":"NO_ACCESS"}',
        structured_output: { reply: "NO_ACCESS" },
      });
      expect(result).toMatchObject({ _tag: "Success", success: { reply: "NO_ACCESS" } });
      expect(wrapped).toEqual([binaryPath]);
      expect(call?.cwd).toBe(workDir);
      expect(call?.grokHome).toBe(NodePath.join(workDir, "grokhome"));
      expect(call?.stdin).toBe("colleague said hi");
      const args = call?.args ?? [];
      expect(args.slice(0, GROK_SANDBOX_ARGS.length)).toEqual([...GROK_SANDBOX_ARGS]);
      expect(args).toContain("--disallowed-tools");
      expect(args[args.indexOf("--disallowed-tools") + 1]).toBe("todo_write,search_tool,use_tool");
      expect(args[args.indexOf("--model") + 1]).toBe("grok-mock-alt");
      expect(args[args.indexOf("--reasoning-effort") + 1]).toBe("low");
      expect(args[args.indexOf("--system-prompt-override") + 1]).toBe("OUTREACH RULES");
      expect(JSON.parse(args[args.indexOf("--json-schema") + 1]!)).toMatchObject({
        type: "object",
        required: ["reply"],
      });
      // The prompt never reaches the command line.
      expect(args.at(-1)).toBe("-p");
      expect(args.join(" ")).not.toContain("colleague said hi");
    }),
  );

  it.effect("fails a sandboxed call when Grok reports an error", () =>
    Effect.gen(function* () {
      const { result } = yield* runSandboxed(
        { type: "error", message: "API error (status 402 Payment Required)" },
        1,
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.detail).toContain("402 Payment Required");
      }
    }),
  );
});
