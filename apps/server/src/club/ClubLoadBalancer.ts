import { recordExternalTask, ClubDmTaskDispatchScope, type RemoteTask } from "./ClubDmTaskScope.ts";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";
import {
  evaluateClubTaskLoadBalancing,
  formatClubLoadCloneConfirmDetail,
  type ClubLoadBalanceHostProbe,
} from "@t3tools/shared/loadBalancing";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClubMemories from "./ClubMemories.ts";

const REMOTE_PROBE_TIMEOUT = Duration.seconds(4);

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";

export interface ClubLoadBalanceClonePayload {
  readonly kind: "load_balance_clone_and_run";
  readonly callerAgentId: string;
  readonly callerThreadId: ThreadId;
  readonly callerThreadTitle: string;
  readonly callerProjectId: ProjectId;
  readonly callerRuntimeMode: RuntimeMode;
  readonly callerInteractionMode: ProviderInteractionMode;
  readonly ownerScopeId?: string;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetEnvironmentLabel: string;
  readonly remoteUrl: string;
  readonly repositoryKey: string;
  readonly projectTitle: string;
  readonly destinationPath: string;
  readonly taskTitle: string;
  readonly taskPrompt?: string;
  readonly start: boolean;
  readonly localModelSelection: ModelSelection;
  readonly remoteModelSelection: ModelSelection;
  readonly memoryPrelude?: string;
  readonly requestId: string;
}

export interface ClubLoadBalanceDmDispatchInput {
  readonly caller: OrchestrationV2ThreadShell;
  readonly callerAgentId: string;
  readonly callerProjectId: ProjectId;
  readonly callerModelSelection: ModelSelection;
  readonly callerDriverKind?: ProviderDriverKind;
  readonly ownerScopeId?: string;
  readonly title: string;
  readonly prompt?: string;
  readonly start: boolean;
  readonly targetMachine?: string;
  readonly localOnly?: boolean;
  readonly requestId: string;
}

export type ClubLoadBalanceDmDispatchResult =
  | { readonly kind: "local" }
  | {
      readonly kind: "remote_launched";
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly thread: RemoteTask;
      readonly notice: string;
    }
  | {
      readonly kind: "needs_clone_confirm";
      readonly title: string;
      readonly detail: string;
      readonly payload: ClubLoadBalanceClonePayload;
    };

export interface ClubLoadBalanceConfirmExecutionResult {
  readonly ok: boolean;
  readonly resultSummary?: string;
  readonly failure?: string;
}

export class ClubLoadBalancer extends Context.Service<
  ClubLoadBalancer,
  {
    readonly evaluateAndDispatchDmTask: (
      input: ClubLoadBalanceDmDispatchInput,
    ) => Effect.Effect<ClubLoadBalanceDmDispatchResult, OrchestratorMcpFailure>;
    readonly executeCloneAndRunRemote: (
      payload: ClubLoadBalanceClonePayload,
      sourceRunId?: RunId,
    ) => Effect.Effect<ClubLoadBalanceConfirmExecutionResult>;
    readonly executeRunLocal: (
      payload: ClubLoadBalanceClonePayload,
    ) => Effect.Effect<ClubLoadBalanceConfirmExecutionResult>;
    readonly executeLockProjectLocal: (
      payload: ClubLoadBalanceClonePayload,
    ) => Effect.Effect<ClubLoadBalanceConfirmExecutionResult>;
  }
>()("t3/club/ClubLoadBalancer") {}

function isActiveThreadShell(thread: OrchestrationV2ThreadShell): boolean {
  return (
    thread.deletedAt === null &&
    (thread.activeRunId !== null ||
      thread.status === "running" ||
      thread.status === "queued" ||
      thread.status === "starting")
  );
}

function repoFolderNameFromUrl(remoteUrl: string, fallbackTitle: string): string {
  const repoPath = cloneUrlRepositoryPath(remoteUrl);
  const lastSegment = repoPath?.split("/").at(-1)?.trim();
  if (lastSegment && lastSegment.length > 0) return lastSegment;
  const fallback = fallbackTitle
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return fallback.length > 0 ? fallback : "repository";
}

