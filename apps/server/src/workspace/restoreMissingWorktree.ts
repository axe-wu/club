import {
  ThreadId,
  TurnItemId,
  type GitCommandError,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderThreadId,
  type RunAttemptId,
  type RunId,
  type TerminalCwdNotFoundError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import { TerminalCwdRecovery } from "../terminal/Manager.ts";

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const LEFTOVER_WORKTREE_ENTRIES = new Set(["node_modules", ".next"]);

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

export const makeRestoreMissingWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const serverConfig = yield* ServerConfig.ServerConfig;

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("restoreMissingWorktree.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", {
        threadId: thread.id,
        folder,
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  // Only folders holding nothing but leftovers are cleared, never user files.
  const isLeftoverFolder = (worktreePath: string) =>
    fileSystem.exists(path.join(worktreePath, ".git")).pipe(
      Effect.flatMap((hasGit) =>
        hasGit
          ? Effect.succeed(false)
          : fileSystem.readDirectory(worktreePath).pipe(
              Effect.flatMap((entries) =>
                Effect.forEach(entries, (entry) =>
                  LEFTOVER_WORKTREE_ENTRIES.has(entry)
                    ? fileSystem
                        .stat(path.join(worktreePath, entry))
                        .pipe(Effect.map((info) => info.type === "Directory"))
                    : Effect.succeed(false),
                ),
              ),
              Effect.map((leftovers) => leftovers.every(Boolean)),
            ),
      ),
      Effect.orElseSucceed(() => false),
    );

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      return { refName, baseRefName: refName };
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const recreateMissingWorktree = Effect.fn("restoreMissingWorktree.recreate")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly branch: string;
  }) {
    const { cwd, worktreePath, branch } = input;
    yield* gitWorkflow.pruneWorktrees({ cwd });
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree({ cwd, refName: branch, path: worktreePath });
      return "restoredFromBranch" as const;
    }
    const remotes = yield* gitWorkflow.listRemoteNames(cwd);
    const remoteNames = remotes.includes("origin")
      ? ["origin", ...remotes.filter((name) => name !== "origin")]
      : remotes;
    const trackingRef = (name: string) => `refs/remotes/${name}/${branch}`;
    const tracked = yield* Effect.findFirst(remoteNames, (name) =>
      gitWorkflow
        .hasCommit({ cwd, refName: trackingRef(name) })
        .pipe(Effect.orElseSucceed(() => false)),
    );
    let restoredRemote = Option.getOrUndefined(tracked);
    let fetchError: GitCommandError | undefined;
    if (restoredRemote === undefined) {
      for (const name of remoteNames) {
        const fetched = yield* gitWorkflow
          .fetchWorktreeBaseCommit({
            cwd,
            refName: branch,
            remote: { remoteName: name, branchName: branch },
          })
          .pipe(Effect.result);
        if (Result.isFailure(fetched)) {
          fetchError ??= fetched.failure;
          yield* Effect.logWarning("无法查询工作目录的远端分支", { remoteName: name, branch });
        } else if (fetched.success !== null) {
          restoredRemote = name;
          break;
        }
      }
    }
    if (restoredRemote !== undefined) {
      yield* gitWorkflow.createWorktree({
        cwd,
        refName: trackingRef(restoredRemote),
        newRefName: branch,
        path: worktreePath,
      });
      return "restoredFromBranch" as const;
    }
    if (fetchError !== undefined) return yield* fetchError;
    const base = yield* resolveRecreateBase(cwd, remoteNames[0] ?? null);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitWorkflow.createWorktree({
      cwd,
      refName: base.refName,
      newRefName: branch,
      ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
      path: worktreePath,
    });
    return "recreatedFromBase" as const;
  });

  return Effect.fn("restoreMissingWorktree")(function* (thread: WorktreeThread) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null) return "notNeeded" as const;
    if (branch === null) {
      yield* recreateScratchFolder(thread, worktreePath);
      return "notNeeded" as const;
    }
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    const leftover = exists && (yield* isLeftoverFolder(worktreePath));
    if (exists && !leftover) return "notNeeded" as const;
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      project === undefined ||
      !(yield* isManagedWorktreePath(worktreePath, project.workspaceRoot))
    )
      return "notNeeded" as const;
    yield* Effect.logWarning("recreating missing worktree", {
      threadId: thread.id,
      worktreePath,
      branch,
    });
    // `git worktree add` refuses a non-empty target but accepts an empty one. Keep the folder
    // itself: Windows cannot remove a folder that is still a terminal's or provider's cwd.
    const clearLeftovers = Effect.suspend(() => fileSystem.readDirectory(worktreePath)).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries,
          (entry) => fileSystem.remove(path.join(worktreePath, entry), { recursive: true }),
          { discard: true },
        ),
      ),
    );
    return yield* (leftover ? clearLeftovers : Effect.void).pipe(
      Effect.andThen(recreateMissingWorktree({ cwd: project.workspaceRoot, worktreePath, branch })),
      Effect.mapError((cause) =>
        cause._tag === "WorktreeRecreateNoBaseError"
          ? cause
          : new WorktreeRecreateError({ worktreePath, branch, cause }),
      ),
    );
  });
});

