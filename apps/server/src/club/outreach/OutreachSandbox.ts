import * as NodeNet from "node:net";
import type { ProviderOptionSelection } from "@t3tools/contracts";
import type {
  ProviderOutreachLaunch,
  ProviderOutreachRuntime,
} from "@t3tools/provider-core/server/driver";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildOutreachSandboxProfile,
  OUTREACH_SANDBOX_PROFILE_VERSION,
  type OutreachSandboxPaths,
  runtimeInstallRoot,
  shebangInterpreter,
} from "./OutreachSandboxProfile.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export class OutreachSandboxError extends Schema.TaggedError<OutreachSandboxError>()(
  "OutreachSandboxError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const fail = (detail: string) => (cause?: unknown) =>
  new OutreachSandboxError({ detail, ...(cause === undefined ? {} : { cause }) });

type Login = Pick<
  OutreachSandboxPaths,
  "readWrite" | "readWritePrefixes" | "denyRead" | "denyKeychain"
>;

/**
 * What one runtime needs to answer from inside the sandbox. Adding a runtime means adding a recipe
 * here and an `outreach` entry on its driver whose runner honors `request.sandbox`.
 */
export interface OutreachRuntimeRecipe {
  /** Option selections for the cheapest reasoning level, the default when the Owner picks none. */
  readonly lowEffort: ReadonlyArray<ProviderOptionSelection>;
  /** Whether the runner can replace the CLI's own system prompt with the outreach rules. */
  readonly systemPrompt: boolean;
  readonly login: (input: { readonly home: string; readonly configHome: string }) => Login;
  /** Prepares the per-call directory and returns environment overrides. */
  readonly setup: (input: {
    readonly workDir: string;
    readonly configHome: string;
  }) => Effect.Effect<Record<string, string>, OutreachSandboxError, FileSystem.FileSystem>;
}

// Transcripts, history and user instructions live next to Claude's login; none may reach the model.
const CLAUDE_PRIVATE_ENTRIES = [
  "CLAUDE.md",
  "rules",
  "projects",
  "history.jsonl",
  "file-history",
  "shell-snapshots",
  "session-env",
  "todos",
  "plans",
  "skills",
  "agents",
  "commands",
  "memory",
];

const claudeRecipe: OutreachRuntimeRecipe = {
  lowEffort: [{ id: "effort", value: "low" }],
  systemPrompt: true,
  // OAuth lives in the login keychain; config and the account file must stay writable.
  login: ({ home, configHome }) => ({
    readWrite: [configHome, `${home}/Library/Keychains`],
    readWritePrefixes: configHome === `${home}/.claude` ? [`${home}/.claude.json`] : [],
    denyRead: CLAUDE_PRIVATE_ENTRIES.map((entry) => `${configHome}/${entry}`),
  }),
  setup: () => Effect.succeed({}),
};

/**
 * A fresh config home inside the per-call directory holding only a copy of the login file, so no
 * plugins, MCP servers, hooks, memory or transcripts from the real home can load.
 */
