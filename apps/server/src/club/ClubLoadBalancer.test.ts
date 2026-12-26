import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type HostResourcesSnapshot,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerSettings as ServerSettingsData,
  ThreadId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { describe, expect } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClubLoadBalancer from "./ClubLoadBalancer.ts";
import * as ClubMemories from "./ClubMemories.ts";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const REMOTE_ENV_ID = EnvironmentId.make("env-vps-1");
const LOCAL_PROJECT_ID = ProjectId.make("proj-local");
const REMOTE_PROJECT_ID = ProjectId.make("proj-remote");
const CALLER_THREAD_ID = ThreadId.make("thread-dm-1");
const REPO_CANONICAL_KEY = "github.com/axe-wu/club";
const REPO_REMOTE_URL = "git@github.com:axe-wu/club.git";
const GB = 1024 * 1024 * 1024;

const MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

function makeResources(
  now: number,
  cpuUtilization: number,
  availableGb: number,
  totalGb = 16,
): HostResourcesSnapshot {
  return {
    sampledAt: now - 500,
    cpuUtilization,
    cpuCount: 8,
    availableMemoryBytes: availableGb * GB,
    totalMemoryBytes: totalGb * GB,
  };
}

function makeCallerShell(): OrchestrationV2ThreadShell {
  return {
    ...liveThreadShell(CALLER_THREAD_ID, { activeRunId: RunId.make("run-1") }),
    projectId: LOCAL_PROJECT_ID,
    title: "老大",
    modelSelection: MODEL_SELECTION,
    branch: "main",
    latestRunId: RunId.make("run-1"),
    club: {
      kind: "dm",
      agentId: "agent-boss",
    },
  };
}

interface HarnessOptions {
  readonly initialSettings?: Partial<ServerSettingsData>;
  readonly localCpu?: number;
  readonly localAvailGb?: number;
  readonly localActiveTasks?: number;
  readonly remoteCpu?: number;
  readonly remoteAvailGb?: number;
  readonly remoteActiveTasks?: number;
  readonly remoteHasProject?: boolean;
  readonly remoteProviderReady?: boolean;
  readonly remoteCloneFails?: string | null;
  readonly hasGitRemote?: boolean;
}

