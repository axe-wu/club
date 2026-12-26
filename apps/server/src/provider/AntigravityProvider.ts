import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type AntigravitySettings,
  type ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@t3tools/provider-acp/server/sessionConfig";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";
import type { AntigravityUsageProbeResult } from "./antigravityUsageLimits.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";
// Set while a finished quota read republishes, so that health check does not read again.
const PublishingUsage = Context.Reference<boolean>("t3/provider/AntigravityPublishingUsage", {
  defaultValue: () => false,
});
const ManualUsageRefresh = Context.Reference<boolean>("t3/provider/AntigravityManualUsageRefresh", {
  defaultValue: () => false,
});

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type ThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined, observed: boolean) {
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  // Another model's selected level is not this model's default.
  const { currentValue: _currentValue, ...unobserved } = descriptor;
  return createModelCapabilities({ optionDescriptors: [observed ? descriptor : unobserved] });
}

function selectOptionValues(config: ThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: ThinkingConfig | null | undefined,
  next: ThinkingConfig | null,
): ThinkingConfig | null | undefined {
  if (existing === undefined) return undefined;
  if (next === null) return null;
  if (existing === null) return undefined;
  return selectOptionValues(next).includes(existing.currentValue)
    ? { ...next, currentValue: existing.currentValue }
    : next;
}

