import {
  EnvironmentId,
  EventId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { createEnvironmentThreadStateAtoms, type EnvironmentThreadState } from "./threads.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const THREAD_ID = v2ThreadId;
const THREAD: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};
const SNAPSHOT: OrchestrationV2ThreadDetailSnapshot = { snapshotSequence: 7, projection: THREAD };

const makeHarness = Effect.fn("TestThreadAtoms.makeHarness")(function* (options?: {
  readonly snapshot?: OrchestrationV2ThreadDetailSnapshot;
  readonly socketSnapshot?: false;
}) {
  const subscriptions = yield* Queue.unbounded<{
    readonly afterSequence: number | undefined;
    readonly events: Queue.Queue<OrchestrationV2ThreadStreamItem>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  const olderLoads = yield* Queue.unbounded<{
    readonly cursor: string | null;
    readonly response: Deferred.Deferred<OrchestrationV2ThreadHistoryPage>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  const snapshot = options?.snapshot ?? SNAPSHOT;
  let httpLoads = 0;
  let diskLoads = 0;
  let opened = 0;
  let active = 0;
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly afterSequence?: number }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const closed = yield* Deferred.make<void>();
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              opened += 1;
              active += 1;
            }),
            () =>
              Effect.sync(() => {
                active -= 1;
              }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
          );
          yield* Queue.offer(subscriptions, { afterSequence: input.afterSequence, events, closed });
          // Like a paging server, a fresh subscribe opens with the bounded snapshot.
          if (input.afterSequence === undefined && options?.socketSnapshot !== false) {
            yield* Queue.offer(events, { kind: "snapshot", ...snapshot });
          }
          return Stream.fromQueue(events);
        }),
      ),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed({
      threadResumeCompletionMarker: true,
      threadSnapshotPagination: true,
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl: TARGET.httpBaseUrl,
        socketUrl: TARGET.wsBaseUrl,
        httpAuthorization: null,
        target: TARGET,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map(),
    ),
    networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
    start: Effect.void,
    register: () => Effect.die("Unexpected environment registration"),
    assertKnownAddress: () => Effect.die("Unexpected address check"),
    reconcilePlatform: () => Effect.die("Unexpected environment reconciliation"),
    remove: () => Effect.die("Unexpected environment removal"),
    removeRoute: () => Effect.die("Unexpected route removal"),
    reorderRoutes: () => Effect.die("Unexpected route reorder"),
    removeRelayEnvironments: () => Effect.die("Unexpected environment removal"),
    retryNow: () => Effect.void,
    setEnabled: () => Effect.die("Unexpected environment toggle"),
    setCompatibility: () => Effect.die("Unexpected compatibility update"),
    state: () => SubscriptionRef.get(supervisor.state),
    stateChanges: () => SubscriptionRef.changes(supervisor.state),
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    runStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  });
  const historyController = yield* Effect.service(
    ThreadHistoryController.ThreadHistoryController,
  ).pipe(Effect.provide(ThreadHistoryController.layer));
  const historyHttpClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
      const closed = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
      yield* Queue.offer(olderLoads, { cursor: url.searchParams.get("cursor"), response, closed });
      const page = yield* Deferred.await(response);
      return HttpClientResponse.fromWeb(request, Response.json(page));
    }).pipe(Effect.scoped),
  );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(ThreadHistoryController.ThreadHistoryController, historyController),
      Layer.succeed(HttpClient.HttpClient, historyHttpClient),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () =>
            Effect.sync(() => {
              diskLoads += 1;
              return Option.none();
            }),
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ThreadSnapshotLoader.ThreadSnapshotLoader,
        ThreadSnapshotLoader.ThreadSnapshotLoader.of({
          load: () =>
            Effect.sync(() => {
              httpLoads += 1;
              return {
                _tag: "present" as const,
                snapshot,
                ...(snapshot.historyCursor === undefined
                  ? {}
                  : {
                      history: {
                        historyCursor: snapshot.historyCursor,
                        hasMoreHistory: snapshot.hasMoreHistory ?? false,
                        latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal ?? null,
                      },
                    }),
              };
            }),
        }),
      ),
    ),
  );
  const raw = createEnvironmentThreadStateAtoms(runtime);
  const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
  const ref = { environmentId: TARGET.environmentId, threadId: THREAD_ID };
  const stateAtom = details.stateAtom(ref);
  const makeRegistry = Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make({ defaultIdleTTL: 60_000, timeoutResolution: 1 })),
    (registry) => Effect.sync(() => registry.dispose()),
  );
  const registry = yield* makeRegistry;

  return {
    registry,
    makeRegistry,
    rawAtoms: raw,
    stateAtom,
    details,
    ref,
    subscriptions,
    olderLoads,
    loadEarlier: (threadId: ThreadId = THREAD_ID) =>
      historyController.loadEarlier(TARGET.environmentId, threadId),
    counts: () => ({ httpLoads, diskLoads, opened, active }),
  };
});