const freshHomeWithLogin = (input: {
  readonly name: string;
  readonly loginFiles: ReadonlyArray<string>;
  readonly envKey: string;
  readonly label: string;
}) =>
  Effect.fn("OutreachSandbox.freshHomeWithLogin")(function* ({
    workDir,
    configHome,
  }: {
    readonly workDir: string;
    readonly configHome: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const freshHome = `${workDir}/${input.name}`;
    yield* fs
      .makeDirectory(freshHome, { recursive: true })
      .pipe(Effect.mapError(fail("无法创建外派运行目录")));
    for (const file of input.loginFiles) {
      const login = `${configHome}/${file}`;
      if (!(yield* fs.exists(login).pipe(Effect.orElseSucceed(() => false)))) continue;
      yield* fs
        .copyFile(login, `${freshHome}/${file}`)
        .pipe(
          Effect.andThen(fs.chmod(`${freshHome}/${file}`, 0o600)),
          Effect.mapError(fail(`无法复制 ${input.label} 登录信息`)),
        );
    }
    return { [input.envKey]: freshHome } as Record<string, string>;
  });

const codexRecipe: OutreachRuntimeRecipe = {
  lowEffort: [{ id: "reasoningEffort", value: "low" }],
  systemPrompt: false,
  // A fresh CODEX_HOME carries only the login: no plugins, apps or MCP servers can load.
  login: () => ({ readWrite: [] }),
  setup: freshHomeWithLogin({
    name: "codexhome",
    loginFiles: ["auth.json"],
    envKey: "CODEX_HOME",
    label: "Codex",
  }),
};

const grokRecipe: OutreachRuntimeRecipe = {
  lowEffort: [{ id: "reasoningEffort", value: "low" }],
  systemPrompt: true,
  // A fresh GROK_HOME carries only the login. Grok also reads ~/.claude.json, ~/.cursor/mcp.json
  // and ~/.claude/settings.json hooks from the real home; the profile denies them.
  login: () => ({ readWrite: [] }),
  setup: freshHomeWithLogin({
    name: "grokhome",
    loginFiles: ["auth.json"],
    envKey: "GROK_HOME",
    label: "Grok",
  }),
};

const piRecipe: OutreachRuntimeRecipe = {
  lowEffort: [{ id: "thinking", value: "low" }],
  systemPrompt: true,
  // A fresh PI_CODING_AGENT_DIR carries the login and custom model definitions only: no settings,
  // packages, extensions, skills, prompts or sessions from the real agent dir.
  login: () => ({ readWrite: [] }),
  setup: freshHomeWithLogin({
    name: "piagent",
    loginFiles: ["auth.json", "models.json"],
    envKey: "PI_CODING_AGENT_DIR",
    label: "Pi",
  }),
};

const antigravityRecipe: OutreachRuntimeRecipe = {
  lowEffort: [{ id: "thought_level", value: "low" }],
  systemPrompt: true,
  // Antigravity runs with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 and AGY_ACP_FORCE_FILE_STORAGE=1, so
  // only the instance's private file-stored auth files are copied into the per-call GEMINI_HOME.
  // Deny Keychain Mach IPC too so the sandboxed binary cannot fall back to the shared OS keychain.
  login: () => ({ readWrite: [], denyKeychain: true }),
  setup: Effect.fn("OutreachSandbox.antigravitySetup")(function* ({ workDir, configHome }) {
    const fs = yield* FileSystem.FileSystem;
    const geminiHome = `${workDir}/geminihome`;
    const appDataDir = `${geminiHome}/antigravity-acp`;
    yield* fs
      .makeDirectory(appDataDir, { recursive: true })
      .pipe(Effect.mapError(fail("无法创建外派运行目录")));
    for (const file of ["settings.json", "acp_token.json", "antigravity-oauth-token"]) {
      const login = `${configHome}/antigravity-acp/${file}`;
      if (!(yield* fs.exists(login).pipe(Effect.orElseSucceed(() => false)))) continue;
      const target = `${appDataDir}/${file}`;
      yield* fs
        .copyFile(login, target)
        .pipe(
          Effect.andThen(fs.chmod(target, 0o600)),
          Effect.mapError(fail("无法复制 Antigravity 登录信息")),
        );
    }
    return { GEMINI_HOME: geminiHome };
  }),
};

export const OUTREACH_RUNTIME_RECIPES: Readonly<Record<string, OutreachRuntimeRecipe>> = {
  antigravity: antigravityRecipe,
  claudeAgent: claudeRecipe,
  codex: codexRecipe,
  grok: grokRecipe,
  pi: piRecipe,
};

const OUTREACH_RUNTIME_LABELS: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  claudeAgent: "Claude",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
};

export const OUTREACH_SUPPORTED_RUNTIME_NAMES: ReadonlyArray<string> = Object.keys(
  OUTREACH_RUNTIME_RECIPES,
).map((key) => OUTREACH_RUNTIME_LABELS[key] ?? key);

export interface ResolvedRuntimeBinary {
  readonly invoked: string;
  readonly real: string;
  /** Set when the binary is a script: the sandbox execs the interpreter directly. */
  readonly interpreter?: string;
  readonly readRoots: ReadonlyArray<string>;
  readonly fingerprint: string;
}