function joinRemoteClonePath(baseDir: string | null | undefined, folderName: string): string {
  const trimmed = baseDir?.trim() ?? "";
  const root = trimmed.length > 0 ? trimmed : "~/projects";
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/u, "")}${sep}${folderName}`;
}

function isPreferIdleTarget(targetMachine: string | undefined): boolean {
  if (!targetMachine) return false;
  const normalized = targetMachine.trim().toLowerCase();
  return (
    normalized === "auto" ||
    normalized === "idle" ||
    normalized === "remote" ||
    normalized === "空闲" ||
    normalized === "空闲机器"
  );
}

function composeRemotePrompt(
  memoryPrelude: string | undefined,
  taskPrompt: string | undefined,
): string | undefined {
  const parts = [memoryPrelude?.trim(), taskPrompt?.trim()].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  return parts.length > 0 ? parts.join("\n\n---\n\n") : undefined;
}

const make = Effect.gen(function* () {
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const peerMcp = yield* PeerMcpClient.PeerMcpClient;
  const hostResources = yield* HostResources.HostResources;
  const projects = yield* ProjectService.ProjectService;
  const repoResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const memoriesOption = yield* Effect.serviceOption(ClubMemories.ClubMemories);

  const buildMemoryPrelude = Effect.fn("ClubLoadBalancer.buildMemoryPrelude")(function* (
    agentId: string,
    agentDescription: string,
    ownerScopeId: string | undefined,
  ) {
    const sections: Array<string> = [];
    if (agentDescription.trim().length > 0) {
      sections.push(`Agent 的公开说明\n${agentDescription.trim()}`);
    }
    if (Option.isSome(memoriesOption)) {
      const memories = memoriesOption.value;
      const agentMemory = yield* memories
        .read("agent", agentId)
        .pipe(Effect.orElseSucceed(() => ({ content: "", version: "" })));
      if (agentMemory.content.trim().length > 0) {
        sections.push(`此 Agent 的长期记忆（仅供自己使用）\n${agentMemory.content.trim()}`);
      }
      const effectiveOwnerScope = ownerScopeId ?? memories.ownerScope() ?? undefined;
      if (effectiveOwnerScope) {
        const ownerMemory = yield* memories
          .read("owner", effectiveOwnerScope)
          .pipe(Effect.orElseSucceed(() => ({ content: "", version: "" })));
        if (ownerMemory.content.trim().length > 0) {
          sections.push(`Owner 的长期偏好\n${ownerMemory.content.trim()}`);
        }
      }
    }
    return sections.length > 0 ? sections.join("\n\n") : undefined;
  });

  const probeRemoteMachine = Effect.fn("ClubLoadBalancer.probeRemoteMachine")(function* (input: {
    readonly link: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly limits: PeerMcpClient.PeerCallLimits;
    readonly sender: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
    readonly weight: number;
    readonly repositoryKey: string | null;
    readonly desiredInstanceId: ModelSelection["instanceId"];
    readonly desiredDriverKind: ProviderDriverKind | undefined;
    readonly desiredModel: ModelSelection;
  }) {
    const { link, limits, sender } = input;
    const envRead = yield* peerMcp
      .call({
        environmentId: link.environmentId,
        tool: EnvironmentToolkit.tools.t3_environment_read.name,
        arguments: {},
        limits,
        sender,
        success: EnvironmentToolkit.tools.t3_environment_read.successSchema,
      })
      .pipe(Effect.timeoutOption(REMOTE_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none));

    if (Option.isNone(envRead)) return null;
    const envInfo = envRead.value;
    const receivedAt = DateTime.toEpochMillis(yield* DateTime.now);

    const [capabilitiesOption, projectListOption] = yield* Effect.all(
      [
        peerMcp
          .call({
            environmentId: link.environmentId,
            tool: "orchestrator_capabilities",
            arguments: {},
            limits,
            sender,
            success: OrchestratorMcpCapabilitiesResult,
          })
          .pipe(Effect.timeoutOption(REMOTE_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none)),
        input.repositoryKey === null
          ? Effect.succeedNone
          : peerMcp
              .call({
                environmentId: link.environmentId,
                tool: ProjectToolkit.tools.t3_project_list.name,
                arguments: { cursor: 0, limit: 100 },
                limits,
                sender,
                success: ProjectToolkit.tools.t3_project_list.successSchema,
              })
              .pipe(Effect.timeoutOption(REMOTE_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none)),
      ],
      { concurrency: 2 },
    );

    const providers = Option.isSome(capabilitiesOption) ? capabilitiesOption.value.providers : [];
    const exactInstance = providers.find(
      (provider) =>
        provider.providerInstanceId === input.desiredInstanceId && provider.canRunChildTask,
    );
    const sameDriverInstance =
      exactInstance ??
      (input.desiredDriverKind === undefined
        ? undefined
        : providers.find(
            (provider) =>
              provider.driverKind === input.desiredDriverKind && provider.canRunChildTask,
          ));
    const matchedProvider = exactInstance ?? sameDriverInstance;
    const matchedProject =
      input.repositoryKey !== null && Option.isSome(projectListOption)
        ? projectListOption.value.projects.find(
            (project) => project.repositoryIdentity?.canonicalKey === input.repositoryKey,
          )
        : undefined;

    const probe: ClubLoadBalanceHostProbe = {
      environmentId: link.environmentId,
      label: envInfo.label || link.label,
      resources: envInfo.hostResources ?? null,
      receivedAt,
      weight: input.weight,
      activeTaskCount: envInfo.activeTaskCount ?? 0,
      providerReady: matchedProvider !== undefined,
      hasProject: matchedProject !== undefined,
      projectId: matchedProject?.id ?? null,
      defaultCloneBaseDirectory: envInfo.defaultCloneBaseDirectory ?? null,
    };

    const remoteModelSelection: ModelSelection = matchedProvider
      ? {
          ...input.desiredModel,
          instanceId: matchedProvider.providerInstanceId,
        }
      : input.desiredModel;

    return { probe, remoteModelSelection };
  });

  const launchOnRemote = Effect.fn("ClubLoadBalancer.launchOnRemote")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly message?: string;
    readonly agentId: string;
    readonly sourceThreadId: ThreadId;
    readonly sourceThreadTitle: string;
    readonly sourceRunId: RunId | null | undefined;
    readonly requestId: string;
    readonly start: boolean;
  }) {
    const localDescriptor = yield* serverEnvironment.getDescriptor;
    const launched = yield* peerMcp.call({
      environmentId: input.environmentId,
      tool: ProjectToolkit.tools.t3_thread_launch.name,
      arguments: {
        projectId: input.projectId,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        ...(input.start && input.message ? { message: input.message } : {}),
        club: {
          kind: "task",
          agentId: input.agentId,
          sourceThreadId: input.sourceThreadId,
        },
        clientRequestId: input.requestId,
      },
      limits: {
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
      },
      sender: {
        environmentId: localDescriptor.environmentId,
        threadId: input.sourceThreadId,
        title: input.sourceThreadTitle,
      },
      success: ProjectToolkit.tools.t3_thread_launch.successSchema,
    });
    const thread = {
      threadId: launched.threadId,
      ...(launched.taskNumber === undefined ? {} : { taskNumber: launched.taskNumber }),
      link: formatThreadLink(
        {
          environmentId: input.environmentId,
          threadId: launched.threadId,
        },
        launched.taskNumber === undefined ? input.title : undefined,
      ),
      runId: launched.runId,
      status: launched.status ?? "idle",
      title: input.title,
      createdBy: "agent",
      creationSource: "mcp",
      providerInstanceId: launched.modelSelection.instanceId,
      model: launched.modelSelection.model,
    } satisfies RemoteTask;
    if (input.sourceRunId)
      yield* recordExternalTask(threadManagement, input.sourceThreadId, input.sourceRunId, {
        environmentId: input.environmentId,
        thread,
      });
    return thread;
  });

  const evaluateAndDispatchDmTask: ClubLoadBalancer["Service"]["evaluateAndDispatchDmTask"] =
    Effect.fn("ClubLoadBalancer.evaluateAndDispatchDmTask")(function* (input) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: "读取设置失败。" }),
        ),
      );
      const localDescriptor = yield* serverEnvironment.getDescriptor;
      const preferRemote = isPreferIdleTarget(input.targetMachine);
      const explicitTargetRaw =
        !preferRemote && input.targetMachine?.trim() ? input.targetMachine.trim() : undefined;

      // Fast path: automatic mode with load balancing off or explicit localOnly.
      if (!explicitTargetRaw && !preferRemote) {
        if (!settings.loadBalancingEnabled || input.localOnly === true) {
          return { kind: "local" as const };
        }
      }

      const linksEnabled = yield* peerLinks.enabled;
      const listedLinks = linksEnabled
        ? yield* peerLinks.list.pipe(Effect.orElseSucceed(() => []))
        : [];
      const reachableLinks = listedLinks.filter((link) => link.status === "reachable");

      // Resolve explicit machine target if named.
      let explicitTargetEnvironmentId: EnvironmentId | null = null;
      let explicitTargetName: string | null = explicitTargetRaw ?? null;
      if (explicitTargetRaw !== undefined) {
        const lower = explicitTargetRaw.toLowerCase();
        if (
          explicitTargetRaw === localDescriptor.environmentId ||
          localDescriptor.label.toLowerCase() === lower ||
          lower === "local" ||
          lower === "本机"
        ) {
          return { kind: "local" as const };
        }
        const matchedLink = listedLinks.find(
          (link) => link.environmentId === explicitTargetRaw || link.label.toLowerCase() === lower,
        );
        if (!matchedLink) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `找不到已关联的机器「${explicitTargetRaw}」，请先在设置 → 机器中关联该机器。`,
          });
        }
        if (matchedLink.status !== "reachable") {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `指定的机器「${matchedLink.label}」当前离线或连接已过期，无法调度任务。`,
          });
        }
        explicitTargetEnvironmentId = matchedLink.environmentId;
        explicitTargetName = matchedLink.label;
      } else {
        if (reachableLinks.length === 0) {
          if (preferRemote) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "当前没有在线的关联远程机器，请先在设置 → 机器中关联并启用远程机器。",
            });
          }
          return { kind: "local" as const };
        }
        const weights = settings.loadBalancingWeights;
        const hasWeightedRemote = reachableLinks.some(
          (link) => (weights[link.environmentId] ?? 50) > 0,
        );
        if (!preferRemote && !hasWeightedRemote) {
          return { kind: "local" as const };
        }
      }

      // Resolve local project and repository identity.
      const localProject = yield* projects.getById(input.callerProjectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const repoIdentity =
        localProject === undefined
          ? null
          : yield* repoResolver
              .resolve(localProject.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => null));
      const repositoryKey = repoIdentity?.canonicalKey ?? `project:${input.callerProjectId}`;
      const remoteUrl = repoIdentity?.locator.remoteUrl ?? null;
      const localOnlyLocked = settings.loadBalancingLocalOnlyProjects[repositoryKey] === true;

      if (!explicitTargetEnvironmentId && !preferRemote && localOnlyLocked) {
        return { kind: "local" as const };
      }

      const [localResources, localSnapshot, localProviders] = yield* Effect.all(
        [
          hostResources.read.pipe(Effect.orElseSucceed(() => null)),
          threadManagement.getShellSnapshot().pipe(Effect.orElseSucceed(() => null)),
          providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => [])),
        ],
        { concurrency: 3 },
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const localActiveTaskCount =
        localSnapshot === null ? 0 : localSnapshot.threads.filter(isActiveThreadShell).length;
      const desiredDriverKind =
        input.callerDriverKind ??
        localProviders.find(
          (provider) => provider.instanceId === input.callerModelSelection.instanceId,
        )?.driver;

      const localProbe: ClubLoadBalanceHostProbe = {
        environmentId: localDescriptor.environmentId,
        label: localDescriptor.label,
        resources: localResources,
        receivedAt: now,
        weight: settings.loadBalancingWeights[localDescriptor.environmentId] ?? 50,
        activeTaskCount: localActiveTaskCount,
        providerReady: true,
        hasProject: localProject !== undefined,
        projectId: input.callerProjectId,
      };

      const linksToProbe =
        explicitTargetEnvironmentId !== null
          ? reachableLinks.filter((link) => link.environmentId === explicitTargetEnvironmentId)
          : reachableLinks;

      const limits: PeerMcpClient.PeerCallLimits = {
        runtimeMode: input.caller.runtimeMode,
        interactionMode: input.caller.interactionMode,
      };
      const sender = {
        environmentId: localDescriptor.environmentId,
        threadId: input.caller.id,
        title: input.caller.title,
      };

      const probedRemotes = (yield* Effect.forEach(
        linksToProbe,
        (link) =>
          probeRemoteMachine({
            link,
            limits,
            sender,
            weight: settings.loadBalancingWeights[link.environmentId] ?? 50,
            repositoryKey: repoIdentity?.canonicalKey ?? null,
            desiredInstanceId: input.callerModelSelection.instanceId,
            desiredDriverKind,
            desiredModel: input.callerModelSelection,
          }),
        { concurrency: "unbounded" },
      )).filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      const remoteModelByEnv = new Map(
        probedRemotes.map((entry) => [entry.probe.environmentId, entry.remoteModelSelection]),
      );

      const decision = evaluateClubTaskLoadBalancing({
        enabled: settings.loadBalancingEnabled,
        localOnlyLocked,
        explicitTargetEnvironmentId,
        explicitTargetName,
        preferRemote,
        localExclusiveReason:
          input.localOnly === true
            ? "explicit_local_only"
            : repoIdentity === null
              ? "no_git_remote"
              : null,
        hasCloneableRemoteUrl: remoteUrl !== null,
        local: localProbe,
        remotes: probedRemotes.map((entry) => entry.probe),
        now: DateTime.toEpochMillis(yield* DateTime.now),
      });

      if (decision.kind === "local") {
        return { kind: "local" as const };
      }

      if (decision.kind === "explicit_target_unavailable") {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: decision.message,
        });
      }

      const agent = Object.hasOwn(settings.clubAgents, input.callerAgentId)
        ? settings.clubAgents[input.callerAgentId]
        : undefined;
      const memoryPrelude = yield* buildMemoryPrelude(
        input.callerAgentId,
        agent?.description ?? "",
        input.ownerScopeId,
      );
      const remoteModelSelection =
        remoteModelByEnv.get(decision.target.environmentId) ?? input.callerModelSelection;

      if (decision.kind === "remote_ready" && decision.target.projectId) {
        const message = composeRemotePrompt(memoryPrelude, input.prompt);
        const launched = yield* launchOnRemote({
          environmentId: decision.target.environmentId as EnvironmentId,
          projectId: decision.target.projectId as ProjectId,
          title: input.title,
          modelSelection: remoteModelSelection,
          runtimeMode: input.caller.runtimeMode,
          interactionMode: input.caller.interactionMode,
          ...(message === undefined ? {} : { message }),
          agentId: input.callerAgentId,
          sourceThreadId: input.caller.id,
          sourceThreadTitle: input.caller.title,
          sourceRunId: input.caller.activeRunId,
          requestId: input.requestId,
          start: input.start,
        });
        return {
          kind: "remote_launched" as const,
          environmentId: decision.target.environmentId as EnvironmentId,
          environmentLabel: decision.target.label,
          thread: launched,
          notice: decision.notice,
        };
      }

      // Situation 3: target remote lacks the repository -> build async confirmation card payload.
      if (!remoteUrl) {
        return { kind: "local" as const };
      }
      const projectTitle = localProject?.title ?? repoIdentity?.displayName ?? "project";
      const folderName = repoFolderNameFromUrl(remoteUrl, projectTitle);
      const destinationPath = joinRemoteClonePath(
        decision.target.defaultCloneBaseDirectory,
        folderName,
      );
      const detail = formatClubLoadCloneConfirmDetail({
        local: decision.local,
        target: decision.target,
        projectTitle,
        remoteUrl,
        destinationPath,
      });
      return {
        kind: "needs_clone_confirm" as const,
        title: `是否克隆项目并在「${decision.target.label}」运行任务？`,
        detail,
        payload: {
          kind: "load_balance_clone_and_run",
          callerAgentId: input.callerAgentId,
          callerThreadId: input.caller.id,
          callerThreadTitle: input.caller.title,
          callerProjectId: input.callerProjectId,
          callerRuntimeMode: input.caller.runtimeMode,
          callerInteractionMode: input.caller.interactionMode,
          ...(input.ownerScopeId === undefined ? {} : { ownerScopeId: input.ownerScopeId }),
          targetEnvironmentId: decision.target.environmentId as EnvironmentId,
          targetEnvironmentLabel: decision.target.label,
          remoteUrl,
          repositoryKey,
          projectTitle,
          destinationPath,
          taskTitle: input.title,
          ...(input.prompt === undefined ? {} : { taskPrompt: input.prompt }),
          start: input.start,
          localModelSelection: input.callerModelSelection,
          remoteModelSelection,
          ...(memoryPrelude === undefined ? {} : { memoryPrelude }),
          requestId: input.requestId,
        },
      };
    });

  const executeRunLocal: ClubLoadBalancer["Service"]["executeRunLocal"] = Effect.fn(
    "ClubLoadBalancer.executeRunLocal",
  )(function* (payload) {
    const commandId = CommandId.make(`club-lb-local:${payload.requestId}`);
    const threadId = ThreadId.make(commandId);
    const messageId = MessageId.make(commandId);
    const callerShell = yield* threadManagement
      .getThreadShell(payload.callerThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const initialMessage: ThreadLaunchService.ThreadLaunchInitialMessage | undefined =
      payload.start && payload.taskPrompt
        ? {
            messageId,
            senderThreadId: payload.callerThreadId,
            text: payload.taskPrompt,
            attachments: [],
            ...(payload.ownerScopeId === undefined
              ? {}
              : {
                  context: {
                    version: 1,
                    records: [],
                    clubMemoryInput: { ownerScopeId: payload.ownerScopeId },
                  },
                }),
          }
        : undefined;
    const launched = yield* threadLaunch
      .launch({
        commandId,
        threadId,
        projectId: payload.callerProjectId,
        title: payload.taskTitle,
        modelSelection: payload.localModelSelection,
        runtimeMode: payload.callerRuntimeMode,
        interactionMode: payload.callerInteractionMode,
        workspaceStrategy:
          callerShell?.projectId === payload.callerProjectId && callerShell.worktreePath != null
            ? { type: "existing_worktree", worktreePath: callerShell.worktreePath }
            : { type: "root" },
        ...(initialMessage === undefined ? {} : { initialMessage }),
        club: {
          kind: "task",
          agentId: payload.callerAgentId,
          sourceThreadId: payload.callerThreadId,
        },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.provideService(
          ClubDmTaskDispatchScope,
          callerShell?.club?.kind === "dm" && callerShell.projectId !== payload.callerProjectId
            ? {
                agentId: payload.callerAgentId,
                sourceThreadId: payload.callerThreadId,
                projectId: payload.callerProjectId,
                authorize: threadManagement.getThreadShell(payload.callerThreadId).pipe(
                  Effect.map(
                    (current) =>
                      current?.club?.kind === "dm" &&
                      current.club.agentId === payload.callerAgentId &&
                      current.archivedAt === null &&
                      current.deletedAt === null &&
                      current.linkOrigin === undefined &&
                      !current.id.startsWith("club-hub:"),
                  ),
                  Effect.orElseSucceed(() => false),
                ),
              }
            : undefined,
        ),
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: payload.callerRuntimeMode,
          interactionMode: payload.callerInteractionMode,
        }),
        Effect.result,
      );
    if (launched._tag === "Failure") {
      return {
        ok: false,
        failure: `本机启动任务失败：${errorMessage(launched.failure)}`,
      };
    }
    return {
      ok: true,
      resultSummary: `已在本机启动任务「${payload.taskTitle}」`,
    };
  });

  const executeLockProjectLocal: ClubLoadBalancer["Service"]["executeLockProjectLocal"] = Effect.fn(
    "ClubLoadBalancer.executeLockProjectLocal",
  )(function* (payload) {
    const locked = yield* settingsService
      .updateSettings({
        loadBalancingLocalOnlyProjects: {
          [payload.repositoryKey]: true,
        },
      })
      .pipe(Effect.result);
    if (locked._tag === "Failure") {
      return {
        ok: false,
        failure: `保存本机锁定偏好失败：${errorMessage(locked.failure)}`,
      };
    }
    const localRun = yield* executeRunLocal(payload);
    if (!localRun.ok) return localRun;
    return {
      ok: true,
      resultSummary: `已将项目「${payload.projectTitle}」锁定始终跑本机，并已在本机启动任务「${payload.taskTitle}」`,
    };
  });

  const executeCloneAndRunRemote: ClubLoadBalancer["Service"]["executeCloneAndRunRemote"] =
    Effect.fn("ClubLoadBalancer.executeCloneAndRunRemote")(function* (payload, sourceRunId) {
      const localDescriptor = yield* serverEnvironment.getDescriptor;
      const limits: PeerMcpClient.PeerCallLimits = {
        runtimeMode: payload.callerRuntimeMode,
        interactionMode: payload.callerInteractionMode,
      };
      const sender = {
        environmentId: localDescriptor.environmentId,
        threadId: payload.callerThreadId,
        title: payload.callerThreadTitle,
      };

      // 1. Check if the project was already registered on the target machine meanwhile.
      const existingProjects = yield* peerMcp
        .call({
          environmentId: payload.targetEnvironmentId,
          tool: ProjectToolkit.tools.t3_project_list.name,
          arguments: { cursor: 0, limit: 100 },
          limits,
          sender,
          success: ProjectToolkit.tools.t3_project_list.successSchema,
        })
        .pipe(Effect.orElseSucceed(() => ({ projects: [], nextCursor: null })));

      let targetProjectId: ProjectId | undefined = existingProjects.projects.find(
        (project) => project.repositoryIdentity?.canonicalKey === payload.repositoryKey,
      )?.id;

      if (targetProjectId === undefined) {
        // 2. Run Git access preflight + clone on the target machine (no partial folder on preflight failure).
        const cloned = yield* peerMcp
          .call({
            environmentId: payload.targetEnvironmentId,
            tool: ProjectToolkit.tools.t3_project_clone.name,
            arguments: {
              remoteUrl: payload.remoteUrl,
              destinationPath: payload.destinationPath,
              preflight: true,
            },
            limits,
            sender,
            success: ProjectToolkit.tools.t3_project_clone.successSchema,
          })
          .pipe(Effect.result);

        if (cloned._tag === "Failure") {
          return {
            ok: false,
            failure: `目标机器「${payload.targetEnvironmentLabel}」预检或克隆 Git 仓库失败（未残留目录）：${cloned.failure.message}`,
          };
        }

        // 3. Register the cloned folder as a project on the target machine.
        const createdProject = yield* peerMcp
          .call({
            environmentId: payload.targetEnvironmentId,
            tool: ProjectToolkit.tools.t3_project_create.name,
            arguments: {
              title: payload.projectTitle,
              workspaceRoot: cloned.success.cwd,
            },
            limits,
            sender,
            success: ProjectToolkit.tools.t3_project_create.successSchema,
          })
          .pipe(Effect.result);

        if (createdProject._tag === "Success") {
          targetProjectId = createdProject.success.id;
        } else {
          const refreshed = yield* peerMcp
            .call({
              environmentId: payload.targetEnvironmentId,
              tool: ProjectToolkit.tools.t3_project_list.name,
              arguments: { cursor: 0, limit: 100 },
              limits,
              sender,
              success: ProjectToolkit.tools.t3_project_list.successSchema,
            })
            .pipe(Effect.orElseSucceed(() => ({ projects: [], nextCursor: null })));
          targetProjectId = refreshed.projects.find(
            (project) =>
              project.repositoryIdentity?.canonicalKey === payload.repositoryKey ||
              project.workspaceRoot === cloned.success.cwd,
          )?.id;
          if (targetProjectId === undefined) {
            return {
              ok: false,
              failure: `仓库已克隆，但在「${payload.targetEnvironmentLabel}」注册项目失败：${createdProject.failure.message}`,
            };
          }
        }
      }

      // 4. Launch the task immediately on the remote machine with synced Agent/Owner memory.
      const message = composeRemotePrompt(payload.memoryPrelude, payload.taskPrompt);
      const launched = yield* launchOnRemote({
        environmentId: payload.targetEnvironmentId,
        projectId: targetProjectId,
        title: payload.taskTitle,
        modelSelection: payload.remoteModelSelection,
        runtimeMode: payload.callerRuntimeMode,
        interactionMode: payload.callerInteractionMode,
        ...(message === undefined ? {} : { message }),
        agentId: payload.callerAgentId,
        sourceThreadId: payload.callerThreadId,
        sourceThreadTitle: payload.callerThreadTitle,
        sourceRunId,
        requestId: payload.requestId,
        start: payload.start,
      }).pipe(Effect.result);

      if (launched._tag === "Failure") {
        return {
          ok: false,
          failure: `已在「${payload.targetEnvironmentLabel}」注册项目，但启动任务失败：${launched.failure.message}`,
        };
      }

      return {
        ok: true,
        resultSummary: `已克隆并在「${payload.targetEnvironmentLabel}」启动任务「${payload.taskTitle}」`,
      };
    });

  return ClubLoadBalancer.of({
    evaluateAndDispatchDmTask,
    executeCloneAndRunRemote,
    executeRunLocal,
    executeLockProjectLocal,
  });
});

export const layer = Layer.effect(ClubLoadBalancer, make);
