import {
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type ThreadWorkflowRunWatch,
} from "@t3tools/contracts";
import {
  WorkflowRunReadError,
  type ReadWorkflowRunInput,
  type WorkflowRunSnapshot,
} from "@t3tools/source-control-core/server/driver";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import * as WorkflowRunWatchService from "./WorkflowRunWatchService.ts";
import { parseGitHubWorkflowRunUrl, type WorkflowRunTarget } from "./workflowRunTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(9));

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/axe-wu/club",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:axe-wu/club.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "axe-wu/club",
    owner: "axe-wu",
    name: "club",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(
  overrides: Partial<PullRequestTestThread> & {
    readonly relationshipToParent?: "subagent" | null;
    readonly workflowRuns?: ReadonlyArray<ThreadWorkflowRunWatch>;
    readonly delegatedFrom?: NonNullable<ReturnType<typeof v2PullRequestThread>["delegatedFrom"]>;
  } = {},
) {
  const { relationshipToParent, workflowRuns, delegatedFrom, ...rest } = overrides;
  const base = v2PullRequestThread({
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Release thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
    ...rest,
  });
  return {
    ...base,
    ...(relationshipToParent !== undefined
      ? { lineage: { ...base.lineage, relationshipToParent } }
      : {}),
    ...(workflowRuns !== undefined ? { workflowRuns } : {}),
    ...(delegatedFrom !== undefined ? { delegatedFrom } : {}),
  };
}

function makeSnapshot(overrides: Partial<WorkflowRunSnapshot> = {}): WorkflowRunSnapshot {
  return {
    host: "github.com",
    repository: "axe-wu/club",
    runId: 12345678901,
    url: "https://github.com/axe-wu/club/actions/runs/12345678901",
    workflowName: "Club Release",
    displayTitle: "Club Release 0.2.64",
    headBranch: "main",
    headSha: "abc123def",
    runNumber: 64,
    status: "in_progress",
    conclusion: null,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:01:00.000Z",
    etag: 'W/"etag-1"',
    notModified: false,
    ...overrides,
  };
}

const makeHarness = Effect.fn("makeWorkflowRunWatchHarness")(function* (
  options: {
    readonly thread?: ReturnType<typeof makeThread> | null;
    readonly project?: OrchestrationProjectShell | null;
    readonly readRun?: (
      input: ReadWorkflowRunInput,
    ) => Effect.Effect<WorkflowRunSnapshot, WorkflowRunReadError>;
    readonly configuredGheHost?: string;
  } = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  let currentThread = options.thread === undefined ? makeThread() : options.thread;
  const project = options.project === undefined ? makeProject() : options.project;

  const settingsLayer = ServerSettings.layerTest(
    options.configuredGheHost
      ? {
          sourceControlHosts: {
            github: {
              hosts: { [options.configuredGheHost]: { enabled: true } },
            },
          },
        }
      : {},
  );

  const dependencies = Layer.mergeAll(
    settingsLayer,
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeed(Option.fromNullishOr(project)),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.sync(() => (currentThread && id === currentThread.id ? currentThread : null)),
      dispatch: (command) =>
        Ref.update(commands, (recorded) => [...recorded, command]).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (currentThread && command.type === "thread.workflow-run.watch") {
                const existing = currentThread.workflowRuns ?? [];
                currentThread = {
                  ...currentThread,
                  workflowRuns: existing.filter(
                    (w) =>
                      !(
                        w.host === command.host &&
                        w.repository === command.repository &&
                        w.runId === command.runId
                      ),
                  ),
                };
              } else if (currentThread && command.type === "thread.workflow-run-watch.arm") {
                const existing = currentThread.workflowRuns ?? [];
                const current = existing.find(
                  (w) =>
                    w.host === command.host &&
                    w.repository === command.repository &&
                    w.runId === command.runId,
                );
                if ((current?.startedAt ?? null) === command.expectedStartedAt) {
                  const nextWatch =
                    current === undefined
                      ? command.watch
                      : {
                          ...current,
                          ...(command.watch.label === undefined
                            ? {}
                            : { label: command.watch.label }),
                        };
                  currentThread = {
                    ...currentThread,
                    workflowRuns: [
                      ...existing.filter(
                        (w) =>
                          !(
                            w.host === command.host &&
                            w.repository === command.repository &&
                            w.runId === command.runId
                          ),
                      ),
                      nextWatch,
                    ],
                  };
                }
              } else if (currentThread && command.type === "thread.workflow-run-watch.sync") {
                const existing = currentThread.workflowRuns ?? [];
                const current = existing.find(
                  (w) =>
                    w.host === command.host &&
                    w.repository === command.repository &&
                    w.runId === command.runId,
                );
                if (current !== undefined && current.startedAt === command.startedAt) {
                  currentThread = {
                    ...currentThread,
                    workflowRuns:
                      command.watch === null
                        ? existing.filter(
                            (w) =>
                              !(
                                w.host === command.host &&
                                w.repository === command.repository &&
                                w.runId === command.runId
                              ),
                          )
                        : existing.map((w) =>
                            w.host === command.host &&
                            w.repository === command.repository &&
                            w.runId === command.runId
                              ? command.watch!
                              : w,
                          ),
                  };
                }
              }
            }),
          ),
          Effect.as({ sequence: 1, storedEvents: [] }),
        ),
    }),
    Layer.mock(SourceControlDrivers)({
      kinds: [],
      loaded: () => [],
      get: (kind) =>
        Effect.succeed(
          kind === "github"
            ? ({
                readWorkflowRun: options.readRun ?? (() => Effect.succeed(makeSnapshot())),
              } as never)
            : null,
        ),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );

  const service = yield* WorkflowRunWatchService.WorkflowRunWatchService.pipe(
    Effect.provide(WorkflowRunWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    watch: (target: WorkflowRunTarget, label?: string) =>
      service.watch({ threadId: THREAD_ID, target, label }),
    unwatch: (target: WorkflowRunTarget) => service.unwatch({ threadId: THREAD_ID, target }),
  };
});