function observeState(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

function currentThread(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<EnvironmentThreadState>,
) {
  return Option.getOrThrow(registry.get(atom).data);
}

describe("createEnvironmentThreadStateAtoms", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.effect("keeps warm data and resumes a completed cursor without loading another snapshot", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const unmount = h.registry.mount(h.stateAtom);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(first.events, {
        kind: "event",
        sequence: 8,
        event: {
          id: EventId.make("metadata-1"),
          type: "thread.metadata-updated",
          threadId: THREAD_ID,
          occurredAt: THREAD.thread.updatedAt,
          payload: { ...THREAD.thread, title: "Retained title" },
        },
      });
      yield* Queue.offer(first.events, { kind: "synchronized" });
      yield* observeState(h.registry, h.stateAtom, (state) => state.status === "live");
      const before = currentThread(h.registry, h.stateAtom);
      unmount();
      yield* Deferred.await(first.closed);
      const remount = h.registry.mount(h.stateAtom);
      expect(currentThread(h.registry, h.stateAtom)).toBe(before);
      const next = yield* Queue.take(h.subscriptions);
      expect(next.afterSequence).toBe(8);
      expect(h.counts()).toEqual({ httpLoads: 0, diskLoads: 1, opened: 2, active: 1 });
      remount();
      yield* Deferred.await(next.closed);
    }),
  );

  it.effect("cancels older-page work on unmount and permits it again on a warm return", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        snapshot: {
          ...SNAPSHOT,
          historyCursor: "older-1",
          hasMoreHistory: true,
        },
      });
      const unmount = h.registry.mount(h.stateAtom);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(first.events, { kind: "synchronized" });
      yield* observeState(h.registry, h.stateAtom, (state) => state.status === "live");
      const loading = yield* h.loadEarlier().pipe(Effect.forkScoped);
      const older = yield* Queue.take(h.olderLoads);
      expect(h.registry.get(h.stateAtom).history.loading).toBe(true);
      unmount();
      yield* Deferred.await(first.closed);
      yield* Deferred.await(older.closed);
      yield* Fiber.await(loading);
      const remount = h.registry.mount(h.stateAtom);
      const next = yield* Queue.take(h.subscriptions);
      expect(h.registry.get(h.stateAtom).history.loading).toBe(false);
      const retrying = yield* h.loadEarlier().pipe(Effect.forkScoped);
      const retried = yield* Queue.take(h.olderLoads);
      expect(retried.cursor).toBe("older-1");
      expect(h.counts().httpLoads).toBe(0);
      remount();
      yield* Deferred.await(next.closed);
      yield* Deferred.await(retried.closed);
      yield* Fiber.await(retrying);
    }),
  );

  it.effect("opens from the bounded socket snapshot without HTTP and merges older history", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ socketSnapshot: false });
      const unmount = h.registry.mount(h.stateAtom);
      const subscription = yield* Queue.take(h.subscriptions);
      expect(subscription.afterSequence).toBeUndefined();

      yield* Queue.offer(subscription.events, {
        kind: "snapshot",
        snapshotSequence: 12,
        projection: THREAD,
        historyCursor: "socket-older-1",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 4,
      });
      yield* Queue.offer(subscription.events, { kind: "synchronized" });
      yield* observeState(
        h.registry,
        h.stateAtom,
        (state) => state.status === "live" && state.history.historyCursor === "socket-older-1",
      );

      const loading = yield* h.loadEarlier().pipe(Effect.forkScoped);
      const request = yield* Queue.take(h.olderLoads);
      expect(request.cursor).toBe("socket-older-1");
      const olderItem = {
        id: TurnItemId.make("socket-fallback-older-item"),
        type: "command_execution" as const,
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: "Earlier command",
        input: "pwd",
        output: "/workspace",
        exitCode: 0,
        startedAt: THREAD.thread.createdAt,
        completedAt: THREAD.thread.createdAt,
        updatedAt: THREAD.thread.createdAt,
      };
      yield* Deferred.succeed(request.response, {
        snapshotSequence: 12,
        items: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: THREAD_ID,
            sourceItemId: olderItem.id,
            item: olderItem,
          },
        ],
        nextCursor: null,
        hasMoreHistory: false,
      });
      expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });

      const state = h.registry.get(h.stateAtom);
      expect(Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId)).toEqual(
        [olderItem.id],
      );
      expect(state.history).toMatchObject({
        historyCursor: null,
        hasMoreHistory: false,
        loading: false,
        error: null,
        expanded: true,
        latestLocalTurnOrdinal: 4,
      });
      expect(h.counts().httpLoads).toBe(0);

      unmount();
      yield* Deferred.await(subscription.closed);
    }),
  );
});

