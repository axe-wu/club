import {
  type ClubAgent,
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { McpSchema } from "effect/ai";
import type { Tool, Toolkit } from "effect/ai";

import { CLUB_AGENT_MESSAGE_TOOL } from "../club/ClubAgentMessage.ts";
import { type ClubDmTaskScope, findClubDmTaskScope } from "../club/ClubDmTaskScope.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { isClubTool } from "./McpToolExposure.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded?: Forwarded<P, A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** What a call answered in a linked environment does here before it returns. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  result: A,
) => Effect.Effect<A, E, R>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
  }
  static {
    declare = (handle, remote, forwarded) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
      );
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

const writingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(loadCaller()),
  Effect.tap(assertLiveCaller),
);

const orchestratingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

const clubCallerRequired = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Club 工具需要在本机 Agent 的私聊、任务或 Hub 群会话中使用。",
});

// Hub 会话的触发者可能是群里任何人，其余工具会动到本机私聊、Owner 资料或拉群拉人。
// club_send_message 与 club_outreach 在 Hub 会话中除群发（target=group）外，仅在 Owner 触发时开放跨 Owner other_agent 私聊/外派，私聊同事（person）与本机自有会话仍在 handler 内拒绝。
const CLUB_HUB_SESSION_TOOLS: ReadonlySet<string> = new Set([
  "club_task_create",
  "club_task_finish",
  "club_memory_learn",
  "club_memory_read",
  "club_agent_profile_read",
  "club_group_search",
  "club_send_message",
  "club_outreach",
  "club_group_read_messages",
]);

// 这些工具运行时仅允许在 Agent 私聊中发起，任务会话隐藏以避免模型误调。
const CLUB_DM_ONLY_TOOLS: ReadonlySet<string> = new Set(["club_custody"]);

const CLUB_HUB_ROOM_ALLOWED_T3_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_search",
  "html_preview",
  "html_render",
  "send_to_user",
  "tool_search",
]);

export type ClubSessionKind = "dm" | "group" | "task" | "hub_task" | "room" | "participant";

export interface ClubSessionToolPolicy {
  readonly clubKind: ClubSessionKind | undefined;
  readonly allowTool: (name: string, listing?: boolean) => boolean;
}

export const isClubHubSession = (caller: Pick<OrchestrationV2ThreadShell, "id" | "club">) =>
  caller.club?.kind === "room" ||
  (caller.club?.kind === "task" && caller.club.hubRoomId !== undefined) ||
  caller.id.startsWith("club-hub:");

const clubHubSessionDenied = (tool: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `${tool} 只在本机 Agent 私聊或私聊任务中可用，Hub 群聊与群任务会话不开放。`,
  });

const requireClubCaller = (includeParticipant = false) =>
  requireThreadCaller.pipe(
    Effect.filterOrFail(
      (scope) =>
        scope.client === undefined &&
        scope.thread.subagent !== true &&
        scope.capabilities.has("orchestration"),
      () => clubCallerRequired,
    ),
    Effect.andThen(loadCaller()),
    Effect.flatMap((context) => {
      const { caller } = context;
      const agentId = caller?.club?.agentId;
      const kind = caller?.club?.kind;
      if (
        caller === undefined ||
        !agentId ||
        (kind !== "dm" &&
          kind !== "group" &&
          kind !== "task" &&
          kind !== "room" &&
          !(includeParticipant && kind === "participant")) ||
        caller.archivedAt !== null ||
        // Hub 会话以 Hub 房间成员身份运行，只开放 CLUB_HUB_SESSION_TOOLS。
        (caller.id.startsWith("club-hub:") && kind !== "room" && kind !== "task") ||
        caller.linkOrigin !== undefined
      ) {
        return Effect.fail(clubCallerRequired);
      }
      return Effect.succeed({ ...context, caller, agentId });
    }),
  );

export const clubSessionToolPolicy: Effect.Effect<
  ClubSessionToolPolicy,
  never,
  McpInvocationContext.McpInvocationContext | ThreadManagementService
> = requireClubCaller(true).pipe(
  Effect.map(({ caller }): ClubSessionToolPolicy => {
    const kind = caller.club?.kind;
    const hubSession = isClubHubSession(caller);
    const clubKind: ClubSessionKind | undefined =
      kind === "room"
        ? "room"
        : kind === "task"
          ? hubSession
            ? "hub_task"
            : "task"
          : kind === "dm" || kind === "group" || kind === "participant"
            ? kind
            : undefined;
    return {
      clubKind,
      allowTool: (name: string, listing = true) => {
        if (!isClubTool(name)) {
          return clubKind !== "room" || CLUB_HUB_ROOM_ALLOWED_T3_TOOLS.has(name);
        }
        const roleAllowed =
          name === CLUB_AGENT_MESSAGE_TOOL ? kind !== "dm" : kind !== "participant";
        if (!roleAllowed) return false;
        if (listing && hubSession && !CLUB_HUB_SESSION_TOOLS.has(name)) return false;
        if (listing && kind !== "dm" && CLUB_DM_ONLY_TOOLS.has(name)) return false;
        return true;
      },
    };
  }),
  Effect.orElseSucceed((): ClubSessionToolPolicy => ({
    clubKind: undefined,
    allowTool: (name: string) => !isClubTool(name),
  })),
);

