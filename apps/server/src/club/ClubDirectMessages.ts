import {
  type ClubAgent,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Settings from "../serverSettings.ts";
import { matchesClubDirectMessage } from "./ClubAgentMessage.ts";

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "暂时无法打开这条 Agent 私聊。",
  });

export const findClubDirectMessage = Effect.fn("ClubDirectMessages.find")(function* (
  agentId: string,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const canonical = yield* threads.getThreadShell(ThreadId.make(agentId));
  if (canonical && matchesClubDirectMessage(canonical, agentId)) {
    return { canonical, existing: canonical };
  }

  const snapshot = yield* threads.getShellSnapshot();
  const existing =
    snapshot.threads.find((thread) => matchesClubDirectMessage(thread, agentId)) ??
    snapshot.archivedThreads.find((thread) => matchesClubDirectMessage(thread, agentId));
  return { canonical, existing };
});

const findActiveClubDirectMessages = Effect.fn("ClubDirectMessages.findActive")(function* (
  agentId: string,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const seen = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const canonical = yield* threads.getThreadShell(ThreadId.make(agentId));
  if (canonical && canonical.archivedAt === null && matchesClubDirectMessage(canonical, agentId)) {
    seen.set(canonical.id, canonical);
  }
  const snapshot = yield* threads.getShellSnapshot();
  for (const thread of snapshot.threads) {
    if (
      thread.archivedAt === null &&
      matchesClubDirectMessage(thread, agentId) &&
      !seen.has(thread.id)
    ) {
      seen.set(thread.id, thread);
    }
  }
  return [...seen.values()];
});

type ResolvedAgentProject =
  | { readonly ok: true; readonly projectId: ProjectId }
  | {
      readonly ok: false;
      readonly reason: "setup_incomplete" | "unavailable" | "project_unavailable";
    };

export const resolveAgentTargetProject = Effect.fn("ClubDirectMessages.resolveTargetProject")(
  function* (
    agent: ClubAgent,
  ): Effect.fn.Return<ResolvedAgentProject, never, ProjectService.ProjectService> {
    if (!Settings.clubAgentHasWorkspace(agent)) {
      return { ok: false, reason: "setup_incomplete" } as const;
    }
    let projectId: ProjectId | null = agent.defaultProjectId;
    if (projectId === null) {
      const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
      if (Option.isNone(folders)) return { ok: false, reason: "unavailable" } as const;
      const ensured = yield* folders.value.ensureScratchProject.pipe(
        Effect.catchCause(() => Effect.undefined),
      );
      if (ensured === undefined) return { ok: false, reason: "unavailable" } as const;
      projectId = ensured.projectId;
    }
    const projects = yield* ProjectService.ProjectService;
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.catchCause(() => Effect.succeed("unavailable" as const)));
    if (project === "unavailable") return { ok: false, reason: "unavailable" } as const;
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return { ok: false, reason: "project_unavailable" } as const;
    }
    return { ok: true, projectId } as const;
  },
);

/**
 * 将指定自有 Agent 已存在的本地空闲活跃私聊同步到当前默认项目。
 * 正在执行或已归档的私聊会被安全跳过而不中断在途回合。
 */
export const syncClubDirectMessageProject = Effect.fn("ClubDirectMessages.syncProject")(function* (
  agentId: string,
) {
  const settings = yield* Settings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.catchCause(() => Effect.undefined));
  const agent =
    current !== undefined && Object.hasOwn(current.clubAgents, agentId)
      ? current.clubAgents[agentId]
      : undefined;
  if (!agent) return { synced: 0, skipped: 0 } as const;

  const resolved = yield* resolveAgentTargetProject(agent);
  if (!resolved.ok) return { synced: 0, skipped: 0 } as const;
  const targetProjectId = resolved.projectId;

  const dms = yield* findActiveClubDirectMessages(agentId).pipe(
    Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<OrchestrationV2ThreadShell>)),
  );
  const outdated = dms.filter((dm) => dm.projectId !== targetProjectId);
  if (outdated.length === 0) return { synced: 0, skipped: 0 } as const;

  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  let synced = 0;
  let skipped = 0;
  for (const dm of outdated) {
    const commandId = CommandId.make(`club-dm:sync-project:${yield* random.uuidV4()}`);
    const outcome = yield* threads
      .dispatch({
        type: "thread.club-dm.sync-project",
        commandId,
        threadId: dm.id,
        projectId: targetProjectId,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logDebug("Skipped syncing Club DM thread to updated default project", {
            agentId,
            threadId: dm.id,
            targetProjectId,
            cause: String(cause),
          }).pipe(Effect.as(false)),
        ),
      );
    if (outcome) synced += 1;
    else skipped += 1;
  }
  return { synced, skipped } as const;
});

/**
 * 将指定自有 Agent 已存在的本地活跃私聊标题同步到当前 Agent 名称。
 */