it.effect("keeps snapshot boundaries and completion markers ordered inside a replay batch", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const unmount = h.registry.mount(h.stateAtom);
    const first = yield* Queue.take(h.subscriptions);
    const title = (sequence: number, value: string): OrchestrationV2ThreadStreamItem => ({
      kind: "event",
      sequence,
      event: {
        id: EventId.make(`batch-title-${sequence}`),
        type: "thread.metadata-updated",
        threadId: THREAD_ID,
        occurredAt: THREAD.thread.updatedAt,
        payload: { ...THREAD.thread, title: value },
      },
    });
    yield* Queue.offerAll(first.events, [
      title(8, "Before snapshot"),
      {
        kind: "snapshot",
        snapshotSequence: 20,
        projection: THREAD,
        historyCursor: "older-batch",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 10,
      },
      title(21, "After snapshot"),
      title(19, "Stale replay"),
      { kind: "synchronized" },
    ]);
    const state = yield* observeState(h.registry, h.stateAtom, (value) => value.status === "live");
    expect(Option.getOrThrow(state.data).thread.title).toBe("After snapshot");
    expect(state.history.historyCursor).toBe("older-batch");
    expect(state.history.latestLocalTurnOrdinal).toBe(10);
    unmount();
    yield* Deferred.await(first.closed);
    const remount = h.registry.mount(h.stateAtom);
    const next = yield* Queue.take(h.subscriptions);
    expect(next.afterSequence).toBe(21);
    remount();
    yield* Deferred.await(next.closed);
  }),
);

