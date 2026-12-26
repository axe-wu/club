import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  Persistence,
  StoredOrchestrationThreadSnapshot,
  THREAD_DISK_CACHE_MAX_ENTRIES,
  THREAD_DISK_CACHE_TTL_MS,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );
});

const fixedHandle = (database: IDBDatabase) => ({
  get: Effect.succeed(database),
  invalidate: () => Effect.void,
});

describe("ConnectionStorage.makeCatalogBackend", () => {
  it.effect("fails IndexedDB writes whose commit aborts", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const transaction = Object.assign(new EventTarget(), {
        error: null as DOMException | null,
        objectStore: () => ({
          put: () => {
            // A failed commit aborts the transaction without an "error" event.
            queueMicrotask(() => {
              transaction.error = new DOMException("Quota exceeded", "QuotaExceededError");
              transaction.dispatchEvent(new Event("abort"));
            });
          },
        }),
      });
      const backend = ConnectionStorage.makeCatalogBackend(
        fixedHandle({ transaction: () => transaction } as unknown as IDBDatabase),
      );

      const error = yield* backend.write("{}").pipe(Effect.flip);

      expect(error.message).toContain("QuotaExceededError");
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("IndexedDB connection closed without a close event", () => {
  it.effect("reopens and retries the failing operation once", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const closing = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          // Chromium force-closed this connection; this tab never saw "close".
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      }) as unknown as IDBDatabase;
      const fresh = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const request = Object.assign(new EventTarget(), { result: undefined, error: null });
              queueMicrotask(() => request.dispatchEvent(new Event("success")));
              return request;
            },
          }),
        }),
      }) as unknown as IDBDatabase;
      const databases = [closing, fresh];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const loaded = yield* cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread"));
        expect(Option.isNone(loaded)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});