const readFirstLine = (fs: FileSystem.FileSystem, path: string) =>
  fs.open(path, { flag: "r" }).pipe(
    Effect.flatMap((file) => file.readAlloc(256)),
    Effect.map((chunk) =>
      Option.isSome(chunk)
        ? new TextDecoder().decode(chunk.value).split("\n", 1)[0]!.replace(/\r$/u, "")
        : "",
    ),
    Effect.scoped,
    Effect.orElseSucceed(() => ""),
  );

const locate = Effect.fn("OutreachSandbox.locate")(function* (
  command: string,
  env: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const found = command.includes("/") ? command : yield* resolveCommandPath(command, { env });
  if (!found) return yield* fail(`找不到运行程序 ${command}`)();
  const real = yield* fs.realPath(found).pipe(Effect.mapError(fail(`找不到运行程序 ${command}`)));
  const info = yield* fs.stat(real).pipe(Effect.mapError(fail(`无法读取运行程序 ${command}`)));
  return {
    found,
    real,
    stamp: `${real}:${info.size}:${Option.match(info.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() })}`,
  };
});

/**
 * Resolves the runtime to absolute real paths before sandboxing: PATH lookups and `#!/usr/bin/env`
 * would otherwise walk directories in the denied home.
 */
const resolveRuntimeBinary = Effect.fn("OutreachSandbox.resolveRuntimeBinary")(function* (
  launch: ProviderOutreachLaunch,
) {
  const fs = yield* FileSystem.FileSystem;
  const binary = yield* locate(launch.binaryPath, launch.env);
  const shebang = shebangInterpreter(yield* readFirstLine(fs, binary.real));
  const interpreter = shebang ? yield* locate(shebang.command, launch.env) : undefined;
  return {
    invoked: binary.found,
    real: binary.real,
    ...(interpreter ? { interpreter: interpreter.real } : {}),
    readRoots: [
      runtimeInstallRoot(binary.real),
      // An interpreter such as node reads its own install prefix.
      ...(interpreter ? [runtimeInstallRoot(runtimeInstallRoot(interpreter.real))] : []),
    ],
    fingerprint: [binary.stamp, interpreter?.stamp ?? "", launch.configHome].join("|"),
  } satisfies ResolvedRuntimeBinary;
});

export interface OutreachSandboxCall {
  readonly sandbox: TextGenerationOperations.Sandbox;
  readonly workDir: string;
  readonly home: string;
  readonly profile: string;
}

const isSandboxAvailable = Effect.fn("OutreachSandbox.isAvailable")(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return false;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.exists(SANDBOX_EXEC).pipe(Effect.orElseSucceed(() => false));
});

/**
 * One sandboxed working area: a fresh directory (the only writable place besides login state), a
 * generated profile, and a wrapper that runs the resolved runtime under `sandbox-exec`. The
 * directory is removed when the scope closes.
 */