interface WorktreeRecreationRun {
  readonly runId: RunId;
  readonly activeAttemptId: RunAttemptId;
  readonly nodeId: NodeId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
}

export const makeRecordWorktreeRecreation = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  return Effect.fn("restoreMissingWorktree.recordRecreation")(
    function* (threadId: ThreadId, run?: WorktreeRecreationRun) {
      const now = yield* DateTime.now;
      const message = "原代码分支已不存在，已基于最新代码继续";
      const signal = "worktree-recreated-from-base";
      const id = yield* ids.allocate.event({ threadId });
      const event: OrchestrationV2DomainEvent = {
        id,
        type: "turn-item.updated",
        threadId,
        ...(run === undefined
          ? {}
          : { runId: run.runId, nodeId: run.nodeId, providerInstanceId: run.providerInstanceId }),
        occurredAt: now,
        payload: {
          id:
            run === undefined
              ? TurnItemId.make(`turn-item:${id}:signal:${signal}`)
              : ids.derive.runSignalTurnItem({ runId: run.runId, signal }),
          type: "system_notice",
          threadId,
          runId: run?.runId ?? null,
          nodeId: run?.nodeId ?? null,
          providerThreadId: run?.providerThreadId ?? null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // EventSink 统一分配时间线位置。
          ordinal: 0,
          title: message,
          message,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      };
      if (run === undefined) {
        yield* eventSink.write({ events: [event] });
      } else {
        yield* eventSink.writeIfRunCurrent({
          threadId,
          runId: run.runId,
          activeAttemptId: run.activeAttemptId,
          expectedStatus: "starting",
          events: [event],
        });
      }
    },
    Effect.catch((cause) => Effect.logWarning("failed to record worktree recreation", { cause })),
  );
});

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (
      thread: WorktreeThread,
    ) => Effect.Effect<void, WorktreeRecreateError | WorktreeRecreateNoBaseError>;
  }
>()("t3/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const restore = yield* makeRestoreMissingWorktree;
    const sink = yield* Effect.serviceOption(EventSink.EventSinkV2);
    const recordRecreation = Option.isSome(sink)
      ? yield* makeRecordWorktreeRecreation.pipe(
          Effect.provideService(EventSink.EventSinkV2, sink.value),
          Effect.provide(IdAllocator.layer),
        )
      : undefined;
    return {
      restore: Effect.fn("ThreadWorktreeRestore.restore")(function* (thread: WorktreeThread) {
        if (thread.worktreePath === null) return;
        yield* withWorkspaceLease(
          path.resolve(thread.worktreePath),
          restore(thread).pipe(
            Effect.flatMap((result) =>
              result === "recreatedFromBase" && recordRecreation !== undefined
                ? recordRecreation(thread.id)
                : Effect.void,
            ),
          ),
        );
      }),
    };
  }),
);

// Worktree setup uses terminals, so recovery must stay outside TerminalManager.
export const makePrepareTerminalLaunch = Effect.fn(
  "restoreMissingWorktree.makePrepareTerminalLaunch",
)(function* <LookupError>(
  getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
) {
  const path = yield* Path.Path;
  const restoreMissingWorktree = yield* makeRestoreMissingWorktree;
  const recordRecreation = yield* makeRecordWorktreeRecreation.pipe(
    Effect.provide(IdAllocator.layer),
  );
  return Effect.fn("restoreMissingWorktree.prepareTerminalLaunch")(function* <
    Input extends {
      readonly threadId: string;
      readonly cwd?: string | undefined;
      readonly worktreePath?: string | null | undefined;
    },
  >(input: Input) {
    const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreePath = thread?.worktreePath ?? null;
    if (
      thread === null ||
      worktreePath === null ||
      !isWithinRoot(path, path.resolve(input.cwd ?? worktreePath), worktreePath)
    ) {
      return { input, recover: TerminalCwdRecovery.defaultValue() };
    }
    const recover = (error: TerminalCwdNotFoundError) =>
      restoreMissingWorktree(thread).pipe(
        Effect.flatMap((result) =>
          result === "recreatedFromBase" ? recordRecreation(thread.id) : Effect.void,
        ),
        Effect.catch((cause) =>
          Effect.logWarning("failed to recreate missing worktree", {
            threadId: thread.id,
            worktreePath,
            cause,
          }).pipe(Effect.andThen(Effect.fail(error))),
        ),
      );
    // The lease must cover the worktree root, even when the terminal opens in a subdirectory.
    return { input: { ...input, worktreePath }, recover };
  });
});