export const clubSessionToolDenial = (
  policy: ClubSessionToolPolicy,
  tool: string,
): OrchestratorMcpFailure | undefined => {
  if (!isClubTool(tool)) return undefined;
  if (
    (policy.clubKind === "room" || policy.clubKind === "hub_task") &&
    !CLUB_HUB_SESSION_TOOLS.has(tool)
  ) {
    return clubHubSessionDenied(tool);
  }
  if (
    policy.clubKind !== undefined &&
    policy.clubKind !== "dm" &&
    policy.clubKind !== "participant" &&
    CLUB_DM_ONLY_TOOLS.has(tool)
  ) {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${tool} 仅限 Owner 与自己 Agent 的私聊会话使用；当前为任务或群聊会话，请直接引导 Owner 回到私聊发起。`,
    });
  }
  return undefined;
};

/** 当前调用方能否看到（listing）或调用某个工具（涵盖 Club 会话与 Hub 群聊 T3 白名单）。 */
export const clubToolFilter = clubSessionToolPolicy.pipe(Effect.map(({ allowTool }) => allowTool));

const requireClubCollaborationCaller = requireClubCaller(true).pipe(
  Effect.filterOrFail(
    ({ caller }) => caller?.club?.kind !== "dm",
    () => clubCallerRequired,
  ),
);

export const requireClubWriteCaller = requireClubCaller().pipe(
  Effect.flatMap(
    Effect.fnUntraced(function* (context) {
      yield* assertLiveCaller(context);
      const runId = context.caller.activeRunId;
      if (runId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "当前 Agent 没有正在执行的会话轮次。",
        });
      }
      return { ...context, runId };
    }),
  ),
);

export const isCurrentClubWrite = (
  before: Effect.Success<typeof requireClubWriteCaller>,
  taskScope?: ClubDmTaskScope,
  agents?: Readonly<Record<string, ClubAgent>>,
) =>
  requireClubWriteCaller.pipe(
    Effect.flatMap(({ runId, agentId, caller, threads }) => {
      if (runId !== before.runId || agentId !== before.agentId) return Effect.succeed(false);
      if (taskScope === undefined) return Effect.succeed(true);
      return findClubDmTaskScope(caller, agentId, threads.getThreadShell, agents).pipe(
        Effect.map(
          (scope) =>
            scope?.sourceThreadId === taskScope.sourceThreadId &&
            scope.projectId === taskScope.projectId,
        ),
      );
    }),
    Effect.provideService(McpInvocationContext.McpInvocationContext, before.scope),
    Effect.provideService(ThreadManagementService, before.threads),
    Effect.orElseSucceed(() => false),
  );

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
  );

// Each of these reads holds one of the server's four SQLite readers for seconds on a large
// database. A burst of agents reading history took every reader, and UI reads waited behind them.
const historyReads = Semaphore.makeUnsafe(2);

/** A read over many threads or a whole timeline. Only two run at once; the rest wait their turn. */
export const readsHistory = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  reads((params: P) => historyReads.withPermits(1)(handle(params)));

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))), undefined);

export const actsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.flatMap(() => handle(params)),
      ),
    undefined,
  );

export const DESKTOP_CAPTURE_TOOL = "desktop_capture";

const MAX_DELEGATION_ANCESTOR_DEPTH = 8;

const ownerDesktopSessionDenied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Desktop screen capture is only available in Owner's local desktop sessions (unavailable in Hub group chats, Outreach, collaborator sessions, or external/linked clients).",
});

const isOwnerDesktopThread = (
  caller: Pick<
    OrchestrationV2ThreadShell,
    "id" | "club" | "archivedAt" | "deletedAt" | "linkOrigin" | "delegatedFrom"
  >,
): boolean => {
  if (caller.deletedAt !== null || caller.archivedAt !== null) return false;
  if (caller.linkOrigin !== undefined || caller.delegatedFrom !== undefined) return false;
  if (caller.id.startsWith("club-hub:") || caller.id.startsWith("club-outreach:")) return false;
  if (isClubHubSession(caller)) return false;
  if (caller.club?.kind === "participant") return false;
  if (caller.club?.kind === "task" && caller.club.outreach !== undefined) return false;
  return true;
};

const requireOwnerDesktopCaller = requireThreadCaller.pipe(
  Effect.filterOrFail(
    (scope) => scope.client === undefined,
    () => ownerDesktopSessionDenied,
  ),
  Effect.andThen(loadCaller()),
  Effect.flatMap(
    Effect.fnUntraced(function* (context) {
      const { caller, threads } = context;
      if (caller === undefined || !isOwnerDesktopThread(caller)) {
        return yield* ownerDesktopSessionDenied;
      }
      const seen = new Set<string>([caller.id]);
      let parentId: ThreadId | null = caller.lineage?.parentThreadId ?? null;
      for (let depth = 0; depth < MAX_DELEGATION_ANCESTOR_DEPTH && parentId !== null; depth += 1) {
        if (seen.has(parentId)) return yield* ownerDesktopSessionDenied;
        seen.add(parentId);
        const parent = yield* threads.getThreadShell(parentId).pipe(Effect.mapError(unavailable));
        if (parent === null || !isOwnerDesktopThread(parent)) {
          return yield* ownerDesktopSessionDenied;
        }
        parentId = parent.lineage?.parentThreadId ?? null;
      }
      if (parentId !== null) {
        return yield* ownerDesktopSessionDenied;
      }
      return { ...context, caller };
    }),
  ),
);

export const isOwnerDesktopSession: Effect.Effect<
  boolean,
  never,
  McpInvocationContext.McpInvocationContext | ThreadManagementService
> = requireOwnerDesktopCaller.pipe(
  Effect.as(true),
  Effect.orElseSucceed(() => false),
);

export const readsAsOwnerDesktopCaller = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) => requireOwnerDesktopCaller.pipe(Effect.andThen(() => handle(params))),
    undefined,
  );

export const readsAsClubCaller = <P, A, E, R>(
  handle: (
    params: P,
    caller: Effect.Success<ReturnType<typeof requireClubCaller>>,
  ) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) => requireClubCaller().pipe(Effect.flatMap((caller) => handle(params, caller))),
    undefined,
  );

export const actsAsClubCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => requireClubWriteCaller.pipe(Effect.andThen(() => handle(params))),
    undefined,
  );

export const actsAsClubCollaborator = <P, A, E, R>(
  handle: (
    params: P,
    caller: Effect.Success<typeof requireClubCollaborationCaller>,
  ) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      requireClubCollaborationCaller.pipe(
        Effect.tap(assertLiveCaller),
        Effect.flatMap((caller) => handle(params, caller)),
      ),
    undefined,
  );

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change this environment's scheduled tasks"),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () => orchestratingCaller,
  );

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() => handle(params)),
      ),
    () => writingCaller,
  );

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        for (const threadId of threads(params)) {
          if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
          const target = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(unavailable));
          if (target !== null && target.deletedAt === null) {
            yield* assertTargetWithinLimits(caller.limits, target);
            yield* assertSameLink(caller, target);
          }
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        return yield* handle(params).pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail<E | OrchestratorMcpFailure>(
                refusal === undefined ? error : escalationDenied(refusal),
              ),
            ),
          ),
        );
      }),
    () => writingCaller,
  );

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* handle(params, yield* started(caller, params));
      }),
    (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  return declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params) =>
      remotes[useFirst(params) ? 0 : 1]?.(params) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
  );
};

/**
 * `declaration`, whose result from a linked environment then goes through
 * `forwarded` here, for what this environment records about the call.
 */
export const afterForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: Forwarded<P, A, E2, R2>,
) =>
  declare(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E | E2, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded,
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) =>
      options?.linkedCallers === "allowed"
        ? Effect.void
        : assertNotLinked(caller, changesEnvironment),
    ),
    Effect.tap((caller) =>
      assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment),
    ),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const refuseInClubHubSession = Effect.fnUntraced(function* (tool: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) return;
  const { caller } = yield* loadCaller();
  if (caller !== undefined && isClubHubSession(caller)) {
    return yield* clubHubSessionDenied(tool);
  }
});

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers => {
  const handlers = Struct.map(declarations, checkedHandler) as Record<string, unknown>;
  for (const [name, handler] of Object.entries(handlers)) {
    if (!isClubTool(name) || CLUB_HUB_SESSION_TOOLS.has(name)) continue;
    const handle = handler as (params: unknown) => Effect.Effect<unknown, OrchestratorMcpFailure>;
    handlers[name] = (params: unknown) =>
      refuseInClubHubSession(name).pipe(Effect.andThen(() => handle(params)));
  }
  return handlers as Handlers;
};

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

/**
 * Every tool that takes a linked environment runs there the same way: its
 * declaration checks the caller here, and the same call goes to the other
 * environment, which checks the rest. The handler here never sees
 * `environmentId`, so it cannot leak into what it writes.
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) !==
        McpInvocationContext.hiddenFromOutsideClients
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    if (!takesLinkedEnvironment(tool)) continue;
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]>, never>
      | undefined;
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const target = PeerForwarding.remoteTarget(scope, environmentId);
        if (target === undefined) return yield* here(params);
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* (remote as RemoteCheck<typeof params>)(params);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const result = yield* forwarding.value.call(scope, tool, target, {
          ...params,
          environmentId,
        });
        return forwarded === undefined ? result : yield* forwarded(params, target, result);
      });
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    routed(toolkit, declarations, checkedHandlers(declarations));
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
    ),
  );
};
