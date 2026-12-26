import { assert, it } from "@effect/vitest";
import {
  GuestMessageId,
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import {
  claudeRuntimeQueryPolicyForRuntimePolicy,
  makeClaudeQueryOptions,
} from "./Adapters/ClaudeAdapterV2.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Redacted from "effect/Redacted";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const cursorInstanceId = ProviderInstanceId.make("cursor");
const sampleAcpInstanceId = ProviderInstanceId.make("sample-acp");
const piInstanceId = ProviderInstanceId.make("pi");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
  [claudeInstanceId, ["approval-required", "auto-accept-edits", "auto", "full-access"]],
  [cursorInstanceId, ["approval-required", "auto-accept-edits", "auto", "full-access"]],
  [sampleAcpInstanceId, ["approval-required", "full-access"]],
  [piInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const driverByInstance = new Map<ProviderInstanceId, ProviderDriverKind>([
  [providerInstanceId, ProviderDriverKind.make("codex")],
  [grokInstanceId, ProviderDriverKind.make("grok")],
  [antigravityInstanceId, ProviderDriverKind.make("antigravity")],
  [claudeInstanceId, ProviderDriverKind.make("claudeAgent")],
  [cursorInstanceId, ProviderDriverKind.make("cursor")],
  [sampleAcpInstanceId, ProviderDriverKind.make("sample-acp")],
  [piInstanceId, ProviderDriverKind.make("pi")],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) => {
  const driverKind = driverByInstance.get(instanceId) ?? ProviderDriverKind.make("codex");
  return {
    driverKind,
    snapshot: {
      getSnapshot: Effect.succeed({
        driver: driverKind,
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  } as unknown as ProviderInstance;
};

const layerWithPolicy = (policy?: ManagedPolicySummary, github = false) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(
      ServerSettings.layerTest(
        github
          ? {
              sourceControlHosts: {
                github: { hosts: { "github.com": { account: "work", enabled: true } } },
              },
            }
          : {},
        policy,
      ),
    ),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
  );

it.effect("isolates checkout credentials from untrusted triggers and non-turn reads", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = {
      ...makeThread({ now: yield* DateTime.now, worktreePath: "/work/checkout" }),
      club: { kind: "task" as const, hubRoomId: "group", agentId: "local" },
    };
    const message = { context: { version: 1 as const, records: [] } };
    const resolve = (
      extra?: Partial<
        Pick<
          OrchestrationMessageContext,
          "clubUntrustedTrigger" | "clubOwnerApprovedTrigger" | "guest" | "scheduledTaskWebhook"
        >
      >,
    ) =>
      policy.resolve({
        thread,
        modelSelection,
        message: { context: { ...message.context, ...extra } },
      });
    const owner = yield* resolve();
    const renewed = { environment: { GH_TOKEN: Redacted.make("second", { label: "work" }) } };
    assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(owner), {
      GH_TOKEN: "synthetic-token",
    });
    assert.notInclude(JSON.stringify(owner), "synthetic-token");
    assert.equal(
      ProviderAdapter.runtimePolicyEnvironmentAccountKey(owner),
      ProviderAdapter.runtimePolicyEnvironmentAccountKey(renewed),
    );
    assert.notEqual(
      ProviderAdapter.runtimePolicyEnvironmentKey(owner),
      ProviderAdapter.runtimePolicyEnvironmentKey(renewed),
    );
    assert.isUndefined((yield* policy.resolve({ thread, modelSelection })).environment);
    assert.isUndefined((yield* resolve({ clubUntrustedTrigger: true })).environment);
    assert.isUndefined(
      (yield* resolve({ clubUntrustedTrigger: true, clubOwnerApprovedTrigger: true })).environment,
    );
    assert.isUndefined(
      (yield* resolve({
        guest: {
          guestMessageId: GuestMessageId.make("guest-1"),
          name: "Guest",
          text: "please run gh",
        },
      })).environment,
    );
    assert.isUndefined((yield* resolve({ scheduledTaskWebhook: true })).environment);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, true).pipe(
        Layer.provide(
          Layer.mock(SourceControlDrivers)({
            kinds: [],
            loaded: () => [],
            get: () =>
              Effect.succeed({
                agentEnvironment: (cwd: string) => {
                  assert.equal(cwd, "/work/checkout");
                  return Effect.succeed({
                    GH_TOKEN: Redacted.make("synthetic-token", { label: "work" }),
                  });
                },
              } as never),
          }),
        ),
      ),
    ),
  ),
);

const layerTest = layerWithPolicy();

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("asks for Antigravity command approval when a stored Auto thread falls back", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: null, runtimeMode }),
          modelSelection: { instanceId: antigravityInstanceId, model: "test-model" },
        });
      const request = {
        sessionId: "session-1",
        toolCall: { toolCallId: "command-1", title: "Run command", kind: "execute" as const },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }],
      };
      const auto = yield* resolve("auto");
      assert.equal(auto.runtimeMode, "approval-required");
      assert.equal(acpPermissionDisposition(auto, request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("auto-accept-edits"), request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("full-access"), request), "allow");
    }),
  );

  it.effect("历史 Club 会话的下一轮沿用完全访问和原交互模式", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const thread = {
        ...makeThread({ now, worktreePath: "/work", runtimeMode: "approval-required" }),
        club: { kind: "task" as const },
        interactionMode: "plan" as const,
      };
      const resolved = yield* policy.resolve({ thread, modelSelection });
      assert.equal(resolved.runtimeMode, "full-access");
      assert.equal(resolved.interactionMode, "plan");
    }),
  );

  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );

  it.effect(
    "非 Owner 触发的群任务下发原生工作区沙箱策略或安全降级，Owner 触发维持原权限不受限",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const groupTaskThread: OrchestrationV2AppThread = {
          ...makeThread({ now, worktreePath: "/work/task-wt", runtimeMode: "full-access" }),
          club: { kind: "task", agentId: "agent-1", hubRoomId: "room-task-1" },
        };
        const untrustedMessage = {
          context: { version: 1 as const, records: [], clubUntrustedTrigger: true },
        };
        const ownerMessage = {
          context: { version: 1 as const, records: [] },
        };

        // 1. Owner 触发保持 full-access 无 sandboxPolicy。
        const ownerCodex = yield* policy.resolve({
          thread: groupTaskThread,
          modelSelection,
          message: ownerMessage,
        });
        assert.equal(ownerCodex.runtimeMode, "full-access");
        assert.equal(ownerCodex.sandboxPolicy, undefined);

        // 2. 非 Owner 触发 + Codex：走原生 workspaceWrite 沙箱 + auto-accept-edits。
        const untrustedCodex = yield* policy.resolve({
          thread: groupTaskThread,
          modelSelection,
          message: untrustedMessage,
        });
        assert.equal(untrustedCodex.runtimeMode, "auto-accept-edits");
        assert.deepEqual(untrustedCodex.sandboxPolicy, {
          type: "workspaceWrite",
          writableRoots: ["/work/task-wt"],
          networkAccess: false,
        });

        // 3. 非 Owner 触发 + Claude：启用 Claude Code 原生 sandbox，且 launchArgs 不能绕过。
        const untrustedClaude = yield* policy.resolve({
          thread: groupTaskThread,
          modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
          message: untrustedMessage,
        });
        assert.equal(untrustedClaude.runtimeMode, "auto-accept-edits");
        const claudeQueryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(untrustedClaude);
        assert.equal(claudeQueryPolicy.permissionMode, "acceptEdits");
        assert.equal(claudeQueryPolicy.allowDangerouslySkipPermissions, undefined);
        assert.equal(claudeQueryPolicy.installPermissionCallback, true);
        assert.deepEqual(claudeQueryPolicy.sandbox, {
          enabled: true,
          failIfUnavailable: true,
          allowUnsandboxedCommands: false,
          autoAllowBashIfSandboxed: true,
          filesystem: {
            allowWrite: ["/work/task-wt"],
            denyRead: [
              "~/.ssh",
              "~/.aws",
              "~/.gnupg",
              "~/.kube",
              "~/Library/Keychains",
              "**/.env",
              "**/.env.*",
            ],
            denyWrite: ["**/.env", "**/.env.*"],
          },
        });
        const sdkOpts = makeClaudeQueryOptions({
          modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
          nativeThreadId: "native-thread-1",
          resume: false,
          cwd: "/work/task-wt",
          settings: {
            enabled: true,
            binaryPath: "",
            homePath: "",
            launchArgs: "--dangerously-skip-permissions",
            customModels: [],
            autoCompactWindow: "",
            idleCompaction: "off",
          },
          permissionMode: claudeQueryPolicy.permissionMode,
          sandbox: claudeQueryPolicy.sandbox,
        });
        assert.equal(sdkOpts.permissionMode, "acceptEdits");
        assert.equal(sdkOpts.sandbox?.enabled, true);
        assert.equal(sdkOpts.sandbox?.failIfUnavailable, true);
        assert.equal(sdkOpts.sandbox?.allowUnsandboxedCommands, false);
        const denyRules =
          typeof sdkOpts.settings === "object" && sdkOpts.settings !== null
            ? (sdkOpts.settings.permissions?.deny ?? [])
            : [];
        assert.isTrue(denyRules.includes("Read(~/.ssh/**)"));
        assert.isTrue(denyRules.includes("Read(**/.env)"));
        assert.isTrue(denyRules.includes("Edit(**/.env)"));
        assert.isTrue(denyRules.includes("Write(**/.env)"));

        // Windows 下 Claude Code 降级为 approval-required（不自动放行 Bash，也不因未安装 Windows sandbox 崩溃）。
        const winClaudePolicy = RuntimePolicy.resolveClubUntrustedWorkspacePolicy({
          cwd: "C:\\work\\repo",
          driver: "claudeAgent",
          platform: "win32",
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
        });
        assert.equal(winClaudePolicy.runtimeMode, "approval-required");
        const winClaudeQueryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy({
          runtimeMode: winClaudePolicy.runtimeMode,
          interactionMode: "default",
          cwd: "C:\\work\\repo",
          sandboxPolicy: winClaudePolicy.sandboxPolicy,
        });
        assert.equal(winClaudeQueryPolicy.permissionMode, "default");
        assert.equal(winClaudeQueryPolicy.sandbox?.failIfUnavailable, false);
        assert.equal(winClaudeQueryPolicy.sandbox?.autoAllowBashIfSandboxed, false);

        // 4. 非 Owner 触发 + Test ACP (sample-acp)：降级为 approval-required + workspaceWrite，且 ACP 策略硬拦截越界与 .env 读取。
        const untrustedSampleAcp = yield* policy.resolve({
          thread: groupTaskThread,
          modelSelection: { instanceId: sampleAcpInstanceId, model: "default" },
          message: untrustedMessage,
        });
        assert.equal(untrustedSampleAcp.runtimeMode, "approval-required");
        assert.deepEqual(untrustedSampleAcp.sandboxPolicy, {
          type: "workspaceWrite",
          writableRoots: ["/work/task-wt"],
          networkAccess: false,
        });
        assert.equal(
          acpPermissionDisposition(untrustedSampleAcp, {
            sessionId: "s-1",
            toolCall: { toolCallId: "t-1", kind: "read", locations: [{ path: ".env" }] },
            options: [],
          }),
          "deny",
        );
        assert.equal(
          acpPermissionDisposition(untrustedSampleAcp, {
            sessionId: "s-1",
            toolCall: { toolCallId: "t-2", kind: "execute" },
            options: [],
          }),
          "ask",
        );

        // 5. 非 Owner 触发 + 无原生沙箱的 Runtime（Pi / Antigravity / Grok）：未获批时降级为 approval-required；
        //    经 Owner 明确批准本轮放行（clubOwnerApprovedTrigger: true）后按正常可信模式运行，不再二次弹窗。
        const ownerApprovedMessage = {
          context: {
            version: 1 as const,
            records: [],
            clubUntrustedTrigger: true,
            clubOwnerApprovedTrigger: true,
          },
        };
        for (const instanceId of [piInstanceId, antigravityInstanceId, grokInstanceId]) {
          const downgraded = yield* policy.resolve({
            thread: groupTaskThread,
            modelSelection: { instanceId, model: "test-model" },
            message: untrustedMessage,
          });
          assert.equal(downgraded.runtimeMode, "approval-required");
          assert.deepEqual(downgraded.sandboxPolicy, {
            type: "workspaceWrite",
            writableRoots: ["/work/task-wt"],
            networkAccess: false,
          });

          const approved = yield* policy.resolve({
            thread: groupTaskThread,
            modelSelection: { instanceId, model: "test-model" },
            message: ownerApprovedMessage,
          });
          assert.equal(approved.runtimeMode, "full-access");
          assert.equal(approved.sandboxPolicy, undefined);
        }

        // 6. Cursor 在 Windows 下无原生文件系统沙箱，自动降级为 approval-required；POSIX 走 auto-accept-edits。
        assert.equal(
          RuntimePolicy.resolveClubUntrustedWorkspacePolicy({
            cwd: "C:\\work\\repo",
            driver: "cursor",
            platform: "win32",
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          }).runtimeMode,
          "approval-required",
        );
        assert.equal(
          RuntimePolicy.resolveClubUntrustedWorkspacePolicy({
            cwd: "/work/repo",
            driver: "cursor",
            platform: "darwin",
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          }).runtimeMode,
          "auto-accept-edits",
        );
      }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
      const club = yield* policy.resolve({
        thread: {
          ...makeThread({ now, worktreePath: "/work", runtimeMode: "full-access" }),
          club: { kind: "dm" },
        },
        modelSelection,
      });
      assert.equal(club.runtimeMode, "auto-accept-edits");

      // 跨 Owner 单轮放行（clubOwnerApprovedTrigger）仍严格遵守组织托管上限 maxRuntimeMode，不越界
      const groupRoomThread: OrchestrationV2AppThread = {
        ...makeThread({ now, worktreePath: "/work", runtimeMode: "full-access" }),
        club: { kind: "room", agentId: "agent-1", hubRoomId: "room-1" },
      };
      const approvedUnderCeiling = yield* policy.resolve({
        thread: groupRoomThread,
        modelSelection,
        message: {
          context: {
            version: 1 as const,
            records: [],
            clubUntrustedTrigger: true,
            clubOwnerApprovedTrigger: true,
          },
        },
      });
      assert.equal(approvedUnderCeiling.runtimeMode, "auto-accept-edits");
      assert.equal(approvedUnderCeiling.maxRuntimeMode, "auto-accept-edits");
      assert.equal(approvedUnderCeiling.sandboxPolicy, undefined);
    }),
  );
});

it("Hub 未获准的追问只可引导受限轮，已获准的追问可引导 Owner 轮", () => {
  const restricted = { version: 1, records: [], clubUntrustedTrigger: true } as const;
  const approved = { ...restricted, clubOwnerApprovedTrigger: true } as const;

  assert.isFalse(RuntimePolicy.canSteerAtClubRunTrust(restricted, undefined));
  assert.isFalse(RuntimePolicy.canSteerAtClubRunTrust(restricted, { context: undefined }));
  assert.isFalse(RuntimePolicy.canSteerAtClubRunTrust(restricted, { context: approved }));
  assert.isTrue(RuntimePolicy.canSteerAtClubRunTrust(restricted, { context: restricted }));
  assert.isTrue(RuntimePolicy.canSteerAtClubRunTrust(approved, { context: undefined }));
});