function sessionModelSlug(setup: SessionSetupResult): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  return config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
  options?: {
    readonly defaultModel?: string | undefined;
    readonly authoritative?: boolean;
  },
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const authoritative = options?.authoritative ?? true;
  const defaultModel =
    options?.defaultModel !== undefined
      ? entries.some((entry) => entry.value === options.defaultModel)
        ? options.defaultModel
        : currentValue
      : authoritative
        ? currentValue
        : undefined;
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      authoritative && entry.value === currentValue
        ? (currentThinking ?? null)
        : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        isCustom: false,
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        capabilities:
          observed === undefined
            ? authoritative
              ? thinkingCapabilities(currentThinking, false)
              : EMPTY_MODEL_CAPABILITIES
            : thinkingCapabilities(observed, true),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isMissingInstallation(error: EffectAcpErrors.AcpError | ProviderSetupError): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
  readonly hasSessionCatalog: boolean;
  readonly accountMismatchMessage?: string | undefined;
  readonly connectionFailureMessage?: string | undefined;
}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse,
    EffectAcpErrors.AcpError | ProviderSetupError
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly probeUsage?: Effect.Effect<ServerProviderUsageLimits>;
  readonly probeUsageStatus?: Effect.Effect<AntigravityUsageProbeResult>;
  readonly clearUsage?: Effect.Effect<void>;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
  readonly auth?: { readonly type: string; readonly label: string };
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in T3 Code settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
    hasSessionCatalog: false,
  });
  // Preserve disk-discovered skills when callbacks replace workspace commands; the registry will not rescan them.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  const thinkingLevels = new Map<string, ThinkingConfig | null>();
  let defaultModelSlug: string | undefined;
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
    authoritative: boolean,
  ) => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type !== "select" || !model.currentValue) return;
    const next = antigravityThinkingConfig(configOptions) ?? null;
    if (authoritative) {
      thinkingLevels.set(model.currentValue, next);
      return;
    }
    const merged = mergeLiveThinkingConfig(thinkingLevels.get(model.currentValue), next);
    if (merged !== undefined) {
      thinkingLevels.set(model.currentValue, merged);
    }
  };
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => options.stampIdentity(state.draft)),
  );

  // The quota read can take 30 seconds, so it never blocks readiness or a session start.
  // One read runs at a time; sign-in and sign-out interrupt it so a stale account never lands.
  const usageRead = yield* FiberHandle.make();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const scope = yield* Effect.scope;
  let lastUsageReadAt: number | undefined;
  let usageGeneration = 0;
  const usageProbe: Effect.Effect<AntigravityUsageProbeResult> | undefined =
    options.probeUsageStatus ??
    (options.probeUsage
      ? options.probeUsage.pipe(
          Effect.map((limits): AntigravityUsageProbeResult => ({
            limits,
            authenticated: limits.unavailable === undefined && limits.windows.length > 0,
          })),
        )
      : undefined);
  const refreshUsage = Effect.fn("AntigravityProvider.refreshUsage")(function* (manual = false) {
    if (!settings.enabled || !usageProbe || (yield* PublishingUsage)) return;
    const generation = usageGeneration;
    const before = yield* SubscriptionRef.get(metadata);
    if (before.draft.auth.status === "unauthenticated") return;
    const now = yield* Clock.currentTimeMillis;
    if (
      !manual &&
      lastUsageReadAt !== undefined &&
      now - lastUsageReadAt < USAGE_REFRESH_INTERVAL_MS
    ) {
      return;
    }
    yield* FiberHandle.run(
      usageRead,
      Effect.suspend(() => {
        if (generation !== usageGeneration) return Effect.interrupt;
        lastUsageReadAt = now;
        return usageProbe;
      }).pipe(
        Effect.flatMap(
          ({
            limits: probed,
            authenticated: detectedAuth,
            email: probedEmail,
            credentialMissing,
            accountMismatch,
          }) =>
            Effect.gen(function* () {
              const updatedAt = DateTime.formatIso(yield* DateTime.now);
              let cleared = false;
              yield* SubscriptionRef.update(metadata, (state) => {
                if (
                  generation !== usageGeneration ||
                  state.draft.auth.status === "unauthenticated"
                ) {
                  return state;
                }
                if (credentialMissing === true) {
                  if (state.authRevision !== before.authRevision) {
                    return state;
                  }
                  cleared = true;
                  return {
                    authRevision: state.authRevision + 1,
                    hasSessionCatalog: false,
                    accountMismatchMessage: undefined,
                    connectionFailureMessage: undefined,
                    draft: {
                      ...state.draft,
                      auth: {
                        status: "unauthenticated",
                        ...(usesCredentials ? options.auth : {}),
                      },
                      status: "warning",
                      message: signInMessage,
                      checkedAt: updatedAt,
                      models: [],
                      slashCommands: [],
                      skills: [],
                      workspaceSnapshots: [],
                      supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
                      supportsTextGeneration: false,
                      usageLimits: undefined,
                    },
                  } satisfies AntigravityProviderState;
                }
                if (accountMismatch === true) {
                  if (state.authRevision !== before.authRevision) {
                    return state;
                  }
                  const mismatchMessage = probed.unavailable?.message;
                  return {
                    ...state,
                    accountMismatchMessage: mismatchMessage,
                    draft: {
                      ...state.draft,
                      // Use `error` so ProviderRegistry's saved-account carry never promotes an
                      // active account mismatch back to `ready` and strips the error message.
                      status: "error",
                      ...(mismatchMessage ? { message: mismatchMessage } : {}),
                      usageLimits: probed,
                    },
                  } satisfies AntigravityProviderState;
                }
                const resolvedEmail = probedEmail?.trim() || state.draft.auth.email;
                const authMatchesRevision = state.authRevision === before.authRevision;
                const clearedMismatch =
                  detectedAuth && authMatchesRevision && state.accountMismatchMessage !== undefined;
                const clearedConnectionFailure =
                  detectedAuth &&
                  authMatchesRevision &&
                  state.connectionFailureMessage !== undefined &&
                  !probed.unavailable;
                const promoteAuth =
                  detectedAuth && authMatchesRevision && state.draft.auth.status === "unknown";
                const { message: previousMessage, ...draftWithoutMessage } = state.draft;
                const nextDraft = promoteAuth
                  ? {
                      ...draftWithoutMessage,
                      status:
                        state.hasSessionCatalog &&
                        (clearedConnectionFailure || !state.connectionFailureMessage)
                          ? ("ready" as const)
                          : ("warning" as const),
                      auth: {
                        status: "authenticated" as const,
                        type: options.auth?.type ?? "oauth-personal",
                        label: options.auth?.label ?? "Google account",
                        ...(resolvedEmail ? { email: resolvedEmail } : {}),
                      },
                      ...(previousMessage &&
                      previousMessage !== authUncheckedMessage &&
                      previousMessage !== state.accountMismatchMessage &&
                      !(
                        clearedConnectionFailure &&
                        previousMessage === state.connectionFailureMessage
                      )
                        ? { message: previousMessage }
                        : {}),
                    }
                  : clearedMismatch || clearedConnectionFailure
                    ? {
                        ...draftWithoutMessage,
                        status:
                          state.draft.auth.status === "authenticated" &&
                          state.hasSessionCatalog &&
                          (clearedMismatch || !state.accountMismatchMessage) &&
                          (clearedConnectionFailure || !state.connectionFailureMessage)
                            ? ("ready" as const)
                            : ("warning" as const),
                        ...(resolvedEmail && resolvedEmail !== state.draft.auth.email
                          ? { auth: { ...state.draft.auth, email: resolvedEmail } }
                          : {}),
                        ...(previousMessage &&
                        !(clearedMismatch && previousMessage === state.accountMismatchMessage) &&
                        !(
                          clearedConnectionFailure &&
                          previousMessage === state.connectionFailureMessage
                        )
                          ? { message: previousMessage }
                          : {}),
                      }
                    : resolvedEmail && resolvedEmail !== state.draft.auth.email
                      ? {
                          ...state.draft,
                          auth: {
                            ...state.draft.auth,
                            email: resolvedEmail,
                          },
                        }
                      : state.draft;
                return {
                  ...state,
                  accountMismatchMessage: clearedMismatch
                    ? undefined
                    : state.accountMismatchMessage,
                  connectionFailureMessage: clearedConnectionFailure
                    ? undefined
                    : state.connectionFailureMessage,
                  draft: {
                    ...nextDraft,
                    usageLimits: resolveUsageLimitsAfterProbe({
                      published: state.draft.usageLimits,
                      probed,
                    }),
                  },
                };
              });
              if (cleared) {
                discoveredSkills.clear();
                thinkingLevels.clear();
                defaultModelSlug = undefined;
              }
            }),
        ),
        // Enrichment cannot change published limits; a health check publishes them.
        Effect.andThen(
          Deferred.await(republish).pipe(
            Effect.flatten,
            Effect.provideService(PublishingUsage, true),
            Effect.ignoreCause({ log: true }),
            Effect.forkIn(scope),
          ),
        ),
      ),
      // Store the fiber before it runs, so a sign-out during the read can interrupt it.
      { onlyIfMissing: true, startImmediately: false },
    );
  });
  const resetUsage = Effect.gen(function* () {
    usageGeneration++;
    lastUsageReadAt = undefined;
    yield* FiberHandle.clear(usageRead);
    if (options.clearUsage) yield* options.clearUsage;
  });

  const checkProvider = Effect.fn("checkAntigravityProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(metadata);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "antigravity",
      HEALTH_CHECK_TIMEOUT_MS,
      options.environment,
    );
    const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
    const initialized =
      Result.isSuccess(result) && Option.isSome(result.success) ? result.success.value : undefined;
    const version = initialized?.agentInfo?.version;
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const errorMessage =
      initialized !== undefined
        ? undefined
        : failure?._tag === "ProviderSetupError"
          ? failure.detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const supportsTextGeneration =
      initialized !== undefined ? yield* options.supportsTextGeneration : false;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const authenticated = draft.auth.status === "authenticated";
      const hasSessionCatalog = missingInstallation ? false : state.hasSessionCatalog;
      const ready =
        authenticated &&
        hasSessionCatalog &&
        state.accountMismatchMessage === undefined &&
        state.connectionFailureMessage === undefined;
      const message =
        errorMessage ??
        state.accountMismatchMessage ??
        state.connectionFailureMessage ??
        (authenticated
          ? undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        hasSessionCatalog,
        draft: {
          ...draft,
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? draft.version : version || draft.version,
          status:
            errorMessage || state.accountMismatchMessage ? "error" : ready ? "ready" : "warning",
          checkedAt: updatedAt,
          usageLimits: missingInstallation ? undefined : draft.usageLimits,
          ...(missingInstallation
            ? {
                models: [],
                slashCommands: [],
                skills: [],
                workspaceSnapshots: [],
                supportsTextGeneration: false,
              }
            : {}),
          ...(initialized !== undefined
            ? {
                supportsTextGeneration:
                  supportsTextGeneration && draft.auth.status !== "unauthenticated",
              }
            : {}),
          ...(message ? { message } : {}),
        },
      } satisfies AntigravityProviderState;
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const next = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [checked, stored === state ? Option.none() : Option.some(stored)];
    });
    if (initialized !== undefined && next.draft.auth.status !== "unauthenticated") {
      yield* refreshUsage(yield* ManualUsageRefresh);
    }
    return yield* options.stampIdentity(next.draft);
  });

  const maintenanceCapabilities =
    options.maintenanceCapabilities ??
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: ProviderDriverKind.make("antigravity"),
      packageName: null,
    });
  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    enrichSnapshot: ({ publishSnapshot }) =>
      SubscriptionRef.changes(metadata).pipe(
        Stream.runForEach((state) =>
          options.stampIdentity(state.draft).pipe(Effect.flatMap(publishSnapshot)),
        ),
      ),
  });
  yield* Deferred.succeed(republish, managed.refresh);

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean; readonly email?: string | undefined },
  ) {
    if (!settings.enabled) return;
    const authoritative = session?.resumed !== true;
    if (authoritative) {
      const modelSlug = sessionModelSlug(started.sessionSetupResult);
      if (modelSlug) defaultModelSlug = modelSlug;
    }
    observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
    const before = yield* SubscriptionRef.get(metadata);
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(metadata, (state) => {
      if (
        state.authRevision !== before.authRevision &&
        state.draft.auth.status === "unauthenticated"
      ) {
        return state;
      }
      const { message: _previousMessage, ...draft } = state.draft;
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const resolvedEmail = session?.email?.trim() || draft.auth.email;
      return {
        authRevision: state.authRevision + 1,
        hasSessionCatalog: true,
        accountMismatchMessage: undefined,
        connectionFailureMessage: undefined,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: options.auth?.type ?? "oauth-personal",
            label: options.auth?.label ?? "Google account",
            ...(resolvedEmail ? { email: resolvedEmail } : {}),
          },
          checkedAt: updatedAt,
          models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
            defaultModel: defaultModelSlug,
            authoritative,
          }),
          supportedRuntimeModes: antigravityRuntimeModes(started.sessionSetupResult),
          supportsTextGeneration,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands: workspace?.slashCommands ?? draft.slashCommands,
                    skills: workspace?.skills ?? discoveredSkills.get(cwd) ?? [],
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
    });
    if (!before.draft.usageLimits || before.draft.usageLimits.unavailable) yield* refreshUsage();
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    observeThinkingLevels(configOptions, authoritative);
    const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
      defaultModel: defaultModelSlug,
      authoritative,
    });
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated" || Equal.equals(state.draft.models, models)) {
        return Option.none();
      }
      return Option.some({ ...state, draft: { ...state.draft, models } });
    });
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") return state;
      return {
        ...state,
        draft: {
          ...state.draft,
          slashCommands,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands,
                    skills:
                      state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)?.skills ??
                      discoveredSkills.get(cwd) ??
                      [],
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      };
    });
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    if (!settings.enabled) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(
      metadata,
      (state) =>
        ({
          authRevision: state.authRevision + 1,
          hasSessionCatalog: false,
          draft: {
            ...state.draft,
            auth: {
              status: "unauthenticated",
              ...(usesCredentials ? options.auth : {}),
            },
            status: "warning",
            message: signInMessage,
            checkedAt: updatedAt,
            models: [],
            slashCommands: [],
            skills: [],
            workspaceSnapshots: [],
            supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
            supportsTextGeneration: false,
            usageLimits: undefined,
          },
        }) satisfies AntigravityProviderState,
    );
    yield* resetUsage;
    discoveredSkills.clear();
    thinkingLevels.clear();
    defaultModelSlug = undefined;
    yield* Deferred.await(republish).pipe(
      Effect.flatten,
      Effect.provideService(PublishingUsage, true),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );
  });

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    if (skills) {
      discoveredSkills.set(cwd, skills);
      yield* SubscriptionRef.update(metadata, (state) =>
        state.draft.workspaceSnapshots?.some((entry) => entry.cwd === cwd)
          ? {
              ...state,
              draft: {
                ...state.draft,
                workspaceSnapshots: state.draft.workspaceSnapshots.map((entry) =>
                  entry.cwd === cwd ? { ...entry, skills } : entry,
                ),
              },
            }
          : state,
      );
    }
    const snapshot = yield* getSnapshot;
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    const resolvedSkills = skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [];
    return workspace
      ? { ...snapshot, slashCommands: workspace.slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      getSnapshot,
      refresh: managed.refresh.pipe(Effect.provideService(ManualUsageRefresh, true)),
      refreshUsage: refreshUsage(true),
    },
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    // The new sign-in may be another account. Clear and republish its limits so a failed read
    // cannot fall back to them; the session start then reads the new account's limits.
    onSignedIn: resetUsage.pipe(
      Effect.andThen(
        SubscriptionRef.update(metadata, (state) => {
          const { usageLimits: _previousAccount, ...draft } = state.draft;
          const { email: _previousEmail, ...authWithoutEmail } = draft.auth;
          return {
            ...state,
            accountMismatchMessage: undefined,
            connectionFailureMessage: undefined,
            draft: { ...draft, auth: authWithoutEmail },
          };
        }),
      ),
      Effect.andThen(
        Deferred.await(republish).pipe(
          Effect.flatten,
          Effect.provideService(PublishingUsage, true),
        ),
      ),
      Effect.asVoid,
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    onConnectionFailure: SubscriptionRef.update(metadata, (state) => {
      if (
        !settings.enabled ||
        state.accountMismatchMessage ||
        state.draft.auth.status === "unauthenticated"
      )
        return state;
      const connectionFailureMessage =
        "Antigravity is temporarily unavailable. Reconnect to try again.";
      return {
        ...state,
        authRevision: state.authRevision + 1,
        connectionFailureMessage,
        draft: {
          ...state.draft,
          status: "warning" as const,
          message: connectionFailureMessage,
        },
      };
    }),
    onAccountMismatch: Effect.fn("AntigravityProvider.onAccountMismatch")(function* (
      message: string,
    ) {
      if (!settings.enabled) return;
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* SubscriptionRef.update(metadata, (state) => ({
        ...state,
        authRevision: state.authRevision + 1,
        accountMismatchMessage: message,
        draft: {
          ...state.draft,
          status: "error" as const,
          message,
          checkedAt: updatedAt,
        },
      }));
    }),
    snapshotForCwd,
  };
});