describe("WorkflowRunWatchService", () => {
  it("parses valid GitHub Actions run URLs including job and attempt paths, rejecting invalid/non-https URLs", () => {
    expect(
      parseGitHubWorkflowRunUrl(
        "https://github.com/sample-org/Example-Club/actions/runs/12345678901/job/999",
      ),
    ).toEqual({
      host: "github.com",
      repository: "axe-wu/club",
      runId: 12345678901,
      url: "https://github.com/axe-wu/club/actions/runs/12345678901",
    });
    expect(parseGitHubWorkflowRunUrl("https://github.com/o/r/actions/runs/42/attempts/2")).toEqual({
      host: "github.com",
      repository: "o/r",
      runId: 42,
      url: "https://github.com/o/r/actions/runs/42",
    });
    expect(parseGitHubWorkflowRunUrl("http://github.com/o/r/actions/runs/42")).toBeNull();
    expect(parseGitHubWorkflowRunUrl("https://github.com/o/r/pull/42")).toBeNull();
    expect(parseGitHubWorkflowRunUrl("https://github.com/../r/actions/runs/42")).toBeNull();
    expect(
      parseGitHubWorkflowRunUrl("https://user:pass@github.com/o/r/actions/runs/42"),
    ).toBeNull();
  });

  it.effect(
    "arms a watch for an in-progress run from URL or runId inheriting the project repo",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.watch({ runId: 12345678901 }, "Club Release 0.2.64");

        expect(result.watching).toBe(true);
        expect(result.alreadyCompleted).toBe(false);
        expect(result.repository).toBe("axe-wu/club");
        expect(result.label).toBe("Club Release 0.2.64");

        const dispatched = yield* Ref.get(harness.commands);
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]?.type).toBe("thread.workflow-run-watch.arm");
      }),
  );

  it.effect("returns immediately without arming when the workflow run is already completed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        readRun: () =>
          Effect.succeed(
            makeSnapshot({
              status: "completed",
              conclusion: "failure",
              failedJobs: [
                {
                  name: "build-macos",
                  conclusion: "failure",
                  failedSteps: ["Sign DMG"],
                  htmlUrl: "https://github.com/axe-wu/club/actions/runs/12345678901/job/1",
                },
              ],
            }),
          ),
      });
      const result = yield* harness.watch({
        url: "https://github.com/axe-wu/club/actions/runs/12345678901",
      });

      expect(result.watching).toBe(false);
      expect(result.alreadyCompleted).toBe(true);
      expect(result.conclusion).toBe("failure");
      expect(result.failedJobs?.[0]?.name).toBe("build-macos");
      expect(yield* Ref.get(harness.commands)).toHaveLength(0);
    }),
  );

  it.effect("rejects subagents, delegated children, untrusted hosts, and unreadable runs", () =>
    Effect.gen(function* () {
      const subagentHarness = yield* makeHarness({
        thread: makeThread({ relationshipToParent: "subagent" }),
      });
      const subagentExit = yield* Effect.exit(
        subagentHarness.watch({
          url: "https://github.com/axe-wu/club/actions/runs/12345678901",
        }),
      );
      expect(Exit.isFailure(subagentExit)).toBe(true);

      const delegatedHarness = yield* makeHarness({
        thread: makeThread({
          delegatedFrom: {
            environmentId: "env-remote" as never,
            threadId: ThreadId.make("parent-1"),
            title: "Parent thread",
          },
        }),
      });
      const delegatedExit = yield* Effect.exit(
        delegatedHarness.watch({
          url: "https://github.com/axe-wu/club/actions/runs/12345678901",
        }),
      );
      expect(Exit.isFailure(delegatedExit)).toBe(true);

      const untrustedHarness = yield* makeHarness();
      const untrustedExit = yield* Effect.exit(
        untrustedHarness.watch({
          url: "https://evil.example.com/o/r/actions/runs/42",
        }),
      );
      expect(Exit.isFailure(untrustedExit)).toBe(true);

      const trustedGheHarness = yield* makeHarness({
        configuredGheHost: "ghe.internal.example",
        readRun: (input) =>
          Effect.succeed(
            makeSnapshot({
              host: input.host,
              repository: input.repository,
              runId: input.runId,
              url: `https://${input.host}/${input.repository}/actions/runs/${input.runId}`,
            }),
          ),
      });
      const gheResult = yield* trustedGheHarness.watch({
        url: "https://ghe.internal.example/org/app/actions/runs/99",
      });
      expect(gheResult.watching).toBe(true);

      const forbiddenHarness = yield* makeHarness({
        readRun: (input) =>
          Effect.fail(
            new WorkflowRunReadError({
              ...input,
              reason: "not-found",
              detail: "Not found",
            }),
          ),
      });
      const forbiddenExit = yield* Effect.exit(
        forbiddenHarness.watch({
          url: "https://github.com/private-org/secret-repo/actions/runs/404",
        }),
      );
      expect(Exit.isFailure(forbiddenExit)).toBe(true);
    }),
  );

  it.effect("unwatches without contacting GitHub", () =>
    Effect.gen(function* () {
      let readCalls = 0;
      const harness = yield* makeHarness({
        thread: makeThread({
          workflowRuns: [
            {
              host: "github.com",
              repository: "axe-wu/club",
              runId: 77,
              url: "https://github.com/axe-wu/club/actions/runs/77",
              startedAt: "2026-08-20T00:00:00.000Z",
              status: "in_progress",
            },
          ],
        }),
        readRun: () => {
          readCalls += 1;
          return Effect.succeed(makeSnapshot());
        },
      });
      const result = yield* harness.unwatch({ repository: "axe-wu/club", runId: 77 });
      expect(result.watching).toBe(false);
      expect(result.wasWatching).toBe(true);
      expect(readCalls).toBe(0);
    }),
  );

  it.effect(
    "omits stale pre-read label on unlabeled re-watch so concurrent label updates are preserved",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread({
            workflowRuns: [
              {
                host: "github.com",
                repository: "axe-wu/club",
                runId: 12345678901,
                url: "https://github.com/axe-wu/club/actions/runs/12345678901",
                startedAt: "2026-08-20T00:00:00.000Z",
                label: "Old Label",
                status: "queued",
              },
            ],
          }),
        });
        const result = yield* harness.watch({ runId: 12345678901 });
        const dispatched = yield* Ref.get(harness.commands);
        expect(dispatched).toHaveLength(1);
        const arm = dispatched[0];
        expect(arm?.type).toBe("thread.workflow-run-watch.arm");
        if (arm?.type === "thread.workflow-run-watch.arm") {
          expect(arm.watch.label).toBeUndefined();
        }
        expect(result.label).toBe("Old Label");
      }),
  );
});
