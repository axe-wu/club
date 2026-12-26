import {
  AuthDiagnosticsReadScope,
  EnvironmentId,
  type AuthSessionState,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSource,
  type UsageBucket,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { BearerConnectionTarget } from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  createUsageWindowAtomFamily,
  mergeAnsweredUsage,
  refreshUsage,
  refreshUsageLimits,
  usageWindowKey,
} from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise(() => get(environmentId).rates.promise).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("usage window", () => {
  const auth = {
    policy: "remote-reachable",
    sessionCookieName: "t3_session",
    bootstrapMethods: [],
    sessionMethods: [],
  } satisfies AuthSessionState["auth"];
  const connected = (ids: readonly EnvironmentId[]) =>
    Atom.make(
      new Map(
        ids.map((environmentId) => [
          environmentId,
          {
            entry: {
              target: new BearerConnectionTarget({
                environmentId,
                label: environmentId,
                connectionId: "usage-window-connection-" + environmentId,
              }),
            },
            connection: { phase: "connected" },
          } as EnvironmentPresentation,
        ]),
      ),
    );

  it.each([0, 117])(
    "reads the shared Codex home once to distinguish a cached copy from %i new tokens",
    (added) => {
      const registry = AtomRegistry.make();
      registries.push(registry);
      const ids = [EnvironmentId.make("full"), EnvironmentId.make("old")];
      const presentations = connected(ids);
      const session = Atom.make(
        AsyncResult.success({
          authenticated: true,
          auth,
          scopes: [AuthDiagnosticsReadScope],
        } satisfies AuthSessionState),
      );
      const active: UsageSource = {
        fingerprint: {
          provider: "codex",
          hostId: "host",
          resolvedHomePath: "/home/sessions",
          volumeId: "live",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      };
      const archive: UsageSource = {
        ...active,
        codexArchiveOf: active.fingerprint.resolvedHomePath,
        fingerprint: { ...active.fingerprint, resolvedHomePath: "/archive", volumeId: "archive" },
      };
      const usage = (source: UsageSource, tokens: number): UsageBucket => ({
        provider: "codex",
        sourcePath: source.fingerprint.resolvedHomePath,
        day: input.sinceDay,
        model: "model",
        records: 1,
        sessions: 1,
        totals: {
          uncachedInputTokens: tokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        costUsd: 0,
        cacheSavingsUsd: 0,
        costSource: "unpriced",
        unpricedRecords: 1,
      });
      let reads = 0;
      const full = Atom.make(() => {
        const live = ++reads > 1 && added !== 0;
        return AsyncResult.success<UsageSummary>({
          ...summary,
          sources: [live ? active : { ...active, scannedFiles: 0, distinctSessions: 0 }, archive],
          buckets: [usage(archive, 234), ...(live ? [usage(active, added)] : [])],
        });
      });
      const old = Atom.make<AsyncResult.AsyncResult<UsageSummary, never>>(AsyncResult.initial());
      const filter = Atom.make<UsageModelFilter | undefined>(undefined);
      const window = createUsageWindowAtomFamily({
        presentations: { presentationsAtom: presentations },
        environmentSession: { sessionStateAtom: () => session },
        server: {
          usageSummary: ({ environmentId }) => (environmentId === ids[0] ? full : old),
          usageModelFilterAtom: () => filter,
        },
        reportFailure: () => "read failed",
        labelPrefix: "test",
      })(usageWindowKey(input));
      const unmount = registry.mount(window);
      expect(mergeAnsweredUsage(registry.get(window)).totalTokens).toBe(234);
      expect(reads).toBe(1);
      // The later legacy answer is identical in both cases. Even if the
      // complete server's clock stays behind, this answer prompts one read.
      registry.set(
        old,
        AsyncResult.success({
          ...summary,
          readAt: "2026-09-05T12:00:01Z",
          sources: [{ ...active }],
          buckets: [usage(active, 117)],
        }),
      );
      expect(mergeAnsweredUsage(registry.get(window))).toMatchObject({
        totalTokens: 234 + added,
        sessions: added ? 2 : 1,
      });
      expect(reads).toBe(2);
      unmount();
    },
  );

  it("opens usage reads only for an authorized session and applies its configured model filter", () => {
    const registry = AtomRegistry.make();
    registries.push(registry);
    const environmentId = EnvironmentId.make("usage-window-test");
    const session = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
      AsyncResult.initial(),
    );
    const presentations = connected([environmentId]);
    const filter = {
      include: [{ provider: "codex", model: "test-model" }],
    } satisfies UsageModelFilter;
    const usageSummary = vi.fn(
      (_target: { environmentId: EnvironmentId; input: UsageSummaryInput }) =>
        Atom.make(AsyncResult.success(summary)),
    );
    const window = createUsageWindowAtomFamily({
      presentations: { presentationsAtom: presentations },
      environmentSession: { sessionStateAtom: () => session },
      server: {
        usageSummary,
        usageModelFilterAtom: () => Atom.make<UsageModelFilter | undefined>(filter),
      },
      reportFailure: () => "Usage read failed",
      labelPrefix: "test",
    })(usageWindowKey(input));

    expect(registry.get(window)[0]).toMatchObject({ isPending: true, canReadDiagnostics: false });
    registry.set(session, AsyncResult.success({ authenticated: true, auth, scopes: [] }));
    expect(registry.get(window)[0]).toMatchObject({ isPending: false, canReadDiagnostics: false });
    expect(usageSummary).not.toHaveBeenCalled();

    registry.set(
      session,
      AsyncResult.success({
        authenticated: true,
        auth,
        scopes: [AuthDiagnosticsReadScope],
      }),
    );
    expect(registry.get(window)[0]).toMatchObject({ canReadDiagnostics: true, summary });
    expect(usageSummary).toHaveBeenCalledWith({
      environmentId,
      input: { ...input, modelFilter: filter },
    });
  });
});

describe("manual usage refresh", () => {
  it.each(["success", "failure"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });

  it("settles when an environment disconnects during the rescan", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await entry.scanStarted.promise;
    registry.set(entry.presentation, null);
    await refreshing;
  });

  it("waits for healthy environments without waiting for a recovering environment", async () => {
    const { registry, environments, refresh } = harness(["healthy", "recovering"]);
    const [healthy, recovering] = environments;
    registry.set(recovering!.presentation, null);
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    for (const entry of environments) entry.rates.resolve(AsyncResult.success(pricing));
    await healthy!.scanStarted.promise;
    expect(finished).toBe(false);
    healthy!.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("replaces a scan that started before pricing was refreshed", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let reads = 0;
    const rescanned = Promise.withResolvers<void>();
    const query = Atom.make(
      Effect.promise(() => {
        reads += 1;
        if (reads > 1) {
          rescanned.resolve();
          return Promise.resolve(summary);
        }
        return new Promise<UsageSummary>(() => {});
      }),
    );
    entry.query = query;
    const unmount = registry.mount(query);
    expect(reads).toBe(1);
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await rescanned.promise;
    await refreshing;
    expect(reads).toBe(2);
    unmount();
  });
});

describe("limits refresh cooldown", () => {
  it("shares an in-flight check and skips duplicate automatic refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("old limits");
    expect(newCheck).not.toHaveBeenCalled();
  });
});