function makeHarness(options: HarnessOptions = {}) {
  return Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const settingsRef = yield* Ref.make<ServerSettingsData>({
      ...DEFAULT_SERVER_SETTINGS,
      linkedEnvironmentsEnabled: true,
      loadBalancingEnabled: true,
      loadBalancingWeights: {
        [LOCAL_ENV_ID]: 50,
        [REMOTE_ENV_ID]: 50,
      },
      clubAgents: {
        "agent-boss": {
          name: "老大",
          description: "你是架构师与规划负责人。",
          defaultProjectId: LOCAL_PROJECT_ID,
          modelSelection: MODEL_SELECTION,
        },
      },
      ...options.initialSettings,
    });
    const peerCallsRef = yield* Ref.make<
      Array<{
        readonly environmentId: EnvironmentId;
        readonly tool: string;
        readonly args: Record<string, unknown>;
      }>
    >([]);
    const localLaunchesRef = yield* Ref.make<Array<ThreadLaunchService.ThreadLaunchInput>>([]);

    const peerMcpLayer = Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(peerCallsRef, (calls) => [
            ...calls,
            { environmentId: input.environmentId, tool: input.tool, args: input.arguments },
          ]);
          const currentNow = DateTime.toEpochMillis(yield* DateTime.now);
          if (input.tool === "t3_environment_read") {
            return {
              environmentId: REMOTE_ENV_ID,
              label: "VPS-Build",
              serverVersion: "0.2.33",
              platform: "linux",
              preferences: {
                defaultThreadEnvMode: null,
                newWorktreesStartFromOrigin: true,
                enableProviderUpdateChecks: true,
                backgroundActivity: { profile: "balanced" },
                sourceControlWritingStyle: {
                  mode: "repo_conventions",
                  followChangeRequestTemplates: true,
                  customInstructions: "",
                  truncated: false,
                },
              },
              hostResources: makeResources(
                currentNow,
                options.remoteCpu ?? 0.1,
                options.remoteAvailGb ?? 14,
              ),
              activeTaskCount: options.remoteActiveTasks ?? 0,
              defaultCloneBaseDirectory: "/home/dev/workspaces",
            } as never;
          }
          if (input.tool === "orchestrator_capabilities") {
            return {
              providers:
                options.remoteProviderReady === false
                  ? []
                  : [
                      {
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        driverKind: ProviderDriverKind.make("codex"),
                        canRunChildTask: true,
                        models: [],
                      },
                    ],
            } as never;
          }
          if (input.tool === "t3_project_list") {
            return {
              projects:
                options.remoteHasProject === true
                  ? [
                      {
                        id: REMOTE_PROJECT_ID,
                        title: "club",
                        workspaceRoot: "/home/dev/workspaces/club",
                        repositoryIdentity: {
                          canonicalKey: REPO_CANONICAL_KEY,
                          locator: {
                            source: "git-remote",
                            remoteName: "origin",
                            remoteUrl: REPO_REMOTE_URL,
                          },
                        },
                      },
                    ]
                  : [],
              nextCursor: null,
            } as never;
          }
          if (input.tool === "t3_project_clone") {
            if (options.remoteCloneFails) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: options.remoteCloneFails,
              });
            }
            return {
              cwd: String(input.arguments.destinationPath),
              remoteUrl: String(input.arguments.remoteUrl),
              repository: null,
            } as never;
          }
          if (input.tool === "t3_project_create") {
            return {
              id: REMOTE_PROJECT_ID,
              title: String(input.arguments.title),
              workspaceRoot: String(input.arguments.workspaceRoot),
            } as never;
          }
          if (input.tool === "t3_thread_launch") {
            return {
              threadId: ThreadId.make("thread-remote-1"),
              taskNumber: 42,
              link: `[${String(input.arguments.title)}](t3://thread/${REMOTE_ENV_ID}/thread-remote-1)`,
              projectId: input.arguments.projectId,
              modelSelection: input.arguments.modelSelection,
              runId: RunId.make("run-remote-1"),
              status: "running",
            } as never;
          }
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Unexpected tool ${input.tool}`,
          });
        }),
    });

    const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
      enabled: Effect.succeed(true),
      list: Effect.succeed([
        {
          environmentId: REMOTE_ENV_ID,
          label: "VPS-Build",
          urls: ["https://vps.example.test"],
          access: "full-access",
          linkedAt: DateTime.makeUnsafe(now - 60_000),
          expiresAt: DateTime.makeUnsafe(now + 86_400_000),
          lastReachedAt: DateTime.makeUnsafe(now),
          lastError: null,
          status: "reachable",
        },
      ]),
    } as unknown as PeerLinks.PeerLinks["Service"]);

    const settingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Ref.get(settingsRef),
      updateSettings: (patch: Parameters<typeof applyServerSettingsPatch>[1]) =>
        Ref.updateAndGet(settingsRef, (current) => applyServerSettingsPatch(current, patch)),
    } as unknown as ServerSettings.ServerSettingsService["Service"]);

    const serverEnvLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getDescriptor: Effect.succeed({
        environmentId: LOCAL_ENV_ID,
        label: "MacBook Pro",
        serverVersion: "0.2.33",
        platform: "darwin",
      }),
      getEnvironmentId: Effect.succeed(LOCAL_ENV_ID),
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

    const hostResourcesLayer = Layer.succeed(HostResources.HostResources, {
      read: Effect.map(DateTime.now, (dt) =>
        makeResources(
          DateTime.toEpochMillis(dt),
          options.localCpu ?? 0.85,
          options.localAvailGb ?? 2,
        ),
      ),
    });

    const projectLayer = Layer.succeed(ProjectService.ProjectService, {
      getById: (id: ProjectId) =>
        Effect.succeed(
          id === LOCAL_PROJECT_ID
            ? Option.some({
                id: LOCAL_PROJECT_ID,
                title: "club",
                workspaceRoot: "/Users/dev/club",
              })
            : Option.none(),
        ),
    } as unknown as ProjectService.ProjectService["Service"]);

    const repoResolverLayer = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: () =>
        Effect.succeed(
          options.hasGitRemote === false
            ? null
            : {
                canonicalKey: REPO_CANONICAL_KEY,
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: REPO_REMOTE_URL,
                },
                displayName: "club",
              },
        ),
    } as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]);

    const activeThreads = Array.from({ length: options.localActiveTasks ?? 3 }, (_, idx) => ({
      ...makeCallerShell(),
      id: ThreadId.make(`active-${idx}`),
    }));
    const receipts: unknown[] = [];
    const threadMgmtLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
      dispatch: (command: unknown) => Effect.sync(() => receipts.push(command)),
      getShellSnapshot: () => Effect.succeed({ threads: activeThreads, archivedThreads: [] }),
      getThreadShell: () =>
        Effect.succeed({ ...makeCallerShell(), worktreePath: "/tmp/original-tree" }),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

    const threadLaunchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: (launchInput: ThreadLaunchService.ThreadLaunchInput) =>
        Ref.update(localLaunchesRef, (list) => [...list, launchInput]).pipe(
          Effect.as({
            projection: {
              thread: { id: launchInput.threadId, title: launchInput.title },
              runs: [],
            },
          }),
        ),
    } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

    const providerRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed([
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
        },
      ]),
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]);

    const memoriesLayer = Layer.succeed(ClubMemories.ClubMemories, {
      ownerScope: () => "owner-1",
      read: (scope: string) =>
        Effect.succeed({
          content: scope === "agent" ? "坚持第一性原理。" : "偏好简洁中文。",
          version: "v1",
        }),
    } as unknown as ClubMemories.ClubMemories["Service"]);

    const layer = ClubLoadBalancer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          serverEnvLayer,
          settingsLayer,
          peerLinksLayer,
          peerMcpLayer,
          hostResourcesLayer,
          projectLayer,
          repoResolverLayer,
          threadMgmtLayer,
          threadLaunchLayer,
          providerRegistryLayer,
          memoriesLayer,
        ),
      ),
    );

    return { layer, receipts, settingsRef, peerCallsRef, localLaunchesRef };
  });
}

describe("ClubLoadBalancer", () => {
  it.effect("keeps tasks local silently when local host is idle (Situation 1)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        localCpu: 0.12,
        localAvailGb: 13,
        localActiveTasks: 0,
        remoteCpu: 0.1,
        remoteAvailGb: 14,
        remoteHasProject: true,
      });
      const result = yield* Effect.gen(function* () {
        const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
        return yield* lb.evaluateAndDispatchDmTask({
          caller: makeCallerShell(),
          callerAgentId: "agent-boss",
          callerProjectId: LOCAL_PROJECT_ID,
          callerModelSelection: MODEL_SELECTION,
          title: "本地轻量任务",
          prompt: "检查状态",
          start: true,
          requestId: "req-1",
        });
      }).pipe(Effect.provide(harness.layer));

      expect(result).toEqual({ kind: "local" });
      const calls = yield* Ref.get(harness.peerCallsRef);
      expect(calls.some((call) => call.tool === "t3_thread_launch")).toBe(false);
    }),
  );

  it.effect(
    "silently offloads to remote when local is busy and remote has matching repo, injecting Agent/Owner memories (Situation 2)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          localCpu: 0.88,
          localAvailGb: 2,
          localActiveTasks: 3,
          remoteCpu: 0.08,
          remoteAvailGb: 14,
          remoteHasProject: true,
        });
        const result = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.evaluateAndDispatchDmTask({
            caller: makeCallerShell(),
            callerAgentId: "agent-boss",
            callerProjectId: LOCAL_PROJECT_ID,
            callerModelSelection: MODEL_SELECTION,
            ownerScopeId: "owner-1",
            title: "跑全量构建",
            prompt: "执行构建并汇报结果",
            start: true,
            requestId: "req-2",
          });
        }).pipe(Effect.provide(harness.layer));

        expect(result.kind).toBe("remote_launched");
        if (result.kind === "remote_launched") {
          expect(result.environmentId).toBe(REMOTE_ENV_ID);
          expect(result.environmentLabel).toBe("VPS-Build");
          expect(harness.receipts).toMatchObject([
            {
              type: "thread.created.record",
              externalTask: { kind: "remote", environmentId: REMOTE_ENV_ID, taskNumber: 42 },
              targetThreadId: "thread-remote-1",
            },
          ]);
          expect(result.thread.taskNumber).toBe(42);
          expect(result.thread.link).toBe(`<t3-thread://v2/${REMOTE_ENV_ID}/thread-remote-1>`);
          expect(result.notice).toContain("VPS-Build");
        }
        const calls = yield* Ref.get(harness.peerCallsRef);
        const launchCall = calls.find((call) => call.tool === "t3_thread_launch");
        expect(launchCall).toBeDefined();
        expect(String(launchCall?.args.message)).toContain("你是架构师与规划负责人。");
        expect(String(launchCall?.args.message)).toContain("坚持第一性原理。");
        expect(String(launchCall?.args.message)).toContain("偏好简洁中文。");
        expect(String(launchCall?.args.message)).toContain("执行构建并汇报结果");
        expect(launchCall?.args.club).toEqual({
          kind: "task",
          agentId: "agent-boss",
          sourceThreadId: CALLER_THREAD_ID,
        });
      }),
  );

  it.effect(
    "returns clone confirmation card payload when local is busy and remote lacks the repo (Situation 3), then clones with preflight + creates project + launches",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          localCpu: 0.85,
          localAvailGb: 2,
          localActiveTasks: 3,
          remoteHasProject: false,
        });
        const decision = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.evaluateAndDispatchDmTask({
            caller: makeCallerShell(),
            callerAgentId: "agent-boss",
            callerProjectId: LOCAL_PROJECT_ID,
            callerModelSelection: MODEL_SELECTION,
            ownerScopeId: "owner-1",
            title: "修复负载均衡",
            prompt: "落地多机调度",
            start: true,
            requestId: "req-3",
          });
        }).pipe(Effect.provide(harness.layer));

        expect(decision.kind).toBe("needs_clone_confirm");
        if (decision.kind !== "needs_clone_confirm") return;
        expect(decision.detail).toContain("MacBook Pro");
        expect(decision.detail).toContain("VPS-Build");
        expect(decision.payload.destinationPath).toBe("/home/dev/workspaces/club");

        const execResult = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.executeCloneAndRunRemote(decision.payload);
        }).pipe(Effect.provide(harness.layer));

        expect(execResult.ok).toBe(true);
        const calls = yield* Ref.get(harness.peerCallsRef);
        const cloneCall = calls.find((call) => call.tool === "t3_project_clone");
        expect(cloneCall?.args).toEqual({
          remoteUrl: REPO_REMOTE_URL,
          destinationPath: "/home/dev/workspaces/club",
          preflight: true,
        });
        expect(calls.some((call) => call.tool === "t3_project_create")).toBe(true);
        expect(calls.some((call) => call.tool === "t3_thread_launch")).toBe(true);
      }),
  );

  it.effect(
    "reports clear failure on Git preflight error without creating project, and supports fallback to local + project local lock & unlock",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          localCpu: 0.9,
          localAvailGb: 1.5,
          localActiveTasks: 4,
          remoteHasProject: false,
          remoteCloneFails: "Permission denied (publickey).",
        });
        const decision = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.evaluateAndDispatchDmTask({
            caller: makeCallerShell(),
            callerAgentId: "agent-boss",
            callerProjectId: LOCAL_PROJECT_ID,
            callerModelSelection: MODEL_SELECTION,
            title: "测试权限回退",
            prompt: "执行测试",
            start: true,
            requestId: "req-4",
          });
        }).pipe(Effect.provide(harness.layer));

        expect(decision.kind).toBe("needs_clone_confirm");
        if (decision.kind !== "needs_clone_confirm") return;

        // 1. Clone fails on preflight -> clear error, no project created or remote launch.
        const cloneFailure = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.executeCloneAndRunRemote(decision.payload);
        }).pipe(Effect.provide(harness.layer));
        expect(cloneFailure.ok).toBe(false);
        expect(cloneFailure.failure).toContain("Permission denied (publickey).");
        const callsAfterFailure = yield* Ref.get(harness.peerCallsRef);
        expect(callsAfterFailure.some((call) => call.tool === "t3_project_create")).toBe(false);

        // 2. User locks project to local -> persists lock & launches locally.
        const lockResult = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.executeLockProjectLocal(decision.payload);
        }).pipe(Effect.provide(harness.layer));
        expect(lockResult.ok).toBe(true);
        const launches = yield* Ref.get(harness.localLaunchesRef);
        expect(launches).toHaveLength(1);
        expect(launches[0]?.club).toEqual({
          kind: "task",
          agentId: "agent-boss",
          sourceThreadId: CALLER_THREAD_ID,
        });
        expect(launches[0]?.workspaceStrategy).toEqual({
          type: "existing_worktree",
          worktreePath: "/tmp/original-tree",
        });
        const target = ProjectId.make("zoom-project");
        yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          yield* lb.executeRunLocal({ ...decision.payload, callerProjectId: target });
        }).pipe(Effect.provide(harness.layer));
        expect((yield* Ref.get(harness.localLaunchesRef)).at(-1)).toMatchObject({
          projectId: target,
          workspaceStrategy: { type: "root" },
        });
        const lockedSettings = yield* Ref.get(harness.settingsRef);
        expect(lockedSettings.loadBalancingLocalOnlyProjects[REPO_CANONICAL_KEY]).toBe(true);

        // 3. Subsequent automatic task stays local because project is locked.
        const lockedDecision = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.evaluateAndDispatchDmTask({
            caller: makeCallerShell(),
            callerAgentId: "agent-boss",
            callerProjectId: LOCAL_PROJECT_ID,
            callerModelSelection: MODEL_SELECTION,
            title: "二次调度",
            prompt: "检查是否留本机",
            start: true,
            requestId: "req-5",
          });
        }).pipe(Effect.provide(harness.layer));
        expect(lockedDecision).toEqual({ kind: "local" });

        // 4. Unlocking project restores remote scheduling.
        yield* Ref.update(harness.settingsRef, (current) =>
          applyServerSettingsPatch(current, {
            loadBalancingLocalOnlyProjects: { [REPO_CANONICAL_KEY]: null },
          }),
        );
        const unlockedSettings = yield* Ref.get(harness.settingsRef);
        expect(unlockedSettings.loadBalancingLocalOnlyProjects[REPO_CANONICAL_KEY]).toBeUndefined();

        const unlockedDecision = yield* Effect.gen(function* () {
          const lb = yield* ClubLoadBalancer.ClubLoadBalancer;
          return yield* lb.evaluateAndDispatchDmTask({
            caller: makeCallerShell(),
            callerAgentId: "agent-boss",
            callerProjectId: LOCAL_PROJECT_ID,
            callerModelSelection: MODEL_SELECTION,
            title: "解除锁定后再调度",
            prompt: "应再次询问远程克隆",
            start: true,
            requestId: "req-6",
          });
        }).pipe(Effect.provide(harness.layer));
        expect(unlockedDecision.kind).toBe("needs_clone_confirm");
      }),
  );
});
