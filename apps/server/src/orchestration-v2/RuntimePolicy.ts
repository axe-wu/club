import {
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  ProjectId,
  SourceControlProviderKind,
  type ProviderDriverKind,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly message?: Pick<OrchestrationV2ConversationMessage, "context"> | undefined;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterV2RuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

const NATIVE_WORKSPACE_SANDBOX_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "cursor",
]);

function isClubHubSharedThread(
  thread: Pick<OrchestrationV2AppThread, "club" | "linkOrigin">,
): boolean {
  if (thread.linkOrigin !== undefined || !thread.club) return false;
  return (
    thread.club.kind === "room" ||
    (thread.club.kind === "task" && thread.club.hubRoomId !== undefined)
  );
}

export type ClubSandboxTrustBucket = "owner" | "owner_approved" | "untrusted";

export function clubMessageSandboxTrustBucket(
  context: OrchestrationV2ConversationMessage["context"] | undefined,
): ClubSandboxTrustBucket {
  if (context?.clubUntrustedTrigger !== true) return "owner";
  return context.clubOwnerApprovedTrigger === true ? "owner_approved" : "untrusted";
}

export function canSteerAtClubRunTrust(
  context: OrchestrationV2ConversationMessage["context"],
  trigger: Pick<OrchestrationV2ConversationMessage, "context"> | undefined,
): boolean {
  return (
    clubMessageSandboxTrustBucket(context) !== "untrusted" ||
    (trigger !== undefined && clubMessageSandboxTrustBucket(trigger.context) === "untrusted")
  );
}

function isClubUntrustedTrigger(
  thread: Pick<OrchestrationV2AppThread, "club" | "linkOrigin">,
  message?: Pick<OrchestrationV2ConversationMessage, "context">,
): boolean {
  return (
    isClubHubSharedThread(thread) &&
    message?.context?.clubUntrustedTrigger === true &&
    message?.context?.clubOwnerApprovedTrigger !== true
  );
}

function supportsNativeWorkspaceSandbox(
  driver: ProviderDriverKind | string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (driver === undefined || !NATIVE_WORKSPACE_SANDBOX_DRIVERS.has(driver)) return false;
  // Cursor lacks a Windows filesystem sandbox, and Claude Code on Windows requires manual `/sandbox install`.
  if ((driver === "cursor" || driver === "claudeAgent") && platform === "win32") return false;
  return true;
}

/**
 * Non-Owner Hub triggers never run in `full-access`: native-sandbox drivers get
 * `auto-accept-edits` + `workspaceWrite`; others degrade to `approval-required` + `workspaceWrite`.
 */
export function resolveClubUntrustedWorkspacePolicy(input: {
  readonly cwd: string | null;
  readonly driver: ProviderDriverKind | string | undefined;
  readonly platform: NodeJS.Platform;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
}): {
  readonly runtimeMode: RuntimeMode;
  readonly sandboxPolicy: {
    readonly type: "workspaceWrite";
    readonly writableRoots: ReadonlyArray<string>;
    readonly networkAccess: false;
  };
} {
  const preferredMode: RuntimeMode = supportsNativeWorkspaceSandbox(input.driver, input.platform)
    ? input.maxRuntimeMode !== undefined &&
      isRuntimeModeAbove("auto-accept-edits", input.maxRuntimeMode)
      ? input.maxRuntimeMode
      : "auto-accept-edits"
    : "approval-required";
  return {
    runtimeMode: providerRuntimeMode(preferredMode, input.supportedRuntimeModes),
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: input.cwd === null ? [] : [input.cwd],
      networkAccess: false,
    },
  };
}

export function withClubRuntimeMode<
  Thread extends Pick<OrchestrationV2AppThread, "club" | "linkOrigin" | "runtimeMode">,
>(thread: Thread, maxRuntimeMode?: RuntimeMode): Thread {
  if (!thread.club || thread.club.kind === "idea" || thread.linkOrigin !== undefined) return thread;
  const runtimeMode = maxRuntimeMode ?? "full-access";
  return thread.runtimeMode === runtimeMode ? thread : { ...thread, runtimeMode };
}

export const layer: Layer.Layer<RuntimePolicyV2> = Layer.succeed(RuntimePolicyV2, {
  resolve: Effect.fn("RuntimePolicyV2.resolve")(function (input) {
    if (isClubUntrustedTrigger(input.thread, input.message)) {
      const untrusted = resolveClubUntrustedWorkspacePolicy({
        cwd: input.thread.worktreePath,
        driver: undefined,
        platform: HostProcess.Platform.defaultValue(),
        supportedRuntimeModes: undefined,
      });
      return Effect.succeed({
        runtimeMode: untrusted.runtimeMode,
        interactionMode: input.thread.interactionMode,
        cwd: input.thread.worktreePath,
        sandboxPolicy: untrusted.sandboxPolicy,
      });
    }
    return Effect.succeed({
      runtimeMode: input.thread.runtimeMode,
      interactionMode: input.thread.interactionMode,
      cwd: input.thread.worktreePath,
    });
  }),
});

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        const untrusted = isClubUntrustedTrigger(input.thread, input.message);
        const thread = untrusted
          ? input.thread
          : withClubRuntimeMode(input.thread, managedPolicy?.limits?.maxRuntimeMode);
        if (!untrusted) yield* refuseAboveCeiling(managedPolicy, thread);
        return yield* base.resolve({ ...input, thread });
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const drivers = yield* Effect.serviceOption(SourceControlDrivers);
    const settings = yield* ServerSettings.ServerSettingsService;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = settings;
    const platform = yield* HostProcess.Platform;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        const untrusted = isClubUntrustedTrigger(input.thread, input.message);
        const thread = untrusted ? input.thread : withClubRuntimeMode(input.thread, maxRuntimeMode);
        if (!untrusted) yield* refuseAboveCeiling(managedPolicy, thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const snapshot = instance === undefined ? undefined : yield* instance.snapshot.getSnapshot;
        const supportedRuntimeModes = snapshot?.supportedRuntimeModes;
        const driver = instance?.driverKind ?? snapshot?.driver;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        if (untrusted) {
          const workspacePolicy = resolveClubUntrustedWorkspacePolicy({
            cwd,
            driver,
            platform,
            supportedRuntimeModes,
            maxRuntimeMode,
          });
          return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: workspacePolicy.runtimeMode,
            interactionMode: input.thread.interactionMode,
            cwd,
            sandboxPolicy: workspacePolicy.sandboxPolicy,
            ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
          });
        }
        // Only a local Owner turn gets a checkout login. External inputs (untrusted Hub triggers,
        // forwarded guest messages, and webhook payloads) never receive the Owner's GitHub token.
        const environment = yield* Effect.gen(function* () {
          if (
            !input.message ||
            input.thread.linkOrigin !== undefined ||
            input.message.context?.clubUntrustedTrigger === true ||
            input.message.context?.guest !== undefined ||
            input.message.context?.scheduledTaskWebhook === true ||
            Option.isNone(drivers)
          )
            return;
          const current = yield* settings.getSettings;
          if (!current.sourceControlHosts.github) return;
          const variables = current.providerInstances[input.modelSelection.instanceId]?.environment;
          if (variables?.some(({ name }) => name === "GH_TOKEN" || name === "GITHUB_TOKEN")) return;
          const github = yield* drivers.value.get(SourceControlProviderKind.make("github"));
          if (!github?.agentEnvironment) return;
          return yield* github.agentEnvironment(cwd);
        }).pipe(Effect.orElseSucceed(() => undefined));
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...(environment && Object.keys(environment).length ? { environment } : {}),
          runtimeMode: providerRuntimeMode(thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
