import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:preferences",
        thread: {
          threadId,
          providerSessionId: "provider:preferences",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("toggles default agent browser only when ego lite is installed on the environment", () =>
  Effect.gen(function* () {
    const runWithCapability = (egoLiteBrowser: boolean, targetValue: boolean) =>
      Effect.gen(function* () {
        const stored = yield* Ref.make(DEFAULT_SERVER_SETTINGS);
        const layerDependencies = Layer.mergeAll(
          ThreadCommandExecutor.layer,
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId,
            requestNamespace: "provider:preferences",
            thread: {
              threadId,
              providerSessionId: "provider:preferences",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
          }),
          Layer.mock(Environment.ServerEnvironment)({
            getDescriptor: Effect.succeed({
              environmentId,
              label: "Test",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "0.0.0",
              capabilities: { repositoryIdentity: false, egoLiteBrowser },
            }),
          }),
          Layer.mock(Settings.ServerSettingsService)({
            getSettings: Ref.get(stored),
            updateSettings: (patch) =>
              Ref.updateAndGet(stored, (current) => ({
                ...current,
                ...(patch.agentBrowserUseEgoLite !== undefined
                  ? { agentBrowserUseEgoLite: patch.agentBrowserUseEgoLite }
                  : {}),
              })),
          }),
        );
        return yield* Effect.gen(function* () {
          const toolkit = yield* EnvironmentToolkit;
          const result = yield* toolkit
            .handle("t3_environment_preferences_update", { agentBrowserUseEgoLite: targetValue })
            .pipe(Stream.unwrap, Stream.runCollect);
          return {
            result: result.at(-1)?.result,
            stored: yield* Ref.get(stored),
          };
        }).pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
              Layer.provideMerge(layerDependencies),
            ),
          ),
        );
      });

    const denied = yield* runWithCapability(false, true);
    expect(denied.result).toMatchObject({ code: "invalid_request" });
    expect(denied.stored.agentBrowserUseEgoLite).toBe(false);

    const enabled = yield* runWithCapability(true, true);
    expect(enabled.result).toMatchObject({ agentBrowserUseEgoLite: true });
    expect(enabled.stored.agentBrowserUseEgoLite).toBe(true);

    const reset = yield* runWithCapability(false, false);
    expect(reset.result).toMatchObject({ agentBrowserUseEgoLite: false });
    expect(reset.stored.agentBrowserUseEgoLite).toBe(false);
  }),
);