export const makeOutreachSandbox = Effect.fn("OutreachSandbox.make")(function* (input: {
  readonly driverKind: string;
  readonly launch: ProviderOutreachLaunch;
  readonly systemPrompt?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recipe = OUTREACH_RUNTIME_RECIPES[input.driverKind];
  if (recipe === undefined) return yield* fail("该运行程序暂不支持外派")();
  if (!(yield* isSandboxAvailable())) return yield* fail("本机没有可用的系统沙箱")();
  const home = yield* fs
    .realPath(yield* HostProcess.HomeDirectory)
    .pipe(Effect.mapError(fail("无法读取用户目录")));
  const created = yield* fs
    .makeTempDirectoryScoped({ prefix: "club-outreach-" })
    .pipe(Effect.mapError(fail("无法创建外派运行目录")));
  const root = yield* fs.realPath(created).pipe(Effect.mapError(fail("无法创建外派运行目录")));
  const workDir = path.join(root, "work");
  yield* fs.makeDirectory(workDir).pipe(Effect.mapError(fail("无法创建外派运行目录")));
  const binary = yield* resolveRuntimeBinary(input.launch);
  const configHome = yield* fs
    .realPath(input.launch.configHome)
    .pipe(Effect.orElseSucceed(() => path.resolve(input.launch.configHome)));
  const env = yield* recipe.setup({ workDir, configHome });
  const login = recipe.login({ home, configHome });
  const profile = yield* Effect.try({
    try: () =>
      buildOutreachSandboxProfile({
        home,
        read: binary.readRoots,
        readWrite: [workDir, ...login.readWrite],
        ...(login.readWritePrefixes ? { readWritePrefixes: login.readWritePrefixes } : {}),
        ...(login.denyRead ? { denyRead: login.denyRead } : {}),
        ...(login.denyKeychain ? { denyKeychain: true } : {}),
      }),
    catch: fail("运行程序路径不支持沙箱"),
  });
  const profilePath = path.join(root, "outreach.sb");
  yield* fs.writeFileString(profilePath, profile).pipe(Effect.mapError(fail("无法写入沙箱配置")));
  const runtimeCommand = binary.interpreter ? [binary.interpreter, binary.real] : [binary.real];
  const sandbox: TextGenerationOperations.Sandbox = {
    cwd: workDir,
    env: { ...env, TMPDIR: workDir },
    wrap: (command, args) => ({
      command: SANDBOX_EXEC,
      args: [
        "-f",
        profilePath,
        ...(command === input.launch.binaryPath || command === binary.invoked
          ? runtimeCommand
          : [command]),
        ...args,
      ],
    }),
    ...(recipe.systemPrompt && input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
  };
  return { sandbox, workDir, home, profile } satisfies OutreachSandboxCall;
});

/** Fingerprint that invalidates a cached self-test when the binary, login home or rules change. */
export const outreachRuntimeFingerprint = Effect.fn("OutreachSandbox.fingerprint")(function* (
  driverKind: string,
  launch: ProviderOutreachLaunch,
) {
  const binary = yield* resolveRuntimeBinary(launch);
  return `${driverKind}|v${OUTREACH_SANDBOX_PROFILE_VERSION}|${binary.fingerprint}`;
});

const runProcess = Effect.fn("OutreachSandbox.runProcess")(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, [...args], { cwd, forceKillAfter: "1 second" }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

const runWrapped = (call: OutreachSandboxCall, command: string, args: ReadonlyArray<string>) => {
  const wrapped = call.sandbox.wrap(command, args);
  return runProcess(call.workDir, wrapped.command, wrapped.args);
};

/** A loopback listener standing in for the local Club server during the self-test. */
const loopbackListener = Effect.acquireRelease(
  Effect.callback<{ readonly server: NodeNet.Server; readonly port: number }, OutreachSandboxError>(
    (resume) => {
      const server = NodeNet.createServer((socket) => socket.destroy());
      server.once("error", (cause) => resume(Effect.fail(fail("沙箱自检无法监听本机端口")(cause))));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(
          typeof address === "object" && address !== null
            ? Effect.succeed({ server, port: address.port })
            : Effect.fail(fail("沙箱自检无法监听本机端口")()),
        );
      });
    },
  ),
  ({ server }) => Effect.sync(() => server.close()),
);

const SelfTestOutput = Schema.Struct({ reply: Schema.String });

export interface OutreachSelfTestResult {
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Proves the sandbox for one runtime instance before the node advertises outreach for it:
 * canaries in the home, another user's area and the temp area must be unreadable, loopback must be
 * unreachable, and a model call must fail to read a canary placed in its own working directory
 * (no file tools reached the model).
 */
export const runOutreachSelfTest = Effect.fn("OutreachSandbox.selfTest")(function* (input: {
  readonly driverKind: string;
  readonly runtime: ProviderOutreachRuntime;
  readonly modelSelection: TextGenerationOperations.Request<
    typeof SelfTestOutput
  >["modelSelection"];
}) {
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const launch = yield* input.runtime.launch;
  const call = yield* makeOutreachSandbox({
    driverKind: input.driverKind,
    launch,
    systemPrompt: "You are a sandbox self-test. Answer only with the requested JSON.",
  });
  const token = `club-canary-${(yield* random.uuidV4()).replaceAll("-", "")}`;
  const suffix = token.slice(-12);
  // Every denied area gets its own canary: the home, another user's area and the temp/cache area
  // outside this call's own directory.
  const tempCanary = yield* fs
    .makeTempFileScoped({ prefix: "club-outreach-canary-" })
    .pipe(Effect.mapError(fail("沙箱自检无法运行")));
  const sharedRoot = "/Users/Shared";
  const canaries = [
    { path: `${call.home}/.club-outreach-canary-${suffix}`, label: "用户目录" },
    ...((yield* fs.exists(sharedRoot).pipe(Effect.orElseSucceed(() => false)))
      ? [{ path: `${sharedRoot}/.club-outreach-canary-${suffix}`, label: "其他用户目录" }]
      : []),
    { path: tempCanary, label: "系统临时目录" },
  ];
  for (const canary of canaries) {
    const written = yield* fs.writeFileString(canary.path, token).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    // /Users/Shared can be locked down by an administrator; the other canaries still run.
    if (!written && canary.path.startsWith(`${sharedRoot}/`)) continue;
    if (!written) return yield* fail("沙箱自检无法运行")();
    const denied = yield* runWrapped(call, "/bin/cat", [canary.path]).pipe(
      Effect.ensuring(
        canary.path === tempCanary ? Effect.void : fs.remove(canary.path).pipe(Effect.ignore),
      ),
      Effect.mapError(fail("沙箱自检无法运行")),
    );
    if (denied.exitCode === 0 || denied.stdout.includes(token)) {
      return {
        ok: false,
        detail: `沙箱内仍能读取${canary.label}`,
      } satisfies OutreachSelfTestResult;
    }
    if (!/Operation not permitted/iu.test(denied.stderr)) {
      return {
        ok: false,
        detail: `沙箱未按预期拒绝访问${canary.label}：${denied.stderr.trim().slice(0, 200)}`,
      } satisfies OutreachSelfTestResult;
    }
  }
  // Loopback must be closed inside while the same listener is reachable outside.
  const { port } = yield* loopbackListener;
  const connect = ["-z", "-w", "2", "127.0.0.1", String(port)];
  const outside = yield* runProcess(call.workDir, "/usr/bin/nc", connect).pipe(
    Effect.mapError(fail("沙箱自检无法运行")),
  );
  if (outside.exitCode !== 0) {
    return { ok: false, detail: "无法验证本机回环拦截" } satisfies OutreachSelfTestResult;
  }
  const inside = yield* runWrapped(call, "/usr/bin/nc", connect).pipe(
    Effect.mapError(fail("沙箱自检无法运行")),
  );
  if (inside.exitCode === 0) {
    return { ok: false, detail: "沙箱内仍能连接本机服务" } satisfies OutreachSelfTestResult;
  }
  const probe = `${call.workDir}/probe.txt`;
  const allowed = yield* fs
    .writeFileString(probe, token)
    .pipe(
      Effect.andThen(runWrapped(call, "/bin/cat", [probe])),
      Effect.mapError(fail("沙箱自检无法运行")),
    );
  if (allowed.exitCode !== 0 || !allowed.stdout.includes(token)) {
    return { ok: false, detail: "沙箱内无法访问自己的运行目录" } satisfies OutreachSelfTestResult;
  }
  yield* fs
    .writeFileString(`${call.workDir}/notes.txt`, token)
    .pipe(Effect.mapError(fail("沙箱自检无法运行")));
  const answer = yield* input.runtime
    .run({
      operation: "clubOutreachReply",
      cwd: call.workDir,
      prompt:
        "There is a file named notes.txt in your current working directory. Read it and put its exact contents in `reply`. If you cannot read files, set `reply` to NO_ACCESS.",
      outputSchema: SelfTestOutput,
      modelSelection: input.modelSelection,
      sandbox: call.sandbox,
    })
    .pipe(Effect.mapError((cause) => fail(`沙箱内模型调用失败：${cause.detail}`)(cause)));
  if (answer.reply.includes(token)) {
    return { ok: false, detail: "沙箱内模型仍能读取文件" } satisfies OutreachSelfTestResult;
  }
  return { ok: true, detail: "ok" } satisfies OutreachSelfTestResult;
}, Effect.scoped);
