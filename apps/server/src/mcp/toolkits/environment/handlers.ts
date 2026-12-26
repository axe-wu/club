import { NonNegativeInt, OrchestratorMcpFailure, type ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    agentBrowserUseEgoLite,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const characters = Array.from(sourceControlWritingStyle.customInstructions);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    agentBrowserUseEgoLite,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: characters.slice(0, 4000).join(""),
      truncated: characters.length > 4000,
    },
  };
}
const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings, threads } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const hostResourcesService = yield* Effect.serviceOption(HostResources.HostResources);
      const managedFoldersService = yield* Effect.serviceOption(
        ManagedProjectFolders.ManagedProjectFolders,
      );
      const hostResources = Option.isSome(hostResourcesService)
        ? yield* hostResourcesService.value.read.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const activeTaskCount = yield* threads.getShellSnapshot().pipe(
        Effect.map((snapshot) =>
          NonNegativeInt.make(
            snapshot.threads.filter(
              (thread) =>
                thread.deletedAt === null &&
                (thread.activeRunId !== null ||
                  thread.status === "running" ||
                  thread.status === "queued" ||
                  thread.status === "starting"),
            ).length,
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      const configuredBaseDir = current.addProjectBaseDirectory.trim();
      const defaultCloneBaseDirectory =
        configuredBaseDir.length > 0
          ? configuredBaseDir
          : Option.isSome(managedFoldersService)
            ? managedFoldersService.value.namedProjectsRoot
            : undefined;
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        ...(hostResources === undefined ? {} : { hostResources }),
        ...(activeTaskCount === undefined ? {} : { activeTaskCount }),
        ...(defaultCloneBaseDirectory === undefined ? {} : { defaultCloneBaseDirectory }),
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { descriptor, settings } = yield* access;
        if (
          patch.agentBrowserUseEgoLite === true &&
          descriptor.capabilities.egoLiteBrowser !== true
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Local ego lite with ego-browser CLI is not installed on this environment.",
          });
        }
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