export const syncClubDirectMessageTitle = Effect.fn("ClubDirectMessages.syncTitle")(function* (
  agentId: string,
) {
  const settings = yield* Settings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.catchCause(() => Effect.undefined));
  const agent =
    current !== undefined && Object.hasOwn(current.clubAgents, agentId)
      ? current.clubAgents[agentId]
      : undefined;
  const targetTitle = agent?.name.trim();
  if (!targetTitle) return { synced: 0, skipped: 0 } as const;

  const dms = yield* findActiveClubDirectMessages(agentId).pipe(
    Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<OrchestrationV2ThreadShell>)),
  );
  const outdated = dms.filter((dm) => dm.title !== targetTitle);
  if (outdated.length === 0) return { synced: 0, skipped: 0 } as const;

  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  let synced = 0;
  let skipped = 0;
  for (const dm of outdated) {
    const commandId = CommandId.make(`club-dm:sync-title:${yield* random.uuidV4()}`);
    const outcome = yield* threads
      .dispatch({
        type: "thread.metadata.update",
        commandId,
        threadId: dm.id,
        title: targetTitle,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logDebug("Skipped syncing Club DM thread title to updated agent name", {
            agentId,
            threadId: dm.id,
            targetTitle,
            cause: String(cause),
          }).pipe(Effect.as(false)),
        ),
      );
    if (outcome) synced += 1;
    else skipped += 1;
  }
  return { synced, skipped } as const;
});

const result = (thread: OrchestrationV2ThreadShell, created: boolean, agentName?: string) => ({
  threadId: thread.id,
  title: agentName?.trim() || thread.title,
  created,
});

/** 由调用方校验当前用户有权打开指定 Agent，再复用或创建对应的 T3 私聊。 */
export const openClubDirectMessage = Effect.fn("ClubDirectMessages.open")(function* (
  agentId: string,
) {
  const settings = yield* Settings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
  const agent = Object.hasOwn(current.clubAgents, agentId)
    ? current.clubAgents[agentId]
    : undefined;
  if (!agent) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "本机找不到这位 Agent。",
    });
  }

  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadId = ThreadId.make(agentId);
  const { canonical, existing } = yield* findClubDirectMessage(agentId).pipe(
    Effect.mapError(unavailable),
  );
  if (existing) {
    let currentExisting = existing;
    if (currentExisting.archivedAt === null && Settings.clubAgentHasWorkspace(agent)) {
      let needsSync =
        agent.defaultProjectId !== null && currentExisting.projectId !== agent.defaultProjectId;
      if (agent.defaultProjectId === null) {
        const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
        const alreadyScratch =
          Option.isSome(folders) &&
          (yield* folders.value
            .isScratchProject(currentExisting.projectId)
            .pipe(Effect.catchCause(() => Effect.succeed(false))));
        needsSync = !alreadyScratch;
      }
      if (needsSync) {
        const { synced } = yield* syncClubDirectMessageProject(agentId);
        if (synced > 0) {
          const refreshed = yield* threads
            .getThreadShell(currentExisting.id)
            .pipe(Effect.catchCause(() => Effect.succeed(null)));
          if (refreshed && matchesClubDirectMessage(refreshed, agentId)) {
            currentExisting = refreshed;
          }
        }
      }
    }
    const targetTitle = agent.name.trim();
    if (
      currentExisting.archivedAt === null &&
      targetTitle &&
      currentExisting.title !== targetTitle
    ) {
      const { synced } = yield* syncClubDirectMessageTitle(agentId);
      if (synced > 0) {
        const refreshed = yield* threads
          .getThreadShell(currentExisting.id)
          .pipe(Effect.catchCause(() => Effect.succeed(null)));
        if (refreshed && matchesClubDirectMessage(refreshed, agentId)) {
          currentExisting = refreshed;
        }
      }
    }
    return result(currentExisting, false, agent.name);
  }
  if (canonical) return yield* unavailable();

  if (!agent.modelSelection) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "请先在桌面完成该 Agent 的设置。",
    });
  }
  const resolved = yield* resolveAgentTargetProject(agent);
  if (!resolved.ok) {
    if (resolved.reason === "setup_incomplete") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "请先在桌面完成该 Agent 的设置。",
      });
    }
    if (resolved.reason === "project_unavailable") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "这位 Agent 的项目不可用。",
      });
    }
    return yield* unavailable();
  }
  const projectId = resolved.projectId;

  const random = yield* SecureRandom.SecureRandom;
  const created = yield* threads
    .dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`club-dm:open:${yield* random.uuidV4()}`),
      threadId,
      projectId,
      title: agent.name,
      modelSelection: agent.modelSelection,
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      club: { kind: "dm", agentId },
    })
    .pipe(
      Effect.as(true),
      Effect.catchTags({ OrchestratorThreadAlreadyExistsError: () => Effect.succeed(false) }),
      Effect.mapError(unavailable),
    );
  const saved = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (!saved || !matchesClubDirectMessage(saved, agentId)) return yield* unavailable();
  return result(saved, created);
});

// Confirmation cards may reuse an existing DM even when setup services are unavailable.
export const makeCardDmOpener = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(Settings.ServerSettingsService);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(settings) || Option.isNone(projects)) return undefined;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  return (agentId: string) => {
    const open = openClubDirectMessage(agentId).pipe(
      Effect.provideService(Settings.ServerSettingsService, settings.value),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.provideService(ProjectService.ProjectService, projects.value),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    return Option.isSome(folders)
      ? open.pipe(Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders.value))
      : open;
  };
});