it.effect("evicts oldest idle thread resume snapshots beyond the LRU retention limit", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const openAndUnmount = (index: number) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread-lru-${index}`);
        const atom = h.details.stateAtom({ environmentId: TARGET.environmentId, threadId });
        const unmount = h.registry.mount(atom);
        const sub = yield* Queue.take(h.subscriptions);
        yield* Queue.offerAll(sub.events, [
          {
            kind: "snapshot",
            snapshotSequence: 10 + index,
            projection: {
              ...THREAD,
              thread: { ...THREAD.thread, id: threadId },
            },
          },
          { kind: "synchronized" },
        ]);
        yield* observeState(h.registry, atom, (value) => value.status === "live");
        unmount();
        yield* Deferred.await(sub.closed);
        return threadId;
      });

    const ids: Array<ThreadId> = [];
    for (let i = 0; i < 22; i += 1) {
      ids.push(yield* openAndUnmount(i));
    }

    // Oldest idle thread (0) was evicted so remounting starts cold without afterSequence.
    const oldestAtom = h.details.stateAtom({
      environmentId: TARGET.environmentId,
      threadId: ids[0]!,
    });
    const unmountOldest = h.registry.mount(oldestAtom);
    const oldestSub = yield* Queue.take(h.subscriptions);
    expect(oldestSub.afterSequence).toBeUndefined();
    unmountOldest();
    yield* Deferred.await(oldestSub.closed);

    // Most recent idle thread (21) is still warm in memory and resumes from its sequence.
    const newestAtom = h.details.stateAtom({
      environmentId: TARGET.environmentId,
      threadId: ids[21]!,
    });
    const unmountNewest = h.registry.mount(newestAtom);
    const newestSub = yield* Queue.take(h.subscriptions);
    expect(newestSub.afterSequence).toBe(31);
    unmountNewest();
    yield* Deferred.await(newestSub.closed);
  }),
);

it.effect("releases the last idle thread snapshot once its idle TTL expires", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() =>
        AtomRegistry.make({
          defaultIdleTTL: 60_000,
          timeoutResolution: 1,
          scheduleTask: (task) => {
            queueMicrotask(task);
            return () => {};
          },
        }),
      ),
      (instance) => Effect.sync(() => instance.dispose()),
    );
    const threadId = ThreadId.make("thread-idle-ttl-release");
    const atom = h.details.stateAtom({ environmentId: TARGET.environmentId, threadId });
    const unmount = registry.mount(atom);
    const sub = yield* Queue.take(h.subscriptions);
    yield* Queue.offerAll(sub.events, [
      {
        kind: "snapshot",
        snapshotSequence: 42,
        projection: {
          ...THREAD,
          thread: { ...THREAD.thread, id: threadId },
        },
      },
      { kind: "synchronized" },
    ]);
    yield* observeState(registry, atom, (value) => value.status === "live");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      unmount();
      yield* Deferred.await(sub.closed);
      // Flush microtask-scheduled node removal and advance past the 30-minute idle TTL.
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30 * 60_000 + 1_000));
    } finally {
      vi.useRealTimers();
    }

    const remount = registry.mount(atom);
    const nextSub = yield* Queue.take(h.subscriptions);
    expect(nextSub.afterSequence).toBeUndefined();
    remount();
    yield* Deferred.await(nextSub.closed);
  }),
);

it.effect("retains expanded snapshots up to 600 items and enforces the 4000 visible-item cap", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const makeItems = (count: number) =>
      Array.from({ length: count }, (_, index) => {
        const id = TurnItemId.make(`item-${index}`);
        return {
          position: index,
          visibility: "local" as const,
          sourceThreadId: THREAD_ID,
          sourceItemId: id,
          item: {
            id,
            threadId: THREAD_ID,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status: "completed" as const,
            title: `Command ${index}`,
            startedAt: null,
            completedAt: null,
            updatedAt: THREAD.thread.updatedAt,
            type: "command_execution" as const,
            input: `cmd ${index}`,
            output: "ok",
            exitCode: 0,
          },
        };
      });

    // 1. Expanded thread with <= 600 visible items stays retained in idleResumes on unmount.
    const smallId = ThreadId.make("thread-expanded-small");
    const smallAtom = h.details.stateAtom({
      environmentId: TARGET.environmentId,
      threadId: smallId,
    });
    const unmountSmall = h.registry.mount(smallAtom);
    const smallSub = yield* Queue.take(h.subscriptions);
    yield* Queue.offerAll(smallSub.events, [
      {
        kind: "snapshot",
        snapshotSequence: 20,
        projection: {
          ...THREAD,
          thread: { ...THREAD.thread, id: smallId },
          visibleTurnItems: makeItems(1),
        },
        historyCursor: "page-1",
        hasMoreHistory: true,
      },
      { kind: "synchronized" },
    ]);
    yield* observeState(h.registry, smallAtom, (value) => value.status === "live");
    const loadSmallFiber = yield* h.loadEarlier(smallId).pipe(Effect.forkScoped);
    const smallLoad = yield* Queue.take(h.olderLoads);
    yield* Deferred.succeed(smallLoad.response, {
      snapshotSequence: 20,
      items: makeItems(100),
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(yield* Fiber.join(loadSmallFiber)).toEqual({ _tag: "loaded" });
    expect(h.registry.get(smallAtom).history.expanded).toBe(true);
    unmountSmall();
    yield* Deferred.await(smallSub.closed);

    const remountSmall = h.registry.mount(smallAtom);
    const smallResumeSub = yield* Queue.take(h.subscriptions);
    expect(smallResumeSub.afterSequence).toBe(20);
    remountSmall();
    yield* Deferred.await(smallResumeSub.closed);

    // 2. Expanded thread with > 600 visible items is released from idleResumes on unmount.
    const largeId = ThreadId.make("thread-expanded-large");
    const largeAtom = h.details.stateAtom({
      environmentId: TARGET.environmentId,
      threadId: largeId,
    });
    const unmountLarge = h.registry.mount(largeAtom);
    const largeSub = yield* Queue.take(h.subscriptions);
    yield* Queue.offerAll(largeSub.events, [
      {
        kind: "snapshot",
        snapshotSequence: 30,
        projection: {
          ...THREAD,
          thread: { ...THREAD.thread, id: largeId },
          visibleTurnItems: makeItems(1),
        },
        historyCursor: "page-1",
        hasMoreHistory: true,
      },
      { kind: "synchronized" },
    ]);
    yield* observeState(h.registry, largeAtom, (value) => value.status === "live");
    const loadLargeFiber = yield* h.loadEarlier(largeId).pipe(Effect.forkScoped);
    const largeLoad = yield* Queue.take(h.olderLoads);
    yield* Deferred.succeed(largeLoad.response, {
      snapshotSequence: 30,
      items: makeItems(601),
      nextCursor: null,
      hasMoreHistory: false,
    });
    expect(yield* Fiber.join(loadLargeFiber)).toEqual({ _tag: "loaded" });
    unmountLarge();
    yield* Deferred.await(largeSub.closed);

    const remountLarge = h.registry.mount(largeAtom);
    const largeResumeSub = yield* Queue.take(h.subscriptions);
    expect(largeResumeSub.afterSequence).toBeUndefined();
    remountLarge();
    yield* Deferred.await(largeResumeSub.closed);

    // 3. Total visible items across idle resumes is bounded to 4000 (9 * 500 = 4500 evicts oldest).
    const capIds: Array<ThreadId> = [];
    for (let i = 0; i < 9; i += 1) {
      const id = ThreadId.make(`thread-total-cap-${i}`);
      const atom = h.details.stateAtom({ environmentId: TARGET.environmentId, threadId: id });
      const unmount = h.registry.mount(atom);
      const sub = yield* Queue.take(h.subscriptions);
      yield* Queue.offerAll(sub.events, [
        {
          kind: "snapshot",
          snapshotSequence: 40 + i,
          projection: {
            ...THREAD,
            thread: { ...THREAD.thread, id },
            visibleTurnItems: makeItems(500),
          },
        },
        { kind: "synchronized" },
      ]);
      yield* observeState(h.registry, atom, (value) => value.status === "live");
      unmount();
      yield* Deferred.await(sub.closed);
      capIds.push(id);
    }

    const evictedCapAtom = h.details.stateAtom({
      environmentId: TARGET.environmentId,
      threadId: capIds[0]!,
    });
    const unmountEvictedCap = h.registry.mount(evictedCapAtom);
    const evictedCapSub = yield* Queue.take(h.subscriptions);
    expect(evictedCapSub.afterSequence).toBeUndefined();
    unmountEvictedCap();
    yield* Deferred.await(evictedCapSub.closed);

    const keptCapAtom = h.details.stateAtom({
      environmentId: TARGET.environmentId,
      threadId: capIds[8]!,
    });
    const unmountKeptCap = h.registry.mount(keptCapAtom);
    const keptCapSub = yield* Queue.take(h.subscriptions);
    expect(keptCapSub.afterSequence).toBe(48);
    unmountKeptCap();
    yield* Deferred.await(keptCapSub.closed);
  }),
);