describe("web IndexedDB thread cache retention", () => {
  const environmentId = EnvironmentId.make("env-web-cache");
  const projectId = ProjectId.make("project-web-cache");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const nowStamp = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
  const encodeStoredThread = Schema.encodeSync(
    Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
  );

  function makeSnapshot(
    threadId: ThreadId,
    filler = "cached",
  ): OrchestrationV2ThreadDetailSnapshot {
    const item = {
      id: TurnItemId.make(`item-${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: nowStamp,
      completedAt: nowStamp,
      updatedAt: nowStamp,
      type: "system_notice" as const,
      message: filler,
    };
    return {
      snapshotSequence: 5,
      projection: {
        thread: {
          id: threadId,
          projectId,
          title: `Thread ${threadId}`,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: nowStamp,
          updatedAt: nowStamp,
          archivedAt: null,
          settledOverride: null,
          settledAt: nowStamp,
          lastVisitedAt: null,
          deletedAt: null,
        },
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        plans: [],
        turnItems: [item],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: item.id,
            item,
          },
        ],
        updatedAt: nowStamp,
      },
    };
  }

  function makeFakeIndexedDb(
    initialVersion = 0,
    initialStores: Record<string, Map<string, unknown>> = {},
  ) {
    let version = initialVersion;
    const stores = new Map<string, Map<string, unknown>>(
      Object.entries(initialStores).map(([name, entries]) => [name, new Map(entries)]),
    );
    const metaWrites: Array<unknown> = [];

    const database = Object.assign(new EventTarget(), {
      get objectStoreNames() {
        const names = [...stores.keys()];
        return {
          contains: (name: string) => stores.has(name),
          length: names.length,
          item: (index: number) => names[index] ?? null,
        };
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return { createIndex: () => ({}) };
      },
      close: vi.fn(),
      transaction: (_storeNames: string | ReadonlyArray<string>, _mode = "readonly") => {
        const transaction = Object.assign(new EventTarget(), {
          error: null as DOMException | null,
        });
        let pending = 0;
        const scheduleCompleteCheck = () => {
          queueMicrotask(() => {
            if (pending === 0) transaction.dispatchEvent(new Event("complete"));
          });
        };
        const track = <T>(run: () => T) => {
          pending += 1;
          const request = Object.assign(new EventTarget(), {
            result: undefined as T,
            error: null as DOMException | null,
          });
          queueMicrotask(() => {
            request.result = run();
            request.dispatchEvent(new Event("success"));
            pending -= 1;
            if (pending === 0) scheduleCompleteCheck();
          });
          return request;
        };
        scheduleCompleteCheck();
        return Object.assign(transaction, {
          objectStore: (storeName: string) => {
            const map = stores.get(storeName)!;
            return {
              get: (key: string) => track(() => map.get(key)),
              put: (value: unknown, key: string) =>
                track(() => {
                  if (storeName === "thread-meta") metaWrites.push({ key, value });
                  map.set(key, value);
                  return key;
                }),
              delete: (key: string) =>
                track(() => {
                  map.delete(key);
                }),
              openCursor: (range?: { lower?: string; upper?: string }) => {
                const entries = [...map.entries()]
                  .filter(
                    ([k]) =>
                      range === undefined ||
                      ((range.lower === undefined || k >= range.lower) &&
                        (range.upper === undefined || k <= range.upper)),
                  )
                  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
                let index = 0;
                const request = Object.assign(new EventTarget(), {
                  result: null as unknown,
                  error: null as DOMException | null,
                });
                const step = () => {
                  if (index >= entries.length) {
                    request.result = null;
                    request.dispatchEvent(new Event("success"));
                    pending -= 1;
                    if (pending === 0) scheduleCompleteCheck();
                    return;
                  }
                  const [key, value] = entries[index++]!;
                  request.result = {
                    key,
                    primaryKey: key,
                    value,
                    delete: () => {
                      map.delete(key);
                    },
                    continue: () => {
                      queueMicrotask(step);
                    },
                  };
                  request.dispatchEvent(new Event("success"));
                };
                pending += 1;
                queueMicrotask(step);
                return request;
              },
            };
          },
        });
      },
    });

    const open = vi.fn((_name: string, targetVersion = 1) => {
      const request = Object.assign(new EventTarget(), {
        result: database,
        error: null,
        transaction: null as null | ReturnType<typeof database.transaction>,
      });
      queueMicrotask(() => {
        if (version >= targetVersion) {
          request.dispatchEvent(new Event("success"));
          return;
        }
        const event = Object.assign(new Event("upgradeneeded"), { oldVersion: version });
        version = targetVersion;
        const transaction = database.transaction([...stores.keys()], "versionchange");
        request.transaction = transaction;
        transaction.addEventListener(
          "complete",
          () => {
            request.transaction = null;
            request.dispatchEvent(new Event("success"));
          },
          { once: true },
        );
        request.dispatchEvent(event);
      });
      return request;
    });

    return { stores, metaWrites, open };
  }

  it.effect("bounds unopened v5 cache entries as soon as the database upgrades", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const unopened = Array.from({ length: THREAD_DISK_CACHE_MAX_ENTRIES + 3 }, (_, index) => {
        const threadId = ThreadId.make(`unopened-${index}`);
        return [
          `${environmentId}:${threadId}`,
          encodeStoredThread({
            schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
            environmentId,
            threadId,
            snapshot: makeSnapshot(threadId),
          }),
        ] as const;
      });
      const idb = makeFakeIndexedDb(5, { thread: new Map(unopened) });
      vi.stubGlobal("indexedDB", { open: idb.open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        yield* cache.loadThread(environmentId, ThreadId.make("does-not-exist"));
        expect(idb.stores.get("thread")?.size).toBe(THREAD_DISK_CACHE_MAX_ENTRIES);
        expect(idb.stores.get("thread-meta")?.size).toBe(THREAD_DISK_CACHE_MAX_ENTRIES);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );

  it.effect(
    "preserves v5 thread snapshots on upgrade to v7 and enforces LRU, 48 MiB cap, TTL, and 60s touch throttle",
    () =>
      Effect.gen(function* () {
        vi.stubGlobal("window", {});
        vi.stubGlobal("IDBKeyRange", {
          bound: (lower: string, upper: string) => ({ lower, upper }),
        });
        const legacyId = ThreadId.make("legacy-v5");
        const legacySnapshot = makeSnapshot(legacyId);
        const legacyEncoded = encodeStoredThread({
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
          environmentId,
          threadId: legacyId,
          snapshot: legacySnapshot,
        });
        const idb = makeFakeIndexedDb(5, {
          catalog: new Map(),
          shell: new Map(),
          thread: new Map([[`${environmentId}:${legacyId}`, legacyEncoded]]),
          "server-config": new Map(),
          "vcs-refs": new Map(),
          query: new Map(),
        });
        vi.stubGlobal("indexedDB", { open: idb.open });

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;

          // The upgrade backfills metadata and preserves the legacy entry.
          const loadedLegacy = yield* cache.loadThread(environmentId, legacyId);
          expect(Option.getOrThrow(loadedLegacy).projection.thread.id).toBe(legacyId);
          expect(idb.stores.get("thread-meta")?.has(`${environmentId}:${legacyId}`)).toBe(true);

          // Saving 64 more threads (65 total with legacy-v5) keeps 64 entries and stays deterministic.
          for (let index = 0; index < THREAD_DISK_CACHE_MAX_ENTRIES - 1; index += 1) {
            yield* TestClock.adjust("1000 millis");
            yield* cache.saveThread(environmentId, makeSnapshot(ThreadId.make(`t-${index}`)));
          }
          expect(idb.stores.get("thread")?.size).toBe(THREAD_DISK_CACHE_MAX_ENTRIES);

          // Touch legacy-v5 past the 60s throttle window, then read again inside the 60s window.
          yield* TestClock.adjust("70000 millis");
          const writesBeforeTouch = idb.metaWrites.length;
          expect(Option.isSome(yield* cache.loadThread(environmentId, legacyId))).toBe(true);
          expect(idb.metaWrites.length).toBe(writesBeforeTouch + 1);

          yield* TestClock.adjust("10000 millis");
          expect(Option.isSome(yield* cache.loadThread(environmentId, legacyId))).toBe(true);
          expect(idb.metaWrites.length).toBe(writesBeforeTouch + 1);

          // Writing one more entry evicts t-0 (oldest untouched), while legacy-v5 stays retained.
          yield* TestClock.adjust("1000 millis");
          yield* cache.saveThread(environmentId, makeSnapshot(ThreadId.make("t-extra")));
          expect(Option.isNone(yield* cache.loadThread(environmentId, ThreadId.make("t-0")))).toBe(
            true,
          );
          expect(Option.isSome(yield* cache.loadThread(environmentId, legacyId))).toBe(true);
          expect(
            Option.isSome(yield* cache.loadThread(environmentId, ThreadId.make("t-extra"))),
          ).toBe(true);

          // 48 MiB byte cap evicts older threads when aggregate payload exceeds 48 MiB.
          // Note: full format stores both turnItems and visibleTurnItems, so 1.5M chars ~= 3 MB (< 4 MB limit).
          const bigMessage = "y".repeat(1_500_000);
          for (let index = 0; index < 20; index += 1) {
            yield* TestClock.adjust("1000 millis");
            yield* cache.saveThread(
              environmentId,
              makeSnapshot(ThreadId.make(`big-${index}`), bigMessage),
            );
          }
          expect(
            Option.isNone(yield* cache.loadThread(environmentId, ThreadId.make("big-0"))),
          ).toBe(true);
          expect(
            Option.isSome(yield* cache.loadThread(environmentId, ThreadId.make("big-19"))),
          ).toBe(true);

          // 14-day TTL expires stale entries on read and deletes both payload and metadata.
          yield* TestClock.adjust(THREAD_DISK_CACHE_TTL_MS + 1_000);
          expect(
            Option.isNone(yield* cache.loadThread(environmentId, ThreadId.make("big-19"))),
          ).toBe(true);
          expect(idb.stores.get("thread")?.has(`${environmentId}:big-19`)).toBe(false);
          expect(idb.stores.get("thread-meta")?.has(`${environmentId}:big-19`)).toBe(false);
        }).pipe(Effect.provide(ConnectionStorage.layer));
      }),
  );
});
